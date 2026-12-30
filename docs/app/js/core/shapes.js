// Shape model. Every shape has: id, type, layer (palette index), m (local→world matrix), rev (bumped on change).
// Types: path {path}, rect {w,h,r}, ellipse {rx,ry}, polygon {sides,r,star}, text {text,font,size,...},
//        image {asset,pxW,pxH,w,h,adjust}, group {children}
import * as G from './geom.js';
import { textPath, fontsVersion } from './text.js';
import { weld } from './clip.js';

export function makeShape(type, props = {}) {
  const base = { id: G.uid(), type, layer: 0, m: G.I(), rev: 1 };
  const defaults = {
    path: { path: [] },
    rect: { w: 10, h: 10, r: 0 },
    ellipse: { rx: 5, ry: 5 },
    polygon: { sides: 6, r: 10, star: 0 },
    text: { text: 'Text', font: 'Hershey Sans', size: 10, bold: false, italic: false, align: 'left', spacing: 0, lineHeight: 1.6, weld: false },
    image: { asset: null, pxW: 1, pxH: 1, w: 10, h: 10, adjust: { brightness: 0, contrast: 0, gamma: 1, invert: false, enhance: 0 } },
    group: { children: [] },
  }[type];
  return Object.assign(base, structuredClone(defaults), props);
}

export function touch(s) { s.rev = (s.rev || 0) + 1; return s; }

export function localPath(s) {
  switch (s.type) {
    case 'path': return s.path;
    case 'rect': return G.rectPath(s.w, s.h, s.r);
    case 'ellipse': return G.ellipsePath(s.rx, s.ry);
    case 'polygon': return G.polygonPath(s.sides, s.r, s.star);
    case 'text': return textPath(s).path;
    case 'image': return G.rectPath(s.w, s.h);
    default: return [];
  }
}

const cache = new WeakMap();
/** Flattened world-space polylines of a shape (groups recurse). tol in mm. */
export function worldPolys(s, parentM = null, tol = 0.05) {
  const m = parentM ? G.mul(parentM, s.m) : s.m;
  if (s.type === 'group') return s.children.flatMap(c => worldPolys(c, m, tol));
  const key = s.rev + '|' + m.join(',') + '|' + tol + (s.type === 'text' ? '|' + fontsVersion() : '');
  const c = cache.get(s);
  if (c && c.key === key) return c.polys;
  const path = localPath(s);
  let polys = s.type === 'text' ? fontFill(path, s.weld, sp => G.flattenPath(sp, m, tol)) : G.flattenPath(path, m, tol);
  cache.set(s, { key, polys });
  return polys;
}

/**
 * Letters are filled the way fonts are drawn (non-zero rule), one letter at a time, so outlines that overlap or
 * run the other way inside a letter fill as the font shows them. welded: all letters filled together (overlapping
 * letters join). Single-line letters (no letter tags) stay lines.
 */
function fontFill(path, welded, flatten) {
  if (!path.some(sp => sp.g !== undefined)) return flatten(path);
  try {
    if (welded) return weld(flatten(path));
    const groups = new Map();
    for (const sp of path) { const k = sp.g ?? -1; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(sp); }
    return [...groups.values()].flatMap(sps => weld(flatten(sps)));
  } catch { return flatten(path); /* clipper missing */ }
}

export function imageCorners(s, m) {
  return [[0, 0], [s.w, 0], [s.w, s.h], [0, s.h]].map(([x, y]) => G.apply(m, x, y));
}

export function shapeBox(s, parentM = null) {
  const m = parentM ? G.mul(parentM, s.m) : s.m;
  if (s.type === 'group') {
    let b = G.emptyBox();
    for (const c of s.children) { const cb = shapeBox(c, m); if (G.boxValid(cb)) b = G.boxUnion(b, cb); }
    return b;
  }
  if (s.type === 'image') { const b = G.emptyBox(); for (const p of imageCorners(s, m)) G.boxAdd(b, p[0], p[1]); return b; }
  return G.boxOfPolys(worldPolys(s, parentM, 0.05));
}

export function shapesBox(shapes) {
  let b = G.emptyBox();
  for (const s of shapes) { const sb = shapeBox(s); if (G.boxValid(sb)) b = G.boxUnion(b, sb); }
  return b;
}

/** Iterate leaf shapes with their world matrices. */
export function* leaves(s, parentM = null) {
  const m = parentM ? G.mul(parentM, s.m) : s.m;
  if (s.type === 'group') { for (const c of s.children) yield* leaves(c, m); }
  else yield { s, m, pm: parentM };
}

function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return x * x + y * y;
}

/** Hit test in world coords. insideCounts: also hit when the point is inside a closed outline. */
export function hitTest(s, x, y, tol, insideCounts = false, parentM = null) {
  const b = shapeBox(s, parentM);
  if (!G.boxValid(b) || x < b.minX - tol || x > b.maxX + tol || y < b.minY - tol || y > b.maxY + tol) return false;
  const m = parentM ? G.mul(parentM, s.m) : s.m;
  if (s.type === 'group') return s.children.some(c => hitTest(c, x, y, tol, insideCounts, m));
  if (s.type === 'image') {
    const [lx, ly] = G.apply(G.inv(m), x, y);
    return lx >= 0 && ly >= 0 && lx <= s.w && ly <= s.h;
  }
  if (s.type === 'text') return true; // bounding box is a friendly target for text
  const polys = worldPolys(s, parentM);
  const t2 = tol * tol;
  for (const p of polys) {
    const pts = p.pts, n = pts.length;
    for (let i = 1; i < n; i++) if (segDist2(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= t2) return true;
    if (p.closed && n > 2 && segDist2(x, y, pts[n - 1][0], pts[n - 1][1], pts[0][0], pts[0][1]) <= t2) return true;
  }
  if (insideCounts) {
    let inside = false;
    for (const p of polys) if (p.closed && G.pointInPoly(x, y, p.pts)) inside = !inside;
    return inside;
  }
  return false;
}

export function cloneShape(s, keepIds = false) {
  const c = structuredClone(s);
  const fix = n => { if (!keepIds) n.id = G.uid(); n.rev = (n.rev || 0) + 1; if (n.children) n.children.forEach(fix); };
  fix(c);
  return c;
}

/** Convert any vector shape into an editable path shape (keeps its transform). */
export function toPathShape(s) {
  if (s.type === 'group') return { ...s, children: s.children.map(toPathShape) };
  if (s.type === 'image' || s.type === 'path') return s;
  let path = localPath(s);
  if (s.type === 'text' && path.some(sp => sp.g !== undefined)) path = G.pathFromPolys(fontFill(path, s.weld, sp => G.flattenPath(sp, null, 0.01)));
  return { id: s.id, type: 'path', layer: s.layer, m: s.m.slice(), rev: (s.rev || 0) + 1, path: structuredClone(path) };
}

/** Bake a shape's matrix into its path (path shapes only) so m becomes identity. */
export function bakeTransform(s) {
  if (s.type !== 'path') return s;
  s.path = G.pathTransform(s.path, s.m); s.m = G.I(); touch(s);
  return s;
}

export function shapeLabel(s) {
  switch (s.type) {
    case 'text': return `Text "${String(s.text).slice(0, 20)}"`;
    case 'image': return `Image ${s.pxW}×${s.pxH}px`;
    case 'group': return `Group (${s.children.length})`;
    case 'path': return `Path (${s.path.length} subpath${s.path.length === 1 ? '' : 's'})`;
    default: return s.type[0].toUpperCase() + s.type.slice(1);
  }
}

export function countNodes(s) {
  if (s.type === 'group') return s.children.reduce((a, c) => a + countNodes(c), 0);
  if (s.type !== 'path') return 0;
  return s.path.reduce((a, sp) => a + sp.cmds.length, 0);
}
