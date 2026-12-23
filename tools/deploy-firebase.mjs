// Publish the web version (dist/web, built by tools/build-web.mjs) to Firebase Hosting through the
// Firebase Hosting REST API, so no Firebase CLI is needed.
//
// Usage:  FIREBASE_TOKEN=<OAuth access token> node tools/deploy-firebase.mjs <project-id> [--dry-run]
//   project-id  the Firebase project ID; the site is https://<project-id>.web.app
//   token       an OAuth 2.0 access token of a project owner with the scope
//               https://www.googleapis.com/auth/firebase.hosting (for example from the
//               Google OAuth 2.0 Playground, or `gcloud auth print-access-token`). If FIREBASE_TOKEN is
//               not set, the Authorization header is left to a proxy that adds it.
// The headers below match firebase.json, which `firebase deploy` uses instead.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dir = path.join(root, 'dist', 'web');
const [project] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');
if (!project) { console.error('usage: node tools/deploy-firebase.mjs <project-id> [--dry-run]'); process.exit(2); }
if (!fs.existsSync(path.join(dir, 'index.html'))) { console.error('dist/web is missing: run node tools/build-web.mjs first'); process.exit(2); }

const API = 'https://firebasehosting.googleapis.com/v1beta1';
const auth = { Authorization: `Bearer ${process.env.FIREBASE_TOKEN || 'set-by-proxy'}`, 'X-Goog-User-Project': project };
async function call(method, url, body) {
  const r = await fetch(url, { method, headers: { ...auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${url.replace(API, '')} failed: HTTP ${r.status}\n${text.slice(0, 800)}`);
  return text ? JSON.parse(text) : {};
}

// every file, gzipped, keyed by path; Firebase identifies content by the SHA-256 of the gzip
const files = {}, blobs = {};
const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else {
  const gz = zlib.gzipSync(fs.readFileSync(p), { level: 9 });
  const hash = crypto.createHash('sha256').update(gz).digest('hex');
  files['/' + path.relative(dir, p).split(path.sep).join('/')] = hash; blobs[hash] = gz;
} } };
walk(dir);
console.log(`${Object.keys(files).length} files, ${(Object.values(blobs).reduce((n, b) => n + b.length, 0) / 1048576).toFixed(1)} MB gzipped`);
if (dryRun) { for (const [f, h] of Object.entries(files)) console.log(h.slice(0, 12), f); process.exit(0); }

const site = project;
const version = await call('POST', `${API}/sites/${site}/versions`, {
  config: {
    headers: [
      { glob: '**', headers: { 'Cache-Control': 'no-cache' } },
      { glob: '**/*.mjs', headers: { 'Content-Type': 'text/javascript; charset=utf-8' } },
    ],
  },
});
console.log('new version', version.name);
const pop = await call('POST', `${API}/${version.name}:populateFiles`, { files });
const need = pop.uploadRequiredHashes || [];
console.log(`uploading ${need.length} new or changed files`);
for (const h of need) {
  const r = await fetch(`${pop.uploadUrl}/${h}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: blobs[h] });
  if (!r.ok) throw new Error(`upload ${h} failed: HTTP ${r.status} ${(await r.text()).slice(0, 400)}`);
}
await call('PATCH', `${API}/${version.name}?update_mask=status`, { status: 'FINALIZED' });
const rel = await call('POST', `${API}/sites/${site}/releases?versionName=${encodeURIComponent(version.name)}`, { message: 'Beaver web version' });
console.log('released', rel.name);
console.log(`live at https://${site}.web.app  (also https://${site}.firebaseapp.com)`);
