import type { MessageStream } from "@libp2p/interface";
import { inflateSync } from "fflate";

const WINDOW_BYTES = 128 * 1024;
const RECEIPT_INTERVAL = 32 * 1024;
// Eight concurrent replies of up to 900 KiB, plus room for live events.
const QUEUE_LIMIT = 10 * 1024 * 1024;

const MESSAGE_LIMIT = 1024 * 1024;
/** Added to a frame's size when it holds the message's own size, then the message deflated. */
const DEFLATED = 0x8000_0000;
/** A shorter message is sent as it is: it fits in a packet or two anyway. */
const DEFLATE_FROM = 1024;

function encodeFrame(message: unknown, deflate?: (body: Uint8Array) => Uint8Array) {
  const body = new TextEncoder().encode(JSON.stringify(message));
  if (!body.length || body.length > MESSAGE_LIMIT) throw new Error("Message exceeds session limit");
  const small = deflate && body.length >= DEFLATE_FROM ? deflate(body) : null;
  if (!small || small.length + 4 >= body.length) {
    const frame = new Uint8Array(body.length + 4);
    new DataView(frame.buffer).setUint32(0, body.length);
    frame.set(body, 4);
    return frame;
  }
  const frame = new Uint8Array(small.length + 8);
  const sizes = new DataView(frame.buffer);
  sizes.setUint32(0, DEFLATED + small.length + 4);
  sizes.setUint32(4, body.length);
  frame.set(small, 8);
  return frame;
}

function inflate(body: Uint8Array) {
  const size = body.length > 4 ? new DataView(body.buffer, body.byteOffset, 4).getUint32(0) : 0;
  if (!size || size > MESSAGE_LIMIT) throw new Error("Invalid message size");
  // What does not fit is cut without a word: one byte of room more tells it.
  const message = inflateSync(body.subarray(4), { out: new Uint8Array(size + 1) });
  if (message.length !== size) throw new Error("Invalid message size");
  return message;
}

// Noise exposes a byte stream, not application-message boundaries. Length prefix
// every JSON message so large history responses and coalesced events stay intact.
export class JsonChannel {
  private buffer = new Uint8Array(0);
  private closed = false;
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private pumping = false;
  private received = 0;
  private reported?: number;
  private receiptPending = false;
  private sent = 0;
  private confirmed?: number;
  private resume?: () => void;
  onmessage: (message: unknown) => void = () => {};
  onclose: () => void = () => {};
  failure: string | null = null;
  closedByPhone = false;
  /** Set once the other end said that it inflates. Only a phone does: a Mac inflates nothing a phone sends. */
  deflate?: (body: Uint8Array) => Uint8Array;
  constructor(private stream: MessageStream, private role: "host" | "phone" = "phone") {
    stream.addEventListener("message", (event) => {
      if (this.closed) return;
      let stage = "frame";
      try {
        const chunk = event.data.subarray();
        // A single frame can exceed the window. Count partial frames too.
        this.received += chunk.length;
        const next = new Uint8Array(this.buffer.length + chunk.length);
        next.set(this.buffer); next.set(chunk, this.buffer.length); this.buffer = next;
        while (this.buffer.length >= 4) {
          const header = new DataView(this.buffer.buffer, this.buffer.byteOffset, 4).getUint32(0);
          const deflated = role === "phone" && header > DEFLATED;
          const size = deflated ? header - DEFLATED : header;
          if (!size || size > MESSAGE_LIMIT) throw new Error("Invalid message size");
          if (this.buffer.length < size + 4) break;
          stage = "json";
          const body = this.buffer.subarray(4, size + 4);
          const message: unknown = JSON.parse(new TextDecoder().decode(deflated ? inflate(body) : body));
          this.buffer = this.buffer.slice(size + 4);
          stage = "handler";
          if (!this.control(message)) this.onmessage(message);
          if (this.closed) return;
          stage = "frame";
        }
        if (this.reported !== undefined && this.received - this.reported >= RECEIPT_INTERVAL) {
          this.reportReceipt();
        }
      } catch { this.failure = `channel_${stage}`; this.close(); }
    });
    stream.addEventListener("close", (event) => {
      if (!this.failure && event.error) this.failure = `stream_${/^[A-Za-z]{1,60}$/.test(event.error.name) ? event.error.name : "error"}`;
      this.finish();
    }, { once: true });
    // Once whoever opened this channel listens to it: they must hear of a stream already closed.
    queueMicrotask(() => {
      if (this.closed) return;
      if (["closed", "aborted", "reset"].includes(stream.status)) this.finish();
      // Older phones ignore this. Older hosts must never receive a receipt.
      else if (role === "host") this.send({ type: "channel_window" });
    });
  }

  private control(message: unknown) {
    if (!message || typeof message !== "object" || !("type" in message)) return false;
    if (message.type === "channel_window") {
      if (this.role === "phone" && this.reported === undefined) this.reportReceipt();
      return true;
    }
    if (message.type === "channel_leave") {
      if (this.role === "host" && this.confirmed !== undefined) {
        this.closedByPhone = true;
        this.close();
      }
      return true;
    }
    if (message.type !== "channel_receipt") return false;
    if (this.role === "host" && "bytes" in message && typeof message.bytes === "number"
      && Number.isSafeInteger(message.bytes) && message.bytes > (this.confirmed ?? 0) && message.bytes <= this.sent) {
      this.confirmed = message.bytes;
      this.resume?.();
    }
    return true;
  }

  private reportReceipt() {
    this.reported = this.received;
    this.receiptPending = true;
    void this.pump();
  }

  private waitForReceipt() {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.failure = "channel_receipt_timeout";
        this.close();
      }, 15_000);
      this.resume = () => {
        clearTimeout(timer);
        this.resume = undefined;
        resolve();
      };
    });
  }

  send(message: unknown) {
    if (this.closed) throw new Error("Connection closed");
    const frame = encodeFrame(message, this.deflate);
    if (this.queuedBytes + frame.length > QUEUE_LIMIT) {
      this.failure = "channel_queue_full";
      this.close();
      throw new Error("Connection is too slow");
    }
    this.queue.push(frame); this.queuedBytes += frame.length;
    void this.pump();
  }
  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while ((this.receiptPending || this.queue.length) && !this.closed) {
        // Only the phone sends receipts. Give them priority between complete frames.
        const receipt = this.receiptPending;
        this.receiptPending = false;
        const frame = receipt ? encodeFrame({ type: "channel_receipt", bytes: this.received }) : this.queue[0];
        let offset = 0;
        while (offset < frame.length && !this.closed) {
          const available = this.confirmed === undefined ? WINDOW_BYTES : WINDOW_BYTES - (this.sent - this.confirmed);
          if (available <= 0) {
            await this.waitForReceipt();
            continue;
          }
          const chunk = frame.subarray(offset, offset + Math.min(16 * 1024, available));
          offset += chunk.length;
          this.sent += chunk.length;
          if (!this.stream.send(chunk)) await this.stream.onDrain();
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (!this.closed && !receipt) {
          this.queue.shift();
          this.queuedBytes -= frame.length;
        }
      }
    } catch {
      if (!this.closed) {
        this.failure = "channel_write";
        this.close();
      }
    } finally { this.pumping = false; }
  }
  close() {
    if (this.closed) return;
    // The relay gives every disconnect the same code. Tell a compatible host
    // when the phone leaves, unless that would interrupt an unfinished frame.
    if (this.reported !== undefined && !this.failure && !this.queue.length) {
      try { this.stream.send(encodeFrame({ type: "channel_leave" })); }
      catch { /* The transport is already gone. */ }
    }
    this.finish();
    void this.stream.close();
  }
  private finish() {
    if (this.closed) return;
    this.closed = true;
    this.resume?.();
    this.buffer = new Uint8Array(0); this.queue = []; this.queuedBytes = 0; this.onclose();
  }
}
