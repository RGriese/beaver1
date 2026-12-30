// Platform glue: Electron (window.bf from preload) or plain browser (Chrome / Edge).
import { registerFace, registerFacesDone, fontFamilies, fontFileFaces } from './core/text.js';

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
// Keep the computer awake while a job runs. In a browser this is the Screen Wake Lock, which the
// browser drops whenever the tab is hidden, so it is asked for again when the tab comes back.
let wakeWanted = false, wakeLock = null;
async function takeWakeLock() {
  if (!wakeWanted || wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch { /* not allowed right now */ }
}
if (!isElectron && typeof document !== 'undefined') document.addEventListener('visibilitychange', takeWakeLock);
export function powerBlock(on) {
  if (isElectron) { bf.powerBlock(on); return; }
  wakeWanted = !!on;
  if (on) takeWakeLock(); else if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
export const hasSerial = isElectron || (typeof navigator !== 'undefined' && 'serial' in navigator);

// ---------- fonts
export async function loadSystemFonts() {
  let count = 0;
  try {
    if (isElectron) {
      const list = await bf.listFonts();
      for (const f of list) { registerFace(f.family, f.style, async () => b64ToBytes(await bf.readFont(f.path)).buffer, f.index >= 0 ? { index: f.index } : null); count++; }
    } else {
      // dev server endpoint (tools/serve.mjs); a hosted copy only lists fonts the user already allowed
      const dev = !document.querySelector('meta[name="beaver-version"]'); // the built web version carries its version
      const r = dev ? await fetch('/__fonts').catch(() => null) : null;
      const granted = !dev && window.queryLocalFonts && navigator.permissions
        ? (await navigator.permissions.query({ name: 'local-fonts' }).catch(() => ({ state: 'denied' }))).state === 'granted' : false;
      if (r && r.ok) {
        const list = await r.json();
        for (const f of list) { registerFace(f.family, f.style, async () => (await fetch('/__font?path=' + encodeURIComponent(f.path))).arrayBuffer()); count++; }
      } else if (granted) {
        const fonts = await window.queryLocalFonts().catch(() => []);
        for (const f of fonts) { registerFace(f.family, f.style, async () => (await f.blob()).arrayBuffer(), { postScriptName: f.postscriptName, family: f.family, style: f.style }); count++; }
      }
    }
  } catch (e) { console.warn('Font enumeration failed', e); }
  registerFacesDone();
  return count;
}

/** Browser only: ask once for the fonts installed on this computer (needs a click; Chrome and Edge). */
export const canAskLocalFonts = !isElectron && typeof window !== 'undefined' && !!window.queryLocalFonts;
export async function allowLocalFonts() {
  const fonts = await window.queryLocalFonts();
  for (const f of fonts) registerFace(f.family, f.style, async () => (await f.blob()).arrayBuffer(), { postScriptName: f.postscriptName, family: f.family, style: f.style });
  registerFacesDone();
  return new Set(fonts.map(f => f.family)).size;
}

/**
 * Add a folder of fonts (a font library kept outside the installed fonts). In the Windows app the folder is
 * remembered; in the browser (Chrome / Edge) its fonts are ready for this visit.
 * Returns { folder, files, families } or null when cancelled.
 */
export const canAddFontFolder = isElectron || (typeof window !== 'undefined' && !!window.showDirectoryPicker);
export async function addFontFolder() {
  if (isElectron) {
    const r = await bf.addFontFolder();
    if (!r) return null;
    const before = new Set(fontFamilies().ttf);
    if (r.count) await loadSystemFonts();
    return { folder: r.folder, files: r.count, families: fontFamilies().ttf.filter(n => !before.has(n)) };
  }
  const dir = await window.showDirectoryPicker({ id: 'beaver-fonts' });
  const before = new Set(fontFamilies().ttf);
  let files = 0;
  const walk = async (d, depth) => {
    for await (const ent of d.values()) {
      if (ent.kind === 'directory') { if (depth < 6) await walk(ent, depth + 1); continue; }
      if (!/\.(ttf|otf|ttc|otc|pfb|pfa|woff)$/i.test(ent.name)) continue;
      try {
        const buf = await (await ent.getFile()).arrayBuffer();
        for (const f of fontFileFaces(buf)) registerFace(f.family, f.style, async () => buf, f.hint);
        files++;
      } catch { /* not a font Beaver can read */ }
    }
  };
  await walk(dir, 0);
  registerFacesDone();
  return { folder: dir.name, files, families: fontFamilies().ttf.filter(n => !before.has(n)) };
}
export async function fontFolders() { return isElectron && bf.fontFolders ? bf.fontFolders() : []; }
export async function removeFontFolder(f) { return isElectron && bf.removeFontFolder ? bf.removeFontFolder(f) : []; }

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
/** choose: always show the port list. Otherwise a browser reuses the one port it was already allowed to use. */
export async function requestSerialPort(choose = false) {
  if (!('serial' in navigator)) throw new Error('This browser cannot connect to the machine. Open Beaver in Chrome or Microsoft Edge on a computer, or use the Beaver desktop app.');
  if (!isElectron && !choose) {
    const known = await navigator.serial.getPorts().catch(() => []);
    if (known.length === 1) return known[0];
  }
  return navigator.serial.requestPort();
}

export async function appInfo() {
  if (isElectron) return bf.appInfo();
  const v = document.querySelector('meta[name="beaver-version"]')?.content;
  return { version: v ? `${v} (web)` : 'web', platform: navigator.platform, electron: null };
}
