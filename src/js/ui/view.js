// Design canvas: rendering, rulers, zoom/pan, selection & transform handles, drawing tools, node editing.
import * as G from '../core/geom.js';
import { worldPolys, shapeBox, shapesBox, hitTest, makeShape, imageCorners, leaves, localPath } from '../core/shapes.js';
import { PALETTE } from '../core/settings.js';
import { imageBurnMap } from '../core/planner.js';
import { assetGray, cachedGray, burnToRGBA, loadImageElement } from '../core/image.js';
import { units, fmtNum, showMenu } from './dom.js';

const HANDLE = 7;      // px
const ROT_OFF = 22;    // px above the box

export class View {
  constructor(app, wrap) {
    this.app = app;
    this.wrap = wrap;
    this.canvas = wrap.querySelector('#canvas');
    this.rx = wrap.querySelector('#ruler-x');
    this.ry = wrap.querySelector('#ruler-y');
    this.ctx = this.canvas.getContext('2d');
    this.zoom = 2; this.panX = 40; this.panY = 40;
    this.tool = 'select';
    this.drag = null;
    this.hover = null;
    this.draft = null;        // in-progress drawing
    this.nodeSel = null;      // {shapeId, sp, ci, kind}
    this.mouse = { x: 0, y: 0, wx: 0, wy: 0, inside: false };
    this.spaceDown = false;
    this.pathCache = new WeakMap();
    this.imgCache = new Map();
    this.rawImgs = new Map();
    this.previewJob = null;   // optional overlay of planned toolpath
    this.bind();
    new ResizeObserver(() => this.resize()).observe(wrap);
    this.resize();
  }

  // ---------------------------------------------------------------- coordinates
  toScreen(x, y) { return [x * this.zoom + this.panX, y * this.zoom + this.panY]; }
  toWorld(sx, sy) { return [(sx - this.panX) / this.zoom, (sy - this.panY) / this.zoom]; }
  get dev() { return this.app.device; }
  /** world → displayed (machine-style) coordinate for rulers / status */
  dispCoord(x, y) {
    const d = this.dev;
    const right = d.origin === 'tr' || d.origin === 'br', bottom = d.origin === 'bl' || d.origin === 'br';
    return [right ? d.width - x : x, bottom ? d.height - y : y];
  }
  fromDisp(x, y) { return this.dispCoord(x, y); } // symmetric

  resize() {
    const r = this.wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    const RW = 22;
    this.W = Math.max(10, r.width - RW); this.H = Math.max(10, r.height - RW);
    for (const [c, w, hh] of [[this.canvas, this.W, this.H], [this.rx, this.W, RW], [this.ry, RW, this.H]]) {
      c.width = Math.round(w * dpr); c.height = Math.round(hh * dpr); c.style.width = w + 'px'; c.style.height = hh + 'px';
    }
    if (!this._fitted && this.W > 50) { this._fitted = true; this.zoomFit(); }
    this.invalidate();
  }
  invalidate() { if (!this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); }); }

  zoomFit(box) {
    const b = box && G.boxValid(box) ? box : { minX: 0, minY: 0, maxX: this.dev.width, maxY: this.dev.height };
    const w = Math.max(1, b.maxX - b.minX), hh = Math.max(1, b.maxY - b.minY);
    const pad = box ? 60 : 30;
    this.zoom = Math.max(0.05, Math.min((this.W - pad * 2) / w, (this.H - pad * 2) / hh, 200));
    this.panX = (this.W - w * this.zoom) / 2 - b.minX * this.zoom;
    this.panY = (this.H - hh * this.zoom) / 2 - b.minY * this.zoom;
    this.invalidate(); this.app.emitView?.();
  }
  zoomAt(f, sx = this.W / 2, sy = this.H / 2) {
    const [wx, wy] = this.toWorld(sx, sy);
    this.zoom = Math.max(0.05, Math.min(400, this.zoom * f));
    this.panX = sx - wx * this.zoom; this.panY = sy - wy * this.zoom;
    this.invalidate(); this.app.emitView?.();
  }

  setTool(t) {
    if (this.draft && this.tool === 'line') this.finishLine(false);
    this.tool = t; this.draft = null; this.nodeSel = null;
    this.canvas.dataset.tool = t;
    if (t === 'node') this.app.actions.prepareNodeEdit();
    this.app.emit('tool', t);
    this.invalidate();
  }

  // ---------------------------------------------------------------- rendering
  tolerance() { const t = 0.35 / this.zoom; return Math.min(0.5, Math.max(0.004, 2 ** Math.round(Math.log2(t)))); }
  pathFor(polys) {
    let p = this.pathCache.get(polys);
    if (p) return p;
    p = new Path2D();
    for (const poly of polys) {
      const pts = poly.pts; if (!pts.length) continue;
      p.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) p.lineTo(pts[i][0], pts[i][1]);
      if (poly.closed) p.closePath();
    }
    this.pathCache.set(polys, p);
    return p;
  }

  render() {
    const { ctx, dpr, zoom } = this;
    const app = this.app, doc = app.doc, d = this.dev;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#2a2e35';
    ctx.fillRect(0, 0, this.W, this.H);
    // bed
    const [bx, by] = this.toScreen(0, 0);
    ctx.fillStyle = '#fbfbfb';
    ctx.fillRect(bx, by, d.width * zoom, d.height * zoom);
    this.drawGrid();
    ctx.strokeStyle = '#7d8590'; ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(bx) + 0.5, Math.round(by) + 0.5, Math.round(d.width * zoom), Math.round(d.height * zoom));
    // origin corner marker
    const oc = { tl: [0, 0], tr: [d.width, 0], bl: [0, d.height], br: [d.width, d.height] }[d.origin] || [0, d.height];
    const [ox, oy] = this.toScreen(oc[0], oc[1]);
    ctx.fillStyle = '#e5484d'; ctx.beginPath(); ctx.arc(ox, oy, 4, 0, Math.PI * 2); ctx.fill();

    // shapes
    const tol = this.tolerance();
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * this.panX, dpr * this.panY);
    const sel = doc.selection;
    for (const s of doc.shapes) this.drawShape(s, null, tol, sel.has(s.id), s === this.hover);

    // planned toolpath overlay (from preview)
    if (this.previewJob) this.drawToolpathOverlay(this.previewJob);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawSelection();
    if (this.tool === 'node') this.drawNodes();
    this.drawJobOrigin();
    this.drawLaserPos();
    this.drawDraft();
    this.drawRulers();
  }

  drawGrid() {
    const { ctx, zoom } = this, d = this.dev;
    let step = this.app.prefs.grid || 10;
    while (step * zoom < 8) step *= 5;
    const major = step * 5;
    const [x0, y0] = this.toWorld(0, 0), [x1, y1] = this.toWorld(this.W, this.H);
    const lx0 = Math.max(0, x0), lx1 = Math.min(d.width, x1), ly0 = Math.max(0, y0), ly1 = Math.min(d.height, y1);
    if (lx1 <= lx0 || ly1 <= ly0) return;
    ctx.lineWidth = 1;
    for (const [s, col] of [[step, '#ececec'], [major, '#d9d9d9']]) {
      ctx.strokeStyle = col; ctx.beginPath();
      // grid anchored to the machine origin
      const right = d.origin === 'tr' || d.origin === 'br', bottom = d.origin === 'bl' || d.origin === 'br';
      const offX = right ? d.width % s : 0, offY = bottom ? d.height % s : 0;
      for (let x = Math.ceil((lx0 - offX) / s) * s + offX; x <= lx1; x += s) { const sx = Math.round(x * zoom + this.panX) + 0.5; ctx.moveTo(sx, ly0 * zoom + this.panY); ctx.lineTo(sx, ly1 * zoom + this.panY); }
      for (let y = Math.ceil((ly0 - offY) / s) * s + offY; y <= ly1; y += s) { const sy = Math.round(y * zoom + this.panY) + 0.5; ctx.moveTo(lx0 * zoom + this.panX, sy); ctx.lineTo(lx1 * zoom + this.panX, sy); }
      ctx.stroke();
    }
  }

  drawShape(s, pm, tol, selected, hovered) {
    const { ctx } = this;
    const doc = this.app.doc;
    const m = pm ? G.mul(pm, s.m) : s.m;
    if (s.type === 'group') { for (const c of s.children) this.drawShape(c, m, tol, selected, hovered); return; }
    const L = doc.layer(s.layer);
    if (!L.show) return;
    if (s.type === 'image') { this.drawImage(s, m, L, selected); return; }
    const polys = worldPolys(s, pm, tol);
    const path = this.pathFor(polys);
    const col = PALETTE[s.layer] || '#000';
    if ((L.mode === 'fill' || L.mode === 'offset') && polys.some(p => p.closed)) {
      ctx.fillStyle = col + '30';
      ctx.fill(path, 'evenodd');
    }
    ctx.strokeStyle = col;
    ctx.lineWidth = (hovered ? 2.2 : 1.1) / this.zoom;
    if (!L.output) ctx.setLineDash([4 / this.zoom, 3 / this.zoom]);
    ctx.stroke(path);
    if (selected) {
      ctx.setLineDash([5 / this.zoom, 4 / this.zoom]);
      ctx.strokeStyle = '#1f6feb'; ctx.lineWidth = 1 / this.zoom;
      ctx.stroke(path);
    }
    ctx.setLineDash([]);
  }

  drawImage(s, m, L, selected) {
    const { ctx } = this;
    ctx.save();
    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    const prev = this.imagePreview(s, m, L);
    ctx.imageSmoothingEnabled = !prev || prev.smooth;
    if (prev) ctx.drawImage(prev.canvas, 0, 0, s.w, s.h);
    else {
      const raw = this.rawImage(s);
      if (raw) { ctx.globalAlpha = 0.6; ctx.drawImage(raw, 0, 0, s.w, s.h); ctx.globalAlpha = 1; }
      else { ctx.fillStyle = '#ddd'; ctx.fillRect(0, 0, s.w, s.h); }
    }
    const sc = Math.hypot(m[0], m[1]) * this.zoom;
    ctx.lineWidth = 1 / sc;
    ctx.strokeStyle = selected ? '#1f6feb' : (PALETTE[s.layer] || '#000') + '88';
    if (selected) ctx.setLineDash([5 / sc, 4 / sc]);
    ctx.strokeRect(0, 0, s.w, s.h);
    ctx.setLineDash([]);
    ctx.restore();
  }
  rawImage(s) {
    const src = this.app.doc.assets[s.asset];
    if (!src) return null;
    let r = this.rawImgs.get(s.asset);
    if (!r) { r = { img: null }; this.rawImgs.set(s.asset, r); loadImageElement(src).then(im => { r.img = im; this.invalidate(); }).catch(() => {}); }
    return r.img;
  }
  imagePreview(s, m, L) {
    const sx = Math.hypot(m[0], m[1]) * s.w, sy = Math.hypot(m[2], m[3]) * s.h;
    let interval = +L.interval || 0.1;
    // cap preview resolution
    const maxPx = 1600;
    if (Math.max(sx, sy) / interval > maxPx) interval = Math.max(sx, sy) / maxPx;
    const key = [s.asset, JSON.stringify(s.adjust), L.mode, L.dither, L.passThrough, interval.toFixed(4), sx.toFixed(2), sy.toFixed(2)].join('|');
    const c = this.imgCache.get(s.id);
    if (c && c.key === key) return c;
    if (!cachedGray(s.asset)) {
      const src = this.app.doc.assets[s.asset];
      if (src && !this._decoding?.has(s.asset)) {
        (this._decoding ||= new Set()).add(s.asset);
        assetGray(s.asset, src).then(() => { this._decoding.delete(s.asset); this.invalidate(); }).catch(() => this._decoding.delete(s.asset));
      }
      return c || null;
    }
    if (this._pendingImg !== key) {
      this._pendingImg = key;
      setTimeout(() => {
        const gray = cachedGray(s.asset);
        const layer = L.mode === 'image' ? { ...L, interval } : { ...L, interval, dither: 'grayscale', passThrough: true };
        const { burn, cols, rows } = imageBurnMap(s, m, gray, layer);
        const cv = document.createElement('canvas'); cv.width = cols; cv.height = rows;
        const id = new ImageData(burnToRGBA(burn, cols, rows), cols, rows);
        cv.getContext('2d').putImageData(id, 0, 0);
        this.imgCache.set(s.id, { key, canvas: cv, smooth: false });
        this._pendingImg = null;
        this.invalidate();
      }, 0);
    }
    return c || null;
  }

  drawToolpathOverlay(job) {
    const { ctx } = this;
    const inv = job.map.inverse;
    let x = null, y = null;
    ctx.lineWidth = 1 / this.zoom;
    for (const o of job.ops) {
      if (o.x === undefined) continue;
      const [wx, wy] = inv(o.x, o.y);
      if (x !== null && o.k === 'move') { ctx.strokeStyle = 'rgba(229,72,77,.5)'; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(wx, wy); ctx.stroke(); }
      x = wx; y = wy;
    }
  }

  selectionScreenBox() {
    const b = this.app.doc.selectionBox();
    if (!G.boxValid(b)) return null;
    const [x0, y0] = this.toScreen(b.minX, b.minY), [x1, y1] = this.toScreen(b.maxX, b.maxY);
    return { x0, y0, x1, y1, b };
  }
  handles() {
    const r = this.selectionScreenBox();
    if (!r) return [];
    const { x0, y0, x1, y1 } = r, xm = (x0 + x1) / 2, ym = (y0 + y1) / 2;
    return [
      { id: 'nw', x: x0, y: y0, ax: 1, ay: 1 }, { id: 'n', x: xm, y: y0, ax: 0.5, ay: 1 }, { id: 'ne', x: x1, y: y0, ax: 0, ay: 1 },
      { id: 'e', x: x1, y: ym, ax: 0, ay: 0.5 }, { id: 'se', x: x1, y: y1, ax: 0, ay: 0 }, { id: 's', x: xm, y: y1, ax: 0.5, ay: 0 },
      { id: 'sw', x: x0, y: y1, ax: 1, ay: 0 }, { id: 'w', x: x0, y: ym, ax: 1, ay: 0.5 },
      { id: 'rot', x: xm, y: y0 - ROT_OFF },
    ];
  }
  drawSelection() {
    if (this.tool !== 'select' || !this.app.doc.selection.size) return;
    const r = this.selectionScreenBox(); if (!r) return;
    const { ctx } = this;
    ctx.strokeStyle = '#1f6feb'; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
    ctx.strokeRect(r.x0 + 0.5, r.y0 + 0.5, r.x1 - r.x0, r.y1 - r.y0);
    ctx.setLineDash([]);
    const hs = this.handles();
    const rot = hs.find(h => h.id === 'rot');
    ctx.beginPath(); ctx.moveTo((r.x0 + r.x1) / 2, r.y0); ctx.lineTo(rot.x, rot.y); ctx.stroke();
    for (const hd of hs) {
      ctx.fillStyle = '#fff'; ctx.strokeStyle = '#1f6feb';
      if (hd.id === 'rot') { ctx.beginPath(); ctx.arc(hd.x, hd.y, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
      else { ctx.fillRect(hd.x - HANDLE / 2, hd.y - HANDLE / 2, HANDLE, HANDLE); ctx.strokeRect(hd.x - HANDLE / 2 + 0.5, hd.y - HANDLE / 2 + 0.5, HANDLE - 1, HANDLE - 1); }
    }
    // centre mark
    const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
    ctx.beginPath(); ctx.moveTo(cx - 4, cy); ctx.lineTo(cx + 4, cy); ctx.moveTo(cx, cy - 4); ctx.lineTo(cx, cy + 4); ctx.stroke();
  }

  drawJobOrigin() {
    const p = this.app.prefs;
    if (p.startFrom === 'absolute') return;
    const b = p.cutSelectedOnly && this.app.doc.selection.size ? this.app.doc.selectionBox() : this.app.doc.bounds();
    if (!G.boxValid(b)) return;
    const [ax, ay] = G.boxAnchor(b, p.jobOrigin[0], p.jobOrigin[1]);
    const [sx, sy] = this.toScreen(ax, ay);
    const { ctx } = this;
    ctx.strokeStyle = '#2da44e'; ctx.fillStyle = 'rgba(45,164,78,.25)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.rect(sx - 5, sy - 5, 10, 10); ctx.fill(); ctx.stroke();
  }

  drawLaserPos() {
    const c = this.app.ctl;
    if (!c.transport) return;
    const pos = this.dev.homing ? c.mpos : c.wpos;
    const [wx, wy] = this.fromDisp(pos.x, pos.y);
    const [sx, sy] = this.toScreen(wx, wy);
    const { ctx } = this;
    ctx.strokeStyle = '#e5484d'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(sx, sy, 7, 0, Math.PI * 2); ctx.moveTo(sx - 12, sy); ctx.lineTo(sx + 12, sy); ctx.moveTo(sx, sy - 12); ctx.lineTo(sx, sy + 12); ctx.stroke();
  }

  drawDraft() {
    const { ctx } = this, d = this.draft;
    if (this.drag && this.drag.kind === 'marquee') {
      const { sx0, sy0, sx1, sy1 } = this.drag;
      const crossing = sx1 < sx0;
      ctx.strokeStyle = crossing ? '#2da44e' : '#1f6feb'; ctx.fillStyle = crossing ? 'rgba(45,164,78,.08)' : 'rgba(31,111,235,.08)';
      ctx.setLineDash(crossing ? [4, 3] : []); ctx.lineWidth = 1;
      ctx.fillRect(Math.min(sx0, sx1), Math.min(sy0, sy1), Math.abs(sx1 - sx0), Math.abs(sy1 - sy0));
      ctx.strokeRect(Math.min(sx0, sx1) + 0.5, Math.min(sy0, sy1) + 0.5, Math.abs(sx1 - sx0), Math.abs(sy1 - sy0));
      ctx.setLineDash([]);
    }
    if (!d) return;
    ctx.strokeStyle = PALETTE[this.app.currentLayer] || '#000'; ctx.lineWidth = 1.2;
    ctx.beginPath();
    if (d.type === 'line') {
      const pts = [...d.pts, d.cursor].filter(Boolean).map(p => this.toScreen(p[0], p[1]));
      pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
      ctx.stroke();
      ctx.fillStyle = '#1f6feb';
      for (const p of d.pts.map(q => this.toScreen(q[0], q[1]))) ctx.fillRect(p[0] - 3, p[1] - 3, 6, 6);
      return;
    }
    if (d.shape) {
      const polys = worldPolys(d.shape, null, this.tolerance());
      for (const p of polys) {
        p.pts.forEach((q, i) => { const [sx, sy] = this.toScreen(q[0], q[1]); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
        if (p.closed) ctx.closePath();
      }
      ctx.stroke();
      const b = shapeBox(d.shape);
      if (G.boxValid(b)) {
        const lu = units.len(this.app.prefs);
        const [sx, sy] = this.toScreen(b.maxX, b.maxY);
        ctx.fillStyle = '#1f2328'; ctx.font = '11px system-ui, sans-serif';
        ctx.fillText(`${fmtNum((b.maxX - b.minX) * lu.k, lu.dec)} × ${fmtNum((b.maxY - b.minY) * lu.k, lu.dec)} ${lu.label}`, sx + 6, sy + 14);
      }
    }
  }

  nodeTarget() {
    const ids = [...this.app.doc.selection];
    if (ids.length !== 1) return null;
    const s = this.app.doc.byId(ids[0]);
    return s && s.type === 'path' ? s : null;
  }
  drawNodes() {
    const s = this.nodeTarget(); if (!s) return;
    const { ctx } = this;
    const P = (x, y) => this.toScreen(...G.apply(s.m, x, y));
    ctx.lineWidth = 1;
    s.path.forEach((sp, si) => {
      let prev = null;
      sp.cmds.forEach((c, ci) => {
        if (c.t === 'C') {
          const a = P(prev.x, prev.y), c1 = P(c.x1, c.y1), c2 = P(c.x2, c.y2), e = P(c.x, c.y);
          ctx.strokeStyle = '#8b949e'; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(c1[0], c1[1]); ctx.moveTo(e[0], e[1]); ctx.lineTo(c2[0], c2[1]); ctx.stroke();
          for (const [q, k] of [[c1, 'c1'], [c2, 'c2']]) {
            const on = this.nodeSel && this.nodeSel.sp === si && this.nodeSel.ci === ci && this.nodeSel.kind === k;
            ctx.fillStyle = on ? '#e5484d' : '#fff'; ctx.strokeStyle = '#57606a';
            ctx.beginPath(); ctx.arc(q[0], q[1], 3.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          }
        }
        const [x, y] = P(c.x, c.y);
        const on = this.nodeSel && this.nodeSel.sp === si && this.nodeSel.ci === ci && this.nodeSel.kind === 'a';
        ctx.fillStyle = on ? '#e5484d' : ci === 0 ? '#2da44e' : '#1f6feb';
        ctx.fillRect(x - 4, y - 4, 8, 8);
        prev = c;
      });
    });
  }

  drawRulers() {
    const lu = units.len(this.app.prefs);
    const dpr = this.dpr, d = this.dev;
    for (const axis of ['x', 'y']) {
      const c = axis === 'x' ? this.rx : this.ry;
      const g = c.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const len = axis === 'x' ? this.W : this.H;
      g.fillStyle = '#23272e'; g.fillRect(0, 0, axis === 'x' ? len : 22, axis === 'x' ? 22 : len);
      g.strokeStyle = '#59606b'; g.fillStyle = '#9aa3ad'; g.font = '10px system-ui, sans-serif';
      // step in display units
      const pxPerUnit = this.zoom / lu.k;
      const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
      const step = steps.find(s => s * pxPerUnit >= 60) || 1000;
      const minor = step / 10;
      const flip = axis === 'x' ? (d.origin === 'tr' || d.origin === 'br') : (d.origin === 'bl' || d.origin === 'br');
      const full = axis === 'x' ? d.width : d.height;
      const pan = axis === 'x' ? this.panX : this.panY;
      // display value v ↔ world w : w = flip ? full - v/k : v/k
      const vAt = s => { const w = (s - pan) / this.zoom; return (flip ? full - w : w) * lu.k; };
      const v0 = vAt(0), v1 = vAt(len);
      const lo = Math.min(v0, v1), hi = Math.max(v0, v1);
      g.beginPath();
      for (let v = Math.floor(lo / minor) * minor; v <= hi; v += minor) {
        const w = flip ? full - v / lu.k : v / lu.k;
        const s = Math.round(w * this.zoom + pan) + 0.5;
        const isMajor = Math.abs(v / step - Math.round(v / step)) < 1e-6;
        const tick = isMajor ? 12 : (Math.abs(v / (step / 2) - Math.round(v / (step / 2))) < 1e-6 ? 7 : 4);
        if (axis === 'x') { g.moveTo(s, 22); g.lineTo(s, 22 - tick); } else { g.moveTo(22, s); g.lineTo(22 - tick, s); }
        if (isMajor) {
          const label = fmtNum(v, 3);
          if (axis === 'x') g.fillText(label, s + 2, 10);
          else { g.save(); g.translate(10, s - 2); g.rotate(-Math.PI / 2); g.fillText(label, 0, 0); g.restore(); }
        }
      }
      g.stroke();
      // mouse marker
      if (this.mouse.inside) {
        g.strokeStyle = '#e5484d'; g.beginPath();
        const s = axis === 'x' ? this.mouse.x : this.mouse.y;
        if (axis === 'x') { g.moveTo(s + 0.5, 0); g.lineTo(s + 0.5, 22); } else { g.moveTo(0, s + 0.5); g.lineTo(22, s + 0.5); }
        g.stroke();
      }
    }
  }

  // ---------------------------------------------------------------- interaction
  bind() {
    const cv = this.canvas;
    cv.addEventListener('pointerdown', e => this.onDown(e));
    cv.addEventListener('pointermove', e => this.onMove(e));
    cv.addEventListener('pointerup', e => this.onUp(e));
    cv.addEventListener('pointerleave', () => { this.mouse.inside = false; this.invalidate(); });
    cv.addEventListener('dblclick', e => this.onDbl(e));
    cv.addEventListener('wheel', e => {
      e.preventDefault();
      if (e.shiftKey) { this.panX -= e.deltaY; this.invalidate(); return; }
      const f = Math.pow(1.0018, -e.deltaY * (e.deltaMode === 1 ? 30 : 1));
      this.zoomAt(f, e.offsetX, e.offsetY);
    }, { passive: false });
    cv.addEventListener('contextmenu', e => { e.preventDefault(); this.contextMenu(e); });
    window.addEventListener('keydown', e => { if (e.code === 'Space' && !isTyping(e)) { this.spaceDown = true; cv.classList.add('panning'); } });
    window.addEventListener('keyup', e => { if (e.code === 'Space') { this.spaceDown = false; cv.classList.remove('panning'); } });
  }
  worldOf(e) { return this.toWorld(e.offsetX, e.offsetY); }
  snap(x, y, force) {
    const p = this.app.prefs;
    if (!(p.snapGrid || force)) return [x, y];
    const g = p.grid || 10;
    return [Math.round(x / g) * g, Math.round(y / g) * g];
  }
  hitShape(wx, wy) {
    const tol = 5 / this.zoom;
    const doc = this.app.doc;
    for (let i = doc.shapes.length - 1; i >= 0; i--) {
      const s = doc.shapes[i];
      let showAll = true;
      for (const { s: l } of leaves(s)) if (!doc.layer(l.layer).show) showAll = false;
      if (!showAll && s.type !== 'group') continue;
      const L = doc.layer(s.layer);
      if (hitTest(s, wx, wy, tol, L.mode === 'fill' || L.mode === 'offset' || doc.selection.has(s.id))) return s;
    }
    return null;
  }

  onDown(e) {
    this.canvas.setPointerCapture(e.pointerId);
    this.canvas.focus();
    const [wx, wy] = this.worldOf(e);
    if (e.button === 1 || (e.button === 0 && (this.spaceDown || this.tool === 'pan'))) {
      this.drag = { kind: 'pan', sx: e.offsetX, sy: e.offsetY, px: this.panX, py: this.panY };
      return;
    }
    if (e.button !== 0) return;
    const doc = this.app.doc;
    const t = this.tool;
    if (t === 'select') {
      // handles
      for (const hd of this.handles()) {
        if (Math.abs(e.offsetX - hd.x) <= HANDLE && Math.abs(e.offsetY - hd.y) <= HANDLE) {
          const b = doc.selectionBox();
          doc.beginEdit(hd.id === 'rot' ? 'Rotate' : 'Scale');
          this.drag = { kind: hd.id === 'rot' ? 'rotate' : 'scale', h: hd, b, wx, wy, orig: doc.selected().map(s => [s, s.m.slice()]) };
          return;
        }
      }
      const s = this.hitShape(wx, wy);
      if (s) {
        if (e.shiftKey || e.ctrlKey) { doc.toggleSelect(s.id); if (!doc.selection.has(s.id)) { this.invalidate(); return; } }
        else if (!doc.selection.has(s.id)) doc.select(s.id);
        doc.beginEdit('Move');
        const b = doc.selectionBox();
        this.drag = { kind: 'move', wx, wy, b, orig: doc.selected().map(sh => [sh, sh.m.slice()]), moved: false, alt: e.altKey };
      } else {
        if (!e.shiftKey && !e.ctrlKey) doc.clearSelection();
        this.drag = { kind: 'marquee', sx0: e.offsetX, sy0: e.offsetY, sx1: e.offsetX, sy1: e.offsetY, additive: e.shiftKey || e.ctrlKey };
      }
      this.invalidate();
      return;
    }
    if (t === 'node') return this.nodeDown(e, wx, wy);
    const [px, py] = this.snap(wx, wy);
    if (t === 'line') {
      if (!this.draft) this.draft = { type: 'line', pts: [[px, py]], cursor: [px, py] };
      else {
        const first = this.draft.pts[0];
        if (this.draft.pts.length > 2 && Math.hypot(first[0] - wx, first[1] - wy) * this.zoom < 8) { this.finishLine(true); return; }
        this.draft.pts.push(this.draft.cursor || [px, py]);
      }
      this.invalidate(); return;
    }
    if (t === 'text') { this.app.actions.createTextAt(px, py); return; }
    if (t === 'rect' || t === 'ellipse' || t === 'polygon') {
      this.draft = { type: t, x0: px, y0: py, shape: null };
      this.drag = { kind: 'create' };
    }
  }

  onMove(e) {
    const [wx, wy] = this.worldOf(e);
    this.mouse = { x: e.offsetX, y: e.offsetY, wx, wy, inside: true };
    this.app.emit('cursor', this.dispCoord(wx, wy));
    const d = this.drag, doc = this.app.doc;
    if (!d) {
      if (this.tool === 'select') {
        const hs = this.hitShape(wx, wy);
        if (hs !== this.hover) { this.hover = hs; }
        let cursor = hs ? 'move' : 'default';
        for (const hd of this.handles()) if (Math.abs(e.offsetX - hd.x) <= HANDLE && Math.abs(e.offsetY - hd.y) <= HANDLE) cursor = hd.id === 'rot' ? 'grab' : ({ n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' })[hd.id];
        this.canvas.style.cursor = this.spaceDown ? 'grab' : cursor;
      }
      if (this.draft && this.draft.type === 'line') {
        let [px, py] = this.snap(wx, wy);
        const last = this.draft.pts[this.draft.pts.length - 1];
        if (e.shiftKey && last) { const a = Math.round(Math.atan2(py - last[1], px - last[0]) / (Math.PI / 4)) * Math.PI / 4, L = Math.hypot(px - last[0], py - last[1]); px = last[0] + Math.cos(a) * L; py = last[1] + Math.sin(a) * L; }
        this.draft.cursor = [px, py];
      }
      this.invalidate();
      return;
    }
    if (d.kind === 'pan') { this.panX = d.px + e.offsetX - d.sx; this.panY = d.py + e.offsetY - d.sy; this.invalidate(); this.app.emitView?.(); return; }
    if (d.kind === 'marquee') { d.sx1 = e.offsetX; d.sy1 = e.offsetY; this.invalidate(); return; }
    if (d.kind === 'move') {
      let dx = wx - d.wx, dy = wy - d.wy;
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      if (this.app.prefs.snapGrid) { const [sx, sy] = this.snap(d.b.minX + dx, d.b.minY + dy, true); dx = sx - d.b.minX; dy = sy - d.b.minY; }
      if (!d.moved && Math.hypot(dx, dy) * this.zoom < 2) return;
      d.moved = true;
      for (const [s, m0] of d.orig) { s.m = G.mul(G.translate(dx, dy), m0); s.rev++; }
      this.app.emit('selection-geom'); this.invalidate(); return;
    }
    if (d.kind === 'scale') {
      const b = d.b, hd = d.h;
      const ctrlCenter = e.ctrlKey || e.altKey;
      const ax = ctrlCenter ? (b.minX + b.maxX) / 2 : b.minX + (b.maxX - b.minX) * hd.ax;
      const ay = ctrlCenter ? (b.minY + b.maxY) / 2 : b.minY + (b.maxY - b.minY) * hd.ay;
      const w0 = Math.max(1e-6, b.maxX - b.minX), h0 = Math.max(1e-6, b.maxY - b.minY);
      const ox = hd.ax === 0.5 ? null : (d.wx - ax), oy = hd.ay === 0.5 ? null : (d.wy - ay);
      let sx = ox === null ? 1 : (wx - ax) / (ox || 1e-6);
      let sy = oy === null ? 1 : (wy - ay) / (oy || 1e-6);
      const corner = ox !== null && oy !== null;
      const keep = corner && (this.app.lockRatio !== e.shiftKey);
      if (keep) { const s = Math.abs(sx) > Math.abs(sy) ? sx : sy; sx = sy = s; }
      if (Math.abs(sx * w0) < 0.01) sx = Math.sign(sx || 1) * 0.01 / w0;
      if (Math.abs(sy * h0) < 0.01) sy = Math.sign(sy || 1) * 0.01 / h0;
      const M = G.scale(sx, sy, ax, ay);
      for (const [s, m0] of d.orig) { s.m = G.mul(M, m0); s.rev++; }
      this.app.emit('selection-geom'); this.invalidate(); return;
    }
    if (d.kind === 'rotate') {
      const cx = (d.b.minX + d.b.maxX) / 2, cy = (d.b.minY + d.b.maxY) / 2;
      let a = (Math.atan2(wy - cy, wx - cx) - Math.atan2(d.wy - cy, d.wx - cx)) * 180 / Math.PI;
      if (e.shiftKey) a = Math.round(a / 15) * 15;
      d.angle = a;
      const M = G.rotate(a, cx, cy);
      for (const [s, m0] of d.orig) { s.m = G.mul(M, m0); s.rev++; }
      this.app.emit('selection-geom'); this.invalidate(); return;
    }
    if (d.kind === 'create') {
      const dr = this.draft;
      let [px, py] = this.snap(wx, wy);
      let x0 = dr.x0, y0 = dr.y0, w = px - x0, hh = py - y0;
      if (e.shiftKey) { const s = Math.max(Math.abs(w), Math.abs(hh)); w = Math.sign(w || 1) * s; hh = Math.sign(hh || 1) * s; }
      if (dr.type === 'polygon') {
        const r = Math.hypot(w, hh);
        dr.shape = makeShape('polygon', { sides: this.app.polygonSides || 6, r, layer: this.app.currentLayer });
        dr.shape.m = G.translate(x0 - r, y0 - r);
      } else {
        if (e.altKey || e.ctrlKey) { x0 -= w; y0 -= hh; w *= 2; hh *= 2; }
        const X = Math.min(x0, x0 + w), Y = Math.min(y0, y0 + hh), W = Math.abs(w), H = Math.abs(hh);
        dr.shape = dr.type === 'rect' ? makeShape('rect', { w: W, h: H, layer: this.app.currentLayer }) : makeShape('ellipse', { rx: W / 2, ry: H / 2, layer: this.app.currentLayer });
        dr.shape.m = G.translate(X, Y);
      }
      this.invalidate(); return;
    }
    if (d.kind === 'node') return this.nodeMove(e, wx, wy);
  }

  onUp(e) {
    const d = this.drag; this.drag = null;
    const doc = this.app.doc;
    if (!d) return;
    if (d.kind === 'marquee') {
      const [ax, ay] = this.toWorld(Math.min(d.sx0, d.sx1), Math.min(d.sy0, d.sy1));
      const [bx, by] = this.toWorld(Math.max(d.sx0, d.sx1), Math.max(d.sy0, d.sy1));
      const crossing = d.sx1 < d.sx0;
      if (Math.abs(d.sx1 - d.sx0) > 3 || Math.abs(d.sy1 - d.sy0) > 3) {
        const ids = doc.shapes.filter(s => {
          const b = shapeBox(s); if (!G.boxValid(b)) return false;
          if (crossing) return b.maxX >= ax && b.minX <= bx && b.maxY >= ay && b.minY <= by;
          return b.minX >= ax && b.maxX <= bx && b.minY >= ay && b.maxY <= by;
        }).map(s => s.id);
        doc.select(ids, d.additive);
      }
      this.invalidate(); return;
    }
    if (d.kind === 'move' || d.kind === 'scale' || d.kind === 'rotate') { doc.commitEdit(); this.app.emit('selection-geom'); this.invalidate(); return; }
    if (d.kind === 'create') {
      const s = this.draft && this.draft.shape;
      this.draft = null;
      if (s) {
        const b = shapeBox(s);
        if (G.boxValid(b) && (b.maxX - b.minX) * this.zoom > 2 && (b.maxY - b.minY) * this.zoom > 2) doc.change('Create ' + s.type, () => doc.add(s));
      }
      this.invalidate(); return;
    }
    if (d.kind === 'node') { doc.commitEdit(); this.invalidate(); }
  }

  onDbl(e) {
    const [wx, wy] = this.worldOf(e);
    if (this.tool === 'line') { if (this.draft) { this.draft.pts.pop(); this.finishLine(false); } return; }
    if (this.tool === 'node') { this.nodeInsert(wx, wy); return; }
    if (this.tool === 'select') {
      const s = this.hitShape(wx, wy);
      if (s && s.type === 'text') this.app.actions.editText(s);
      else if (s && s.type === 'image') this.app.actions.imageSettings(s);
      else if (s && s.type !== 'group') { this.app.doc.select(s.id); this.setTool('node'); }
    }
  }

  finishLine(close) {
    const dr = this.draft; this.draft = null;
    if (!dr || dr.pts.length < 2) { this.invalidate(); return; }
    const s = makeShape('path', { layer: this.app.currentLayer, path: [{ closed: !!close, cmds: dr.pts.map((p, i) => ({ t: i ? 'L' : 'M', x: p[0], y: p[1] })) }] });
    this.app.doc.change('Draw line', () => this.app.doc.add(s));
    this.invalidate();
  }
  cancelDraft() { this.draft = null; this.drag = null; this.invalidate(); }

  // ---------------------------------------------------------------- node editing
  nodeHit(sx, sy) {
    const s = this.nodeTarget(); if (!s) return null;
    const P = (x, y) => this.toScreen(...G.apply(s.m, x, y));
    let best = null, bd = 8;
    s.path.forEach((sp, si) => sp.cmds.forEach((c, ci) => {
      const cands = [['a', c.x, c.y]];
      if (c.t === 'C') cands.push(['c1', c.x1, c.y1], ['c2', c.x2, c.y2]);
      for (const [k, x, y] of cands) { const [px, py] = P(x, y); const dd = Math.hypot(px - sx, py - sy); if (dd < bd) { bd = dd; best = { sp: si, ci, kind: k }; } }
    }));
    return best;
  }
  nodeDown(e, wx, wy) {
    const hit = this.nodeHit(e.offsetX, e.offsetY);
    const doc = this.app.doc;
    if (hit) {
      this.nodeSel = hit;
      doc.beginEdit('Edit nodes');
      this.drag = { kind: 'node', hit, s: this.nodeTarget() };
      this.invalidate(); return;
    }
    const s = this.hitShape(wx, wy);
    if (s) { doc.select(s.id); this.app.actions.prepareNodeEdit(); }
    else { this.nodeSel = null; }
    this.invalidate();
  }
  nodeMove(e, wx, wy) {
    const { hit, s } = this.drag;
    const [lx, ly] = G.apply(G.inv(s.m), ...this.snap(wx, wy));
    const sp = s.path[hit.sp], c = sp.cmds[hit.ci];
    if (hit.kind === 'a') {
      const dx = lx - c.x, dy = ly - c.y;
      c.x = lx; c.y = ly;
      if (c.t === 'C') { c.x2 += dx; c.y2 += dy; }
      const nxt = sp.cmds[hit.ci + 1] || (sp.closed ? null : null);
      if (nxt && nxt.t === 'C') { nxt.x1 += dx; nxt.y1 += dy; }
      if (hit.ci === 0 && sp.closed) {
        const lastC = sp.cmds[sp.cmds.length - 1];
        if (lastC && Math.abs(lastC.x - (c.x - dx)) < 1e-9 && Math.abs(lastC.y - (c.y - dy)) < 1e-9) { lastC.x = lx; lastC.y = ly; if (lastC.t === 'C') { lastC.x2 += dx; lastC.y2 += dy; } }
      }
    } else if (hit.kind === 'c1') { c.x1 = lx; c.y1 = ly; }
    else { c.x2 = lx; c.y2 = ly; }
    s.rev++;
    this.invalidate();
  }
  nodeDelete() {
    const s = this.nodeTarget(); const n = this.nodeSel;
    if (!s || !n || n.kind !== 'a') return false;
    this.app.doc.change('Delete node', () => {
      const sp = s.path[n.sp];
      sp.cmds.splice(n.ci, 1);
      if (sp.cmds.length && sp.cmds[0].t !== 'M') sp.cmds[0] = { t: 'M', x: sp.cmds[0].x, y: sp.cmds[0].y };
      if (sp.cmds.length < 2) s.path.splice(n.sp, 1);
      s.rev++;
      if (!s.path.length) this.app.doc.removeIds([s.id]);
    });
    this.nodeSel = null; this.invalidate();
    return true;
  }
  nodeInsert(wx, wy) {
    const s = this.nodeTarget(); if (!s) return;
    const [lx, ly] = G.apply(G.inv(s.m), wx, wy);
    const tolL = 6 / this.zoom / Math.max(1e-9, Math.hypot(s.m[0], s.m[1]));
    let best = null, bd = tolL;
    s.path.forEach((sp, si) => {
      let prev = null;
      sp.cmds.forEach((c, ci) => {
        if (prev) {
          for (let k = 0; k <= 20; k++) {
            const t = k / 20; const p = evalSeg(prev, c, t);
            const dd = Math.hypot(p[0] - lx, p[1] - ly); if (dd < bd) { bd = dd; best = { si, ci, t }; }
          }
        }
        prev = c;
      });
    });
    if (!best) return;
    this.app.doc.change('Insert node', () => {
      const sp = s.path[best.si], c = sp.cmds[best.ci], prev = sp.cmds[best.ci - 1];
      if (c.t === 'C') {
        const [a, b] = splitCubic([prev.x, prev.y, c.x1, c.y1, c.x2, c.y2, c.x, c.y], best.t);
        sp.cmds.splice(best.ci, 1, { t: 'C', x1: a[2], y1: a[3], x2: a[4], y2: a[5], x: a[6], y: a[7] }, { t: 'C', x1: b[2], y1: b[3], x2: b[4], y2: b[5], x: b[6], y: b[7] });
      } else {
        const p = evalSeg(prev, c, best.t);
        sp.cmds.splice(best.ci, 0, { t: 'L', x: p[0], y: p[1] });
      }
      s.rev++;
    });
    this.invalidate();
  }

  contextMenu(e) {
    const [wx, wy] = this.worldOf(e);
    const doc = this.app.doc, A = this.app.actions;
    const s = this.hitShape(wx, wy);
    if (s && !doc.selection.has(s.id)) doc.select(s.id);
    const has = doc.selection.size > 0;
    showMenu([
      { label: 'Cut', key: 'Ctrl+X', action: () => A.cut(), disabled: !has },
      { label: 'Copy', key: 'Ctrl+C', action: () => A.copy(), disabled: !has },
      { label: 'Paste', key: 'Ctrl+V', action: () => A.paste() },
      { label: 'Duplicate', key: 'Ctrl+D', action: () => A.duplicate(), disabled: !has },
      { label: 'Delete', key: 'Del', action: () => A.deleteSel(), disabled: !has },
      '-',
      { label: 'Group', key: 'Ctrl+G', action: () => A.group(), disabled: doc.selection.size < 2 },
      { label: 'Ungroup', key: 'Ctrl+U', action: () => A.ungroup(), disabled: !has },
      { label: 'Convert to path', key: 'Ctrl+Shift+C', action: () => A.convertToPath(), disabled: !has },
      { label: 'Edit nodes', action: () => { this.setTool('node'); }, disabled: doc.selection.size !== 1 },
      '-',
      { label: 'Move to laser position', action: () => A.moveSelToLaser(), disabled: !has || !this.app.ctl.transport },
      { label: 'Frame selection', action: () => A.frame(true), disabled: !has || !this.app.ctl.transport },
      { label: 'Image settings…', action: () => A.imageSettings(s), hidden: !(s && s.type === 'image') },
      { label: 'Trace image…', action: () => A.traceImage(s), hidden: !(s && s.type === 'image') },
      { label: 'Edit text…', action: () => A.editText(s), hidden: !(s && s.type === 'text') },
      '-',
      { label: 'Bring to front', action: () => A.zorder('front'), disabled: !has },
      { label: 'Send to back', action: () => A.zorder('back'), disabled: !has },
    ], e.clientX, e.clientY);
  }
}

function isTyping(e) { const t = e.target; return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable); }
export { isTyping };

function evalSeg(prev, c, t) {
  if (c.t === 'C') {
    const u = 1 - t;
    return [u * u * u * prev.x + 3 * u * u * t * c.x1 + 3 * u * t * t * c.x2 + t * t * t * c.x, u * u * u * prev.y + 3 * u * u * t * c.y1 + 3 * u * t * t * c.y2 + t * t * t * c.y];
  }
  return [prev.x + (c.x - prev.x) * t, prev.y + (c.y - prev.y) * t];
}
function splitCubic(p, t) {
  const lerp = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const p0 = [p[0], p[1]], p1 = [p[2], p[3]], p2 = [p[4], p[5]], p3 = [p[6], p[7]];
  const a = lerp(p0, p1), b = lerp(p1, p2), c = lerp(p2, p3), d = lerp(a, b), e = lerp(b, c), f = lerp(d, e);
  return [[...p0, ...a, ...d, ...f], [...f, ...e, ...c, ...p3]];
}

export { localPath, imageCorners, shapesBox };
