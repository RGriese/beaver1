// Job time estimate using a GRBL-like look-ahead planner (junction deviation + trapezoidal profiles).

/**
 * ops: planner ops in machine coordinates. device: { rapid, accel, dialect }
 * returns { seconds, cutLength, travelLength, segments }
 */
export function estimateOps(ops, device) {
  const accel = Math.max(1, +device.accel || 500);     // mm/s²
  const rapid = Math.max(1, +device.rapid || 3000) / 60;
  const jd = 0.01; // junction deviation (mm)
  const legacy = device.dialect === 'legacy' || device.dialect === 'marlin';
  const segs = [];
  let x = 0, y = 0, cutL = 0, travelL = 0, laserOn = false, lastS = null;
  for (const o of ops) {
    if (o.k !== 'move' && o.k !== 'cut') continue;
    const dx = o.x - x, dy = o.y - y, L = Math.hypot(dx, dy);
    if (L < 1e-9) continue;
    const isCut = o.k === 'cut';
    let stopBefore = false;
    if (legacy) {
      // spindle state / speed changes force a planner sync in GRBL non-laser mode
      const on = isCut && o.p > 0;
      if (isCut && (on !== laserOn || (on && lastS !== o.p))) stopBefore = true;
      if (!isCut && laserOn) stopBefore = true;
      laserOn = isCut ? on || laserOn : false;
      if (isCut) lastS = o.p;
    }
    segs.push({ L, ux: dx / L, uy: dy / L, v: isCut ? Math.max(0.1, o.f / 60) : rapid, stopBefore });
    if (isCut && o.p > 0) cutL += L; else travelL += L;
    x = o.x; y = o.y;
  }
  const n = segs.length;
  if (!n) return { seconds: 0, cutLength: 0, travelLength: 0, segments: 0 };
  // max entry speed at each junction
  const vj = new Float64Array(n + 1);
  vj[0] = 0; vj[n] = 0;
  for (let i = 1; i < n; i++) {
    const a = segs[i - 1], b = segs[i];
    if (b.stopBefore) { vj[i] = 0; continue; }
    const cos = -(a.ux * b.ux + a.uy * b.uy);
    let v;
    if (cos > 0.999999) v = 0;
    else if (cos < -0.999999) v = Infinity;
    else { const sh = Math.sqrt(0.5 * (1 - cos)); v = Math.sqrt(accel * jd * sh / (1 - sh)); }
    vj[i] = Math.min(v, a.v, b.v);
  }
  // backward pass
  for (let i = n - 1; i >= 0; i--) vj[i] = Math.min(vj[i], Math.sqrt(vj[i + 1] ** 2 + 2 * accel * segs[i].L));
  // forward pass
  for (let i = 0; i < n; i++) vj[i + 1] = Math.min(vj[i + 1], Math.sqrt(vj[i] ** 2 + 2 * accel * segs[i].L));
  let t = 0;
  for (let i = 0; i < n; i++) {
    const { L, v } = segs[i], v0 = vj[i], v1 = vj[i + 1];
    const vp2 = (2 * accel * L + v0 * v0 + v1 * v1) / 2;
    if (vp2 <= v * v) { const vp = Math.sqrt(vp2); t += (vp - v0) / accel + (vp - v1) / accel; }
    else {
      const da = (v * v - v0 * v0) / (2 * accel), dd = (v * v - v1 * v1) / (2 * accel);
      t += (v - v0) / accel + (v - v1) / accel + (L - da - dd) / v;
    }
    if (segs[i].stopBefore) t += 0.004; // command processing / sync overhead
  }
  return { seconds: t, cutLength: cutL, travelLength: travelL, segments: n };
}

export function formatDuration(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s` : m ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}
