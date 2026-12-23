// Scanline hatch fill for closed polylines (even-odd rule), any angle.

/**
 * polys: [{pts, closed}] world coords. Returns rows: [[ [x0,y0,x1,y1], ... ], ...]
 * Each row's segments are ordered in the travel direction; rows alternate direction when bidir.
 */
export function scanFill(polys, { interval = 0.1, angle = 0, bidir = true } = {}) {
  interval = Math.max(0.01, interval);
  const rad = -angle * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
  const rot = (x, y) => [x * c - y * s, x * s + y * c];
  const unrot = (x, y) => [x * c + y * s, -x * s + y * c];
  const edges = [];
  let minY = Infinity, maxY = -Infinity;
  for (const p of polys) {
    if (!p.closed || p.pts.length < 3) continue;
    const pts = angle ? p.pts.map(q => rot(q[0], q[1])) : p.pts;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if (a[1] === b[1]) continue;
      const [lo, hi] = a[1] < b[1] ? [a, b] : [b, a];
      edges.push({ y0: lo[1], y1: hi[1], x0: lo[0], k: (hi[0] - lo[0]) / (hi[1] - lo[1]) });
      if (lo[1] < minY) minY = lo[1];
      if (hi[1] > maxY) maxY = hi[1];
    }
  }
  if (!edges.length) return [];
  edges.sort((a, b) => a.y0 - b.y0);
  const rows = [];
  let active = [], ei = 0;
  // lines on a global grid so neighbouring shapes line up
  const k0 = Math.ceil(minY / interval - 0.5), k1 = Math.floor(maxY / interval - 0.5);
  let dirFlip = false;
  for (let k = k0; k <= k1; k++) {
    const y = (k + 0.5) * interval;
    while (ei < edges.length && edges[ei].y0 <= y) active.push(edges[ei++]);
    active = active.filter(e => e.y1 > y);
    const xs = [];
    for (const e of active) if (e.y0 <= y) xs.push(e.x0 + (y - e.y0) * e.k);
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    let segs = [];
    for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > 1e-6) segs.push([xs[i], xs[i + 1]]);
    if (!segs.length) continue;
    if (bidir && dirFlip) segs = segs.reverse().map(([a, b]) => [b, a]);
    dirFlip = !dirFlip;
    rows.push(segs.map(([xa, xb]) => {
      const [x0, y0] = angle ? unrot(xa, y) : [xa, y];
      const [x1, y1] = angle ? unrot(xb, y) : [xb, y];
      return [x0, y0, x1, y1];
    }));
  }
  return rows;
}
