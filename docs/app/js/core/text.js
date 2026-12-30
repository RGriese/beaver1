// Text → path conversion. Supports built-in Hershey single-stroke fonts (ideal for fast laser
// engraving) and TrueType/OpenType system fonts via opentype.js.
import { HERSHEY } from '../../vendor/hershey.js';
import { parse as parseFont } from '../../vendor/opentype.mjs';
import { isType1, parseType1, type1Info } from './type1.js';
import { parsePathD } from './pathparse.js';

// family -> { type:'hershey' } | { type:'ttf', styles: { styleName: { loader, font, loading } } }
const registry = new Map();
for (const name of Object.keys(HERSHEY)) registry.set(name, { type: 'hershey' });
let version = 0;
const listeners = new Set();
export function onFontsChanged(cb) { listeners.add(cb); return () => listeners.delete(cb); }
const notify = () => { version++; listeners.forEach(cb => { try { cb(); } catch (e) { console.error(e); } }); };
export function fontsVersion() { return version; }

export const DEFAULT_FONT = 'Hershey Sans';

export function fontFamilies() {
  const hershey = [], ttf = [];
  for (const [k, v] of registry) (v.type === 'hershey' ? hershey : ttf).push(k);
  ttf.sort((a, b) => a.localeCompare(b));
  return { hershey, ttf };
}
export function isSingleLine(family) { return registry.get(family)?.type === 'hershey'; }

// Register an outline font face. loader: async () => ArrayBuffer. hint picks the face inside a font
// collection (.ttc / .otc): { index } or { postScriptName } (the browser's font list gives that).
export function registerFace(family, style, loader, hint = null) {
  if (!family) return;
  let fam = registry.get(family);
  if (!fam) { fam = { type: 'ttf', styles: {} }; registry.set(family, fam); }
  if (fam.type !== 'ttf') return;
  const key = normStyle(style);
  if (!fam.styles[key]) fam.styles[key] = { loader, hint, font: null, loading: null };
}
export function registerFacesDone() { notify(); }

const tagOf = (b, o = 0) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const bufOf = b => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** Family / style / PostScript names straight from an sfnt 'name' table (no full parse). */
function sfntNames(b, at = 0) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint16(at + 4);
  let off = -1;
  for (let i = 0; i < n; i++) if (tagOf(b, at + 12 + i * 16) === 'name') off = dv.getUint32(at + 12 + i * 16 + 8);
  if (off < 0) return {};
  const count = dv.getUint16(off + 2), strOff = off + dv.getUint16(off + 4), found = {};
  for (let i = 0; i < count; i++) {
    const r = off + 6 + i * 12;
    const pid = dv.getUint16(r), eid = dv.getUint16(r + 2), lid = dv.getUint16(r + 4), nid = dv.getUint16(r + 6), len = dv.getUint16(r + 8), o = dv.getUint16(r + 10);
    if (![1, 2, 6, 16, 17].includes(nid)) continue;
    let str = '', score;
    if (pid === 3 || pid === 0) { for (let k = 0; k + 1 < len; k += 2) str += String.fromCharCode(dv.getUint16(strOff + o + k)); score = pid === 3 && lid === 0x409 ? 3 : 2; }
    else if (pid === 1 && eid === 0) { for (let k = 0; k < len; k++) str += String.fromCharCode(b[strOff + o + k]); score = 1; }
    else continue;
    if (!found[nid] || found[nid].score < score) found[nid] = { str, score };
  }
  const v = k => found[k]?.str || '';
  return { family: v(16) || v(1), style: v(17) || v(2) || 'Regular', postScriptName: v(6) };
}

/** The faces in a font collection (.ttc / .otc): [{ index, family, style, postScriptName }]. */
export function collectionFaces(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (tagOf(b) !== 'ttcf') return [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), n = Math.min(dv.getUint32(8), 512), out = [];
  for (let i = 0; i < n; i++) { try { out.push({ index: i, ...sfntNames(b, dv.getUint32(12 + 4 * i)) }); } catch { /* damaged face */ } }
  return out;
}

/** One face of a font collection as a font file of its own. */
export function faceFromCollection(bytes, index) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (index >= dv.getUint32(8)) throw new Error('The font collection has no face ' + index + '.');
  const at = dv.getUint32(12 + 4 * index), n = dv.getUint16(at + 4);
  const recs = [];
  for (let i = 0; i < n; i++) { const r = at + 12 + i * 16; recs.push({ r, off: dv.getUint32(r + 8), len: dv.getUint32(r + 12) }); }
  const pad = x => (x + 3) & ~3;
  const out = new Uint8Array(12 + 16 * n + recs.reduce((s, t) => s + pad(t.len), 0)), ov = new DataView(out.buffer);
  out.set(b.subarray(at, at + 12), 0);
  let pos = 12 + 16 * n;
  recs.forEach((t, i) => {
    out.set(b.subarray(t.r, t.r + 16), 12 + i * 16);
    ov.setUint32(12 + i * 16 + 8, pos);
    out.set(b.subarray(t.off, t.off + t.len), pos);
    pos += pad(t.len);
  });
  return out.buffer;
}

/** Read any outline font file Beaver knows: TrueType / OpenType (.ttf .otf), WOFF, collections (.ttc .otc), Type 1 (.pfb .pfa). */
export function parseAnyFont(buf, hint = null) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.length < 12) throw new Error('The font file is empty or cut short.');
  if (isType1(b)) return parseType1(b);
  if (tagOf(b) === 'ttcf') {
    const faces = collectionFaces(b);
    let i = hint && hint.index >= 0 ? hint.index : -1;
    if (i < 0 && hint?.postScriptName) i = faces.findIndex(f => f.postScriptName === hint.postScriptName);
    if (i < 0 && hint?.family) i = faces.findIndex(f => f.family === hint.family && normStyle(f.style) === normStyle(hint.style));
    return parseFont(faceFromCollection(b, Math.max(0, i)));
  }
  if (tagOf(b) === 'wOF2') throw new Error('WOFF2 web fonts cannot be read. Use the .ttf or .otf file of this font.');
  if (!['\0\x01\0\0', 'OTTO', 'true', 'typ1', 'wOFF'].includes(tagOf(b))) throw new Error('This is not a font file Beaver can read (TrueType, OpenType or PostScript Type 1). Bitmap fonts (.fon) cannot be carved.');
  return parseFont(bufOf(b));
}

const nameOf = (font, key) => {
  // names sit at the top in older opentype.js, under windows / macintosh / unicode in newer ones
  for (const t of [font.names, font.names?.windows, font.names?.macintosh, font.names?.unicode]) {
    const v = t?.[key]; if (v) return v.en || Object.values(v)[0];
  }
  return '';
};

/** The faces a font file holds, without reading the letters: [{ family, style, hint }]. */
export function fontFileFaces(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (isType1(b)) {
    const head = new TextDecoder('latin1').decode(b.subarray(0, Math.min(b.length, 65536)));
    const i = type1Info(head); return [{ family: i.family, style: i.style, hint: null }];
  }
  if (tagOf(b) === 'ttcf') return collectionFaces(b).filter(f => f.family).map(f => ({ family: f.family, style: f.style, hint: { index: f.index } }));
  const font = parseAnyFont(b);
  return [{ family: nameOf(font, 'fontFamily') || 'Custom font', style: nameOf(font, 'fontSubfamily') || 'Regular', hint: null, font }];
}

// Register a font from raw bytes (a font file the user picked). Returns the family name (the first, for a collection).
export function registerFontBuffer(buf) {
  const faces = fontFileFaces(buf);
  if (!faces.length) throw new Error('No fonts found in this file.');
  for (const f of faces) {
    registerFace(f.family, f.style, async () => buf, f.hint);
    const st = registry.get(f.family)?.styles[normStyle(f.style)];
    if (st && f.font && !st.font) st.font = f.font;
  }
  notify();
  return faces[0].family;
}

/** Is this font still loading, or could it not be read? */
export function fontState(family, bold = false, italic = false) {
  const fam = registry.get(family);
  if (!fam || fam.type !== 'ttf') return { ok: !!fam };
  const pick = pickFace(fam, bold, italic);
  if (!pick) return { ok: false };
  const f = pick.face;
  return { ok: !!f.font, loading: !!f.loading, failed: f.failed || null };
}

function normStyle(s) {
  s = String(s || 'Regular').toLowerCase();
  const bold = /bold|black|heavy/.test(s), italic = /italic|oblique/.test(s);
  if (/semibold|demibold|medium|light|thin|narrow|condensed/.test(s) && !(bold && italic)) {
    // keep distinct variants out of the 4 main slots unless nothing else exists
    return s;
  }
  return bold && italic ? 'bold italic' : bold ? 'bold' : italic ? 'italic' : 'regular';
}

function pickFace(fam, bold, italic) {
  const want = bold && italic ? 'bold italic' : bold ? 'bold' : italic ? 'italic' : 'regular';
  const order = [want, bold ? 'bold' : null, italic ? 'italic' : null, 'regular', ...Object.keys(fam.styles)].filter(Boolean);
  for (const k of order) if (fam.styles[k]) return { face: fam.styles[k], exact: k === want, key: k };
  return null;
}

function ensureLoaded(face) {
  if (face.font || face.loading) return;
  face.loading = (async () => {
    try { face.font = parseAnyFont(await face.loader(), face.hint); face.failed = null; }
    catch (e) { console.warn('Font load failed', e); face.failed = e.message || String(e); }
    finally { face.loading = null; notify(); }
  })();
}

// ---------- Hershey
const hersheyCache = new Map();
function hersheyFont(name) {
  let f = hersheyCache.get(name);
  if (f) return f;
  const chars = HERSHEY[name] || HERSHEY[DEFAULT_FONT];
  const glyphs = chars.map(([d, o]) => ({ path: parsePathD(d), adv: 2 * o }));
  // metrics from 'H'
  const H = glyphs['H'.charCodeAt(0) - 33];
  let top = Infinity, bottom = -Infinity;
  for (const sp of H.path) for (const c of sp.cmds) { top = Math.min(top, c.y); bottom = Math.max(bottom, c.y); }
  f = { glyphs, capH: bottom - top, baseline: bottom, space: glyphs['n'.charCodeAt(0) - 33]?.adv || 16 };
  hersheyCache.set(name, f);
  return f;
}

function mapPath(path, fx) {
  return path.map(sp => ({
    closed: sp.closed,
    cmds: sp.cmds.map(c => {
      if (c.t === 'C') { const [x1, y1] = fx(c.x1, c.y1), [x2, y2] = fx(c.x2, c.y2), [x, y] = fx(c.x, c.y); return { t: 'C', x1, y1, x2, y2, x, y }; }
      const [x, y] = fx(c.x, c.y); return { t: c.t, x, y };
    }),
  }));
}

// opentype path commands → our path format. Letter outlines are always closed shapes: fonts often leave the
// closing out (the font format closes every outline itself), so each outline is marked closed here.
// g: which letter the outline belongs to (letters are filled one at a time, as fonts are drawn).
export function otToPath(cmds, g = 0) {
  const out = []; let cur = null, x = 0, y = 0;
  for (const c of cmds) {
    if (c.type === 'M') { cur = { closed: true, g, cmds: [{ t: 'M', x: c.x, y: c.y }] }; out.push(cur); x = c.x; y = c.y; }
    else if (c.type === 'L') { cur?.cmds.push({ t: 'L', x: c.x, y: c.y }); x = c.x; y = c.y; }
    else if (c.type === 'C') { cur?.cmds.push({ t: 'C', x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2, x: c.x, y: c.y }); x = c.x; y = c.y; }
    else if (c.type === 'Q') {
      cur?.cmds.push({ t: 'C', x1: x + 2 / 3 * (c.x1 - x), y1: y + 2 / 3 * (c.y1 - y), x2: c.x + 2 / 3 * (c.x1 - c.x), y2: c.y + 2 / 3 * (c.y1 - c.y), x: c.x, y: c.y });
      x = c.x; y = c.y;
    } else if (c.type === 'Z') { if (cur) cur.closed = true; }
  }
  return out.filter(sp => sp.cmds.length > 1);
}

/**
 * Build the outline path for a text shape.
 * params: { text, font, size (cap height, mm), bold, italic, align: 'left'|'center'|'right', spacing (mm), lineHeight (× size) }
 * Local coordinates: x=0 is the alignment anchor, y=0 is the cap-top of the first line, Y down.
 * Returns { path, ready } – ready=false while a TrueType font is still loading.
 */
export function textPath(p) {
  const text = String(p.text ?? '');
  const size = Math.max(0.1, +p.size || 10);
  const spacing = +p.spacing || 0;
  const lineStep = size * (+p.lineHeight || 1.6);
  const lines = text.split(/\r?\n/);
  const fam = registry.get(p.font) || registry.get(DEFAULT_FONT);
  const skew = p.italic ? 0.21 : 0;
  const out = [];
  let ready = true;

  if (fam.type === 'hershey') {
    const hf = hersheyFont(registry.has(p.font) ? p.font : DEFAULT_FONT);
    const sc = size / hf.capH;
    lines.forEach((line, li) => {
      const baseY = size + li * lineStep;
      const items = []; let pen = 0;
      for (const ch of line) {
        const code = ch.charCodeAt(0);
        if (ch === ' ' || code < 33 || code > 126) { pen += hf.space * sc + spacing; continue; }
        const g = hf.glyphs[code - 33];
        if (!g) { pen += hf.space * sc + spacing; continue; }
        items.push({ g, x: pen });
        pen += g.adv * sc + spacing;
      }
      const width = Math.max(0, pen - spacing);
      const off = p.align === 'center' ? -width / 2 : p.align === 'right' ? -width : 0;
      for (const it of items) {
        out.push(...mapPath(it.g.path, (gx, gy) => {
          const ly = (gy - hf.baseline) * sc;
          return [off + it.x + gx * sc - ly * skew, baseY + ly];
        }));
      }
    });
    return { path: out, ready };
  }

  const pick = pickFace(fam, !!p.bold, !!p.italic);
  if (!pick) return { path: [], ready: true };
  const face = pick.face;
  if (!face.font) {
    if (face.failed) return { path: [], ready: true, failed: face.failed, missing: [] };
    ensureLoaded(face); return { path: placeholder(lines, size, lineStep, p.align), ready: false };
  }
  const font = face.font;
  const upem = font.unitsPerEm || 1000;
  let capH = font.tables.os2 && font.tables.os2.sCapHeight;
  if (!capH) { try { const bb = font.charToGlyph('H').getBoundingBox(); capH = bb.y2; } catch { /* ignore */ } }
  if (!capH || capH <= 0) capH = upem * 0.7;
  const fontSize = size * upem / capH;
  const sc = fontSize / upem;
  const synthItalic = p.italic && !/italic/.test(pick.key) ? 0.21 : 0;
  const missing = new Set(), swapped = new Set();
  let gi = 0;
  lines.forEach((line, li) => {
    const baseY = size + li * lineStep;
    const glyphs = toGlyphs(font, line, missing, swapped);
    const pos = []; let pen = 0;
    glyphs.forEach((g, i) => {
      pos.push(pen);
      let adv = (g.advanceWidth || 0) * sc + spacing;
      if (i < glyphs.length - 1) { try { adv += font.getKerningValue(g, glyphs[i + 1]) * sc; } catch { /* no kerning */ } }
      pen += adv;
    });
    const width = Math.max(0, pen - spacing);
    const off = p.align === 'center' ? -width / 2 : p.align === 'right' ? -width : 0;
    glyphs.forEach((g, i) => {
      const gp = otToPath(g.getPath(off + pos[i], baseY, fontSize).commands, gi++);
      out.push(...(synthItalic ? mapPath(gp, (x, y) => [x - (y - baseY) * synthItalic, y]).map((sp, k) => ({ ...sp, g: gp[k].g })) : gp));
    });
  });
  return { path: out, ready, missing: [...missing], swapped: [...swapped] };
}

// opentype.js shaping throws on some GSUB lookup types (e.g. DejaVu, some Windows fonts):
// fall back to a plain character-to-glyph mapping for those fonts.
// Letters the font lacks are looked up the way Windows would: symbol fonts keep their letters at U+F0xx, and
// all-capitals display fonts often have no small letters (then the capital is used, and the other way round).
// missing / swapped collect the characters that could not be found / were changed.
function toGlyphs(font, line, missing = new Set(), swapped = new Set()) {
  const glyphAt = i => (font.type1 ? font.glyphByIndex(i) : font.glyphs.get(i));
  const lookup = code => (font.type1 ? font.codeToIndex(code) : (font.tables.cmap?.glyphIndexMap?.[code] || 0));
  let plain = true;
  const chars = Array.from(line), picks = chars.map(ch => {
    const code = ch.codePointAt(0);
    if (code < 32 || ch === ' ' || code === 0xa0) return null;          // spaces keep the font's own space
    let i = font.charToGlyphIndex(ch);
    if (i) return null;
    plain = false;
    if (code < 0x100) i = lookup(0xf000 + code);
    if (!i && code === 39) i = lookup(0x2019);
    if (!i && code === 96) i = lookup(0x2018);
    if (!i && code === 34) i = lookup(0x201d);
    if (!i && code === 45) i = lookup(0x2010) || lookup(0x2212);
    if (!i) {
      const other = ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase();
      if (other !== ch && other.length === 1) { i = font.charToGlyphIndex(other) || (other.codePointAt(0) < 0x100 ? lookup(0xf000 + other.codePointAt(0)) : 0); if (i) swapped.add(ch); }
    }
    if (!i) missing.add(ch);
    return i || 0;
  });
  if (plain && !font._bfNoShaping) {
    try { return font.stringToGlyphs(line); } catch { font._bfNoShaping = true; }
  }
  // a letter the font does not have leaves a gap, not the font's "missing letter" box
  const gap = () => { const sp = font.charToGlyph(' '); return { index: 0, advanceWidth: (sp && sp.index ? sp.advanceWidth : 0) || (font.unitsPerEm || 1000) * 0.5, getPath: () => ({ commands: [] }) }; };
  return chars.map((ch, k) => (picks[k] ? glyphAt(picks[k]) : picks[k] === 0 ? gap() : font.charToGlyph(ch)));
}

function placeholder(lines, size, lineStep, align) {
  const out = [];
  lines.forEach((line, li) => {
    const w = line.length * size * 0.6, y0 = li * lineStep;
    const x0 = align === 'center' ? -w / 2 : align === 'right' ? -w : 0;
    out.push({ closed: true, cmds: [{ t: 'M', x: x0, y: y0 }, { t: 'L', x: x0 + w, y: y0 }, { t: 'L', x: x0 + w, y: y0 + size }, { t: 'L', x: x0, y: y0 + size }] });
  });
  return out;
}

export async function whenFontsIdle() {
  const pending = [];
  for (const v of registry.values()) if (v.type === 'ttf') for (const f of Object.values(v.styles)) if (f.loading) pending.push(f.loading);
  await Promise.all(pending);
}
