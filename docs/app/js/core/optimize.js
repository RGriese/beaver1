// Cut-order optimisation: inner shapes before outer, nearest-neighbour travel reduction,
// best start point on closed loops, reversal of open paths.
import { pointInPoly } from './geom.js';

function bboxOf(pts) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const p of pts) { if (p[0] < a) a = p[0]; if (p[1] < b) b = p[1]; if (p[0] > c) c = p[0]; if (p[1] > d) d = p[1]; }
  return [a, b, c, d];
}
const boxDist2 = (x, y, b) => {
  const dx = x < b[0] ? b[0] - x : x > b[2] ? x - b[2] : 0;
  const dy = y < b[1] ? b[1] - y : y > b[3] ? y - b[3] : 0;
  return dx * dx + dy * dy;
};

/**
 * paths: [{pts, closed, ...extra}]  start: [x,y]
 * returns new array of paths (closed loops may be rotated, open ones reversed)
 */
export function orderPaths(paths, start = [0, 0], opt = {}) {
  const { innerFirst = true, reduceTravel = true, bestStart = true, reverseOpen = true } = opt;
  const n = paths.length;
  if (!n) return [];
  const items = paths.map((p, i) => ({ p, i, box: bboxOf(p.pts), deps: 0, parents: [] }));

  // containment: a closed path that contains others must wait until they are done
  if (innerFirst && n <= 6000) {
    const closed = items.filter(it => it.p.closed && it.p.pts.length > 2);
    closed.sort((a, b) => (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]) - (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]));
    for (let i = 0; i < items.length; i++) {
      const inner = items[i];
      const pt = inner.p.pts[0];
      for (const outer of closed) {
        if (outer === inner) continue;
        const ob = outer.box, ib = inner.box;
        if (ib[0] < ob[0] || ib[1] < ob[1] || ib[2] > ob[2] || ib[3] > ob[3]) continue;
        if ((ob[2] - ob[0]) * (ob[3] - ob[1]) <= (ib[2] - ib[0]) * (ib[3] - ib[1]) && inner.p.closed) continue;
        if (pointInPoly(pt[0], pt[1], outer.p.pts)) { outer.deps++; inner.parents.push(outer); }
      }
    }
  }

  const out = [];
  let [cx, cy] = start;
  const remaining = new Set(items);
  const emit = it => {
    remaining.delete(it);
    let pts = it.p.pts;
    if (it.p.closed && bestStart && pts.length > 2) {
      let bi = 0, bd = Infinity;
      for (let i = 0; i < pts.length; i++) { const d = (pts[i][0] - cx) ** 2 + (pts[i][1] - cy) ** 2; if (d < bd) { bd = d; bi = i; } }
      if (bi) pts = pts.slice(bi).concat(pts.slice(0, bi));
    } else if (!it.p.closed && reverseOpen && pts.length > 1) {
      const a = pts[0], b = pts[pts.length - 1];
      if ((b[0] - cx) ** 2 + (b[1] - cy) ** 2 < (a[0] - cx) ** 2 + (a[1] - cy) ** 2) pts = pts.slice().reverse();
    }
    out.push({ ...it.p, pts });
    const last = it.p.closed ? pts[0] : pts[pts.length - 1];
    cx = last[0]; cy = last[1];
    for (const par of it.parents) par.deps--;
  };

  if (!reduceTravel || n > 20000) {
    // keep order, but respect inner-first by sorting on dependency depth
    const depth = it => { let d = 0, q = it.parents; while (q.length && d < 50) { d++; q = q[0].parents; } return d; };
    const sorted = [...items].sort((a, b) => depth(b) - depth(a) || a.i - b.i);
    sorted.forEach(emit);
    return out;
  }

  while (remaining.size) {
    let best = null, bd = Infinity;
    for (const it of remaining) {
      if (it.deps > 0) continue;
      if (boxDist2(cx, cy, it.box) >= bd) continue;
      const pts = it.p.pts;
      let d;
      if (it.p.closed && bestStart) {
        d = Infinity;
        for (let i = 0; i < pts.length; i++) { const q = (pts[i][0] - cx) ** 2 + (pts[i][1] - cy) ** 2; if (q < d) d = q; }
      } else {
        const a = pts[0], b = pts[pts.length - 1];
        d = (a[0] - cx) ** 2 + (a[1] - cy) ** 2;
        if (!it.p.closed && reverseOpen) d = Math.min(d, (b[0] - cx) ** 2 + (b[1] - cy) ** 2);
      }
      if (d < bd) { bd = d; best = it; }
    }
    if (!best) best = [...remaining][0]; // dependency cycle safety
    emit(best);
  }
  return out;
}
