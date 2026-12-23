// Build the hosted web version of Beaver into dist/web (static files: any HTTPS host works,
// e.g. Firebase Hosting with firebase.json). Usage: node tools/build-web.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const src = path.join(root, 'src'), out = path.join(root, 'dist', 'web');
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });

// version shown in Help > About; its presence also switches on offline support (see app.js)
const indexPath = path.join(out, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
html = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta name="beaver-version" content="${pkg.version}">`);
fs.writeFileSync(indexPath, html);

// every file the app needs offline; the cache name changes whenever any file changes
const files = [];
const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
walk(out);
const rel = files.map(f => path.relative(out, f).split(path.sep).join('/')).filter(f => f !== 'sw.js').sort();
const hash = crypto.createHash('sha256');
for (const f of rel) hash.update(f).update(fs.readFileSync(path.join(out, f)));
const swPath = path.join(out, 'sw.js');
fs.writeFileSync(swPath, fs.readFileSync(swPath, 'utf8')
  .replace("'__VERSION__'", JSON.stringify(`${pkg.version}-${hash.digest('hex').slice(0, 8)}`))
  .replace('__FILES__', JSON.stringify(['./', ...rel.map(f => './' + f)])));
const bytes = rel.reduce((n, f) => n + fs.statSync(path.join(out, f)).size, 0);
console.log(`dist/web: ${rel.length + 1} files, ${(bytes / 1048576).toFixed(1)} MB, version ${pkg.version}`);
