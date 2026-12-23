// Development server: serves src/ so the UI can be run in Chrome/Edge (Web Serial works there too),
// and exposes the system fonts like the Electron app does.  Usage: npm run web  → http://localhost:5173
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const port = +process.env.PORT || 5173;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ttf': 'font/ttf', '.otf': 'font/otf' };

function fontNames(file) {
  try {
    const b = fs.readFileSync(file);
    const n = b.readUInt16BE(4); let off = -1;
    for (let i = 0; i < n; i++) if (b.toString('latin1', 12 + i * 16, 16 + i * 16) === 'name') off = b.readUInt32BE(12 + i * 16 + 8);
    if (off < 0) return null;
    const count = b.readUInt16BE(off + 2), so = off + b.readUInt16BE(off + 4); const f = {};
    for (let i = 0; i < count; i++) {
      const r = off + 6 + i * 12, pid = b.readUInt16BE(r), nid = b.readUInt16BE(r + 6), l = b.readUInt16BE(r + 8), o = b.readUInt16BE(r + 10);
      if (pid !== 3 || ![1, 2, 16, 17].includes(nid)) continue;
      const s = Buffer.from(b.subarray(so + o, so + o + l)); s.swap16(); f[nid] = s.toString('utf16le');
    }
    return f[1] ? { family: f[16] || f[1], style: f[17] || f[2] || 'Regular' } : null;
  } catch { return null; }
}
function listFonts() {
  const dirs = process.platform === 'win32' ? [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts')] : ['/usr/share/fonts', path.join(os.homedir(), '.fonts'), '/Library/Fonts', '/System/Library/Fonts'];
  const out = [];
  const walk = (d, depth) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory() && depth < 4) walk(p, depth + 1); else if (/\.(ttf|otf)$/i.test(e.name)) { const nm = fontNames(p); if (nm) out.push({ path: p, ...nm }); } } };
  dirs.forEach(d => walk(d, 0));
  return out;
}
let fontCache = null;

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__fonts') { fontCache ??= listFonts(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(fontCache)); return; }
  if (url.pathname === '/__font') {
    const p = url.searchParams.get('path');
    fontCache ??= listFonts();
    if (!fontCache.some(f => f.path === p)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'font/ttf' }); fs.createReadStream(p).pipe(res); return;
  }
  let p = path.join(root, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
  if (!p.startsWith(root)) { res.writeHead(403); res.end(); return; }
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
}).listen(port, () => console.log(`Beaver dev server: http://localhost:${port}`));
