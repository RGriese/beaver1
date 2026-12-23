// Build the Windows downloads on any OS, without Wine:
//   dist/Beaver-Setup-<version>.exe     installer with uninstaller (Settings > Apps, Start menu, Help menu)
//   dist/Beaver-<version>-portable.exe  single file, runs without installing
// Steps: electron-builder packs the app -> resedit stamps icon + version into Beaver.exe ->
// makensis (native) builds the installer -> electron-builder wraps the same app as a portable exe.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const v = pkg.version, dist = path.join(root, 'dist'), unpacked = path.join(dist, 'win-unpacked');
const run = (cmd, args) => { console.log('>', cmd, args.join(' ')); execFileSync(cmd, args, { cwd: root, stdio: 'inherit' }); };
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

run(npx, ['electron-builder', '--win', 'dir', '--x64', '-c.win.signAndEditExecutable=false']);
run(process.execPath, [path.join(root, 'tools/win-patch-exe.mjs'), path.join(unpacked, 'Beaver.exe'), path.join(root, 'build/icon.ico'), v]);
run('makensis', ['-V2', `-DVERSION=${v}`, `-DSRCDIR=${unpacked}`, `-DOUTFILE=${path.join(dist, `Beaver-Setup-${v}.exe`)}`, path.join(root, 'build/installer.nsi')]);
run(npx, ['electron-builder', '--prepackaged', unpacked, '--win', 'portable', '--x64', '-c.win.signAndEditExecutable=false']);
for (const f of fs.readdirSync(dist).filter(f => f.endsWith('.exe'))) console.log(`${f}  ${(fs.statSync(path.join(dist, f)).size / 1048576).toFixed(1)} MB`);
