// Platform glue: Electron (window.bf from preload) or plain browser (Chrome / Edge).
import { registerFace, registerFacesDone } from './core/text.js';

export const bf = typeof window !== 'undefined' ? window.bf : null;
export const isElectron = !!(bf && bf.isElectron);

export function b64ToBytes(b64) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
export function bytesToB64(bytes) { let s = ''; const CH = 0x8000; for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH)); return btoa(s); }
export function textToB64(t) { return bytesToB64(new TextEncoder().encode(t)); }

export function wrapFile(f) {
  return {
    name: f.name, path: f.path || null, data: f.data,
    bytes() { return b64ToBytes(f.data); },
    text() { return new TextDecoder().decode(b64ToBytes(f.data)); },
    dataURL(mime) { return `data:${mime || mimeOf(f.name)};base64,${f.data}`; },
    ext: (f.name.split('.').pop() || '').toLowerCase(),
  };
}
export function mimeOf(name) {
  const e = (name.split('.').pop() || '').toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[e] || 'application/octet-stream';
}

/** filters: [{ name, extensions: ['svg', ...] }] */
export async function openFiles({ title = 'Open', filters, multiple = false } = {}) {
  if (isElectron) return (await bf.openFiles({ title, filters, multiple })).map(wrapFile);
  return new Promise(resolve => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.multiple = multiple;
    if (filters) inp.accept = filters.flatMap(f => f.extensions.filter(e => e !== '*').map(e => '.' + e)).join(',');
    inp.onchange = async () => resolve(await Promise.all([...inp.files].map(fileFromBlob)));
    inp.addEventListener('cancel', () => resolve([]));
    inp.click();
  });
}
export async function fileFromBlob(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  return wrapFile({ name: file.name, path: null, data: bytesToB64(buf) });
}

/** data: string (utf8) or {base64} */
export async function saveFile({ title = 'Save', defaultName = 'untitled', filters, data, base64, path, saveAs = true } = {}) {
  if (isElectron) {
    return bf.saveFile({ title, defaultName, filters, path, saveAs, data: base64 ?? data, encoding: base64 ? 'base64' : 'utf8' });
  }
  const blob = base64 ? new Blob([b64ToBytes(base64)]) : new Blob([data], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = defaultName;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return { path: null, name: defaultName };
}

export function setDirty(d) { if (isElectron) bf.setDirty(d); }
export function setTitle(t) { document.title = t; if (isElectron) bf.setTitle(t); }
export function powerBlock(on) { if (isElectron) bf.powerBlock(on); }

// ---------- fonts
export async function loadSystemFonts() {
  let count = 0;
  try {
    if (isElectron) {
      const list = await bf.listFonts();
      for (const f of list) { registerFace(f.family, f.style, async () => b64ToBytes(await bf.readFont(f.path)).buffer); count++; }
    } else {
      // dev server endpoint (tools/serve.mjs)
      const r = await fetch('/__fonts').catch(() => null);
      if (r && r.ok) {
        const list = await r.json();
        for (const f of list) { registerFace(f.family, f.style, async () => (await fetch('/__font?path=' + encodeURIComponent(f.path))).arrayBuffer()); count++; }
      } else if (window.queryLocalFonts) {
        const fonts = await window.queryLocalFonts().catch(() => []);
        for (const f of fonts) { registerFace(f.family, f.style, async () => (await f.blob()).arrayBuffer()); count++; }
      }
    }
  } catch (e) { console.warn('Font enumeration failed', e); }
  registerFacesDone();
  return count;
}

// ---------- serial port selection (Electron routes the chooser through the app)
let portChooser = null;
let autoPick = null;
export function setPortChooser(fn) { portChooser = fn; }
export function setAutoPort(name) { autoPick = name; }
if (isElectron) {
  bf.onSerialPorts(async list => {
    if (autoPick) {
      const hit = list.find(p => p.portName === autoPick);
      autoPick = null;
      if (hit) { bf.chooseSerialPort(hit.portId); return; }
    }
    const id = portChooser ? await portChooser(list) : (list[0] && list[0].portId);
    bf.chooseSerialPort(id || '');
  });
}
export async function requestSerialPort() {
  if (!('serial' in navigator)) throw new Error('This browser does not support Web Serial. Use the Beaver desktop app, Chrome or Edge.');
  return navigator.serial.requestPort();
}

export async function appInfo() { return isElectron ? bf.appInfo() : { version: 'web', platform: navigator.platform, electron: null }; }
