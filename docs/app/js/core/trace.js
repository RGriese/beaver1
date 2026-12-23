// Bitmap → vector tracing. Follows pixel boundaries between burned / unburned regions,
// links them into closed loops, then removes staircase noise with RDP simplification.
import { simplify, signedArea } from './geom.js';

/**
 * mask: Uint8Array/Array (1 = inside), cols × rows.
 * opts: { simplifyTol (px), minArea (px²), smooth (0..3 Chaikin iterations) }
 * returns [{pts:[[x,y]...], closed:true}] in pixel coordinates (Y down).
 */
export function traceMask(mask, cols, rows, opts = {}) {
  const tol = opts.simplifyTol ?? 0.8, minArea = opts.minArea ?? 4, smooth = opts.smooth ?? 0;
  const W = cols + 1;
  const at = (x, y) => (x >= 0 && y >= 0 && x < cols && y < rows) ? mask[y * cols + x] : 0;
  // directed edges keyed by start vertex; region kept on the left (screen coords → CCW visually)
  const next = new Map(); // vertex -> array of [toVertex, dir]
  const add = (x0, y0, x1, y1, dir) => {
    const k = y0 * W + x0;
    let a = next.get(k); if (!a) { a = []; next.set(k, a); }
    a.push([y1 * W + x1, dir]);
  };
  // dir: 0=+x, 1=+y, 2=-x, 3=-y
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    if (!at(x, y)) continue;
    if (!at(x, y - 1)) add(x + 1, y, x, y, 2);          // top edge, going -x
    if (!at(x - 1, y)) add(x, y, x, y + 1, 1);          // left edge, going +y
    if (!at(x, y + 1)) add(x, y + 1, x + 1, y + 1, 0);  // bottom edge, going +x
    if (!at(x + 1, y)) add(x + 1, y + 1, x + 1, y, 3);  // right edge, going -y
  }
  const loops = [];
  const take = (k, inDir) => {
    const a = next.get(k);
    if (!a || !a.length) return null;
    let idx = 0;
    if (a.length > 1 && inDir != null) {
      // prefer turning so that diagonal-touching pixels stay separate: right turn first
      const pref = [(inDir + 3) % 4, inDir, (inDir + 1) % 4];
      for (const d of pref) { const j = a.findIndex(e => e[1] === d); if (j >= 0) { idx = j; break; } }
    }
    const e = a.splice(idx, 1)[0];
    if (!a.length) next.delete(k);
    return e;
  };
  for (const startKey of [...next.keys()]) {
    while (next.has(startKey)) {
      const pts = [];
      let k = startKey, dir = null, guard = 0;
      do {
        const e = take(k, dir);
        if (!e) break;
        pts.push([k % W, Math.floor(k / W)]);
        k = e[0]; dir = e[1];
      } while (k !== startKey && guard++ < 1e7);
      if (pts.length < 3) continue;
      // drop collinear points
      const c = [];
      for (let i = 0; i < pts.length; i++) {
        const p = pts[(i - 1 + pts.length) % pts.length], q = pts[i], r = pts[(i + 1) % pts.length];
        if ((q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]) !== 0) c.push(q);
      }
      if (c.length < 3 || Math.abs(signedArea(c)) < minArea) continue;
      let s = closedSimplify(c, tol);
      for (let i = 0; i < smooth; i++) s = chaikin(s);
      if (smooth) s = closedSimplify(s, tol / 3);   // smoothing doubles the points: drop only those on straight stretches
      if (s.length >= 3) loops.push({ pts: s, closed: true });
    }
  }
  return loops;
}

function closedSimplify(pts, tol) {
  if (pts.length < 4 || tol <= 0) return pts;
  // split at the two farthest-apart-ish points to simplify a closed ring
  let far = 0, fd = -1;
  for (let i = 1; i < pts.length; i++) { const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2; if (d > fd) { fd = d; far = i; } }
  const a = simplify(pts.slice(0, far + 1), tol);
  const b = simplify([...pts.slice(far), pts[0]], tol);
  return a.concat(b.slice(1, -1));
}

function chaikin(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    out.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]], [0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]]);
  }
  return out;
}

/** Threshold a burn map / gray map into a mask. */
export function maskFromGray(gray, threshold = 0.5, invert = false) {
  const m = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) m[i] = (gray[i] < threshold) !== invert ? 1 : 0;
  return m;
}
