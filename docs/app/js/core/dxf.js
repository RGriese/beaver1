// DXF import: LINE, LWPOLYLINE (bulges), POLYLINE/VERTEX, CIRCLE, ARC, ELLIPSE, SPLINE, INSERT (blocks), SOLID/3DFACE outlines.
import * as G from './geom.js';
import { makeShape } from './shapes.js';
import { nearestPaletteIndex } from './settings.js';

const ACI = { 1: [255, 0, 0], 2: [255, 255, 0], 3: [0, 255, 0], 4: [0, 255, 255], 5: [0, 0, 255], 6: [255, 0, 255], 7: [0, 0, 0], 8: [128, 128, 128], 9: [192, 192, 192] };
const UNITS = { 0: 1, 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000, 8: 0.0000254, 9: 0.0254, 10: 914.4 };

function pairs(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const out = [];
  for (let i = 0; i + 1 < lines.length; i += 2) out.push([parseInt(lines[i].trim(), 10), lines[i + 1].trim()]);
  return out;
}

// Group pairs into entity records: {type, codes:[[c,v]...]}
function records(ps, start, endTag) {
  const recs = []; let cur = null; let i = start;
  for (; i < ps.length; i++) {
    const [c, v] = ps[i];
    if (c === 0) {
      if (v === endTag) break;
      cur = { type: v, codes: [] }; recs.push(cur);
    } else if (cur) cur.codes.push([c, v]);
  }
  return { recs, end: i };
}

const get = (r, code, d = undefined) => { const p = r.codes.find(q => q[0] === code); return p ? p[1] : d; };
const getN = (r, code, d = 0) => { const v = get(r, code); const n = parseFloat(v); return isFinite(n) ? n : d; };
const getAll = (r, code) => r.codes.filter(q => q[0] === code).map(q => parseFloat(q[1]));

function bulgeSeg(cmds, x1, y1, x2, y2, b) {
  if (!b) { cmds.push({ t: 'L', x: x2, y: y2 }); return; }
  const theta = 4 * Math.atan(b);
  const d = Math.hypot(x2 - x1, y2 - y1);
  const r = Math.abs(d / (2 * Math.sin(theta / 2)));
  for (const c of G.arcToCubics(x1, y1, r, r, 0, Math.abs(theta) > Math.PI ? 1 : 0, b > 0 ? 1 : 0, x2, y2)) cmds.push(c);
}

function polyWithBulges(verts, closed) {
  if (verts.length < 2) return null;
  const cmds = [{ t: 'M', x: verts[0].x, y: verts[0].y }];
  for (let i = 1; i < verts.length; i++) bulgeSeg(cmds, verts[i - 1].x, verts[i - 1].y, verts[i].x, verts[i].y, verts[i - 1].b);
  if (closed) {
    const a = verts[verts.length - 1], z = verts[0];
    if (a.b || Math.hypot(a.x - z.x, a.y - z.y) > 1e-9) bulgeSeg(cmds, a.x, a.y, z.x, z.y, a.b);
  }
  return { closed, cmds };
}

// B-spline evaluation (de Boor), returns polyline points
function bspline(deg, knots, ctrl, weights, samples) {
  const n = ctrl.length;
  if (n < 2) return ctrl.slice();
  if (!knots.length || knots.length !== n + deg + 1) {
    // uniform clamped knots
    knots = [];
    for (let i = 0; i <= n + deg; i++) knots.push(i <= deg ? 0 : i >= n ? n - deg : i - deg);
  }
  const lo = knots[deg], hi = knots[n];
  const pts = [];
  const eval1 = t => {
    let s = deg;
    while (s < n - 1 && t >= knots[s + 1]) s++;
    const d = [];
    for (let j = 0; j <= deg; j++) {
      const p = ctrl[s - deg + j], w = weights ? weights[s - deg + j] || 1 : 1;
      d.push([p[0] * w, p[1] * w, w]);
    }
    for (let r = 1; r <= deg; r++) {
      for (let j = deg; j >= r; j--) {
        const i = s - deg + j;
        const den = knots[i + deg + 1 - r] - knots[i];
        const a = den ? (t - knots[i]) / den : 0;
        d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1], (1 - a) * d[j - 1][2] + a * d[j][2]];
      }
    }
    return [d[deg][0] / d[deg][2], d[deg][1] / d[deg][2]];
  };
  const N = Math.max(samples, n * 8);
  for (let i = 0; i <= N; i++) pts.push(eval1(lo + (hi - lo) * i / N));
  return pts;
}

function entityPaths(r, ctx) {
  const t = r.type;
  const P = [];
  switch (t) {
    case 'LINE':
      P.push({ closed: false, cmds: [{ t: 'M', x: getN(r, 10), y: getN(r, 20) }, { t: 'L', x: getN(r, 11), y: getN(r, 21) }] }); break;
    case 'LWPOLYLINE': {
      const flags = getN(r, 70);
      const verts = []; let cur = null;
      for (const [c, v] of r.codes) {
        if (c === 10) { cur = { x: parseFloat(v), y: 0, b: 0 }; verts.push(cur); }
        else if (c === 20 && cur) cur.y = parseFloat(v);
        else if (c === 42 && cur) cur.b = parseFloat(v);
      }
      const p = polyWithBulges(verts, (flags & 1) === 1); if (p) P.push(p); break;
    }
    case 'POLYLINE': {
      const verts = (r.vertices || []).map(v => ({ x: getN(v, 10), y: getN(v, 20), b: getN(v, 42) }));
      const p = polyWithBulges(verts, (getN(r, 70) & 1) === 1); if (p) P.push(p); break;
    }
    case 'CIRCLE': {
      const cx = getN(r, 10), cy = getN(r, 20), rad = getN(r, 40);
      if (rad > 0) P.push(G.pathTransform(G.ellipsePath(rad, rad), G.translate(cx - rad, cy - rad))[0]);
      break;
    }
    case 'ARC': {
      const cx = getN(r, 10), cy = getN(r, 20), rad = getN(r, 40);
      let a0 = getN(r, 50) * Math.PI / 180, a1 = getN(r, 51) * Math.PI / 180;
      let sweep = a1 - a0; while (sweep <= 0) sweep += 2 * Math.PI;
      const cmds = [{ t: 'M', x: cx + rad * Math.cos(a0), y: cy + rad * Math.sin(a0) }, ...G.ellipseArcCubics(cx, cy, rad, rad, 0, a0, sweep)];
      P.push({ closed: false, cmds }); break;
    }
    case 'ELLIPSE': {
      const cx = getN(r, 10), cy = getN(r, 20), mx = getN(r, 11), my = getN(r, 21), ratio = getN(r, 40, 1);
      let p0 = getN(r, 41, 0), p1 = getN(r, 42, 2 * Math.PI);
      const rx = Math.hypot(mx, my), ry = rx * ratio, phi = Math.atan2(my, mx);
      let sweep = p1 - p0; while (sweep <= 0) sweep += 2 * Math.PI;
      const full = Math.abs(sweep - 2 * Math.PI) < 1e-6;
      const sx = cx + rx * Math.cos(p0) * Math.cos(phi) - ry * Math.sin(p0) * Math.sin(phi);
      const sy = cy + rx * Math.cos(p0) * Math.sin(phi) + ry * Math.sin(p0) * Math.cos(phi);
      P.push({ closed: full, cmds: [{ t: 'M', x: sx, y: sy }, ...G.ellipseArcCubics(cx, cy, rx, ry, phi, p0, sweep)] }); break;
    }
    case 'SPLINE': {
      const deg = getN(r, 71, 3), flags = getN(r, 70);
      const knots = getAll(r, 40), weights = getAll(r, 41);
      const xs = getAll(r, 10), ys = getAll(r, 20);
      const ctrl = xs.map((x, i) => [x, ys[i] || 0]);
      let pts;
      if (ctrl.length >= 2) pts = bspline(deg, knots, ctrl, weights.length === ctrl.length ? weights : null, 64);
      else { const fx = getAll(r, 11), fy = getAll(r, 21); pts = fx.map((x, i) => [x, fy[i] || 0]); }
      if (pts.length > 1) P.push({ closed: (flags & 1) === 1, cmds: pts.map((p, i) => ({ t: i ? 'L' : 'M', x: p[0], y: p[1] })) });
      break;
    }
    case 'SOLID': case '3DFACE': case 'TRACE': {
      const pts = [[10, 20], [11, 21], [13, 23], [12, 22]].map(([a, b]) => [getN(r, a), getN(r, b)]);
      P.push({ closed: true, cmds: pts.map((p, i) => ({ t: i ? 'L' : 'M', x: p[0], y: p[1] })) }); break;
    }
    case 'INSERT': {
      const blk = ctx.blocks[get(r, 2)];
      if (!blk || ctx.depth > 8) break;
      const sx = getN(r, 41, 1), sy = getN(r, 42, 1), rot = getN(r, 50, 0);
      const m = G.mul(G.translate(getN(r, 10), getN(r, 20)), G.mul(G.rotate(rot), G.mul(G.scale(sx, sy), G.translate(-blk.bx, -blk.by))));
      ctx.depth++;
      for (const e of blk.ents) for (const p of entityPaths(e, ctx)) P.push(G.pathTransform([p], m)[0]);
      ctx.depth--;
      break;
    }
    default: ctx.skipped[t] = (ctx.skipped[t] || 0) + 1;
  }
  return P;
}

// Attach VERTEX records to POLYLINE records
function nestPolylines(recs) {
  const out = []; let pl = null;
  for (const r of recs) {
    if (r.type === 'POLYLINE') { pl = r; r.vertices = []; out.push(r); }
    else if (r.type === 'VERTEX' && pl) pl.vertices.push(r);
    else if (r.type === 'SEQEND') pl = null;
    else out.push(r);
  }
  return out;
}

export function importDXF(text) {
  const ps = pairs(text);
  let units = 1;
  const layerColors = {};
  const blocks = {};
  let ents = [];
  for (let i = 0; i < ps.length; i++) {
    if (ps[i][0] === 0 && ps[i][1] === 'SECTION' && ps[i + 1] && ps[i + 1][0] === 2) {
      const name = ps[i + 1][1];
      const { recs, end } = records(ps, i + 2, 'ENDSEC');
      if (name === 'HEADER') {
        for (let k = i + 2; k < end; k++) if (ps[k][1] === '$INSUNITS') { const u = parseInt(ps[k + 1][1], 10); if (UNITS[u]) units = UNITS[u]; }
      } else if (name === 'TABLES') {
        for (const r of recs) if (r.type === 'LAYER') layerColors[get(r, 2)] = Math.abs(getN(r, 62, 7));
      } else if (name === 'BLOCKS') {
        let cur = null;
        for (const r of nestPolylines(recs)) {
          if (r.type === 'BLOCK') { cur = { name: get(r, 2), bx: getN(r, 10), by: getN(r, 20), ents: [] }; blocks[cur.name] = cur; }
          else if (r.type === 'ENDBLK') cur = null;
          else if (cur) cur.ents.push(r);
        }
      } else if (name === 'ENTITIES') {
        ents = nestPolylines(recs);
      }
      i = end;
    }
  }
  const ctx = { blocks, skipped: {}, depth: 0 };
  const shapes = [];
  for (const r of ents) {
    const paths = entityPaths(r, ctx);
    if (!paths.length) continue;
    let aci = getN(r, 62, 256);
    if (aci === 256 || aci === 0) aci = layerColors[get(r, 8, '0')] ?? 7;
    const layer = nearestPaletteIndex(ACI[aci] || [0, 0, 0]);
    // DXF is Y-up → flip to Y-down, scale to mm
    const m = [units, 0, 0, -units, 0, 0];
    shapes.push(makeShape('path', { path: G.pathTransform(paths, m), layer }));
  }
  const warnings = Object.keys(ctx.skipped).length ? [`Skipped unsupported DXF entities: ${Object.entries(ctx.skipped).map(([k, v]) => `${k}×${v}`).join(', ')}`] : [];
  return { shapes, warnings };
}
