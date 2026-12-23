// Merge the Intel and Apple Silicon builds into one universal Beaver.app.
// @electron/universal only refuses to run off a Mac because lipo is usually missing there; with
// llvm-lipo on PATH as "lipo" it does the same job, so report the platform as darwin for this call.
// Usage: node tools/mac-universal.cjs <x64 .app> <arm64 .app> <output .app>
const path = require('path');
const [x64AppPath, arm64AppPath, outAppPath] = process.argv.slice(2).map(p => path.resolve(p));
if (process.platform !== 'darwin') Object.defineProperty(process, 'platform', { value: 'darwin' });
const { makeUniversalApp } = require('@electron/universal');
makeUniversalApp({ x64AppPath, arm64AppPath, outAppPath, force: true })
  .then(() => console.log('universal app:', outAppPath))
  .catch(e => { console.error('merge failed:', e.message); process.exit(1); });
