// Put Beaver's icon and version information into the Windows executable without Wine
// (resedit is a pure-JavaScript PE resource editor). Usage: node tools/win-patch-exe.mjs <exe> <ico> <version>
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ResEdit = require('resedit');

const [exePath, icoPath, version = '0.0.0'] = process.argv.slice(2);
const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);

// icon: replace the executable's main icon group
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const gid = groups.length ? groups[0].id : 1, glang = groups.length ? groups[0].lang : 1033;
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, gid, glang, ico.icons.map(i => i.data));

// version information shown in Explorer and Task Manager
const [a = 0, b = 0, c = 0] = version.split('.').map(n => parseInt(n, 10) || 0);
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
const langs = vi.getAllLanguagesForStringValues();
if (!langs.length) langs.push({ lang: 1033, codepage: 1200 });
for (const l of langs) {
  vi.setFileVersion(a, b, c, 0, l.lang); vi.setProductVersion(a, b, c, 0, l.lang);
  vi.setStringValues(l, {
    FileDescription: 'Beaver', ProductName: 'Beaver', CompanyName: 'Beaver', InternalName: 'Beaver',
    OriginalFilename: 'Beaver.exe', FileVersion: version, ProductVersion: version, LegalCopyright: 'Beaver contributors',
  });
}
vi.outputToResourceEntries(res.entries);
res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log(`patched ${exePath}: icon group ${gid}, version ${version}`);
