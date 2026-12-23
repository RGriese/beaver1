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
  setTool(tool) { this.tool = tool; this.kernel = toolKernel(tool, Math.min(this.dx, this.dy)); }
  reset() { this.h.fill(this.box.top); this.done = 0; this.dirty = true; this.minTouched = this.box.top; this.full = true; this.clearDirty(); }
  /** Rows changed since the last clearDirty() (for cheap partial mesh updates); `full` means everything. */
  clearDirty() { this.dj0 = Infinity; this.dj1 = -Infinity; this.dirty = false; }

  /** Cut along feed moves of a parsed toolpath from point index `from` up to `to` (exclusive end index). */
  run(tp, to) {
    const end = Math.min(to, tp.n);
    if (end < this.done) this.reset();
    const { cols, rows, h, dx, dy, box } = this, K = this.kernel, kn = K.h.length;
    const step = Math.min(dx, dy) * 0.5;
    const top = box.top;
    for (let i = Math.max(1, this.done); i < end; i++) {
      if (tp.kind[i] === 0) continue; // rapids are assumed clear of the material
      const x0 = tp.x[i - 1], y0 = tp.y[i - 1], z0 = tp.z[i - 1], x1 = tp.x[i], y1 = tp.y[i], z1 = tp.z[i];
      if (z0 >= top && z1 >= top) continue;
      const L = Math.hypot(x1 - x0, y1 - y0), ns = Math.max(1, Math.ceil(L / step));
      for (let s = 0; s <= ns; s++) {
        const t = s / ns, x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t, z = z0 + (z1 - z0) * t;
        if (z >= top) continue;
        const ci = Math.round((x - box.x0) / dx), cj = Math.round((y - box.y0) / dy);
        if (ci < -K.n || cj < -K.n || ci > cols + K.n || cj > rows + K.n) continue;
        if (cj - K.n < this.dj0) this.dj0 = cj - K.n;
        if (cj + K.n > this.dj1) this.dj1 = cj + K.n;
        for (let k = 0; k < kn; k++) {
          const ii = ci + K.di[k], jj = cj + K.dj[k];
          if (ii < 0 || jj < 0 || ii >= cols || jj >= rows) continue;
          const v = z + K.h[k], idx = jj * cols + ii;
          if (v < h[idx]) h[idx] = v;
        }
        if (z < this.minTouched) this.minTouched = z;
      }
    }
    this.done = end;
    this.dirty = true;
  }
  /** Height at a G-code position (for tests and readouts). */
  heightAt(x, y) {
    const ci = Math.round((x - this.box.x0) / this.dx), cj = Math.round((y - this.box.y0) / this.dy);
    if (ci < 0 || cj < 0 || ci >= this.cols || cj >= this.rows) return this.box.top;
    return this.h[cj * this.cols + ci];
  }
}
