import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
{ const mod = { exports: {} }; new Function('module', 'exports', readFileSync(new URL('../src/vendor/clipper.js', import.meta.url), 'utf8'))(mod, mod.exports); globalThis.ClipperLib = mod.exports; }
const { Font, Glyph, Path, parse } = await import('../src/vendor/opentype.mjs');
const T = await import('../src/js/core/text.js');
const { parseType1 } = await import('../src/js/core/type1.js');
const S = await import('../src/js/core/shapes.js');

// ---------- helpers: fonts made on the spot
const rect = (p, x0, y0, x1, y1, ccw = true) => {
  const pts = ccw ? [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] : [[x0, y0], [x0, y1], [x1, y1], [x1, y0]];
  p.moveTo(...pts[0]); pts.slice(1).forEach(q => p.lineTo(...q)); p.close();
};
function makeFont(family, glyphDefs) {
  const glyphs = [new Glyph({ name: '.notdef', unicode: 0, advanceWidth: 600, path: new Path() }),
    ...glyphDefs.map(g => { const p = new Path(); g.draw(p); return new Glyph({ name: g.name, unicode: g.unicode, advanceWidth: g.adv || 700, path: p }); })];
  const f = new Font({ familyName: family, styleName: 'Regular', unitsPerEm: 1000, ascender: 800, descender: -200, glyphs });
  return f.toArrayBuffer();
}
const area = pts => { let a = 0; for (let i = 0; i < pts.length; i++) { const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length]; a += x1 * y2 - x2 * y1; } return a / 2; };
const netArea = polys => Math.abs(polys.filter(p => p.closed).reduce((s, p) => s + area(p.pts), 0));
async function ready(P) { let r; for (let i = 0; i < 100 && !(r = T.textPath(P)).ready; i++) await new Promise(res => setTimeout(res, 10)); return r; }

test('fonts: letter outlines are closed even when the font leaves the closing out', () => {
  const sp = T.otToPath([{ type: 'M', x: 0, y: 0 }, { type: 'L', x: 10, y: 0 }, { type: 'L', x: 10, y: 10 }, { type: 'M', x: 20, y: 0 }, { type: 'L', x: 30, y: 0 }, { type: 'L', x: 25, y: 9 }], 3);
  assert.equal(sp.length, 2);
  assert.ok(sp.every(s => s.closed && s.g === 3));
});

test('fonts: overlapping and reversed outlines fill as the font draws them (welded or not)', async () => {
  // "O": a ring (outer + reversed inner = a hole); "X": two overlapping bars drawn the same way round
  const buf = makeFont('Fill Test', [
    { name: 'O', unicode: 79, draw: p => { rect(p, 0, 0, 600, 600); rect(p, 200, 200, 400, 400, false); } },
    { name: 'X', unicode: 88, draw: p => { rect(p, 0, 250, 600, 350); rect(p, 250, 0, 350, 600); } },
  ]);
  const fam = T.registerFontBuffer(buf);
  assert.equal(fam, 'Fill Test');
  await ready({ text: 'OX', font: fam, size: 60 });
  const k = 60 / 600; // capital height 60 mm from the 600-unit letters
  for (const weld of [true, false]) {
    const s = S.makeShape('text', { text: 'OX', font: fam, size: 60, weld });
    const polys = S.worldPolys(s, null, 0.01);
    const expect = (600 * 600 - 200 * 200 + 600 * 100 * 2 - 100 * 100) * k * k;   // ring + cross (the middle counted once)
    assert.ok(Math.abs(netArea(polys) - expect) / expect < 0.01, `weld ${weld}: area ${netArea(polys).toFixed(1)} vs ${expect.toFixed(1)}`);
  }
});

test('fonts: missing letters are reported, capitals stand in for small letters, symbol fonts are read', async () => {
  const buf = makeFont('Caps Only', [
    { name: 'A', unicode: 65, draw: p => rect(p, 0, 0, 500, 600) },
    { name: 'B', unicode: 66, draw: p => rect(p, 0, 0, 500, 600) },
    { name: 'Csym', unicode: 0xf043, draw: p => rect(p, 0, 0, 500, 600) },          // a symbol font keeps "C" at U+F043
    { name: 'space', unicode: 32, adv: 300, draw: () => {} },
  ]);
  const fam = T.registerFontBuffer(buf);
  const r = await ready({ text: 'ab C D', font: fam, size: 10 });
  assert.deepEqual(r.swapped.sort(), ['a', 'b']);
  assert.deepEqual(r.missing, ['D']);
  assert.equal(new Set(r.path.map(sp => sp.g)).size, 3, 'a, b and C drawn; D left out (no "missing letter" box)');
});

test('fonts: old Mac character tables (format 6) are read', () => {
  const f = new Uint8Array(makeFont('Mac Table', [
    { name: 'A', unicode: 65, draw: p => rect(p, 0, 0, 500, 600) },
    { name: 'B', unicode: 66, draw: p => rect(p, 0, 0, 500, 600) },
  ]));
  // replace the cmap with a single Macintosh (1,0) format 6 table: codes 65..66 -> glyphs 1..2
  const cm = new Uint8Array(4 + 8 + 10 + 4), dv = new DataView(cm.buffer);
  dv.setUint16(0, 0); dv.setUint16(2, 1); dv.setUint16(4, 1); dv.setUint16(6, 0); dv.setUint32(8, 12);
  dv.setUint16(12, 6); dv.setUint16(14, 14); dv.setUint16(16, 0); dv.setUint16(18, 65); dv.setUint16(20, 2); dv.setUint16(22, 1); dv.setUint16(24, 2);
  const out = new Uint8Array(f.length + cm.length); out.set(f); out.set(cm, f.length);
  const od = new DataView(out.buffer), n = od.getUint16(4);
  for (let i = 0; i < n; i++) if (String.fromCharCode(...out.subarray(12 + i * 16, 16 + i * 16)) === 'cmap') { od.setUint32(12 + i * 16 + 8, f.length); od.setUint32(12 + i * 16 + 12, cm.length); }
  const font = parse(out.buffer);
  assert.equal(font.charToGlyph('A').index, 1);
  assert.equal(font.charToGlyph('B').index, 2);
});

test('fonts: font collections (.ttc) list every face and read the one asked for', async () => {
  const a = new Uint8Array(makeFont('Alpha Face', [{ name: 'A', unicode: 65, draw: p => rect(p, 0, 0, 500, 600) }]));
  const b = new Uint8Array(makeFont('Beta Face', [{ name: 'A', unicode: 65, draw: p => rect(p, 0, 0, 300, 600) }]));
  // a collection: header, then each font with its table offsets moved to where its bytes now sit
  const head = 12 + 4 * 2, ttc = new Uint8Array(head + a.length + b.length), dv = new DataView(ttc.buffer);
  ttc.set([0x74, 0x74, 0x63, 0x66]); dv.setUint32(4, 0x00010000); dv.setUint32(8, 2);
  [a, b].reduce((at, f, i) => {
    dv.setUint32(12 + 4 * i, at); ttc.set(f, at);
    const n = new DataView(f.buffer).getUint16(4);
    for (let t = 0; t < n; t++) dv.setUint32(at + 12 + t * 16 + 8, dv.getUint32(at + 12 + t * 16 + 8) + at);
    return at + f.length;
  }, head);
  assert.deepEqual(T.collectionFaces(ttc).map(f => f.family), ['Alpha Face', 'Beta Face']);
  const beta = T.parseAnyFont(ttc, { index: 1 });
  assert.equal(beta.charToGlyph('A').advanceWidth, 700);
  assert.equal(Math.round(beta.charToGlyph('A').getBoundingBox().x2), 300);
  assert.equal(T.parseAnyFont(ttc, { postScriptName: T.collectionFaces(ttc)[1].postScriptName }).charToGlyph('A').getBoundingBox().x2, 300);
  T.registerFontBuffer(ttc.buffer);
  assert.ok(T.fontFamilies().ttf.includes('Alpha Face') && T.fontFamilies().ttf.includes('Beta Face'));
  const r = await ready({ text: 'A', font: 'Beta Face', size: 60 });
  const xs = r.path.flatMap(sp => sp.cmds.map(c => c.x));
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 30) < 0.01, 'the Beta face (300 units wide) was drawn');
});

// ---------- a PostScript Type 1 font made on the spot
function encNum(v) {
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) { v -= 108; return [(v >> 8) + 247, v & 255]; }
  if (v <= -108 && v >= -1131) { v = -v - 108; return [(v >> 8) + 251, v & 255]; }
  return [255, (v >> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
}
const cs = (...items) => items.flatMap(it => (Array.isArray(it) ? it.flatMap(encNum) : it));
const encrypt = (bytes, r) => bytes.map(p => { const c = p ^ (r >> 8); r = ((c + r) * 52845 + 22719) & 0xffff; return c; });
function makeType1() {
  const subr0 = cs([0, 600], 5, 11);                                                     // rlineto 0 600, return
  const glyphs = {
    '.notdef': cs([0, 500], 13, 14),
    A: cs([50, 700], 13, [0, 0], 21, [500, 0], 5, [0], 10, [-500, 0], 5, 9, 14),           // a square, one side from a subroutine
    acute: cs([100, 400], 13, [0, 700], 21, [200, 0], 5, [-100, 100], 5, 9, 14),           // a small triangle up top
    Aacute: cs([50, 700], 13, [100, 150, 0, 65, 194], 12, 6),                               // seac: A + acute (StandardEncoding 194)
  };
  const lit = s => [...s].map(c => c.charCodeAt(0));
  const prog = b => encrypt([0, 0, 0, 0, ...b], 4330);
  let priv = lit('dup /Private 8 dict dup begin\n/RD{string currentfile exch readstring pop}executeonly def\n/ND{noaccess def}executeonly def\n/NP{noaccess put}executeonly def\n/lenIV 4 def\n/Subrs 1 array\n');
  const s0 = prog(subr0); priv = [...priv, ...lit(`dup 0 ${s0.length} RD `), ...s0, ...lit(' NP\nND\n2 index /CharStrings 4 dict dup begin\n')];
  for (const [n, g] of Object.entries(glyphs)) { const e = prog(g); priv = [...priv, ...lit(`/${n} ${e.length} RD `), ...e, ...lit(' ND\n')]; }
  priv = [...priv, ...lit('end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n')];
  const enc = encrypt([1, 2, 3, 4, ...priv], 55665);
  const clear = '%!PS-AdobeFont-1.0: TestOne-Bold 001.000\n12 dict begin\n/FontInfo 8 dict dup begin\n/FamilyName (Test One) readonly def\n/FullName (Test One Bold) readonly def\n/Weight (Bold) readonly def\n/ItalicAngle 0 def\nend readonly def\n/FontName /TestOne-Bold def\n/Encoding StandardEncoding def\n/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n/FontBBox {0 0 700 800} readonly def\ncurrentdict end\ncurrentfile eexec\n';
  const tail = '0'.repeat(512) + '\ncleartomark\n';
  const seg = (t, b) => [0x80, t, b.length & 255, (b.length >> 8) & 255, (b.length >> 16) & 255, b.length >>> 24, ...b];
  const pfb = new Uint8Array([...seg(1, lit(clear)), ...seg(2, enc), ...seg(1, lit(tail)), 0x80, 3]);
  const hex = enc.map(b => b.toString(16).padStart(2, '0')).join('').replace(/.{64}/g, '$&\n');
  const pfa = new Uint8Array(lit(clear + hex + '\n' + tail));
  return { pfb, pfa };
}

test('fonts: PostScript Type 1 fonts (.pfb and .pfa) are read: names, letters, subroutines, accented letters', async () => {
  const { pfb, pfa } = makeType1();
  for (const bytes of [pfb, pfa]) {
    const f = parseType1(bytes);
    assert.equal(f.names.fontFamily.en, 'Test One');
    assert.equal(f.names.fontSubfamily.en, 'Bold');
    const A = f.charToGlyph('A');
    assert.equal(A.advanceWidth, 700);
    assert.deepEqual(A.getBoundingBox(), { x1: 50, y1: 0, x2: 550, y2: 600 });
    const cmds = A.getPath(0, 0, 1000).commands;
    assert.equal(cmds.filter(c => c.type === 'M').length, 1);
    assert.equal(cmds[cmds.length - 1].type, 'Z');
    const Aa = f.charToGlyph('Á').getPath(0, 0, 1000).commands;
    assert.equal(Aa.filter(c => c.type === 'M').length, 2, 'Á is the A plus the accent');
    // accent at adx + sbx - asb = 150 + 50 - 100 = 100 across, 0 up; its own outline starts at x 100, y 700 (y down in paths)
    const m2 = Aa.filter(c => c.type === 'M')[1];
    assert.deepEqual([m2.x, m2.y], [200, -700]);
    assert.equal(f.charToGlyph('Q').index, 0, 'no Q in this font');
  }
  const fam = T.registerFontBuffer(pfb.slice().buffer);
  assert.equal(fam, 'Test One');
  const r = await ready({ text: 'AQ', font: fam, size: 60 });
  assert.equal(r.path.length, 1);
  assert.ok(r.path[0].closed);
  assert.deepEqual(r.missing, ['Q']);
  assert.equal(T.fontFileFaces(pfb)[0].family, 'Test One');
});

test('fonts: unreadable font files say why', async () => {
  assert.throws(() => T.parseAnyFont(new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 0, 0, 0, 0, 0, 0, 0])), /WOFF2/);
  T.registerFace('Broken Font', 'Regular', async () => new Uint8Array(40).buffer);
  T.textPath({ text: 'A', font: 'Broken Font', size: 10 });
  await T.whenFontsIdle();
  const r = T.textPath({ text: 'A', font: 'Broken Font', size: 10 });
  assert.ok(r.ready && r.failed && r.path.length === 0, 'a font that cannot be read gives a reason, not a box');
});
