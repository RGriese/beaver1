// 3-axis G-code reader for previews: G0/G1/G2/G3 (XY, XZ, YZ planes, I/J/K or R), G90/G91, G20/G21,
// G53 (machine moves are drawn as-is), comments, line numbers. Produces compact typed arrays.
import { cleanGcodeLines } from './gcode.js';

/**
 * Parse G-code into a toolpath: points 0..n-1, segment k goes from point k-1 to point k.
 * kind[k]: 0 = rapid (G0), 1 = feed (G1/G2/G3). line[k] = index of the cleaned G-code line.
 * Returns { n, x, y, z, kind, feed, line, lineCount, bounds, spindleOn: Uint8Array, warnings }
 */
export function parseToolpath(text) {
  const lines = cleanGcodeLines(text);
  let cap = 1024, n = 0;
  let X = new Float64Array(cap), Y = new Float64Array(cap), Z = new Float64Array(cap), F = new Float32Array(cap);
  let K = new Uint8Array(cap), Ln = new Int32Array(cap), Sp = new Uint8Array(cap);
  const grow = () => {
    cap *= 2;
    const g = (A, T) => { const b = new T(cap); b.set(A); return b; };
    X = g(X, Float64Array); Y = g(Y, Float64Array); Z = g(Z, Float64Array); F = g(F, Float32Array); K = g(K, Uint8Array); Ln = g(Ln, Int32Array); Sp = g(Sp, Uint8Array);
  };
  const push = (x, y, z, kind, feed, li, sp) => { if (n >= cap) grow(); X[n] = x; Y[n] = y; Z[n] = z; K[n] = kind; F[n] = feed; Ln[n] = li; Sp[n] = sp; n++; };
  let x = 0, y = 0, z = 0, abs = true, inch = false, motion = 0, feed = 0, plane = 17, spindle = 0;
  const warnings = new Set();
  push(0, 0, 0, 0, 0, -1, 0);
  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li];
    if (raw.startsWith('$') && !raw.startsWith('$J=')) continue;
    const body = raw.startsWith('$J=') ? raw.slice(3) : raw;
    const words = body.match(/[A-Z][-+]?(?:\d+\.?\d*|\.\d+)/g) || [];
    let nx = null, ny = null, nz = null, I = 0, J = 0, Kk = 0, R = null, hasIJK = false, machine = false, nonMotion = false;
    for (const w of words) {
      const L = w[0], v = parseFloat(w.slice(1));
      if (L === 'G') {
        if (v === 0 || v === 1 || v === 2 || v === 3) motion = v;
        else if (v === 90) abs = true; else if (v === 91) abs = false;
        else if (v === 20) inch = true; else if (v === 21) inch = false;
        else if (v === 17 || v === 18 || v === 19) plane = v;
        else if (v === 53) machine = true;
        else if (v === 10 || v === 92 || v === 28 || v === 30 || v === 4 || (v >= 38 && v < 39)) nonMotion = true;
      } else if (L === 'M') { if (v === 3 || v === 4) spindle = 1; else if (v === 5 || v === 2 || v === 30) spindle = 0; }
      else if (L === 'X') nx = v; else if (L === 'Y') ny = v; else if (L === 'Z') nz = v;
      else if (L === 'I') { I = v; hasIJK = true; } else if (L === 'J') { J = v; hasIJK = true; } else if (L === 'K') { Kk = v; hasIJK = true; }
      else if (L === 'R') R = v; else if (L === 'F') feed = v;
    }
    if (nonMotion) continue;
    if (nx === null && ny === null && nz === null) continue;
    const k = inch ? 25.4 : 1;
    const tx = nx === null ? x : abs || machine ? nx * k : x + nx * k;
    const ty = ny === null ? y : abs || machine ? ny * k : y + ny * k;
    const tz = nz === null ? z : abs || machine ? nz * k : z + nz * k;
    const fmm = feed * k;
    const jog = raw.startsWith('$J=');
    const m = jog ? 1 : motion;
    if (m === 2 || m === 3) {
      // arcs: map the active plane onto (a, b, axis)
      const P = plane === 18 ? ['z', 'x', 'y'] : plane === 19 ? ['y', 'z', 'x'] : ['x', 'y', 'z'];
      const cur = { x, y, z }, tgt = { x: tx, y: ty, z: tz }, off = { x: I * k, y: J * k, z: Kk * k };
      const a0 = cur[P[0]], b0 = cur[P[1]], a1 = tgt[P[0]], b1 = tgt[P[1]], c0 = cur[P[2]], c1 = tgt[P[2]];
      let ca, cb;
      const cw = m === 2; // planes use GRBL's right-handed axis order (G18 = Z,X), so no flip
      if (R !== null && !hasIJK) {
        const r = R * k, dx = a1 - a0, dy = b1 - b0, d = Math.hypot(dx, dy);
        if (d < 1e-9 || Math.abs(r) < d / 2 - 1e-6) { warnings.add('Arc with an invalid radius'); push(tx, ty, tz, 1, fmm, li, spindle); x = tx; y = ty; z = tz; continue; }
        const hgt = Math.sqrt(Math.max(0, r * r - d * d / 4)) * ((cw ? 1 : -1) * (r > 0 ? 1 : -1));
        // centre lies on the perpendicular bisector of the chord
        ca = (a0 + a1) / 2 + hgt * dy / d; cb = (b0 + b1) / 2 - hgt * dx / d;
      } else { ca = a0 + off[P[0]]; cb = b0 + off[P[1]]; }
      const rad = Math.hypot(a0 - ca, b0 - cb);
      let t0 = Math.atan2(b0 - cb, a0 - ca), t1 = Math.atan2(b1 - cb, a1 - ca);
      let sweep = t1 - t0;
      if (cw) { if (sweep >= -1e-9) sweep -= 2 * Math.PI; } else if (sweep <= 1e-9) sweep += 2 * Math.PI;
      const segs = Math.max(2, Math.ceil(Math.abs(sweep) * rad / 0.5), Math.ceil(Math.abs(sweep) / (5 * Math.PI / 180)));
      for (let s = 1; s <= segs; s++) {
        const t = s / segs, ang = t0 + sweep * t;
        const q = {};
        q[P[0]] = s === segs ? a1 : ca + rad * Math.cos(ang);
        q[P[1]] = s === segs ? b1 : cb + rad * Math.sin(ang);
        q[P[2]] = c0 + (c1 - c0) * t;
        push(q.x, q.y, q.z, 1, fmm, li, spindle);
      }
    } else push(tx, ty, tz, m === 0 ? 0 : 1, m === 0 ? 0 : fmm, li, spindle);
    x = tx; y = ty; z = tz;
  }
  const b = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  const cut = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  for (let i = 0; i < n; i++) {
    // a feed move wholly above the material (lifting or lowering in the air), or straight up, cuts nothing
    const cuts = i > 0 && K[i] === 1 && !(Z[i] > 1e-6 && Z[i - 1] > 1e-6) && !(Z[i] > Z[i - 1] && X[i] === X[i - 1] && Y[i] === Y[i - 1]);
    const tgt = cuts ? [b, cut] : [b];
    for (const B of tgt) {
      if (X[i] < B.minX) B.minX = X[i]; if (X[i] > B.maxX) B.maxX = X[i];
      if (Y[i] < B.minY) B.minY = Y[i]; if (Y[i] > B.maxY) B.maxY = Y[i];
      if (Z[i] < B.minZ) B.minZ = Z[i]; if (Z[i] > B.maxZ) B.maxZ = Z[i];
    }
    if (cuts) { // include the start of a feed move in the cut box
      const j = i - 1;
      if (X[j] < cut.minX) cut.minX = X[j]; if (X[j] > cut.maxX) cut.maxX = X[j];
      if (Y[j] < cut.minY) cut.minY = Y[j]; if (Y[j] > cut.maxY) cut.maxY = Y[j];
      if (Z[j] < cut.minZ) cut.minZ = Z[j]; if (Z[j] > cut.maxZ) cut.maxZ = Z[j];
    }
  }
  return {
    n, x: X.subarray(0, n), y: Y.subarray(0, n), z: Z.subarray(0, n), kind: K.subarray(0, n), feed: F.subarray(0, n), line: Ln.subarray(0, n), spindle: Sp.subarray(0, n),
    lineCount: lines.length, bounds: b, cutBounds: isFinite(cut.minX) ? cut : b, warnings: [...warnings],
  };
}

/**
 * Time estimate with a GRBL-like planner in 3D: per-axis rate limits (Z is usually slower),
 * junction deviation, trapezoidal acceleration. device: { rapid, zRate, accel, zAccel } (mm/min, mm/s²).
 */
export function estimateToolpath(tp, device = {}) {
  const rateXY = Math.max(1, +device.rapid || 2000) / 60, rateZ = Math.max(1, +device.zRate || 600) / 60;
  const accXY = Math.max(1, +device.accel || 300), accZ = Math.max(1, +device.zAccel || +device.accel || 100);
  const jd = 0.01;
  const N = tp.n;
  const segs = [];
  let cutLen = 0, rapidLen = 0;
  for (let i = 1; i < N; i++) {
    const dx = tp.x[i] - tp.x[i - 1], dy = tp.y[i] - tp.y[i - 1], dz = tp.z[i] - tp.z[i - 1];
    const L = Math.hypot(dx, dy, dz);
    if (L < 1e-9) continue;
    const ux = dx / L, uy = dy / L, uz = dz / L;
    const axisCap = Math.min(Math.hypot(ux, uy) > 1e-9 ? rateXY / Math.hypot(ux, uy) : Infinity, Math.abs(uz) > 1e-9 ? rateZ / Math.abs(uz) : Infinity);
    const accCap = Math.min(Math.hypot(ux, uy) > 1e-9 ? accXY / Math.hypot(ux, uy) : Infinity, Math.abs(uz) > 1e-9 ? accZ / Math.abs(uz) : Infinity);
    const v = tp.kind[i] === 0 ? axisCap : Math.min(axisCap, Math.max(0.05, tp.feed[i] / 60));
    segs.push({ L, ux, uy, uz, v, a: accCap, t: 0, end: i });
    if (tp.kind[i] === 0) rapidLen += L; else cutLen += L;
  }
  const n = segs.length;
  if (!n) return { seconds: 0, cutLength: 0, rapidLength: 0, times: new Float32Array(N) };
  const vj = new Float64Array(n + 1);
  for (let i = 1; i < n; i++) {
    const a = segs[i - 1], b = segs[i];
    const cos = -(a.ux * b.ux + a.uy * b.uy + a.uz * b.uz);
    let v;
    if (cos > 0.999999) v = 0;
    else if (cos < -0.999999) v = Infinity;
    else { const s = Math.sqrt((1 - cos) / 2); v = Math.sqrt(Math.min(a.a, b.a) * jd * s / (1 - s)); }
    vj[i] = Math.min(v, a.v, b.v);
  }
  for (let i = n - 1; i >= 0; i--) vj[i] = Math.min(vj[i], Math.sqrt(vj[i + 1] ** 2 + 2 * segs[i].a * segs[i].L));
  for (let i = 0; i < n; i++) vj[i + 1] = Math.min(vj[i + 1], Math.sqrt(vj[i] ** 2 + 2 * segs[i].a * segs[i].L));
  let total = 0;
  const times = new Float32Array(N); // cumulative time at each point
  for (let i = 0; i < n; i++) {
    const s = segs[i], v0 = vj[i], v1 = vj[i + 1], A = s.a;
    let vp = Math.sqrt((2 * A * s.L + v0 * v0 + v1 * v1) / 2);
    vp = Math.min(vp, s.v);
    const da = Math.max(0, (vp * vp - v0 * v0) / (2 * A)), dd = Math.max(0, (vp * vp - v1 * v1) / (2 * A));
    const cruise = Math.max(0, s.L - da - dd);
    const t = (vp - v0) / A + (vp - v1) / A + cruise / Math.max(1e-6, vp);
    total += isFinite(t) ? t : s.L / s.v;
    times[s.end] = total;
  }
  for (let i = 1; i < N; i++) if (times[i] < times[i - 1]) times[i] = times[i - 1];
  return { seconds: total, cutLength: cutLen, rapidLength: rapidLen, times };
}
