// Commands invoked by menus, toolbars, shortcuts and panels.
import * as G from '../core/geom.js';
import { makeShape, shapeBox, shapesBox, cloneShape, toPathShape, leaves, worldPolys, touch, bakeTransform } from '../core/shapes.js';
import { importSVG, exportSVG } from '../core/svg.js';
import { importDXF } from '../core/dxf.js';
import { boolean, offsetPolys, offsetOpen, weld } from '../core/clip.js';
import { planJob } from '../core/planner.js';
import { generateGcode, parseGcodeMoves } from '../core/gcode.js';
import { estimateOps, formatDuration } from '../core/estimate.js';
import { assetGray, cachedGray, loadImageElement } from '../core/image.js';
import { openFiles, saveFile, mimeOf, textToB64 } from '../platform.js';
import { toast, confirmDialog, alertDialog } from './dom.js';

const FILTERS = {
  project: [{ name: 'Beaver project', extensions: ['bfp'] }],
  import: [{ name: 'Supported files', extensions: ['svg', 'dxf', 'png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp', 'bfp'] }, { name: 'All files', extensions: ['*'] }],
  gcode: [{ name: 'G-code', extensions: ['gc', 'nc', 'gcode', 'ngc', 'txt'] }],
  svg: [{ name: 'SVG', extensions: ['svg'] }],
};

export class Actions {
  constructor(app) { this.app = app; this.clipboard = null; }
  get doc() { return this.app.doc; }
  get view() { return this.app.view; }

  // ============================================================ files
  async newDoc() {
    if (this.doc.dirty && !(await confirmDialog('New project', 'Discard unsaved changes?', 'Discard', true))) return;
    this.doc.reset();
    this.app.updateTitle();
  }
  async openProject() {
    if (this.doc.dirty && !(await confirmDialog('Open project', 'Discard unsaved changes?', 'Discard', true))) return;
    const [f] = await openFiles({ title: 'Open project', filters: [...FILTERS.project, { name: 'All files', extensions: ['*'] }] });
    if (f) await this.openFile(f);
  }
  async openFile(f) {
    if (f.ext === 'bfp') {
      try { this.doc.loadProject(JSON.parse(f.text()), f.name, f.path); }
      catch (e) { alertDialog('Open failed', String(e.message || e)); return; }
      this.app.updateTitle();
      this.view.zoomFit();
      toast(`Opened ${f.name}`);
    } else if (['gc', 'nc', 'gcode', 'ngc'].includes(f.ext)) {
      this.app.dialogs.gcodeFile(f.name, f.text());
    } else await this.importFiles([f]);
  }
  async saveProject(saveAs = false) {
    const data = JSON.stringify(this.doc.toProject(this.app.device));
    const r = await saveFile({ title: 'Save project', defaultName: this.doc.fileName.replace(/\.\w+$/, '') + '.bfp', filters: FILTERS.project, data, path: this.doc.filePath, saveAs: saveAs || !this.doc.filePath });
    if (!r) return false;
    this.doc.filePath = r.path; this.doc.fileName = r.name;
    this.doc.setDirty(false);
    this.app.updateTitle();
    toast(`Saved ${r.name}`, 'ok');
    return true;
  }
  async importDialog() {
    const files = await openFiles({ title: 'Import', filters: FILTERS.import, multiple: true });
    if (files.length) await this.importFiles(files);
  }
  async importFiles(files) {
    const added = [];
    const warnings = [];
    for (const f of files) {
      try {
        if (f.ext === 'svg') {
          const r = importSVG(f.text(), { doc: this.doc });
          warnings.push(...r.warnings);
          for (const s of r.shapes) if (s._needsPx) { await this.fillImagePx(s); delete s._needsPx; }
          if (r.shapes.length) added.push(r.shapes.length > 1 ? makeShape('group', { children: r.shapes, layer: r.shapes[0].layer }) : r.shapes[0]);
        } else if (f.ext === 'dxf') {
          const r = importDXF(f.text());
          warnings.push(...r.warnings);
          if (r.shapes.length) added.push(r.shapes.length > 1 ? makeShape('group', { children: r.shapes, layer: r.shapes[0].layer }) : r.shapes[0]);
        } else if (['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'].includes(f.ext)) {
          added.push(await this.imageShapeFromDataURL(f.dataURL(mimeOf(f.name))));
        } else if (f.ext === 'bfp') {
          const o = JSON.parse(f.text());
          Object.assign(this.doc.assets, o.assets || {});
          for (const [k, v] of Object.entries(o.layers || {})) if (!this.doc.layers[k]) this.doc.layers[k] = v;
          added.push(...(o.shapes || []).map(s => cloneShape(s)));
        } else warnings.push(`${f.name}: unsupported file type`);
      } catch (e) {
        console.error(e);
        warnings.push(`${f.name}: ${e.message || e}`);
      }
    }
    if (added.length) {
      this.placeImported(added);
      this.doc.change('Import', () => {
        for (const s of added) for (const { s: l } of leaves(s)) if (l.type === 'image') this.ensureImageLayer(l);
        this.doc.add(added);
      });
      toast(`Imported ${files.map(f => f.name).join(', ')}`, 'ok');
    }
    if (warnings.length) alertDialog('Import notes', warnings.join('\n'));
  }
  placeImported(shapes) {
    const b = shapesBox(shapes); const d = this.app.device;
    if (!G.boxValid(b)) return;
    const inside = b.minX >= 0 && b.minY >= 0 && b.maxX <= d.width && b.maxY <= d.height;
    if (inside) return;
    // centre in the visible part of the bed
    const [vx0, vy0] = this.view.toWorld(0, 0), [vx1, vy1] = this.view.toWorld(this.view.W, this.view.H);
    const cx = (Math.max(0, vx0) + Math.min(d.width, vx1)) / 2, cy = (Math.max(0, vy0) + Math.min(d.height, vy1)) / 2;
    const dx = cx - (b.minX + b.maxX) / 2, dy = cy - (b.minY + b.maxY) / 2;
    for (const s of shapes) s.m = G.mul(G.translate(dx, dy), s.m);
  }
  async fillImagePx(s) {
    const im = await loadImageElement(this.doc.assets[s.asset]);
    s.pxW = im.naturalWidth; s.pxH = im.naturalHeight;
  }
  async imageShapeFromDataURL(dataURL) {
    const asset = this.doc.addAsset(dataURL);
    const im = await loadImageElement(dataURL);
    const d = this.app.device;
    let w = im.naturalWidth * 25.4 / 254, h = im.naturalHeight * 25.4 / 254; // assume 254 DPI (0.1 mm per pixel)
    const fit = Math.min(1, d.width * 0.6 / w, d.height * 0.6 / h);
    w *= fit; h *= fit;
    const s = makeShape('image', { asset, pxW: im.naturalWidth, pxH: im.naturalHeight, w, h });
    s.m = G.translate((d.width - w) / 2, (d.height - h) / 2);
    assetGray(asset, dataURL).then(() => this.view.invalidate());
    return s;
  }
  ensureImageLayer(s) {
    const L = this.doc.layers[s.layer];
    if (L && L.mode === 'image') return;
    const used = this.doc.usedLayerIndices();
    let idx = [...used].find(i => this.doc.layer(i).mode === 'image');
    if (idx === undefined) {
      idx = this.doc.freeLayerIndex(1);
      const nl = this.doc.layer(idx);
      if (nl.mode !== 'image') Object.assign(nl, { mode: 'image', speed: 1500, power: 60, interval: 0.1 });
    }
    s.layer = idx;
  }
  async exportSVG() {
    const shapes = this.doc.selection.size ? this.doc.selected() : this.doc.shapes;
    if (!shapes.length) { toast('Nothing to export', 'warn'); return; }
    const svg = exportSVG(this.doc, { onlyShapes: shapes, width: this.app.device.width, height: this.app.device.height });
    await saveFile({ title: 'Export SVG', defaultName: this.doc.fileName.replace(/\.\w+$/, '') + '.svg', filters: FILTERS.svg, data: svg });
  }

  // ============================================================ clipboard & editing
  copy() {
    const shapes = this.doc.selected(); if (!shapes.length) return;
    const assets = {};
    for (const s of shapes) for (const { s: l } of leaves(s)) if (l.type === 'image') assets[l.asset] = this.doc.assets[l.asset];
    this.clipboard = JSON.stringify({ shapes, assets, layers: Object.fromEntries([...new Set(shapes.flatMap(s => [...leaves(s)].map(x => x.s.layer)))].map(i => [i, this.doc.layer(i)])) });
    this.pasteCount = 0;
  }
  cut() { this.copy(); this.deleteSel('Cut'); }
  paste(inPlace = false) {
    if (!this.clipboard) return;
    const o = JSON.parse(this.clipboard);
    Object.assign(this.doc.assets, o.assets);
    this.pasteCount = (this.pasteCount || 0) + 1;
    const off = inPlace ? 0 : 5 * this.pasteCount;
    const shapes = o.shapes.map(s => { const c = cloneShape(s); c.m = G.mul(G.translate(off, off), c.m); return c; });
    this.doc.change('Paste', () => {
      for (const [k, v] of Object.entries(o.layers || {})) if (!this.doc.usedLayerIndices().has(+k)) this.doc.layers[k] = v;
      this.doc.add(shapes);
    });
  }
  duplicate() {
    const sel = this.doc.selected(); if (!sel.length) return;
    this.doc.change('Duplicate', () => this.doc.add(this.doc.duplicate(sel, [0, 0])));
    toast('Duplicated in place — drag to move the copy');
  }
  deleteSel(label = 'Delete') {
    if (this.view.tool === 'node' && this.view.nodeDelete()) return;
    const ids = [...this.doc.selection]; if (!ids.length) return;
    this.doc.change(label, () => this.doc.removeIds(ids));
  }
  selectAll() { this.doc.selectAll(); }
  invertSelection() { this.doc.select(this.doc.shapes.filter(s => !this.doc.selection.has(s.id)).map(s => s.id)); }
  selectLayer(idx) { this.doc.select(this.doc.shapes.filter(s => [...leaves(s)].some(l => l.s.layer === idx)).map(s => s.id)); }
  selectOpen() {
    this.doc.select(this.doc.shapes.filter(s => s.type !== 'image' && s.type !== 'text' && worldPolys(s).some(p => !p.closed)).map(s => s.id));
    toast(`${this.doc.selection.size} shape(s) with open paths selected`);
  }
  nudge(dx, dy) {
    const sel = this.doc.selected(); if (!sel.length) return;
    this.doc.change('Nudge', () => sel.forEach(s => { s.m = G.mul(G.translate(dx, dy), s.m); touch(s); }));
  }
  setLayer(idx) {
    const sel = this.doc.selected();
    this.app.currentLayer = idx;
    if (sel.length) this.doc.change('Assign layer', () => this.doc.assignLayer(sel, idx));
    this.app.emit('layer-current', idx);
  }

  // ============================================================ arrange
  group() {
    const sel = this.doc.selected(); if (sel.length < 2) return;
    this.doc.change('Group', () => {
      const idx = Math.max(...sel.map(s => this.doc.shapes.indexOf(s)));
      const g = makeShape('group', { children: sel, layer: sel[0].layer });
      this.doc.removeIds(sel.map(s => s.id));
      this.doc.shapes.splice(Math.min(idx, this.doc.shapes.length), 0, g);
      this.doc.select(g.id);
    });
  }
  ungroup() {
    const groups = this.doc.selected().filter(s => s.type === 'group'); if (!groups.length) return;
    this.doc.change('Ungroup', () => {
      const ids = [];
      for (const g of groups) {
        const idx = this.doc.shapes.indexOf(g);
        const kids = g.children.map(c => { c.m = G.mul(g.m, c.m); touch(c); return c; });
        this.doc.shapes.splice(idx, 1, ...kids);
        ids.push(...kids.map(k => k.id));
      }
      this.doc.select(ids);
    });
  }
  zorder(where) {
    const sel = this.doc.selected(); if (!sel.length) return;
    this.doc.change('Arrange', () => {
      this.doc.shapes = this.doc.shapes.filter(s => !this.doc.selection.has(s.id));
      if (where === 'front') this.doc.shapes.push(...sel); else this.doc.shapes.unshift(...sel);
    });
  }
  transformSel(label, M, perShape = false) {
    const sel = this.doc.selected(); if (!sel.length) return;
    this.doc.change(label, () => sel.forEach(s => { s.m = G.mul(typeof M === 'function' ? M(s) : M, s.m); touch(s); }));
  }
  mirror(axis) {
    const b = this.doc.selectionBox(); if (!G.boxValid(b)) return;
    const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
    this.transformSel(axis === 'h' ? 'Mirror horizontal' : 'Mirror vertical', axis === 'h' ? G.scale(-1, 1, cx, cy) : G.scale(1, -1, cx, cy));
  }
  rotate(deg) {
    const b = this.doc.selectionBox(); if (!G.boxValid(b)) return;
    this.transformSel('Rotate', G.rotate(deg, (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2));
  }
  align(kind) {
    const sel = this.doc.selected(); if (sel.length < 1) return;
    // single shape aligns to the bed, several align to the last-selected's box (LightBurn style uses the selection box)
    const ref = sel.length === 1 ? { minX: 0, minY: 0, maxX: this.app.device.width, maxY: this.app.device.height } : this.doc.selectionBox();
    this.transformSel('Align', s => {
      const b = shapeBox(s);
      let dx = 0, dy = 0;
      if (kind === 'left') dx = ref.minX - b.minX;
      if (kind === 'right') dx = ref.maxX - b.maxX;
      if (kind === 'hcenter') dx = (ref.minX + ref.maxX) / 2 - (b.minX + b.maxX) / 2;
      if (kind === 'top') dy = ref.minY - b.minY;
      if (kind === 'bottom') dy = ref.maxY - b.maxY;
      if (kind === 'vcenter') dy = (ref.minY + ref.maxY) / 2 - (b.minY + b.maxY) / 2;
      return G.translate(dx, dy);
    });
  }
  distribute(axis) {
    const sel = this.doc.selected(); if (sel.length < 3) { toast('Select at least 3 shapes to distribute', 'warn'); return; }
    const items = sel.map(s => ({ s, b: shapeBox(s) }));
    const key = axis === 'h' ? b => (b.minX + b.maxX) / 2 : b => (b.minY + b.maxY) / 2;
    items.sort((a, b) => key(a.b) - key(b.b));
    const first = key(items[0].b), last = key(items[items.length - 1].b);
    this.doc.change('Distribute', () => items.forEach((it, i) => {
      const target = first + (last - first) * i / (items.length - 1);
      const d = target - key(it.b);
      it.s.m = G.mul(axis === 'h' ? G.translate(d, 0) : G.translate(0, d), it.s.m); touch(it.s);
    }));
  }
  centerOnBed() {
    const b = this.doc.selectionBox(); if (!G.boxValid(b)) return;
    const d = this.app.device;
    this.transformSel('Center', G.translate(d.width / 2 - (b.minX + b.maxX) / 2, d.height / 2 - (b.minY + b.maxY) / 2));
  }
  /** Numeric edit bar. field: x|y|w|h|rot ; anchor [ax, ay] */
  applyNumeric(field, value, anchor, lock) {
    const b = this.doc.selectionBox(); if (!G.boxValid(b) || !isFinite(value)) return;
    const [ax, ay] = G.boxAnchor(b, anchor[0], anchor[1]);
    const w = b.maxX - b.minX, h = b.maxY - b.minY;
    let M;
    if (field === 'x') { const [wx] = this.view.fromDisp(value, 0); M = G.translate(wx - ax, 0); const d = this.app.device; if (d.origin === 'tr' || d.origin === 'br') M = G.translate(wx - ax, 0); }
    else if (field === 'y') { const [, wy] = this.view.fromDisp(0, value); M = G.translate(0, wy - ay); }
    else if (field === 'w') { if (value <= 0 || w <= 1e-9) return; const s = value / w; M = G.scale(s, lock ? s : 1, ax, ay); }
    else if (field === 'h') { if (value <= 0 || h <= 1e-9) return; const s = value / h; M = G.scale(lock ? s : 1, s, ax, ay); }
    else if (field === 'rot') { M = G.rotate(value, (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2); }
    if (M) this.transformSel('Edit ' + field, M);
  }

  // ============================================================ shape operations
  convertToPath() {
    const sel = this.doc.selected(); if (!sel.length) return;
    this.doc.change('Convert to path', () => {
      this.doc.shapes = this.doc.shapes.map(s => this.doc.selection.has(s.id) ? toPathShape(s) : s);
    });
  }
  prepareNodeEdit() {
    const sel = this.doc.selected();
    if (sel.length !== 1) return;
    const s = sel[0];
    if (s.type === 'group' || s.type === 'image') return;
    if (s.type !== 'path') this.convertToPath();
  }
  closePaths() {
    const sel = this.doc.selected().filter(s => s.type === 'path'); if (!sel.length) { toast('Select path shapes to close (convert to path first)', 'warn'); return; }
    let n = 0;
    this.doc.change('Close path', () => sel.forEach(s => { s.path.forEach(sp => { if (!sp.closed) { sp.closed = true; n++; } }); touch(s); }));
    toast(`Closed ${n} subpath(s)`);
  }
  breakApart() {
    const sel = this.doc.selected().filter(s => s.type !== 'image' && s.type !== 'group'); if (!sel.length) return;
    this.doc.change('Break apart', () => {
      const ids = [];
      for (const s0 of sel) {
        const s = toPathShape(s0);
        const idx = this.doc.shapes.findIndex(x => x.id === s0.id);
        const parts = s.path.map(sp => makeShape('path', { path: [sp], m: s.m.slice(), layer: s.layer }));
        this.doc.shapes.splice(idx, 1, ...parts);
        ids.push(...parts.map(p => p.id));
      }
      this.doc.select(ids);
    });
  }
  booleanOp(op) {
    const sel = this.doc.selected();
    if (sel.length < 2 && op !== 'union') { toast('Select two or more shapes', 'warn'); return; }
    const polysOf = s => worldPolys(s, null, 0.01).filter(p => p.closed);
    let result;
    if (op === 'union') result = boolean(sel.flatMap(polysOf), [], 'union');
    else if (op === 'difference') {
      // subtract all others from the first-selected (bottom-most in z order)
      const ordered = this.doc.shapes.filter(s => this.doc.selection.has(s.id));
      result = boolean(polysOf(ordered[0]), ordered.slice(1).flatMap(polysOf), 'difference');
    } else {
      result = polysOf(sel[0]);
      for (const s of sel.slice(1)) result = boolean(result, polysOf(s), 'intersection');
    }
    if (!result.length) { toast('Result is empty', 'warn'); return; }
    const shape = makeShape('path', { layer: sel[0].layer, path: G.pathFromPolys(result) });
    this.doc.change('Boolean ' + op, () => { this.doc.removeIds(sel.map(s => s.id)); this.doc.add(shape); });
  }
  offset({ distance, direction, join, deleteOriginal }) {
    const sel = this.doc.selected(); if (!sel.length) return;
    const polys = sel.flatMap(s => worldPolys(s, null, 0.01));
    const closed = polys.filter(p => p.closed), open = polys.filter(p => !p.closed);
    const out = [];
    if (closed.length) {
      if (direction === 'out' || direction === 'both') out.push(...offsetPolys(closed, distance, join));
      if (direction === 'in' || direction === 'both') out.push(...offsetPolys(closed, -distance, join));
    }
    if (open.length) out.push(...offsetOpen(open, distance, join));
    if (!out.length) { toast('Offset produced no shapes', 'warn'); return; }
    const shape = makeShape('path', { layer: sel[0].layer, path: G.pathFromPolys(out) });
    this.doc.change('Offset', () => { if (deleteOriginal) this.doc.removeIds(sel.map(s => s.id)); this.doc.add(shape); });
  }
  gridArray({ cols, rows, dx, dy, mode, alternate }) {
    const sel = this.doc.selected(); if (!sel.length) return;
    const b = shapesBox(sel);
    const sx = mode === 'gap' ? (b.maxX - b.minX) + dx : dx, sy = mode === 'gap' ? (b.maxY - b.minY) + dy : dy;
    const copies = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      if (!r && !c) continue;
      const off = alternate && r % 2 ? sx / 2 : 0;
      for (const s of sel) { const k = cloneShape(s); k.m = G.mul(G.translate(c * sx + off, r * sy), k.m); copies.push(k); }
    }
    this.doc.change('Grid array', () => this.doc.add(copies, false));
    this.doc.select([...sel.map(s => s.id), ...copies.map(c => c.id)]);
  }
  circularArray({ count, cx, cy, angle, rotateCopies }) {
    const sel = this.doc.selected(); if (!sel.length) return;
    const b = shapesBox(sel);
    const bx = (b.minX + b.maxX) / 2, by = (b.minY + b.maxY) / 2;
    const copies = [];
    const step = (angle >= 360 ? 360 / count : angle / Math.max(1, count - 1));
    for (let i = 1; i < count; i++) {
      const a = step * i;
      for (const s of sel) {
        const k = cloneShape(s);
        if (rotateCopies) k.m = G.mul(G.rotate(a, cx, cy), k.m);
        else { const [nx, ny] = G.apply(G.rotate(a, cx, cy), bx, by); k.m = G.mul(G.translate(nx - bx, ny - by), k.m); }
        copies.push(k);
      }
    }
    this.doc.change('Circular array', () => this.doc.add(copies, false));
    this.doc.select([...sel.map(s => s.id), ...copies.map(c => c.id)]);
  }
  weldSelection() { this.booleanOp('union'); }

  // ============================================================ text & images
  createTextAt(x, y) { this.app.dialogs.textEditor(null, { x, y }); }
  editText(s) { this.app.dialogs.textEditor(s); }
  imageSettings(s) { s = s || this.doc.selected().find(x => x.type === 'image'); if (s) this.app.dialogs.imageSettings(s); else toast('Select an image', 'warn'); }
  traceImage(s) { s = s || this.doc.selected().find(x => x.type === 'image'); if (s) this.app.dialogs.traceImage(s); else toast('Select an image to trace', 'warn'); }

  // ============================================================ laser
  async ensureImages(selectedOnly) {
    const roots = selectedOnly ? this.doc.selected() : this.doc.shapes;
    for (const r of roots) for (const { s } of leaves(r)) if (s.type === 'image' && !cachedGray(s.asset)) await assetGray(s.asset, this.doc.assets[s.asset]);
  }
  /** Plan + generate G-code. currentPos: machine pos for "current position" start mode. */
  async buildJob({ selectedOnly = this.app.prefs.cutSelectedOnly && this.doc.selection.size > 0, forFile = false } = {}) {
    await this.ensureImages(selectedOnly);
    const prefs = this.app.prefs, device = this.app.device;
    const currentPos = prefs.startFrom === 'current' && !forFile && this.app.ctl.transport ? { ...this.app.ctl.wpos } : null;
    const job = planJob(this.doc, { device, prefs, selectedOnly, currentPos, getImage: id => cachedGray(id) });
    const est = estimateOps(job.ops, device);
    const startLabel = { absolute: 'Absolute coordinates', user: 'User origin', current: 'Current position' }[prefs.startFrom];
    const g = generateGcode(job.ops, device, { name: this.doc.fileName, startFrom: startLabel, estimate: formatDuration(est.seconds) });
    return { ...job, est, gcode: g.text, lineCount: g.lines.length, selectedOnly };
  }
  async saveGcode() {
    const job = await this.buildJob({ forFile: true });
    if (!job.ops.length) { alertDialog('Nothing to output', job.warnings.join('\n') || 'No shapes with output enabled.'); return; }
    await saveFile({ title: 'Save G-code', defaultName: this.doc.fileName.replace(/\.\w+$/, '') + '.gc', filters: FILTERS.gcode, data: job.gcode });
    if (job.warnings.length) toast(job.warnings.join(' '), 'warn', 6000);
  }
  async runGcodeFile() {
    const [f] = await openFiles({ title: 'Run G-code file', filters: [...FILTERS.gcode, { name: 'All files', extensions: ['*'] }] });
    if (f) this.app.dialogs.gcodeFile(f.name, f.text());
  }
  async start() {
    const ctl = this.app.ctl;
    if (!ctl.transport) { toast('Connect to the machine first', 'warn'); return; }
    if (ctl.job) { toast('A job is already running', 'warn'); return; }
    const job = await this.buildJob();
    if (!job.ops.length) { alertDialog('Nothing to burn', job.warnings.join('\n') || 'No shapes with output enabled.'); return; }
    if (job.warnings.length && !(await confirmDialog('Check before starting', job.warnings.join('\n') + '\n\nStart anyway?', 'Start'))) return;
    this.startGcode(job.gcode, { name: this.doc.fileName, estimate: job.est.seconds });
  }
  startGcode(text, meta) {
    try { this.app.ctl.startJob(text, { ...meta, stopOnError: !!this.app.prefs.stopOnError }); }
    catch (e) { alertDialog('Cannot start', e.message); }
  }
  async frame(selectedOnly) {
    const ctl = this.app.ctl;
    if (!ctl.transport) { toast('Connect to the machine first', 'warn'); return; }
    const job = await this.buildJob({ selectedOnly: selectedOnly ?? (this.app.prefs.cutSelectedOnly && this.doc.selection.size > 0) });
    if (!job.machineBox || !G.boxValid(job.machineBox)) { toast('Nothing to frame', 'warn'); return; }
    const d = this.app.device;
    ctl.frame(job.machineBox, { power: d.frameMode === 'low' ? +d.framePower || 1 : 0, feed: +d.frameSpeed || 1500 });
  }
  moveSelToLaser() {
    const b = this.doc.selectionBox(); if (!G.boxValid(b)) return;
    const c = this.app.ctl; const pos = this.app.device.homing ? c.mpos : c.wpos;
    const [wx, wy] = this.view.fromDisp(pos.x, pos.y);
    const [ax, ay] = G.boxAnchor(b, this.app.prefs.jobOrigin[0], this.app.prefs.jobOrigin[1]);
    this.transformSel('Move to laser', G.translate(wx - ax, wy - ay));
  }
  async preview() { this.app.dialogs.preview(await this.buildJob({ forFile: !this.app.ctl.transport })); }
  previewGcodeSegments(text) { return parseGcodeMoves(text, { sMax: +this.app.device.sMax || 1000 }); }
}

export { bakeTransform, weld, textToB64 };
