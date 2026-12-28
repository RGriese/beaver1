// Material-removal simulation on a height grid: sweeps the cutter along the toolpath so the 3D preview
// shows what the router will actually carve (including the bit's shape and any gouges or leftovers).
import { toolKernel } from './cam.js';

export class StockSim {
  /**
   * box: { x0, y0, x1, y1, top, bottom } in G-code coordinates. tool: { type, dia, angle, tip }
   */
  constructor(box, tool, { maxCells = 600000 } = {}) {
    this.box = box;
    const W = Math.max(1, box.x1 - box.x0), H = Math.max(1, box.y1 - box.y0);
    this.cell = Math.max(0.05, Math.sqrt(W * H / maxCells));
    this.cols = Math.max(2, Math.round(W / this.cell) + 1);
    this.rows = Math.max(2, Math.round(H / this.cell) + 1);
    this.dx = W / (this.cols - 1); this.dy = H / (this.rows - 1);
    this.h = new Float32Array(this.cols * this.rows);
    this.setTool(tool);
    this.reset();
  }
  setTool(tool) {
    this.tool = tool;
    const K = this.kernel = toolKernel(tool, Math.min(this.dx, this.dy));
    // the bit's footprint as one run of cells per row, so a stamp needs no per-cell bounds checks
    const byRow = new Map();
    for (let k = 0; k < K.h.length; k++) { const r = byRow.get(K.dj[k]) || []; r.push(k); byRow.set(K.dj[k], r); }
    const dj = [], a = [], b = [], off = [], hs = [];
    for (const [j, ks] of byRow) {
      let lo = Infinity, hi = -Infinity;
      for (const k of ks) { lo = Math.min(lo, K.di[k]); hi = Math.max(hi, K.di[k]); }
      const o = hs.length; for (let d = lo; d <= hi; d++) hs.push(Infinity);
      for (const k of ks) hs[o + K.di[k] - lo] = K.h[k];
      dj.push(j); a.push(lo); b.push(hi); off.push(o - lo);
    }
    this.spans = { n: dj.length, dj: Int32Array.from(dj), a: Int32Array.from(a), b: Int32Array.from(b), off: Int32Array.from(off), h: Float32Array.from(hs) };
  }
  /** A job with more than one bit: changes = [{ at: move index where the bit is changed, tool }]. */
  setToolChanges(changes = []) { this.tool0 = this.tool; this.toolChanges = changes.filter(c => c && c.tool && c.at > 0).sort((a, b) => a.at - b.at); this.reset(); }
  reset() { if (this.tool0 && this.tool !== this.tool0) this.setTool(this.tool0); this.h.fill(this.box.top); this.done = 0; this.dirty = true; this.minTouched = this.box.top; this.full = true; this.clearDirty(); }
  /** Rows changed since the last clearDirty() (for cheap partial mesh updates); `full` means everything. */
  clearDirty() { this.dj0 = Infinity; this.dj1 = -Infinity; this.dirty = false; }

  /**
   * Cut along feed moves of a parsed toolpath up to `to` (exclusive end index). With `budgetMs` it stops after
   * about that long (check `done`), so a long job can be simulated a slice at a time without freezing the window.
   */
  run(tp, to, budgetMs = Infinity) {
    const end = Math.min(to, tp.n);
    if (end < this.done) this.reset();
    const { cols, rows, h, dx, dy, box } = this;
    let K = this.kernel, SP = this.spans;
    const changes = this.toolChanges || [];
    let ck = 0; while (ck < changes.length && changes[ck].at <= Math.max(1, this.done) && this.tool === changes[ck].tool) ck++;
    let nextAt = ck < changes.length ? changes[ck].at : Infinity;
    const step = Math.min(dx, dy) * 0.5;
    const top = box.top, t0 = budgetMs < Infinity ? performance.now() : 0;
    let i = Math.max(1, this.done);
    for (; i < end; i++) {
      if (i >= nextAt) { this.setTool(changes[ck].tool); K = this.kernel; SP = this.spans; ck++; nextAt = ck < changes.length ? changes[ck].at : Infinity; }
      if (t0 && (i & 63) === 0 && performance.now() - t0 > budgetMs) break;
      if (tp.kind[i] === 0) continue; // rapids are assumed clear of the material
      const x0 = tp.x[i - 1], y0 = tp.y[i - 1], z0 = tp.z[i - 1], x1 = tp.x[i], y1 = tp.y[i], z1 = tp.z[i];
      if (z0 >= top && z1 >= top) continue;
      const L = Math.hypot(x1 - x0, y1 - y0), ns = Math.max(1, Math.ceil(L / step));
      let pci = NaN, pcj = NaN, pz = Infinity;
      for (let s = 0; s <= ns; s++) {
        const t = s / ns, x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t, z = z0 + (z1 - z0) * t;
        if (z >= top) continue;
        const ci = Math.round((x - box.x0) / dx), cj = Math.round((y - box.y0) / dy);
        if (ci === pci && cj === pcj && z >= pz) continue;   // same cell, no deeper: nothing new to cut
        pci = ci; pcj = cj; pz = z;
        if (ci < -K.n || cj < -K.n || ci > cols + K.n || cj > rows + K.n) continue;
        if (cj - K.n < this.dj0) this.dj0 = cj - K.n;
        if (cj + K.n > this.dj1) this.dj1 = cj + K.n;
        for (let r = 0; r < SP.n; r++) {
          const jj = cj + SP.dj[r]; if (jj < 0 || jj >= rows) continue;
          const a = Math.max(SP.a[r], -ci), b = Math.min(SP.b[r], cols - 1 - ci); if (a > b) continue;
          const base = jj * cols + ci, o = SP.off[r];
          for (let d = a; d <= b; d++) { const v = z + SP.h[o + d]; if (v < h[base + d]) h[base + d] = v; }
        }
        if (z < this.minTouched) this.minTouched = z;
      }
    }
    this.done = i >= end ? end : i;
    this.dirty = true;
  }
  /** Height at a G-code position (for tests and readouts). */
  heightAt(x, y) {
    const ci = Math.round((x - this.box.x0) / this.dx), cj = Math.round((y - this.box.y0) / this.dy);
    if (ci < 0 || cj < 0 || ci >= this.cols || cj >= this.rows) return this.box.top;
    return this.h[cj * this.cols + ci];
  }
}
