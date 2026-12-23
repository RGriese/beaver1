// Document: shapes, layer (cut) settings, image assets, selection and undo history.
import { defaultLayer } from './settings.js';
import { leaves, shapesBox, cloneShape } from './shapes.js';
import * as G from './geom.js';

const MAX_UNDO = 200;

export class Doc extends EventTarget {
  constructor() {
    super();
    this.reset();
  }

  reset() {
    this.shapes = [];
    this.layers = {};       // palette index -> layer settings (kept even when unused)
    this.layerOrder = [];   // palette indices in cut order (only layers in use)
    this.assets = {};       // asset id -> data URL (images); immutable, excluded from undo snapshots
    this.selection = new Set();
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false;
    this.filePath = null;
    this.fileName = 'Untitled';
    this.notes = '';
    this.emit('change'); this.emit('selection'); this.emit('layers');
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // ---------- history
  snapshot() { return JSON.stringify({ shapes: this.shapes, layers: this.layers, layerOrder: this.layerOrder, notes: this.notes }); }
  restore(snap) {
    const o = JSON.parse(snap);
    this.shapes = o.shapes; this.layers = o.layers; this.layerOrder = o.layerOrder; this.notes = o.notes || '';
    const ids = new Set(this.shapes.map(s => s.id));
    this.selection = new Set([...this.selection].filter(id => ids.has(id)));
    this.syncLayers();
    this.emit('change'); this.emit('selection'); this.emit('layers');
  }
  /** Run a mutation as one undoable step. */
  change(label, fn) {
    const before = this.snapshot();
    const r = fn();
    this.undoStack.push({ label, snap: before });
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    this.redoStack = [];
    this.syncLayers();
    this.setDirty(true);
    this.emit('change', { label });
    this.emit('layers');
    return r;
  }
  /** Begin a continuous edit (e.g. dragging): store snapshot once, mutate freely, then commit. */
  beginEdit(label) { this._pending = { label, snap: this.snapshot() }; }
  commitEdit() {
    if (!this._pending) return;
    const { label, snap } = this._pending; this._pending = null;
    if (snap === this.snapshot()) return;
    this.undoStack.push({ label, snap });
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    this.redoStack = [];
    this.syncLayers();
    this.setDirty(true);
    this.emit('change', { label }); this.emit('layers');
  }
  cancelEdit() { if (this._pending) { this.restore(this._pending.snap); this._pending = null; } }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }
  undo() {
    const e = this.undoStack.pop(); if (!e) return;
    this.redoStack.push({ label: e.label, snap: this.snapshot() });
    this.restore(e.snap); this.setDirty(true);
  }
  redo() {
    const e = this.redoStack.pop(); if (!e) return;
    this.undoStack.push({ label: e.label, snap: this.snapshot() });
    this.restore(e.snap); this.setDirty(true);
  }
  setDirty(d) { if (this.dirty !== d) { this.dirty = d; this.emit('dirty', d); } }

  // ---------- shapes
  byId(id) { return this.shapes.find(s => s.id === id); }
  add(shapes, select = true) {
    shapes = [].concat(shapes);
    this.shapes.push(...shapes);
    if (select) this.select(shapes.map(s => s.id));
    return shapes;
  }
  removeIds(ids) {
    const set = new Set(ids);
    this.shapes = this.shapes.filter(s => !set.has(s.id));
    for (const id of ids) this.selection.delete(id);
    this.emit('selection');
  }
  selected() { return this.shapes.filter(s => this.selection.has(s.id)); }
  select(ids, additive = false) {
    if (!additive) this.selection.clear();
    for (const id of [].concat(ids)) this.selection.add(id);
    this.emit('selection');
  }
  toggleSelect(id) { if (this.selection.has(id)) this.selection.delete(id); else this.selection.add(id); this.emit('selection'); }
  clearSelection() { if (this.selection.size) { this.selection.clear(); this.emit('selection'); } }
  selectAll() { this.select(this.shapes.map(s => s.id)); }
  selectionBox() { return shapesBox(this.selected()); }
  bounds() { return shapesBox(this.shapes); }

  // ---------- layers
  layer(index) {
    if (!this.layers[index]) this.layers[index] = defaultLayer(index);
    return this.layers[index];
  }
  usedLayerIndices() {
    const used = new Set();
    for (const s of this.shapes) for (const { s: l } of leaves(s)) used.add(l.layer);
    return used;
  }
  syncLayers() {
    const used = this.usedLayerIndices();
    this.layerOrder = this.layerOrder.filter(i => used.has(i));
    for (const i of [...used].sort((a, b) => a - b)) if (!this.layerOrder.includes(i)) this.layerOrder.push(i);
    for (const i of used) this.layer(i);
  }
  /** Assign selected shapes (and their group children) to a layer. */
  assignLayer(shapes, index, mode) {
    const L = this.layer(index);
    if (mode && L.mode !== mode && !this.usedLayerIndices().has(index)) L.mode = mode;
    for (const s of shapes) for (const { s: l } of leaves(s)) { l.layer = index; l.rev++; }
  }
  /** First palette index that is unused, preferring ones without saved settings. */
  freeLayerIndex(start = 0) {
    const used = this.usedLayerIndices();
    for (let i = start; i < 30; i++) if (!used.has(i)) return i;
    return start;
  }

  // ---------- assets
  addAsset(dataURL) {
    for (const [k, v] of Object.entries(this.assets)) if (v === dataURL) return k;
    const id = G.uid('a');
    this.assets[id] = dataURL;
    return id;
  }

  // ---------- project files
  toProject(device) {
    const usedAssets = new Set();
    for (const s of this.shapes) for (const { s: l } of leaves(s)) if (l.type === 'image') usedAssets.add(l.asset);
    const assets = {};
    for (const k of usedAssets) if (this.assets[k]) assets[k] = this.assets[k];
    return {
      format: 'beamforge-project', version: 1, savedAt: new Date().toISOString(),
      shapes: this.shapes, layers: this.layers, layerOrder: this.layerOrder, assets, notes: this.notes,
      device: device ? { name: device.name, width: device.width, height: device.height } : undefined,
    };
  }
  loadProject(o, name, path) {
    if (!o || o.format !== 'beamforge-project') throw new Error('Not a Beaver project file');
    this.reset();
    this.shapes = o.shapes || [];
    this.layers = o.layers || {};
    this.layerOrder = o.layerOrder || [];
    this.assets = o.assets || {};
    this.notes = o.notes || '';
    this.fileName = name || 'Project'; this.filePath = path || null;
    this.syncLayers();
    this.setDirty(false);
    this.emit('change'); this.emit('layers'); this.emit('selection');
  }

  duplicate(shapes, offset = [0, 0]) {
    return shapes.map(s => {
      const c = cloneShape(s);
      c.m = G.mul(G.translate(offset[0], offset[1]), c.m);
      return c;
    });
  }
}
