import { AbstractMessageStream, type SendResult } from "@libp2p/utils";
import type { Uint8ArrayList } from "uint8arraylist";
import { MAX_FRAME_BYTES, relayUrl } from "./invitation";
import { silentLog } from "./log";

export interface Socket {
  readonly readyState: number;
  // React Native declares it and never fills it in.
  readonly bufferedAmount?: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

const BUFFER_LIMIT = 64 * 1024;

export class RelayStream extends AbstractMessageStream {
  bytesSent = 0;
  private drainTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly socket: Socket) {
    super({ log: silentLog, maxReadBufferLength: 256 * 1024, maxWriteBufferLength: 256 * 1024 });
    this.addEventListener("close", () => clearInterval(this.drainTimer), { once: true });
  }

  // A platform that cannot tell what is still queued never holds the writer back: waiting for its
  // queue to empty would last until the session is given up.
  private get queued() { return this.socket.bufferedAmount ?? 0; }

  receive(data: unknown) {
    if (!(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > MAX_FRAME_BYTES) {
      this.abort(new Error("Invalid relay frame"));
      return;
    }
    this.onData(new Uint8Array(data));
  }

  sendData(data: Uint8ArrayList): SendResult {
    if (this.socket.readyState !== 1) {
      throw new Error("Relay connection is closed");
    }
    // Noise can coalesce packets, so split the transport buffer without touching
    // Noise framing. The receiver treats WebSocket payloads as a byte stream.
    const bytes = data.subarray();
    for (let offset = 0; offset < bytes.length; offset += MAX_FRAME_BYTES) {
      this.socket.send(bytes.subarray(offset, offset + MAX_FRAME_BYTES));
    }
    this.bytesSent += bytes.length;
    const canSendMore = this.queued <= BUFFER_LIMIT;
    if (!canSendMore) this.waitForDrain();
    return { sentBytes: bytes.byteLength, canSendMore };
  }

  // WebSocket has no drain event. Only poll while the writer is waiting.
  private waitForDrain() {
    let previous = this.queued;
    let lastProgress = Date.now();
    this.drainTimer = setInterval(() => {
      const remaining = this.queued;
      if (remaining <= BUFFER_LIMIT) {
        clearInterval(this.drainTimer);
        this.safeDispatchEvent("drain");
        return;
      }
      if (remaining < previous) lastProgress = Date.now();
      previous = remaining;
      if (Date.now() - lastProgress >= 15_000) {
        this.abort(Object.assign(new Error("Relay upload stalled"), { name: "UploadTimeout" }));
      }
    }, 10);
  }

  sendReset() { this.socket.close(1000, "session ended"); }
  sendPause() {}
  sendResume() {}
  async close() {
    this.socket.close(1000, "session ended");
    this.onTransportClosed();
  }
}

export function joinRelay(
  origin: string,
  room: string,
  role: "host" | "phone",
  token: string,
  createSocket: (url: string) => Socket = (url) => new WebSocket(url) as unknown as Socket,
  signal: AbortSignal = AbortSignal.timeout(60_000),
  endpoint: "rooms" | "devices" | "channels" = "rooms",
): Promise<RelayStream> {
  const url = relayUrl(origin);
  url.pathname = `/v1/${endpoint}/${encodeURIComponent(room)}`;
  return new Promise((resolve, reject) => {
    const socket = createSocket(url.toString());
    socket.binaryType = "arraybuffer";
    const stream = new RelayStream(socket);
    let ready = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let sentAtLastMessage = 0;
    let failed = false;
    const fail = (reason = "RelayDisconnected") => {
      if (failed) return;
      failed = true;
      if (!ready) reject(new Error("Relay unavailable, invitation expired, or device already connected"));
      stream.onTransportClosed(Object.assign(new Error("Relay disconnected"), { name: reason }));
      socket.close();
      signal.removeEventListener("abort", disconnect);
    };
    const disconnect = () => fail();
    stream.addEventListener("close", () => {
      clearInterval(heartbeat);
      clearTimeout(deadline);
    }, { once: true });
    const ping = () => {
      try {
        socket.send('{"type":"ping"}');
        if (deadline !== undefined) return;
        const started = Date.now();
        const check = () => {
          const allowance = (stream.bytesSent - sentAtLastMessage) * 1000 / (16 * 1024);
          const remaining = started + 3000 + allowance - Date.now();
          // After a busy turn, read any queued messages before declaring a loss.
          deadline = remaining > 0 ? setTimeout(check, remaining) : setTimeout(() => fail("HeartbeatTimeout"), 0);
        };
        check();
      } catch { fail(); }
    };
    if (signal.aborted) { fail(); return; }
    signal.addEventListener("abort", disconnect, { once: true });
    socket.onopen = () => socket.send(JSON.stringify({ role, token }));
    socket.onmessage = (event) => {
      if (!ready) {
        if (event.data !== '{"type":"ready"}') { fail(); return; }
        ready = true;
        if (endpoint !== "rooms") heartbeat = setInterval(ping, 2_000);
        signal.removeEventListener("abort", disconnect);
        resolve(stream);
      } else {
        clearTimeout(deadline);
        deadline = undefined;
        sentAtLastMessage = stream.bytesSent;
        if (event.data !== '{"type":"pong"}') stream.receive(event.data);
      }
    };
    socket.onerror = disconnect;
    socket.onclose = disconnect;
  });
}
