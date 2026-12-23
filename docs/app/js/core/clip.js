// Polygon offsetting and boolean operations via Clipper (vendor/clipper.js loaded as a global script).
const SCALE = 1000; // 1 µm resolution

function CL() {
  const c = globalThis.ClipperLib;
  if (!c) throw new Error('ClipperLib not loaded');
  return c;
}
const toC = polys => polys.map(p => p.pts.map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) })));
const fromC = (paths, closed = true) => paths.filter(p => p.length > (closed ? 2 : 1)).map(p => ({ pts: p.map(q => [q.X / SCALE, q.Y / SCALE]), closed }));

/**
 * Offset closed polylines by delta mm (positive = grow). Uses even-odd union first so holes shrink when shapes grow.
 * join: 'round' | 'miter' | 'square'
 */
export function offsetPolys(polys, delta, join = 'round', arcTol = 0.02) {
  const C = CL();
  const closed = polys.filter(p => p.closed && p.pts.length > 2);
  if (!closed.length) return [];
  // normalise with even-odd union
  const c = new C.Clipper();
  c.AddPaths(toC(closed), C.PolyType.ptSubject, true);
  const solution = new C.Paths();
  c.Execute(C.ClipType.ctUnion, solution, C.PolyFillType.pftEvenOdd, C.PolyFillType.pftEvenOdd);
  const jt = join === 'miter' ? C.JoinType.jtMiter : join === 'square' ? C.JoinType.jtSquare : C.JoinType.jtRound;
  const co = new C.ClipperOffset(4, arcTol * SCALE);
  co.AddPaths(solution, jt, C.EndType.etClosedPolygon);
  const out = new C.Paths();
  co.Execute(out, delta * SCALE);
  return fromC(out);
}

// Offset open polylines into closed outlines (e.g. turn a line into a slot of width 2*delta)
export function offsetOpen(polys, delta, join = 'round', arcTol = 0.02) {
  const C = CL();
  const co = new C.ClipperOffset(4, arcTol * SCALE);
  const jt = join === 'miter' ? C.JoinType.jtMiter : join === 'square' ? C.JoinType.jtSquare : C.JoinType.jtRound;
  co.AddPaths(toC(polys.filter(p => !p.closed)), jt, C.EndType.etOpenRound);
  const out = new C.Paths();
  co.Execute(out, Math.abs(delta) * SCALE);
  return fromC(out);
}

/** Boolean ops. op: 'union' | 'difference' | 'intersection' | 'xor' */
export function boolean(subject, clip, op = 'union', fill = 'nonzero') {
  const C = CL();
  const c = new C.Clipper();
  c.AddPaths(toC(subject.filter(p => p.closed)), C.PolyType.ptSubject, true);
  if (clip && clip.length) c.AddPaths(toC(clip.filter(p => p.closed)), C.PolyType.ptClip, true);
  const ct = { union: C.ClipType.ctUnion, difference: C.ClipType.ctDifference, intersection: C.ClipType.ctIntersection, xor: C.ClipType.ctXor }[op];
  const ft = fill === 'evenodd' ? C.PolyFillType.pftEvenOdd : C.PolyFillType.pftNonZero;
  const out = new C.Paths();
  c.Execute(ct, out, ft, ft);
  return fromC(out);
}

// Even-odd normalise a set of shapes (each shape's subpaths treated as one region), then union them.
export function weld(polys) {
  const C = CL();
  const c = new C.Clipper();
  c.AddPaths(toC(polys.filter(p => p.closed)), C.PolyType.ptSubject, true);
  const out = new C.Paths();
  c.Execute(C.ClipType.ctUnion, out, C.PolyFillType.pftNonZero, C.PolyFillType.pftNonZero);
  return fromC(out);
}

// Clip open polylines against closed regions (keep inside or outside)
export function clipLines(lines, regions, keepInside = true) {
  const C = CL();
  const c = new C.Clipper();
  c.AddPaths(toC(lines), C.PolyType.ptSubject, false);
  c.AddPaths(toC(regions.filter(p => p.closed)), C.PolyType.ptClip, true);
  const tree = new C.PolyTree();
  c.Execute(keepInside ? C.ClipType.ctIntersection : C.ClipType.ctDifference, tree, C.PolyFillType.pftEvenOdd, C.PolyFillType.pftEvenOdd);
  return fromC(C.Clipper.OpenPathsFromPolyTree(tree), false);
}

/** Clip open polylines by closed polygons: 'difference' keeps the parts outside them, 'intersection' the parts inside. */
export function clipOpen(lines, clip, op = 'difference') {
  const C = CL();
  const c = new C.Clipper();
  c.AddPaths(toC(lines), C.PolyType.ptSubject, false);
  if (clip.length) c.AddPaths(toC(clip.filter(p => p.closed)), C.PolyType.ptClip, true);
  const tree = new C.PolyTree();
  c.Execute(op === 'intersection' ? C.ClipType.ctIntersection : C.ClipType.ctDifference, tree, C.PolyFillType.pftNonZero, C.PolyFillType.pftNonZero);
  return fromC(C.Clipper.OpenPathsFromPolyTree(tree), false);
}
