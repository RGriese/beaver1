// Text → path conversion. Supports built-in Hershey single-stroke fonts (ideal for fast laser
// engraving) and TrueType/OpenType system fonts via opentype.js.
import { HERSHEY } from '../../vendor/hershey.js';
import { parse as parseFont } from '../../vendor/opentype.mjs';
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

// Register a TrueType face. loader: async () => ArrayBuffer
export function registerFace(family, style, loader) {
  if (!family) return;
  let fam = registry.get(family);
  if (!fam) { fam = { type: 'ttf', styles: {} }; registry.set(family, fam); }
  if (fam.type !== 'ttf') return;
  const key = normStyle(style);
  if (!fam.styles[key]) fam.styles[key] = { loader, font: null, loading: null };
}
export function registerFacesDone() { notify(); }

// Register a font from raw bytes (e.g. user picked a .ttf file). Returns family name.
export function registerFontBuffer(buf) {
  const font = parseFont(buf);
  // names sit at the top in older opentype.js, under windows / macintosh / unicode in newer ones
  const name = key => {
    for (const t of [font.names, font.names.windows, font.names.macintosh, font.names.unicode]) {
      const v = t?.[key]; if (v) return v.en || Object.values(v)[0];
    }
    return '';
  };
  const family = name('fontFamily') || 'Custom font';
  const style = name('fontSubfamily') || 'Regular';
  registerFace(family, style, async () => buf);
  const st = registry.get(family).styles[normStyle(style)];
  st.font = font;
  notify();
  return family;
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
    try { face.font = parseFont(await face.loader()); }
    catch (e) { console.warn('Font load failed', e); face.failed = true; }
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

// opentype path commands → our path format
function otToPath(cmds) {
  const out = []; let cur = null, x = 0, y = 0;
  for (const c of cmds) {
    if (c.type === 'M') { cur = { closed: false, cmds: [{ t: 'M', x: c.x, y: c.y }] }; out.push(cur); x = c.x; y = c.y; }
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
  if (!face.font) { ensureLoaded(face); return { path: placeholder(lines, size, lineStep, p.align), ready: false }; }
  const font = face.font;
  const upem = font.unitsPerEm || 1000;
  let capH = font.tables.os2 && font.tables.os2.sCapHeight;
  if (!capH) { try { const bb = font.charToGlyph('H').getBoundingBox(); capH = bb.y2; } catch { /* ignore */ } }
  if (!capH || capH <= 0) capH = upem * 0.7;
  const fontSize = size * upem / capH;
  const sc = fontSize / upem;
  const synthItalic = p.italic && !/italic/.test(pick.key) ? 0.21 : 0;
  lines.forEach((line, li) => {
    const baseY = size + li * lineStep;
    const glyphs = toGlyphs(font, line);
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
      const gp = otToPath(g.getPath(off + pos[i], baseY, fontSize).commands);
      out.push(...(synthItalic ? mapPath(gp, (x, y) => [x - (y - baseY) * synthItalic, y]) : gp));
    });
  });
  return { path: out, ready };
}

// opentype.js shaping throws on some GSUB lookup types (e.g. DejaVu, some Windows fonts):
// fall back to a plain character-to-glyph mapping for those fonts.
function toGlyphs(font, line) {
  if (!font._bfNoShaping) {
    try { return font.stringToGlyphs(line); } catch { font._bfNoShaping = true; }
  }
  return Array.from(line, ch => font.charToGlyph(ch));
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
