// Geometry primitives: affine matrices, path data (M/L/C/Z), flattening, polyline utilities.
// World space is millimetres, Y pointing DOWN (like SVG). Conversion to machine space happens in the planner.

export const EPS = 1e-9;

// ---------- Affine matrices [a, b, c, d, e, f]  (x' = a*x + c*y + e ; y' = b*x + d*y + f)
export const I = () => [1, 0, 0, 1, 0, 0];
export function mul(m, n) { // m ∘ n : apply n first, then m
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}
export function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
export function inv(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-15) return I();
  const id = 1 / det;
  return [m[3] * id, -m[1] * id, -m[2] * id, m[0] * id, (m[2] * m[5] - m[3] * m[4]) * id, (m[1] * m[4] - m[0] * m[5]) * id];
}
export const translate = (tx, ty) => [1, 0, 0, 1, tx, ty];
export const scale = (sx, sy = sx, cx = 0, cy = 0) => [sx, 0, 0, sy, cx - sx * cx, cy - sy * cy];
export function rotate(deg, cx = 0, cy = 0) {
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
}
export function matRotationDeg(m) { return Math.atan2(m[1], m[0]) * 180 / Math.PI; }
export function isAxisAligned(m) { return Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9; }

// ---------- Bounding boxes
export function emptyBox() { return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }; }
export function boxAdd(b, x, y) { if (x < b.minX) b.minX = x; if (y < b.minY) b.minY = y; if (x > b.maxX) b.maxX = x; if (y > b.maxY) b.maxY = y; return b; }
export function boxUnion(a, b) { return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }; }
export function boxValid(b) { return b && isFinite(b.minX) && isFinite(b.maxX); }
export function boxW(b) { return b.maxX - b.minX; }
export function boxH(b) { return b.maxY - b.minY; }
export function boxOfPolys(polys) {
  const b = emptyBox();
  for (const p of polys) for (const pt of p.pts) boxAdd(b, pt[0], pt[1]);
  return b;
}
// 9-point anchor: ax, ay in {0, 0.5, 1}
export function boxAnchor(b, ax, ay) { return [b.minX + (b.maxX - b.minX) * ax, b.minY + (b.maxY - b.minY) * ay]; }

// ---------- Path data
// A path is an array of subpaths: { closed: bool, cmds: [ {t:'M',x,y}, {t:'L',x,y}, {t:'C',x1,y1,x2,y2,x,y} ... ] }
export function pathTransform(path, m) {
  return path.map(sp => ({
    closed: sp.closed,
    cmds: sp.cmds.map(c => {
      if (c.t === 'C') {
        const [x1, y1] = apply(m, c.x1, c.y1), [x2, y2] = apply(m, c.x2, c.y2), [x, y] = apply(m, c.x, c.y);
        return { t: 'C', x1, y1, x2, y2, x, y };
      }
      const [x, y] = apply(m, c.x, c.y);
      return { t: c.t, x, y };
    }),
  }));
}

export function pathFromPolys(polys) {
  return polys.filter(p => p.pts.length > 0).map(p => ({
    closed: !!p.closed,
    cmds: p.pts.map((pt, i) => ({ t: i === 0 ? 'M' : 'L', x: pt[0], y: pt[1] })),
  }));
}

// Flatten cubic bezier into points (excluding the start point) with adaptive subdivision.
function flattenCubic(out, x0, y0, x1, y1, x2, y2, x3, y3, tol, depth = 0) {
  const dx = x3 - x0, dy = y3 - y0, L = Math.hypot(dx, dy);
  let d;
  if (L < 1e-9) d = Math.max(Math.hypot(x1 - x0, y1 - y0), Math.hypot(x2 - x0, y2 - y0));
  else d = (Math.abs((x1 - x0) * dy - (y1 - y0) * dx) + Math.abs((x2 - x0) * dy - (y2 - y0) * dx)) / L;
  if (d <= tol || depth >= 18) { out.push([x3, y3]); return; }
  const x01 = (x0 + x1) / 2, y01 = (y0 + y1) / 2, x12 = (x1 + x2) / 2, y12 = (y1 + y2) / 2, x23 = (x2 + x3) / 2, y23 = (y2 + y3) / 2;
  const xa = (x01 + x12) / 2, ya = (y01 + y12) / 2, xb = (x12 + x23) / 2, yb = (y12 + y23) / 2;
  const xm = (xa + xb) / 2, ym = (ya + yb) / 2;
  flattenCubic(out, x0, y0, x01, y01, xa, ya, xm, ym, tol, depth + 1);
  flattenCubic(out, xm, ym, xb, yb, x23, y23, x3, y3, tol, depth + 1);
}

// Returns [{pts:[[x,y]...], closed}] — closed polylines do NOT repeat the first point.
export function flattenPath(path, m = null, tol = 0.02) {
  const src = m ? pathTransform(path, m) : path;
  const out = [];
  for (const sp of src) {
    const pts = [];
    let cx = 0, cy = 0;
    for (const c of sp.cmds) {
      if (c.t === 'M') { pts.push([c.x, c.y]); }
      else if (c.t === 'L') { pts.push([c.x, c.y]); }
      else if (c.t === 'C') { flattenCubic(pts, cx, cy, c.x1, c.y1, c.x2, c.y2, c.x, c.y, tol); }
      cx = c.x; cy = c.y;
    }
    // remove consecutive duplicates
    const clean = [];
    for (const p of pts) {
      const l = clean[clean.length - 1];
      if (!l || Math.abs(l[0] - p[0]) > 1e-7 || Math.abs(l[1] - p[1]) > 1e-7) clean.push(p);
    }
    let closed = sp.closed;
    if (clean.length > 2) {
      const a = clean[0], b = clean[clean.length - 1];
      if (Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6) { clean.pop(); closed = true; }
    }
    if (clean.length >= 2 || (clean.length === 1 && !closed)) out.push({ pts: clean, closed: closed && clean.length > 2 });
  }
  return out;
}

export function pathBox(path) {
  const b = emptyBox();
  for (const sp of path) for (const c of sp.cmds) {
    boxAdd(b, c.x, c.y);
    if (c.t === 'C') { boxAdd(b, c.x1, c.y1); boxAdd(b, c.x2, c.y2); }
  }
  return b;
}

// ---------- SVG arc -> cubic beziers (endpoint parameterization)
export function arcToCubics(x1, y1, rx, ry, phiDeg, largeArc, sweep, x2, y2) {
  if (rx === 0 || ry === 0) return [{ t: 'L', x: x2, y: y2 }];
  const phi = phiDeg * Math.PI / 180, cosP = Math.cos(phi), sinP = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cosP * dx + sinP * dy, y1p = -sinP * dx + cosP * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = Math.sqrt(Math.max(0, num / den));
  if (!!largeArc === !!sweep) co = -co;
  const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
  const cx = cosP * cxp - sinP * cyp + (x1 + x2) / 2, cy = sinP * cxp + cosP * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dth > 0) dth -= 2 * Math.PI;
  else if (sweep && dth < 0) dth += 2 * Math.PI;
  return ellipseArcCubics(cx, cy, rx, ry, phi, th1, dth);
}

// Cubic approximation of an elliptical arc starting at angle th1 spanning dth (radians).
export function ellipseArcCubics(cx, cy, rx, ry, phi, th1, dth) {
  const segs = Math.max(1, Math.ceil(Math.abs(dth) / (Math.PI / 2) - 1e-9));
  const d = dth / segs, t = 4 / 3 * Math.tan(d / 4);
  const cosP = Math.cos(phi), sinP = Math.sin(phi);
  const pt = (a, k) => { // point (k=0) or derivative (k=1)
    const x = k ? -rx * Math.sin(a) : rx * Math.cos(a), y = k ? ry * Math.cos(a) : ry * Math.sin(a);
    return [cosP * x - sinP * y + (k ? 0 : cx), sinP * x + cosP * y + (k ? 0 : cy)];
  };
  const out = [];
  let a = th1;
  for (let i = 0; i < segs; i++) {
    const b = a + d;
    const p0 = pt(a, 0), d0 = pt(a, 1), p3 = pt(b, 0), d3 = pt(b, 1);
    out.push({ t: 'C', x1: p0[0] + t * d0[0], y1: p0[1] + t * d0[1], x2: p3[0] - t * d3[0], y2: p3[1] - t * d3[1], x: p3[0], y: p3[1] });
    a = b;
  }
  return out;
}

// ---------- Primitive shape paths (local coordinates)
const K = 0.5522847498;
export function rectPath(w, h, r = 0) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  if (r <= 0) return [{ closed: true, cmds: [{ t: 'M', x: 0, y: 0 }, { t: 'L', x: w, y: 0 }, { t: 'L', x: w, y: h }, { t: 'L', x: 0, y: h }] }];
  const k = r * (1 - K);
  return [{
    closed: true, cmds: [
      { t: 'M', x: r, y: 0 }, { t: 'L', x: w - r, y: 0 },
      { t: 'C', x1: w - k, y1: 0, x2: w, y2: k, x: w, y: r }, { t: 'L', x: w, y: h - r },
      { t: 'C', x1: w, y1: h - k, x2: w - k, y2: h, x: w - r, y: h }, { t: 'L', x: r, y: h },
      { t: 'C', x1: k, y1: h, x2: 0, y2: h - k, x: 0, y: h - r }, { t: 'L', x: 0, y: r },
      { t: 'C', x1: 0, y1: k, x2: k, y2: 0, x: r, y: 0 },
    ],
  }];
}
export function ellipsePath(rx, ry) {
  const cmds = [{ t: 'M', x: 2 * rx, y: ry }, ...ellipseArcCubics(rx, ry, rx, ry, 0, 0, 2 * Math.PI)];
  return [{ closed: true, cmds }];
}
export function polygonPath(sides, r, star = 0) { // star: inner radius ratio (0 = regular polygon)
  sides = Math.max(3, Math.round(sides));
  const cmds = [];
  const n = star > 0 ? sides * 2 : sides;
  for (let i = 0; i < n; i++) {
    const a = -Math.PI / 2 + i * 2 * Math.PI / n;
    const rr = star > 0 && i % 2 ? r * star : r;
    cmds.push({ t: i ? 'L' : 'M', x: r + rr * Math.cos(a), y: r + rr * Math.sin(a) });
  }
  return [{ closed: true, cmds }];
}

// ---------- Polyline utilities
export function polyLength(p) {
  let L = 0; const pts = p.pts;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (p.closed && pts.length > 2) L += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
  return L;
}
export function signedArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] - pts[i][0]) * (pts[j][1] + pts[i][1]);
  return a / 2;
}
export function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// Ramer–Douglas–Peucker simplification
export function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = pts[a][0], ay = pts[a][1], bx = pts[b][0], by = pts[b][1];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      let d;
      if (L2 < 1e-18) d = (pts[i][0] - ax) ** 2 + (pts[i][1] - ay) ** 2;
      else {
        const t = Math.max(0, Math.min(1, ((pts[i][0] - ax) * dx + (pts[i][1] - ay) * dy) / L2));
        d = (pts[i][0] - ax - t * dx) ** 2 + (pts[i][1] - ay - t * dy) ** 2;
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > t2) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

export function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
export function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
export function round(v, d = 3) { const k = 10 ** d; return Math.round(v * k) / k; }

let _id = 1;
export function uid(prefix = 's') { return prefix + (Date.now().toString(36)) + (_id++).toString(36); }
