// Beaver (laser + CNC router) — Electron main process.
// Responsibilities: window, native file dialogs, system font access, Web Serial port
// selection (Electron requires the app to pick the port), sleep prevention while a job runs.
const { app, BrowserWindow, ipcMain, dialog, session, Menu, powerSaveBlocker, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');

// fixed name: settings live in %APPDATA%\Beaver on Windows and ~/Library/Application Support/Beaver
// on a Mac (the uninstaller can offer to remove them)
app.setName('Beaver');
// Software WebGL when the GPU is missing or blocklisted (VMs, remote desktop, old drivers), so the
// 3D toolpath preview still works. Only the app's own local pages are ever loaded.
app.commandLine.appendSwitch('enable-unsafe-swiftshader');

let win = null;
let dirty = false;
let pendingSerialCallback = null;
let psbId = null;
let pendingOpenPath = null;

function fileFromArgv(argv) {
  const f = argv.slice(1).find(a => /\.(bfp|svg|dxf|png|jpe?g|bmp|gif|webp|nc|tap|ngc|gcode)$/i.test(a) && fs.existsSync(a));
  return f || null;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1560,
    height: 960,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#1e2126',
    title: 'Beaver',
    icon: path.join(__dirname, '..', 'src', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // The app draws its own menu bar inside the window. A Mac still needs the system menu, or the
  // standard shortcuts (Cmd+C/V/X/A in text boxes, Cmd+Q, Cmd+H, Cmd+M) do nothing.
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
    { role: 'windowMenu' },
  ]) : null);

  const ses = win.webContents.session;

  // ---- Web Serial: Electron delegates the port chooser to the app ----
  ses.on('select-serial-port', (event, portList, webContents, callback) => {
    event.preventDefault();
    pendingSerialCallback = callback;
    webContents.send('serial:ports', portList.map(p => ({
      portId: p.portId, portName: p.portName, displayName: p.displayName,
      vendorId: p.vendorId, productId: p.productId, serialNumber: p.serialNumber,
    })));
  });
  ses.on('serial-port-added', (_e, port) => win && win.webContents.send('serial:port-added', port));
  ses.on('serial-port-removed', (_e, port) => win && win.webContents.send('serial:port-removed', port));
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'serial' || permission === 'local-fonts' || permission === 'clipboard-read' || permission === 'clipboard-sanitized-write');
  ses.setDevicePermissionHandler(details => details.deviceType === 'serial');

  // Keep navigation inside the app; open external links in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); shell.openExternal(url); } });

  win.on('close', e => {
    if (!dirty) return;
    const r = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Discard changes and quit', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Unsaved changes', message: 'The current project has unsaved changes. Quit anyway?',
    });
    if (r !== 0) e.preventDefault();
  });
  win.on('closed', () => { win = null; });

  win.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    if (pendingOpenPath) { sendOpenPath(pendingOpenPath); pendingOpenPath = null; }
  });
  if (process.env.BEAMFORGE_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

function readFileForRenderer(p) {
  const buf = fs.readFileSync(p);
  return { name: path.basename(p), path: p, data: buf.toString('base64') };
}
function sendOpenPath(p) {
  try { win.webContents.send('app:open-file', readFileForRenderer(p)); } catch (err) { console.error(err); }
}

// ---- IPC ----
ipcMain.on('serial:choose', (_e, portId) => {
  if (pendingSerialCallback) { pendingSerialCallback(portId || ''); pendingSerialCallback = null; }
});

ipcMain.handle('file:open', async (_e, opts = {}) => {
  const r = await dialog.showOpenDialog(win, {
    title: opts.title || 'Open',
    filters: opts.filters || [{ name: 'All files', extensions: ['*'] }],
    properties: ['openFile', ...(opts.multiple ? ['multiSelections'] : [])],
  });
  if (r.canceled) return [];
  return r.filePaths.map(readFileForRenderer);
});

ipcMain.handle('file:save', async (_e, opts = {}) => {
  let target = opts.path;
  if (!target || opts.saveAs) {
    const r = await dialog.showSaveDialog(win, {
      title: opts.title || 'Save', defaultPath: opts.defaultName || opts.path || 'untitled',
      filters: opts.filters || [{ name: 'All files', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
  }
  const data = opts.encoding === 'base64' ? Buffer.from(opts.data, 'base64') : Buffer.from(opts.data, 'utf8');
  fs.writeFileSync(target, data);
  return { path: target, name: path.basename(target) };
});

// ---------- fonts
// Font files Beaver can read: TrueType / OpenType (.ttf .otf), collections (.ttc .otc), PostScript Type 1 (.pfb .pfa).
const FONT_EXT = /\.(ttf|otf|ttc|otc|pfb|pfa)$/i;
const fontFoldersFile = () => path.join(app.getPath('userData'), 'font-folders.json');
function readFontFolders() {
  try { const a = JSON.parse(fs.readFileSync(fontFoldersFile(), 'utf8')); return Array.isArray(a) ? a.filter(s => typeof s === 'string') : []; } catch { return []; }
}
function writeFontFolders(list) {
  try { fs.mkdirSync(path.dirname(fontFoldersFile()), { recursive: true }); fs.writeFileSync(fontFoldersFile(), JSON.stringify(list)); } catch { /* read-only profile */ }
}
function readAt(fd, pos, len) { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return b.subarray(0, n); }

// Family / style names from one face's 'name' table (at byte `at` of the file), without loading the whole font.
function sfntFaceNames(fd, at) {
  const head = readAt(fd, at, 12);
  if (head.length < 12) return null;
  const numTables = head.readUInt16BE(4);
  if (numTables > 200) return null;
  const dir = readAt(fd, at + 12, numTables * 16);
  let off = -1, len = 0;
  for (let i = 0; i + 16 <= dir.length; i += 16) if (dir.toString('latin1', i, i + 4) === 'name') { off = dir.readUInt32BE(i + 8); len = dir.readUInt32BE(i + 12); }
  if (off < 0 || len > 2e6) return null;
  const t = readAt(fd, off, len);
  if (t.length < 6) return null;
  const count = t.readUInt16BE(2), strOff = t.readUInt16BE(4);
  const found = {};
  for (let i = 0; i < count && 6 + i * 12 + 12 <= t.length; i++) {
    const r = 6 + i * 12;
    const pid = t.readUInt16BE(r), eid = t.readUInt16BE(r + 2), lid = t.readUInt16BE(r + 4), nid = t.readUInt16BE(r + 6), l = t.readUInt16BE(r + 8), o = t.readUInt16BE(r + 10);
    if (![1, 2, 4, 16, 17].includes(nid)) continue;
    let score = 0, str;
    const bytes = t.subarray(strOff + o, strOff + o + l);
    if (pid === 3 || pid === 0) { const sw = Buffer.from(bytes.subarray(0, bytes.length & ~1)); sw.swap16(); str = sw.toString('utf16le'); score = pid === 3 && lid === 0x409 ? 3 : 2; }
    else if (pid === 1 && eid === 0) { str = bytes.toString('latin1'); score = 1; }
    else continue;
    if (!found[nid] || found[nid].score < score) found[nid] = { str, score };
  }
  const family = (found[16] || found[1] || {}).str, style = (found[17] || found[2] || {}).str || 'Regular';
  return family ? { family, style } : null;
}

// A Type 1 font: names from its plain-text header; Windows shows it by the name in its .pfm file when there is one.
function type1Faces(fd, file) {
  const head = readAt(fd, 0, 65536).toString('latin1');
  const str = key => { const m = new RegExp('/' + key + '\\s*\\(((?:\\\\.|[^\\\\)])*)\\)').exec(head); return m ? m[1].replace(/\\(.)/g, '$1') : ''; };
  const fontName = (/\/FontName\s*\/([^\s/[\]{}()<>]+)/.exec(head) || [])[1] || '';
  const full = str('FullName') || fontName;
  let family = str('FamilyName') || fontName.split('-')[0];
  let bold = /bold|black|heavy|demi/i.test(str('Weight') + ' ' + full);
  let italic = +((/\/ItalicAngle\s+(-?[\d.]+)/.exec(head) || [])[1] || 0) !== 0 || /italic|oblique/i.test(full);
  const base = file.replace(/\.pf[ab]$/i, '');
  const pfm = [base + '.pfm', base + '.PFM', path.join(path.dirname(file), 'pfm', path.basename(base) + '.pfm'), path.join(path.dirname(file), '..', 'pfm', path.basename(base) + '.pfm')].find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  if (pfm) {
    try {
      const b = fs.readFileSync(pfm);
      const face = b.length > 117 ? b.readUInt32LE(105) : 0;
      if (face > 0 && face < b.length) {
        const end = b.indexOf(0, face), name = b.toString('latin1', face, end > face ? end : b.length).trim();
        if (name) { family = name; italic = !!b[80]; bold = b.readUInt16LE(83) >= 600; }
      }
    } catch { /* keep the header names */ }
  }
  return family ? [{ family, style: [bold ? 'Bold' : '', italic ? 'Italic' : ''].filter(Boolean).join(' ') || 'Regular' }] : [];
}

// The faces in a font file: [{ family, style, index? }] (a collection holds several, index picks one).
function fontFaces(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const sig = readAt(fd, 0, 16);
    if (sig.length < 12) return [];
    if ((sig[0] === 0x80 && sig[1] === 1) || /^%!(PS-AdobeFont|FontType1)/.test(sig.toString('latin1'))) return type1Faces(fd, file);
    if (sig.toString('latin1', 0, 4) === 'ttcf') {
      const n = Math.min(sig.readUInt32BE(8), 256), offs = readAt(fd, 12, 4 * n), out = [];
      for (let i = 0; i + 4 <= offs.length; i += 4) { const f = sfntFaceNames(fd, offs.readUInt32BE(i)); if (f) out.push({ ...f, index: i / 4 }); }
      return out;
    }
    const f = sfntFaceNames(fd, 0);
    return f ? [f] : [];
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

// Fonts Windows has registered, wherever their files are (some programs install fonts outside the Fonts folder).
function registryFontFiles() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const fontsDir = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
  const keys = ['HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts', 'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Type 1 Installer\\Type 1 Fonts'];
  const query = k => new Promise(res => execFile('reg', ['query', k], { windowsHide: true, timeout: 10000, maxBuffer: 32 << 20 }, (err, out) => res(err ? '' : String(out))));
  return Promise.all(keys.map(query)).then(outs => {
    const files = [];
    for (const out of outs) for (const line of out.split(/\r?\n/)) {
      const m = /^\s+(.+?)\s+REG_(?:SZ|EXPAND_SZ|MULTI_SZ)\s+(.+?)\s*$/.exec(line);
      if (!m) continue;
      for (let v of m[2].split('\\0')) {
        v = v.replace(/%([^%]+)%/g, (all, n) => process.env[n] || all).trim();
        if (FONT_EXT.test(v)) files.push(path.isAbsolute(v) ? v : path.join(fontsDir, v));
      }
    }
    return files;
  }).catch(() => []);
}

function systemFontDirs() {
  if (process.platform === 'win32') {
    const d = [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts')];
    if (process.env.LOCALAPPDATA) d.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
    return d;
  }
  if (process.platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts', path.join(os.homedir(), 'Library/Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.fonts'), path.join(os.homedir(), '.local/share/fonts')];
}

// Font files under a folder (and its folders), at most `cap` of them.
function fontFilesIn(dir, cap = 40000) {
  const out = [];
  const walk = (d, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= cap) return;
      const p = path.join(d, ent.name);
      if (ent.isDirectory() && depth < 8) walk(p, depth + 1);
      else if (FONT_EXT.test(ent.name)) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

ipcMain.handle('fonts:list', async () => {
  const seen = new Set(), files = [];
  const add = p => { const k = process.platform === 'win32' ? p.toLowerCase() : p; if (!seen.has(k)) { seen.add(k); files.push(p); } };
  for (const d of [...systemFontDirs(), ...readFontFolders()]) fontFilesIn(d).forEach(add);
  for (const p of await registryFontFiles()) { try { if (fs.statSync(p).isFile()) add(p); } catch { /* gone */ } }
  const out = [];
  for (let i = 0; i < files.length; i++) {
    for (const f of fontFaces(files[i])) out.push({ file: path.basename(files[i]), path: files[i], family: f.family, style: f.style, index: f.index });
    if (i % 200 === 199) await new Promise(r => setImmediate(r));   // keep the window responsive on big font libraries
  }
  return out;
});

ipcMain.handle('fonts:read', async (_e, p) => {
  // Only serve font files.
  if (!FONT_EXT.test(String(p))) throw new Error('not a font');
  return (await fs.promises.readFile(p)).toString('base64');
});

// Your own font folders (a font library kept outside the system fonts), remembered between runs.
ipcMain.handle('fonts:folders', () => readFontFolders());
ipcMain.handle('fonts:addFolder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a folder with fonts', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const folder = r.filePaths[0], count = fontFilesIn(folder).length;
  if (count) { const list = readFontFolders(); if (!list.includes(folder)) writeFontFolders([...list, folder]); }
  return { folder, count };
});
ipcMain.handle('fonts:removeFolder', (_e, folder) => { writeFontFolders(readFontFolders().filter(f => f !== folder)); return readFontFolders(); });

ipcMain.on('app:dirty', (_e, d) => { dirty = !!d; });
ipcMain.on('app:title', (_e, t) => { if (win) win.setTitle(String(t)); });
ipcMain.on('power:block', (_e, on) => {
  if (on && psbId === null) psbId = powerSaveBlocker.start('prevent-app-suspension');
  if (!on && psbId !== null) { powerSaveBlocker.stop(psbId); psbId = null; }
});
const uninstallerPath = () => path.join(path.dirname(process.execPath), 'Uninstall Beaver.exe');
// On a Mac the app is the Beaver.app folder: .../Beaver.app/Contents/MacOS/Beaver
const macBundle = () => { const b = path.resolve(path.dirname(process.execPath), '..', '..'); return b.endsWith('.app') ? b : null; };
const macCanUninstall = () => process.platform === 'darwin' && app.isPackaged && !!macBundle();
ipcMain.handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, electron: process.versions.electron, canUninstall: (process.platform === 'win32' && fs.existsSync(uninstallerPath())) || macCanUninstall() }));
// Mac: move Beaver.app to the Trash (and, if asked, delete the settings once the app has quit).
async function uninstallMac() {
  const bundle = macBundle();
  if (bundle.startsWith('/Volumes/')) return { ok: false, msg: 'Beaver is running from the disk image. Nothing is installed: eject the "Beaver" disk and delete the .dmg file.' };
  const r = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Move to Trash', 'Cancel'], defaultId: 1, cancelId: 1, title: 'Uninstall Beaver',
    message: 'Uninstall Beaver from this Mac?', detail: `Beaver will close and ${path.basename(bundle)} will be moved to the Trash. Save your work first.`,
    checkboxLabel: 'Also delete my Beaver settings (machine profiles, material choices, recent work)', checkboxChecked: false,
  });
  if (r.response !== 0) return { ok: false, cancelled: true };
  try { await shell.trashItem(bundle); }
  catch (e) { return { ok: false, msg: `Could not move Beaver to the Trash (${e.message}). Drag Beaver from your Applications folder to the Trash instead.` }; }
  if (r.checkboxChecked) {
    // wait until Beaver has quit and written its last settings, then remove the folder
    spawn('/bin/sh', ['-c', 'sleep 3; rm -rf "$0"', app.getPath('userData')], { detached: true, stdio: 'ignore' }).unref();
  }
  dirty = false;
  setTimeout(() => app.quit(), 300);
  return { ok: true };
}
// Start the Windows uninstaller (installed copies only), then close the app so its files can be removed.
ipcMain.handle('app:uninstall', async () => {
  if (macCanUninstall()) return uninstallMac();
  const exe = uninstallerPath();
  if (process.platform !== 'win32' || !fs.existsSync(exe)) return { ok: false, msg: 'This copy of Beaver was not installed with the installer (for example the portable version). Just delete its file or folder to remove it.' };
  const r = await dialog.showMessageBox(win, { type: 'question', buttons: ['Uninstall', 'Cancel'], defaultId: 1, cancelId: 1, title: 'Uninstall Beaver', message: 'Uninstall Beaver from this computer?', detail: 'Beaver will close and the uninstaller will start. Save your work first.' });
  if (r.response !== 0) return { ok: false, cancelled: true };
  spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  dirty = false;
  setTimeout(() => app.quit(), 300);
  return { ok: true };
});

// Mac: files opened from Finder (double-click, drop on the Dock icon) arrive as events, not arguments.
app.on('open-file', (e, p) => {
  e.preventDefault();
  if (win && !win.webContents.isLoading()) sendOpenPath(p); else pendingOpenPath = p;
});

// Single instance: opening a file from Explorer while running sends it to the window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const f = fileFromArgv(argv);
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); if (f) sendOpenPath(f); }
  });
  app.whenReady().then(() => {
    pendingOpenPath = pendingOpenPath || fileFromArgv(process.argv);
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
