// Byte transports: Web Serial (real machine) and the built-in simulator.
const enc = new TextEncoder();

export class SerialTransport {
  constructor(port, baudRate = 115200) {
    this.port = port; this.baudRate = baudRate;
    this.onData = () => {}; this.onClose = () => {};
    this.closing = false;
    const info = port.getInfo ? port.getInfo() : {};
    this.name = info.usbVendorId ? `USB ${info.usbVendorId.toString(16).padStart(4, '0')}:${(info.usbProductId || 0).toString(16).padStart(4, '0')}` : 'Serial port';
  }
  async open() {
    await this.port.open({ baudRate: this.baudRate, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', bufferSize: 8192 });
    try { await this.port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch { /* not supported */ }
    this.writer = this.port.writable.getWriter();
    this._readLoop();
  }
  async _readLoop() {
    const dec = new TextDecoder();
    while (this.port.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value && value.length) this.onData(dec.decode(value, { stream: true }));
        }
      } catch (e) {
        if (!this.closing) console.warn('Serial read error', e);
      } finally {
        try { this.reader.releaseLock(); } catch { /* ignore */ }
      }
      if (!this.closing) break; // device lost
    }
    if (!this.closing) { this.closing = true; this.onClose('lost'); }
  }
  write(data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    return this.writer.write(bytes).catch(e => { console.warn('Serial write failed', e); });
  }
  async close() {
    this.closing = true;
    try { await this.reader?.cancel(); } catch { /* ignore */ }
    try { this.writer?.releaseLock(); } catch { /* ignore */ }
    try { await this.port.close(); } catch { /* ignore */ }
    this.onClose('closed');
  }
}

export function serialSupported() { return typeof navigator !== 'undefined' && 'serial' in navigator; }
