import type { Socket } from "@chauffeur/remote";

/**
 * A WebSocket as React Native has it on Android: closed while it connects, it opens all the same,
 * and is only closed by a second `close`. `connecting` is how long it takes to open.
 */
export function androidSocket(connecting: number) {
  const Native = globalThis.WebSocket;
  return class implements Socket {
    readyState = 0;
    binaryType = "";
    onopen: Socket["onopen"] = null;
    onmessage: Socket["onmessage"] = null;
    onerror: Socket["onerror"] = null;
    onclose: Socket["onclose"] = null;
    private native?: WebSocket;
    constructor(url: string) {
      setTimeout(() => {
        const native = new Native(url);
        native.binaryType = "arraybuffer";
        native.onopen = () => { this.native = native; this.readyState = 1; this.onopen?.(); };
        native.onmessage = (event) => this.onmessage?.(event);
        native.onclose = (event) => { this.readyState = 3; this.onclose?.(event); };
      }, connecting);
    }
    send(data: string | Uint8Array<ArrayBuffer>) { this.native?.send(data); }
    close(code?: number, reason?: string) {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this.native?.close(code, reason);
    }
  };
}
