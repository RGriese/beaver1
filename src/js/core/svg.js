// SVG import (→ Beaver shapes in mm) and export.
import * as G from './geom.js';
import { parsePathD, pathToD } from './pathparse.js';
import { makeShape, leaves, localPath } from './shapes.js';
import { PALETTE, nearestPaletteIndex } from './settings.js';

const UNIT_MM = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, '': 25.4 / 96, q: 0.25 };

function parseLength(v, ref = 0) {
  if (v == null || v === '') return null;
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([a-z%]*)\s*$/i.exec(v);
  if (!m) return null;
  const n = parseFloat(m[1]), u = m[2].toLowerCase();
  if (u === '%') return ref * n / 100;
  return n * (UNIT_MM[u] ?? UNIT_MM.px);
}
const num = (v, d = 0) => { const n = parseFloat(v); return isFinite(n) ? n : d; };

export function parseTransform(str) {
  let m = G.I();
  if (!str) return m;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let t;
  while ((t = re.exec(str))) {
    const a = t[2].trim().split(/[\s,]+/).map(parseFloat);
    let n;
    switch (t[1]) {
      case 'matrix': n = a.slice(0, 6); break;
      case 'translate': n = G.translate(a[0] || 0, a[1] || 0); break;
      case 'scale': n = G.scale(a[0], a.length > 1 ? a[1] : a[0]); break;
      case 'rotate': n = G.rotate(a[0] || 0, a[1] || 0, a[2] || 0); break;
      case 'skewX': n = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0]; break;
      case 'skewY': n = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0]; break;
    }
    m = G.mul(m, n);
  }
  return m;
}

// --- colour handling (attributes, inline style, simple class rules from <style>)
const NAMED = { black: '#000', white: '#fff', red: '#f00', green: '#008000', lime: '#0f0', blue: '#00f', yellow: '#ff0', cyan: '#0ff', aqua: '#0ff', magenta: '#f0f', fuchsia: '#f0f', gray: '#808080', grey: '#808080', orange: '#ffa500', purple: '#800080', navy: '#000080', maroon: '#800000', olive: '#808000', teal: '#008080', silver: '#c0c0c0', brown: '#a52a2a' };
function parseColor(c) {
  if (!c) return null;
  c = c.trim().toLowerCase();
  if (c === 'none' || c === 'transparent') return 'none';
  if (NAMED[c]) c = NAMED[c];
  let m;
  if ((m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c))) {
    let h = m[1]; if (h.length === 3) h = h.split('').map(x => x + x).join('');
    const n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  if ((m = /^rgba?\(([^)]*)\)/.exec(c))) {
    const p = m[1].split(/[\s,/]+/).map(v => v.endsWith('%') ? parseFloat(v) * 2.55 : parseFloat(v));
    return [p[0] | 0, p[1] | 0, p[2] | 0];
  }
  if (c.startsWith('url(')) return [0, 0, 0];
  return null;
}
function parseStyleRules(doc) {
  const rules = {};
  for (const st of doc.querySelectorAll('style')) {
    const css = st.textContent.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /([^{}]+)\{([^}]*)\}/g; let r;
    while ((r = re.exec(css))) {
      const decl = parseDecl(r[2]);
      for (const sel of r[1].split(',')) {
        const s = sel.trim();
        if (/^\.[\w-]+$/.test(s)) rules[s.slice(1)] = { ...(rules[s.slice(1)] || {}), ...decl };
      }
    }
  }
  return rules;
}
function parseDecl(s) {
  const o = {};
  for (const part of String(s || '').split(';')) {
    const i = part.indexOf(':'); if (i < 0) continue;
    o[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return o;
}

/**
 * Import SVG text. Returns { shapes:[...], skipped: {text:n,...}, warnings:[] }.
 * Shapes are path shapes with identity matrices, coordinates in mm.
 */
export function importSVG(text, { doc: bfDoc, DOMParserImpl } = {}) {
  const DP = DOMParserImpl || globalThis.DOMParser;
  const xml = new DP().parseFromString(text, 'image/svg+xml');
  const root = xml.documentElement;
  if (!root || root.nodeName.toLowerCase() !== 'svg') throw new Error('Not an SVG file');
  const rules = parseStyleRules(xml);
  const skipped = {};
  const out = [];

  // root size → mm
  const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(parseFloat);
  const hasVB = vb.length === 4 && vb.every(isFinite) && vb[2] > 0 && vb[3] > 0;
  let wmm = parseLength(root.getAttribute('width'), hasVB ? vb[2] * UNIT_MM.px : 0);
  let hmm = parseLength(root.getAttribute('height'), hasVB ? vb[3] * UNIT_MM.px : 0);
  let rootM;
  if (hasVB) {
    if (wmm == null && hmm == null) { wmm = vb[2] * UNIT_MM.px; hmm = vb[3] * UNIT_MM.px; }
    else if (wmm == null) wmm = hmm * vb[2] / vb[3];
    else if (hmm == null) hmm = wmm * vb[3] / vb[2];
    const sx = wmm / vb[2], sy = hmm / vb[3];
    const s = Math.min(sx, sy); // preserveAspectRatio xMidYMid meet
    const par = (root.getAttribute('preserveAspectRatio') || '').trim();
    if (par === 'none') rootM = [sx, 0, 0, sy, -vb[0] * sx, -vb[1] * sy];
    else rootM = [s, 0, 0, s, -vb[0] * s + (wmm - vb[2] * s) / 2, -vb[1] * s + (hmm - vb[3] * s) / 2];
  } else {
    rootM = G.scale(UNIT_MM.px);
  }

  const byId = id => { try { return xml.getElementById(id) || xml.querySelector(`[id="${CSS.escape ? CSS.escape(id) : id}"]`); } catch { return null; } };

  function styleOf(el, inherited) {
    const st = { ...inherited };
    const cls = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    const merged = {};
    for (const k of ['stroke', 'fill', 'display', 'visibility', 'opacity']) { const v = el.getAttribute(k); if (v != null) merged[k] = v; }
    for (const c of cls) Object.assign(merged, rules[c] || {});
    Object.assign(merged, parseDecl(el.getAttribute('style')));
    for (const k of Object.keys(merged)) st[k] = merged[k];
    return st;
  }

  function colorLayer(st) {
    const stroke = parseColor(st.stroke), fill = parseColor(st.fill ?? 'black');
    const c = stroke && stroke !== 'none' ? stroke : fill && fill !== 'none' ? fill : [0, 0, 0];
    return nearestPaletteIndex(c);
  }

  function addPath(path, m, st) {
    if (!path.length) return;
    const s = makeShape('path', { path: G.pathTransform(path, m) });
    s.layer = colorLayer(st);
    out.push(s);
  }

  function walk(el, m, inherited, depth) {
    if (depth > 64) return;
    const tag = el.nodeName.replace(/^svg:/, '');
    if (['defs', 'clipPath', 'mask', 'symbol', 'title', 'desc', 'metadata', 'style', 'script', 'marker', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'sodipodi:namedview'].includes(tag)) return;
    const st = styleOf(el, inherited);
    if (st.display === 'none' || st.visibility === 'hidden') return;
    let mm = G.mul(m, parseTransform(el.getAttribute('transform')));
    const a = k => el.getAttribute(k);
    switch (tag) {
      case 'svg': {
        if (depth > 0) { // nested svg
          const x = num(a('x')), y = num(a('y'));
          mm = G.mul(mm, G.translate(x, y));
          const v = (a('viewBox') || '').split(/[\s,]+/).map(parseFloat);
          if (v.length === 4 && v.every(isFinite) && v[2] > 0) {
            const w = num(a('width'), v[2]), h = num(a('height'), v[3]);
            mm = G.mul(mm, [w / v[2], 0, 0, h / v[3], -v[0] * w / v[2], -v[1] * h / v[3]]);
          }
        }
        for (const c of el.children) walk(c, mm, st, depth + 1);
        break;
      }
      case 'g': case 'a': case 'switch':
        for (const c of el.children) walk(c, mm, st, depth + 1); break;
      case 'use': {
        const href = a('href') || a('xlink:href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (href && href.startsWith('#')) {
          const ref = byId(href.slice(1));
          if (ref && ref !== el) {
            const um = G.mul(mm, G.translate(num(a('x')), num(a('y'))));
            if (ref.nodeName === 'symbol') for (const c of ref.children) walk(c, um, st, depth + 1);
            else walk(ref, um, st, depth + 1);
          }
        }
        break;
      }
      case 'path': addPath(parsePathD(a('d')), mm, st); break;
      case 'rect': {
        const w = num(a('width')), h = num(a('height'));
        if (w <= 0 || h <= 0) break;
        let rx = a('rx'), ry = a('ry');
        rx = rx != null ? num(rx) : ry != null ? num(ry) : 0;
        const p = G.pathTransform(G.rectPath(w, h, rx), G.translate(num(a('x')), num(a('y'))));
        addPath(p, mm, st); break;
      }
      case 'circle': {
        const r = num(a('r')); if (r <= 0) break;
        addPath(G.pathTransform(G.ellipsePath(r, r), G.translate(num(a('cx')) - r, num(a('cy')) - r)), mm, st); break;
      }
      case 'ellipse': {
        const rx = num(a('rx')), ry = num(a('ry')); if (rx <= 0 || ry <= 0) break;
        addPath(G.pathTransform(G.ellipsePath(rx, ry), G.translate(num(a('cx')) - rx, num(a('cy')) - ry)), mm, st); break;
      }
      case 'line':
        addPath([{ closed: false, cmds: [{ t: 'M', x: num(a('x1')), y: num(a('y1')) }, { t: 'L', x: num(a('x2')), y: num(a('y2')) }] }], mm, st); break;
      case 'polyline': case 'polygon': {
        const v = (a('points') || '').trim().split(/[\s,]+/).map(parseFloat).filter(isFinite);
        const cmds = [];
        for (let i = 0; i + 1 < v.length; i += 2) cmds.push({ t: cmds.length ? 'L' : 'M', x: v[i], y: v[i + 1] });
        if (cmds.length > 1) addPath([{ closed: tag === 'polygon', cmds }], mm, st);
        break;
      }
      case 'image': {
        const href = a('href') || a('xlink:href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        const w = num(a('width')), h = num(a('height'));
        if (href && href.startsWith('data:image') && w > 0 && h > 0 && bfDoc) {
          const s = makeShape('image', { asset: bfDoc.addAsset(href), w, h, pxW: 0, pxH: 0 });
          s.m = G.mul(mm, G.translate(num(a('x')), num(a('y'))));
          s._needsPx = true;
          out.push(s);
        } else skipped.image = (skipped.image || 0) + 1;
        break;
      }
      case 'text': case 'flowRoot': skipped.text = (skipped.text || 0) + 1; break;
      default:
        if (el.children && el.children.length && !tag.includes(':')) for (const c of el.children) walk(c, mm, st, depth + 1);
    }
  }
  walk(root, rootM, { fill: 'black' }, 0);
  const warnings = [];
  if (skipped.text) warnings.push(`${skipped.text} text element(s) were skipped. Convert text to paths in your design program before exporting.`);
  if (skipped.image) warnings.push(`${skipped.image} linked image(s) were skipped (only embedded images are supported).`);
  return { shapes: out, skipped, warnings, size: { w: wmm, h: hmm } };
}

// ---------- Export
const f4 = v => +(+v).toFixed(4);
export function exportSVG(doc, { onlyShapes = null, width = 400, height = 400 } = {}) {
  const shapes = onlyShapes || doc.shapes;
  const parts = [];
  const emit = (s, m) => {
    if (s.type === 'group') { parts.push('<g>'); for (const c of s.children) emit(c, G.mul(m, c.m)); parts.push('</g>'); return; }
    const color = PALETTE[s.layer] || '#000';
    if (s.type === 'image') {
      const href = doc.assets[s.asset];
      if (href) parts.push(`<image transform="matrix(${m.map(f4).join(' ')})" width="${f4(s.w)}" height="${f4(s.h)}" preserveAspectRatio="none" href="${href}"/>`);
      return;
    }
    const d = pathToD(G.pathTransform(localPath(s), m));
    if (d) parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="0.1"/>`);
  };
  for (const s of shapes) emit(s, s.m);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}mm" height="${height}mm" viewBox="0 0 ${width} ${height}">\n<!-- Exported by Beaver -->\n${parts.join('\n')}\n</svg>\n`;
}

export { leaves };

/**
 * A drawing made like a picture: many filled pieces in many shades (a traced or shaded illustration), gradients or
 * pictures inside. Its outlines alone lose the detail, so it is read as a picture, with all its colours and shading.
 */
export function svgLooksLikePicture(text) {
  const shapes = (text.match(/<(path|polygon|polyline|rect|circle|ellipse)\b/gi) || []).length;
  const fills = new Set((text.match(/fill\s*[:=]\s*["']?\s*#[0-9a-f]{3,8}\b/gi) || []).map(m => m.replace(/^.*#/, '').toLowerCase()));
  if (/<image\b/i.test(text)) return true;
  if (/<(linear|radial)Gradient\b/i.test(text) && shapes > 20) return true;
  return fills.size >= 12 || (shapes >= 150 && fills.size >= 6);
}
