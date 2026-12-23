// Build the Mac download: dist/Beaver-<version>-mac.dmg, one universal app for Intel and Apple Silicon Macs.
//
// On a Mac this is electron-builder's own DMG build (see "mac" and "dmg" in package.json).
// On Linux it builds the same thing with open-source tools, so no Mac is needed:
//   1. electron-builder packs the app twice (Intel x64 and Apple Silicon arm64)
//   2. @electron/universal merges them into one universal app (with llvm-lipo standing in for lipo)
//   3. rcodesign gives every binary an ad-hoc signature (Apple Silicon refuses to run unsigned code)
//   4. mkfs.hfsplus + hfsplus (libdmg-hfsplus) build the HFS+ volume: Beaver.app, a link to
//      Applications, the Finder layout (build/dmg/DS_Store) and the disk icon
//   5. dmg (libdmg-hfsplus) compresses it into a standard UDIF disk image
// Tools are found on PATH or through RCODESIGN, HFSPLUS, DMG and MKFS_HFSPLUS.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const v = pkg.version, dist = path.join(root, 'dist');
const out = path.join(dist, `Beaver-${v}-mac.dmg`);
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const run = (cmd, args, opts = {}) => { console.log('>', path.basename(cmd), args.join(' ')); return execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts }); };
const which = (name, env) => {
  if (process.env[env]) return process.env[env];
  for (const d of (process.env.PATH || '').split(path.delimiter)) { const p = path.join(d, name); if (fs.existsSync(p)) return p; }
  for (const d of ['/usr/sbin', '/sbin']) { const p = path.join(d, name); if (fs.existsSync(p)) return p; }
  throw new Error(`${name} not found: install it or set ${env}`);
};

if (process.platform === 'darwin') {
  run(npx, ['electron-builder', '--mac', 'dmg', '--universal']);
  process.exit(0);
}

const rcodesign = which('rcodesign', 'RCODESIGN'), hfsplus = which('hfsplus', 'HFSPLUS'), dmgTool = which('dmg', 'DMG');
const mkfs = which('mkfs.hfsplus', 'MKFS_HFSPLUS');

// 1. the two architectures
for (const arch of ['x64', 'arm64']) run(npx, ['electron-builder', '--mac', 'dir', `--${arch}`]);

// 2. universal app, staged with everything else the disk shows
const stage = path.join(dist, 'mac-dmg');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'lipo-'));
try { which('lipo', 'LIPO'); } catch {
  const llvm = ['llvm-lipo', ...Array.from({ length: 12 }, (_, i) => `llvm-lipo-${22 - i}`)].map(n => { try { return which(n, 'LLVM_LIPO'); } catch { return null; } }).find(Boolean);
  if (!llvm) throw new Error('lipo not found: install llvm (llvm-lipo)');
  fs.symlinkSync(llvm, path.join(shim, 'lipo'));
}
const app = path.join(stage, 'Beaver.app');
run(process.execPath, [path.join(root, 'tools/mac-universal.cjs'), path.join(dist, 'mac/Beaver.app'), path.join(dist, 'mac-arm64/Beaver.app'), app],
  { env: { ...process.env, PATH: shim + path.delimiter + process.env.PATH } });

// 3. ad-hoc signature, nested helpers and frameworks included (no hardened runtime: none is needed without notarization)
run(rcodesign, ['sign', app], { stdio: ['ignore', 'ignore', 'inherit'] });

// 4. HFS+ volume
fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
fs.copyFileSync(path.join(root, 'build/dmg/DS_Store'), path.join(stage, '.DS_Store'));
fs.copyFileSync(path.join(app, 'Contents/Resources/icon.icns'), path.join(stage, '.VolumeIcon.icns'));
const bytes = Number(execFileSync('du', ['-sb', stage]).toString().split(/\s/)[0]);
const hfs = path.join(dist, 'mac-dmg.hfs');
fs.rmSync(hfs, { force: true });
fs.closeSync(fs.openSync(hfs, 'w'));
fs.truncateSync(hfs, Math.ceil((bytes * 1.08 + 48 * 2 ** 20) / 2 ** 20) * 2 ** 20);
run(mkfs, ['-v', 'Beaver', hfs], { stdio: ['ignore', 'ignore', 'inherit'] });
run(hfsplus, ['-s', 'clone_link', hfs, 'addall', stage]);
run(hfsplus, [hfs, 'attr', '/', 'C']);               // the disk shows .VolumeIcon.icns
run(hfsplus, [hfs, 'attr', '/.VolumeIcon.icns', 'V']);
run(hfsplus, [hfs, 'attr', '/.DS_Store', 'V']);

// 5. compressed disk image (LZMA: macOS 10.15 and newer; Beaver needs macOS 12 anyway)
fs.rmSync(out, { force: true });
run(dmgTool, ['-c', 'lzma', 'build', hfs, out], { stdio: ['ignore', 'ignore', 'inherit'] });
fs.rmSync(hfs, { force: true });
fs.rmSync(shim, { recursive: true, force: true });
console.log(`${path.basename(out)}  ${(fs.statSync(out).size / 2 ** 20).toFixed(1)} MB`);
