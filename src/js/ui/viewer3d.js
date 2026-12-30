// 3D toolpath viewer for the router workspace (three.js): toolpath lines coloured by depth, rapids,
// a simulated carved block of material, the cutter, axes and preset views. Renders on demand.
import * as THREE from '../../vendor/three/three.module.js';
import { OrbitControls } from '../../vendor/three/OrbitControls.js';
import { StockSim } from '../core/stocksim.js';

const VIEWS = {
  iso: { dir: [0.75, -1.25, 1.05] },
  top: { dir: [0, -0.0001, 1] },
  front: { dir: [0, -1, 0.0001] },
  right: { dir: [1, 0, 0.0001] },
};

export class Viewer3D {
  constructor(container) {
    this.el = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setClearColor(0x1b1e23);
    container.append(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-100, 100, 100, -100, -10000, 10000);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    this.controls.addEventListener('change', () => this.render());
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8); sun.position.set(-0.6, -0.4, 1); this.scene.add(sun);
    const fill = new THREE.DirectionalLight(0xffffff, 0.5); fill.position.set(0.8, 0.6, 0.5); this.scene.add(fill);
    this.root = new THREE.Group(); this.scene.add(this.root);
    this.axes = makeAxes(20); this.scene.add(this.axes);
    this.tool = new THREE.Group(); this.scene.add(this.tool); this.tool.visible = false;
    this.opts = { lines: true, stock: true, rapids: true };
    this.zScale = 1;
    this.view = 'iso';
    this.index = 0;
    // without graphics acceleration (drawing done by the processor) the carved material is kept lighter, so it stays quick
    try { const gl = this.renderer.getContext(), d = gl.getExtension('WEBGL_debug_renderer_info'); this.gpuName = d ? String(gl.getParameter(d.UNMASKED_RENDERER_WEBGL) || '') : ''; } catch { this.gpuName = ''; }
    this.softwareGL = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(this.gpuName);
    this.simNote = document.createElement('div'); this.simNote.className = 'rt-simnote'; this.simNote.style.display = 'none'; container.append(this.simNote);
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(container);
    this.resize();
  }

  resize() {
    const w = Math.max(10, this.el.clientWidth), h = Math.max(10, this.el.clientHeight);
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + 'px'; this.renderer.domElement.style.height = h + 'px';
    this.aspect = w / h;
    this.applyFrustum();
    this.render();
  }
  applyFrustum() {
    const s = this.frustum || 100, a = this.aspect || 1;
    Object.assign(this.camera, { left: -s * a, right: s * a, top: s, bottom: -s });
    this.camera.updateProjectionMatrix();
  }
  render() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => { this.pending = false; this.renderer.render(this.scene, this.camera); });
  }

  /** job: { tp (parseToolpath), stock: {x0,y0,x1,y1,top,bottom}, tool } */
  setJob(job, { keepView = false } = {}) {
    this.clear();
    this.job = job;
    if (!job || !job.tp || job.tp.n < 2) { this.render(); return; }
    const tp = job.tp;
    this.buildLines(tp);
    this.stock = job.stock || autoStock(tp, job.tool);
    this.carveDepth = Math.max(0.3, Math.min(this.stock.top - this.stock.bottom, this.stock.top - Math.min(0, tp.cutBounds.minZ)));
    // up to 2.5 million cells: 300 dpi (0.085 mm) on a piece up to about 150 x 140 mm
    this.sim = new StockSim(this.stock, job.tool, { maxCells: this.softwareGL ? 7e5 : 2.5e6 });
    this.frameCost = 0; this.awaySum = 0; this.pumpEnd = 0; this.simStart = 0;
    if (job.toolChanges?.length) this.sim.setToolChanges(job.toolChanges);   // a second bit for a later layer
    this.buildStock();
    this.buildTool(job.tool);
    this.setIndex(tp.n, { full: true });
    if (!keepView) this.setView(this.view);
    this.applyVisibility();
  }
  clear() {
    for (const o of [...this.root.children]) { this.root.remove(o); o.traverse?.(c => { c.geometry?.dispose(); [].concat(c.material || []).forEach(m => m.dispose()); }); }
    this.lines = this.linesDone = this.rapids = this.trail = this.pendingLines = this.stockMesh = this.stockBox = null; this.dense = false;
    if (this.simNote) this.simNote.style.display = 'none';
    this.tool.clear(); this.tool.visible = false;
    clearTimeout(this.simT); clearTimeout(this.meshT);
    this.job = null; this.sim = null;
  }

  buildLines(tp) {
    const n = tp.n;
    let zmin = 0, zmax = 0;
    for (let i = 0; i < n; i++) { if (tp.z[i] < zmin) zmin = tp.z[i]; if (tp.z[i] > zmax) zmax = tp.z[i]; }
    const feedIdx = [], rapidIdx = [];
    for (let i = 1; i < n; i++) (tp.kind[i] === 0 ? rapidIdx : feedIdx).push(i);
    const mk = (idx, colorFn) => {
      const pos = new Float32Array(idx.length * 6), col = new Float32Array(idx.length * 6);
      idx.forEach((i, k) => {
        pos.set([tp.x[i - 1], tp.y[i - 1], tp.z[i - 1], tp.x[i], tp.y[i], tp.z[i]], k * 6);
        colorFn(tp.z[i - 1], col, k * 6); colorFn(tp.z[i], col, k * 6 + 3);
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      return g;
    };
    const depthColor = (z, out, o) => {
      // above the material: grey-blue; in the material: cyan (shallow) → violet (deep)
      if (z > 0.001) { out[o] = 0.45; out[o + 1] = 0.55; out[o + 2] = 0.7; return; }
      const t = zmin < 0 ? Math.min(1, z / zmin) : 0;
      out[o] = 0.15 + 0.6 * t; out[o + 1] = 0.85 - 0.65 * t; out[o + 2] = 0.95 - 0.1 * t;
    };
    const geo = mk(feedIdx, depthColor);
    this.lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.28, depthWrite: false }));
    this.linesDone = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true }));
    this.linesDone.renderOrder = 2;
    this.rapids = new THREE.LineSegments(mk(rapidIdx, (z, out, o) => { out[o] = 0.95; out[o + 1] = 0.3; out[o + 2] = 0.25; }), new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.6 }));
    this.feedIdx = Int32Array.from(feedIdx); this.rapidIdx = Int32Array.from(rapidIdx);
    this.zRange = [zmin, zmax];
    // a carving made of thousands of close lines (high resolution, 3D): drawn over the wood they hide the carving,
    // so then the preview shows the carved wood with a short trail behind the bit instead
    const cum = this.feedCum = new Float64Array(feedIdx.length + 1);
    feedIdx.forEach((i, k) => { cum[k + 1] = cum[k] + Math.hypot(tp.x[i] - tp.x[i - 1], tp.y[i] - tp.y[i - 1]); });
    const cb = tp.cutBounds, area = Math.max(1, (cb.maxX - cb.minX) * (cb.maxY - cb.minY));
    this.dense = feedIdx.length > 4000 && area / Math.max(1e-6, cum[feedIdx.length]) < 0.8;
    this.trailLen = Math.max(20, 2 * (cb.maxX - cb.minX));
    // views of the same lines (shared buffers, own draw range): the trail behind the bit, and the part of the job
    // the material preview has not carved yet, so the view shows the whole design at once and never sits empty
    const share = () => { const g = new THREE.BufferGeometry(); g.setAttribute('position', geo.getAttribute('position')); g.setAttribute('color', geo.getAttribute('color')); return g; };
    this.trail = new THREE.LineSegments(share(), new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, depthWrite: false }));
    this.trail.renderOrder = 3; this.trail.visible = false;
    this.pendingLines = new THREE.LineSegments(share(), new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.6, depthTest: false, depthWrite: false }));
    this.pendingLines.renderOrder = 2; this.pendingLines.visible = false;
    this.root.add(this.lines, this.linesDone, this.rapids, this.trail, this.pendingLines);
  }

  buildStock() {
    const S = this.sim, b = this.stock;
    // a grid of vertices built straight into typed arrays (quick even for millions of cells). Mesh rows go
    // top → bottom: mesh row r is sim row rows-1-r. It starts as uncut material at the top of the stock.
    const { cols, rows } = S, W = b.x1 - b.x0, H = b.y1 - b.y0;
    const pos = new Float32Array(cols * rows * 3), col = new Float32Array(cols * rows * 3);
    for (let r = 0; r < rows; r++) {
      const y = b.y1 - r * H / (rows - 1);
      for (let i = 0; i < cols; i++) {
        const o = (r * cols + i) * 3;
        pos[o] = b.x0 + i * W / (cols - 1); pos[o + 1] = y; pos[o + 2] = b.top;
        col[o] = 0.86; col[o + 1] = 0.69; col[o + 2] = 0.47;
      }
    }
    const idx = new Uint32Array((cols - 1) * (rows - 1) * 6);
    for (let r = 0, k = 0; r < rows - 1; r++) for (let i = 0; i < cols - 1; i++) {
      const p = r * cols + i, q = p + cols;
      idx[k++] = p; idx[k++] = q; idx[k++] = p + 1; idx[k++] = q; idx[k++] = q + 1; idx[k++] = p + 1;
    }
    const g = new THREE.BufferGeometry();
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    // carving only goes down inside the block, so the block's sphere holds it (not recomputed on every update)
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, (b.top + b.bottom) / 2), Math.hypot(W, H, b.top - b.bottom) / 2);
    S.full = false;
    // flat shading: the GPU works out the facet normals, so carving updates never recompute normals
    this.stockMesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, side: THREE.DoubleSide, flatShading: true }));
    const T = b.top, B = b.bottom, wood = new THREE.MeshStandardMaterial({ color: 0xc9a26b, roughness: 0.95, transparent: true });
    this.woodMat = wood;
    const hidden = new THREE.MeshBasicMaterial({ visible: false });
    const box = new THREE.Mesh(new THREE.BoxGeometry(b.x1 - b.x0, b.y1 - b.y0, Math.max(0.1, T - B - 0.02)), [wood, wood, wood, wood, hidden, wood]);
    box.position.set((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, (T + B) / 2 - 0.01);
    this.stockBox = box;
    this.root.add(this.stockMesh, box, this.makeBed(this.job.bed, B - 0.05));
  }
  /** The machine's work area (e.g. 400 x 400 mm) as a grid on the bed, X0 Y0 at its front-left corner. */
  makeBed(bed, z) {
    const W = bed?.w || 400, H = bed?.h || 400, g = new THREE.Group(), pts = [], major = [];
    for (let x = 0; x <= W + 1e-6; x += 10) ((x % 50) ? pts : major).push(x, 0, z, x, H, z);
    for (let y = 0; y <= H + 1e-6; y += 10) ((y % 50) ? pts : major).push(0, y, z, W, y, z);
    const seg = (arr, color) => { const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3)); return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color })); };
    g.add(seg(pts, 0x262b31), seg(major, 0x353b44), seg([0, 0, z, W, 0, z, W, 0, z, W, H, z, W, H, z, 0, H, z, 0, H, z, 0, 0, z], 0x5b6573));
    const cv = document.createElement('canvas'); cv.width = 512; cv.height = 64;
    const x = cv.getContext('2d'); x.fillStyle = '#7d8896'; x.font = '36px sans-serif'; x.textBaseline = 'middle'; x.fillText(`Work area ${W} × ${H} mm`, 4, 32);
    const sp = new THREE.Mesh(new THREE.PlaneGeometry(W * 0.3, W * 0.0375), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(cv), transparent: true, depthWrite: false }));
    sp.position.set(W * 0.15 + 2, H + W * 0.025, z);
    g.add(sp);
    return g;
  }
  updateStockMesh() {
    const S = this.sim, b = this.stock, m = this.stockMesh; if (!S || !m) return;
    const pos = m.geometry.attributes.position, col = m.geometry.attributes.color;
    const top = b.top, bottom = b.bottom, depth = this.carveDepth || Math.max(0.1, top - bottom);
    // only the sim rows touched since the last update (or all of them after a reset)
    const j0 = S.full ? 0 : Math.max(0, S.dj0), j1 = S.full ? S.rows - 1 : Math.min(S.rows - 1, S.dj1);
    if (j1 < j0) { S.clearDirty(); this.render(); return; }
    for (let j = j0; j <= j1; j++) {
      const r = S.rows - 1 - j; // plane row r = sim row j (Y up)
      for (let i = 0; i < S.cols; i++) {
        const v = r * S.cols + i;
        const z = S.h[j * S.cols + i];
        const through = z <= bottom + 1e-3;
        pos.setZ(v, Math.max(bottom, z));
        // wood: lighter on the surface, warmer and darker where carved; through-cuts dark
        const t = Math.min(1, (top - z) / depth);
        if (through) col.setXYZ(v, 0.16, 0.17, 0.19);
        else if (t <= 1e-4) col.setXYZ(v, 0.86, 0.69, 0.47);
        else col.setXYZ(v, 0.8 - 0.36 * t, 0.61 - 0.33 * t, 0.4 - 0.24 * t);
      }
    }
    const r0 = S.rows - 1 - j1, n = (j1 - j0 + 1) * S.cols;
    for (const a of [pos, col]) { a.clearUpdateRanges(); a.addUpdateRange(r0 * S.cols * 3, n * 3); a.needsUpdate = true; }
    S.full = false; S.clearDirty();
    this.render();
  }

  buildTool(tool) {
    this.tool.clear();
    const R = (+tool.dia || 3.175) / 2, steel = new THREE.MeshStandardMaterial({ color: 0xe3e8ee, metalness: 0.25, roughness: 0.35 });
    let tip;
    if (tool.type === 'vbit') {
      const h = Math.max(0.5, (R - (tool.tip || 0) / 2) / Math.tan((+tool.angle || 60) / 2 * Math.PI / 180));
      tip = new THREE.Mesh(new THREE.CylinderGeometry(R, Math.max(0.01, (tool.tip || 0) / 2), h, 32), steel); tip.rotation.x = Math.PI / 2; tip.position.z = h / 2;
      this.toolLen = h;
    } else {
      const fl = Math.max(4, R * 4);
      tip = new THREE.Group();
      const body = new THREE.Mesh(new THREE.CylinderGeometry(R, R, tool.type === 'ball' ? fl - R : fl, 32), steel); body.rotation.x = Math.PI / 2;
      body.position.z = tool.type === 'ball' ? R + (fl - R) / 2 : fl / 2; tip.add(body);
      if (tool.type === 'ball') { const s = new THREE.Mesh(new THREE.SphereGeometry(R, 32, 16), steel); s.position.z = R; tip.add(s); }
      this.toolLen = fl;
    }
    const shank = new THREE.Mesh(new THREE.CylinderGeometry(Math.max(R, 1.6), Math.max(R, 1.6), 18, 24), new THREE.MeshStandardMaterial({ color: 0xaab3bd, metalness: 0.25, roughness: 0.45 }));
    shank.rotation.x = Math.PI / 2; shank.position.z = this.toolLen + 9;
    this.tool.add(tip, shank);
  }
  setToolPos(x, y, z) { this.tool.position.set(x, y, z * this.zScale); this.tool.visible = true; this.render(); }
  /** Exaggerate Z so shallow carvings are easy to read in the side views. */
  setZScale(k) {
    const p = this.tool.position, z = p.z / this.zScale;
    this.zScale = k; this.root.scale.z = k; this.tool.scale.z = k; p.z = z * k;
    this.setView(this.view);
  }

  /** Show the job up to point index i (playback / live progress). */
  setIndex(i, { full = false } = {}) {
    const tp = this.job?.tp; if (!tp) return;
    i = Math.max(1, Math.min(tp.n, Math.round(i)));
    this.index = i;
    const fd = lowerBound(this.feedIdx, i), rd = lowerBound(this.rapidIdx, i);
    this.linesDone.geometry.setDrawRange(0, fd * 2);
    this.rapids.geometry.setDrawRange(0, (full || i >= tp.n ? this.rapidIdx.length : rd) * 2);
    this.lines.visible = this.opts.lines && i < tp.n;
    this.updateTrail();
    if (this.sim) { this.simTarget = i; this.simFull = full; this.pumpSim(); }
    const k = Math.min(tp.n - 1, i - 1 + (i < tp.n ? 1 : 0));
    if (i < tp.n) this.setToolPos(tp.x[k], tp.y[k], tp.z[k]); else { this.tool.visible = this.liveTool || false; this.render(); }
  }
  /** With the toolpath hidden on a dense carving, the last couple of rows the bit cut, so you can see where it is. */
  updateTrail() {
    const T = this.trail, n = this.job?.tp?.n || 0; if (!T) return;
    T.visible = this.dense && !this.opts.lines && this.index < n;
    if (!T.visible) return;
    const fd = lowerBound(this.feedIdx, this.index), s = lowerBound(this.feedCum, this.feedCum[fd] - this.trailLen);
    T.geometry.setDrawRange(Math.min(s, fd) * 2, Math.max(0, fd - s) * 2);
  }
  /** Carve the preview material up to simTarget a slice at a time, so the window stays responsive. */
  pumpSim() {
    clearTimeout(this.simT);
    const S = this.sim, tp = this.job?.tp; if (!S || !tp) return;
    const target = Math.min(this.simTarget, tp.n), t0 = performance.now();
    // time the window spent elsewhere since the last slice, mostly drawing the material: where drawing is slow
    // (no graphics acceleration) the material is redrawn less often, so most of the time goes into carving it
    if (this.pumpEnd) this.awaySum += Math.min(2000, t0 - this.pumpEnd);
    S.run(tp, target, this.liveTool ? 8 : 40);   // during a real job keep the main thread free for streaming
    const now = performance.now(), gap = this.liveTool ? 1000 : Math.max(120, 3 * this.frameCost);
    clearTimeout(this.meshT);
    const redraw = () => { this.lastMesh = performance.now(); this.frameCost = this.awaySum; this.awaySum = 0; this.updatePending(); this.updateStockMesh(); };
    if (S.done < target) {
      this.simT = setTimeout(() => this.pumpSim(), 0);
      if (now - (this.lastMesh || 0) > gap) redraw();
      this.showSimProgress(target);
      this.pumpEnd = performance.now();
      return;
    }
    this.pumpEnd = 0; this.awaySum = 0;
    if (this.simFull || target >= tp.n || now - (this.lastMesh || 0) > gap) redraw();
    else this.meshT = setTimeout(redraw, gap);
    this.showSimProgress(target);
  }
  /** With the toolpath hidden on a dense carving: the lines the material preview has not carved yet. */
  updatePending() {
    const P = this.pendingLines, S = this.sim, n = this.job?.tp?.n || 0; if (!P) return;
    const target = Math.min(this.simTarget ?? n, n);
    P.visible = !!S && this.dense && !this.opts.lines && this.opts.stock && S.done < target;
    if (!P.visible) return;
    const a = lowerBound(this.feedIdx, Math.max(1, S.done)), b = lowerBound(this.feedIdx, target);
    P.geometry.setDrawRange(a * 2, Math.max(0, b - a) * 2);
  }
  /** "Building the 3D preview… 40 %" while the material takes more than a moment to carve. */
  showSimProgress(target) {
    const S = this.sim, el = this.simNote; if (!el) return;
    if (!S || S.done >= target || this.liveTool) { el.style.display = 'none'; this.simStart = 0; return; }
    const now = performance.now(); if (!this.simStart) this.simStart = now;
    if (now - this.simStart < 400) return;
    const n = this.job.tp.n;
    el.textContent = 'Building the 3D preview' + (target >= n ? ` … ${Math.floor(100 * S.done / Math.max(1, target))} %` : ' …');
    el.style.display = '';
  }
  /** True while the preview material is still being carved. */
  get simBusy() { return !!(this.sim && this.job?.tp && this.sim.done < Math.min(this.simTarget, this.job.tp.n)); }
  setOptions(o) { Object.assign(this.opts, o); this.applyVisibility(); }
  applyVisibility() {
    if (this.lines) {
      this.lines.visible = this.opts.lines && this.index < (this.job?.tp?.n || 0); this.linesDone.visible = this.opts.lines; this.rapids.visible = this.opts.lines && this.opts.rapids;
      // over the carved material the path is drawn lighter so the carving stays readable
      const m = this.linesDone.material, over = this.opts.stock;
      m.transparent = over; m.opacity = over ? 0.45 : 1; m.depthWrite = !over; m.needsUpdate = true;
    }
    if (this.stockMesh) { this.stockMesh.visible = this.opts.stock; this.stockBox.visible = this.opts.stock; }
    this.updateTrail(); this.updatePending();
    this.render();
  }

  bounds() {
    const b = new THREE.Box3();
    if (this.stock) { b.expandByPoint(new THREE.Vector3(this.stock.x0, this.stock.y0, this.stock.bottom)); b.expandByPoint(new THREE.Vector3(this.stock.x1, this.stock.y1, this.stock.top)); }
    const tp = this.job?.tp;
    if (tp) { const c = tp.cutBounds; b.expandByPoint(new THREE.Vector3(c.minX, c.minY, c.minZ)); b.expandByPoint(new THREE.Vector3(c.maxX, c.maxY, Math.max(c.maxZ, 5))); }
    if (b.isEmpty()) { b.expandByPoint(new THREE.Vector3(0, 0, -10)); b.expandByPoint(new THREE.Vector3(100, 100, 10)); }
    return b;
  }
  setView(name = 'iso') {
    this.view = name;
    const b = this.bounds();
    b.min.z *= this.zScale; b.max.z *= this.zScale;
    const c = b.getCenter(new THREE.Vector3()), r = b.getSize(new THREE.Vector3()).length() / 2 || 50;
    const d = new THREE.Vector3(...VIEWS[name].dir).normalize();
    this.camera.position.copy(c).addScaledVector(d, r * 4);
    this.controls.target.copy(c);
    // looking from the front or side, see through the block so the cut path inside it shows
    if (this.woodMat) { const see = name === 'front' || name === 'right'; this.woodMat.opacity = see ? 0.25 : 1; this.woodMat.depthWrite = !see; this.woodMat.needsUpdate = true; }
    this.camera.lookAt(c);
    this.camera.updateMatrixWorld();
    // fit the box's projected outline (including the axes at the origin) into the view
    let hx = 1, hy = 1;
    const cc = c.clone().applyMatrix4(this.camera.matrixWorldInverse);
    const pts = [];
    for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) pts.push(new THREE.Vector3(x, y, z));
    pts.push(new THREE.Vector3(0, 0, 0));
    for (const p of pts) { p.applyMatrix4(this.camera.matrixWorldInverse); hx = Math.max(hx, Math.abs(p.x - cc.x)); hy = Math.max(hy, Math.abs(p.y - cc.y)); }
    this.frustum = Math.max(hy, hx / (this.aspect || 1)) * 1.1;
    this.camera.zoom = 1;
    this.applyFrustum();
    this.controls.update();
    this.render();
  }
  dispose() { this.ro.disconnect(); this.clear(); this.renderer.dispose(); this.renderer.domElement.remove(); this.simNote?.remove(); }
}

function lowerBound(arr, v) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; } return lo; }

export function autoStock(tp, tool) {
  const c = tp.cutBounds, R = (+tool?.dia || 3) / 2 + 5;
  const minZ = Math.min(-1, c.minZ);
  return { x0: c.minX - R, y0: c.minY - R, x1: c.maxX + R, y1: c.maxY + R, top: 0, bottom: Math.min(minZ - 3, -6) };
}

function makeAxes(len) {
  const g = new THREE.Group();
  const add = (dir, color, label) => {
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(...dir).multiplyScalar(len)]);
    g.add(new THREE.Line(geo, new THREE.LineBasicMaterial({ color, depthTest: false })));
    const cv = document.createElement('canvas'); cv.width = cv.height = 64;
    const x = cv.getContext('2d'); x.fillStyle = '#' + color.toString(16).padStart(6, '0'); x.font = 'bold 48px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(label, 32, 34);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), depthTest: false }));
    sp.position.copy(new THREE.Vector3(...dir).multiplyScalar(len * 1.25)); sp.scale.set(len * 0.35, len * 0.35, 1);
    g.add(sp);
  };
  add([1, 0, 0], 0xff5a52, 'X'); add([0, 1, 0], 0x4cd964, 'Y'); add([0, 0, 1], 0x4c8dff, 'Z');
  g.renderOrder = 10;
  return g;
}

/** Use the 3D viewer when WebGL works; otherwise a 2D canvas viewer with the same methods. */
export function createViewer(container) {
  try { return new Viewer3D(container); }
  catch (e) { console.warn('3D preview unavailable, using the 2D toolpath view:', e.message); return new Viewer2D(container); }
}

const PROJ = {
  top: (x, y, z) => [x, y], front: (x, y, z) => [x, z], right: (x, y, z) => [y, z],
  iso: (x, y, z) => [(x - y) * 0.866, (x + y) * 0.5 + z],
};
/** Fallback toolpath view on a 2D canvas: no material simulation, but every view and the playback work. */
export class Viewer2D {
  constructor(container) {
    this.el = container; this.is2D = true;
    this.cv = document.createElement('canvas'); this.cv.style.display = 'block'; container.append(this.cv);
    this.note = document.createElement('div'); this.note.className = 'rt-2d-note';
    this.note.textContent = 'Simple 2D view: 3D graphics (WebGL) are not available on this computer. Toolpaths can still be created, saved and run.';
    container.append(this.note);
    this.opts = { lines: true, stock: true, rapids: true }; this.view = 'top'; this.index = 0; this.zScale = 1; this.liveTool = false;
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(container); this.resize();
  }
  resize() { const r = window.devicePixelRatio || 1, w = Math.max(10, this.el.clientWidth), h = Math.max(10, this.el.clientHeight); this.cv.width = w * r; this.cv.height = h * r; this.cv.style.width = w + 'px'; this.cv.style.height = h + 'px'; this.render(); }
  setJob(job) { this.job = job && job.tp && job.tp.n > 1 ? job : null; this.stock = this.job ? (job.stock || autoStock(job.tp, job.tool)) : null; this.index = this.job ? this.job.tp.n : 0; this.tool = null; this.render(); }
  setIndex(i) { if (!this.job) return; this.index = Math.max(1, Math.min(this.job.tp.n, Math.round(i))); const tp = this.job.tp, k = this.index - 1; this.tool = this.index < tp.n ? [tp.x[k], tp.y[k], tp.z[k]] : null; this.render(); }
  setToolPos(x, y, z) { this.tool = [x, y, z]; this.render(); }
  setView(v = 'top') { this.view = v; this.render(); }
  setOptions(o) { Object.assign(this.opts, o); this.render(); }
  setZScale(k) { this.zScale = k; this.render(); }
  render() {
    if (this.pending) return; this.pending = true;
    requestAnimationFrame(() => { this.pending = false; this.draw(); });
  }
  draw() {
    const c = this.cv.getContext('2d'), W = this.cv.width, H = this.cv.height;
    c.fillStyle = '#1b1e23'; c.fillRect(0, 0, W, H);
    if (!this.job) return;
    const tp = this.job.tp, P = PROJ[this.view] || PROJ.top, zs = this.zScale, b = this.stock;
    const pr = (x, y, z) => P(x, y, z * zs);
    // fit the material box and the path
    let a0 = Infinity, b0 = Infinity, a1 = -Infinity, b1 = -Infinity;
    const grow = ([u, v]) => { if (u < a0) a0 = u; if (u > a1) a1 = u; if (v < b0) b0 = v; if (v > b1) b1 = v; };
    for (const x of [b.x0, b.x1]) for (const y of [b.y0, b.y1]) for (const z of [b.top, b.bottom]) grow(pr(x, y, z));
    const cb = tp.cutBounds; for (const x of [cb.minX, cb.maxX]) for (const y of [cb.minY, cb.maxY]) for (const z of [cb.minZ, cb.maxZ]) grow(pr(x, y, z));
    const s = Math.min(W / (a1 - a0 || 1), H / (b1 - b0 || 1)) * 0.88, ox = (W - (a1 - a0) * s) / 2 - a0 * s, oy = (H + (b1 - b0) * s) / 2 + b0 * s;
    const X = ([u, v]) => [ox + u * s, oy - v * s];
    // material outline
    if (this.opts.stock) {
      c.strokeStyle = '#c9a26b'; c.lineWidth = Math.max(1, s * 0.3); c.fillStyle = 'rgba(201,162,107,0.12)';
      const corners = this.view === 'top' ? [[b.x0, b.y0, 0], [b.x1, b.y0, 0], [b.x1, b.y1, 0], [b.x0, b.y1, 0]]
        : this.view === 'front' ? [[b.x0, 0, b.top], [b.x1, 0, b.top], [b.x1, 0, b.bottom], [b.x0, 0, b.bottom]]
        : this.view === 'right' ? [[0, b.y0, b.top], [0, b.y1, b.top], [0, b.y1, b.bottom], [0, b.y0, b.bottom]]
        : [[b.x0, b.y0, b.top], [b.x1, b.y0, b.top], [b.x1, b.y1, b.top], [b.x0, b.y1, b.top]];
      c.beginPath(); corners.forEach((p, i) => { const [x, y] = X(pr(...p)); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.closePath(); c.fill(); c.stroke();
    }
    // toolpath: feeds coloured by depth, rapids red; the part not reached yet is faded
    let zmin = 0; for (let i = 0; i < tp.n; i++) if (tp.z[i] < zmin) zmin = tp.z[i];
    const col = z => { if (z > 0.001) return [115, 140, 180]; const t = zmin < 0 ? Math.min(1, z / zmin) : 0; return [40 + 150 * t, 215 - 165 * t, 240 - 25 * t]; };
    c.lineWidth = Math.max(1, (window.devicePixelRatio || 1));
    for (let i = 1; i < tp.n; i++) {
      const rapid = tp.kind[i] === 0;
      if (rapid ? !(this.opts.lines && this.opts.rapids) : !this.opts.lines) continue;
      const done = i < this.index, [r, g, bl] = rapid ? [240, 80, 65] : col(tp.z[i]);
      c.strokeStyle = `rgba(${r | 0},${g | 0},${bl | 0},${done ? (rapid ? 0.6 : 1) : 0.15})`;
      const [x0, y0] = X(pr(tp.x[i - 1], tp.y[i - 1], tp.z[i - 1])), [x1, y1] = X(pr(tp.x[i], tp.y[i], tp.z[i]));
      c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke();
    }
    // origin and axes
    const [zx, zy] = X(pr(0, 0, 0)), L = 40 * (window.devicePixelRatio || 1), ax = { top: [['X', 1, 0, '#ff5a52'], ['Y', 0, 1, '#4cd964']], front: [['X', 1, 0, '#ff5a52'], ['Z', 0, 1, '#4c8dff']], right: [['Y', 1, 0, '#4cd964'], ['Z', 0, 1, '#4c8dff']], iso: [['X', 0.866, 0.5, '#ff5a52'], ['Y', -0.866, 0.5, '#4cd964'], ['Z', 0, 1, '#4c8dff']] }[this.view];
    c.font = `${12 * (window.devicePixelRatio || 1)}px sans-serif`;
    for (const [n, dx, dy, colr] of ax) { c.strokeStyle = c.fillStyle = colr; c.beginPath(); c.moveTo(zx, zy); c.lineTo(zx + dx * L, zy - dy * L); c.stroke(); c.fillText(n, zx + dx * L * 1.15 - 4, zy - dy * L * 1.15 + 4); }
    if (this.tool) { const [tx, ty] = X(pr(...this.tool)); c.fillStyle = '#ffffff'; c.beginPath(); c.arc(tx, ty, 4 * (window.devicePixelRatio || 1), 0, 7); c.fill(); }
  }
  dispose() { this.ro.disconnect(); this.cv.remove(); this.note.remove(); }
}
