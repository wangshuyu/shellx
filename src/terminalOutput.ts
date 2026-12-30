export type TerminalPacket = ArrayBuffer | { reason: string } | { reconnecting: boolean };

// Return receive credit only after xterm has parsed the bytes. The backend pauses
// reads at 2 MiB of unacknowledged data but can still handle resize and close.
export function terminalOutput(
  write: (bytes: Uint8Array, done: () => void) => void,
  foreground: () => boolean,
  closed: (reason: string) => void,
  reconnect: (active: boolean) => void,
) {
  let pending: Uint8Array[] = [];
  let size = 0, parsed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ack: (bytes: number) => void;
  let disposed = false;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (disposed || !size) return;
    const count = size;
    let bytes = pending[0];
    if (pending.length > 1) {
      bytes = new Uint8Array(count);
      let offset = 0;
      for (const chunk of pending) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
    }
    size = 0;
    pending = [];
    write(bytes, () => {
      if (disposed) return;
      parsed += count;
      if (parsed >= 128 * 1024) { ack(parsed); parsed = 0; }
    });
  }
  return {
    receive(packet: TerminalPacket, acknowledge: (bytes: number) => void) {
      if (disposed) return;
      if (!(packet instanceof ArrayBuffer)) {
        flush();
        if ("reconnecting" in packet) reconnect(packet.reconnecting);
        else closed(packet.reason);
        return;
      }
      ack = acknowledge;
      pending.push(new Uint8Array(packet));
      size += packet.byteLength;
      if (foreground() || size >= 128 * 1024) flush();
      else timer ??= setTimeout(flush, 80);
    },
    flush,
    dispose() { disposed = true; clearTimeout(timer); pending = []; },
  };
}
