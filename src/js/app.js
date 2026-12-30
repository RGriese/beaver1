// Beaver — application bootstrap and chrome (menus, toolbars, palette, shortcuts).
import { Doc } from './core/doc.js';
import { defaultDevice, defaultRouterDevice, defaultPrefs, loadJSON, saveJSON, mergeDefaults, upgradeRouterDevice, PALETTE, LAYER_MODES } from './core/settings.js';
import { onFontsChanged, DEFAULT_FONT } from './core/text.js';
import { Controller } from './machine/controller.js';
import { View, isTyping } from './ui/view.js';
import { Actions } from './ui/actions.js';
import { Dialogs } from './ui/dialogs.js';
import { Panels } from './ui/panels.js';
import { h, icon, iconButton, showMenu, closeMenus, toast, units, fmtNum, anyModalOpen, confirmDialog, debounce } from './ui/dom.js';
import * as P from './platform.js';
import * as G from './core/geom.js';
import { serialSupported } from './machine/transport.js';
import { RouterWorkspace, routerGuide } from './ui/router.js';

class App {
  constructor() {
    this.bus = new EventTarget();
    this.prefs = mergeDefaults(defaultPrefs(), loadJSON('prefs', {}));
    this.device = mergeDefaults(defaultDevice(), loadJSON('device', {}));
    const savedRouter = loadJSON('routerDevice', {});
    this.routerDevice = upgradeRouterDevice(mergeDefaults(defaultRouterDevice(), savedRouter), savedRouter);
    this.mode = this.prefs.mode === 'laser' ? 'laser' : 'router';
    this.doc = new Doc();
    // the controller always talks with the profile of the workspace that is showing
    this.ctl = new Controller(() => this.mode === 'router' ? this.routerDevice : this.device);
    this.currentLayer = 0;
    this.lockRatio = true;
    this.polygonSides = 6;
    this.textDefaults = { text: 'Text', font: DEFAULT_FONT, size: 10, bold: false, italic: false, align: 'left', spacing: 0, lineHeight: 1.6, weld: false };
    this.actions = new Actions(this);
    this.dialogs = new Dialogs(this);
    this.view = new View(this, document.getElementById('canvas-wrap'));
    this.panels = new Panels(this);
    this.buildMenus();
    this.buildToolbar();
    this.buildToolbox();
    this.buildNumbar();
    this.buildPalette();
    this.buildTabs();
    this.buildStatusbar();
    this.router = new RouterWorkspace(this, document.getElementById('router'));
    this.setMode(this.mode, true);
    this.bindKeys();
    this.bindDropPaste();
    this.bindSplitter();
    this.doc.addEventListener('change', () => { this.view.invalidate(); this.autosave(); });
    this.doc.addEventListener('selection', () => this.view.invalidate());
    this.doc.addEventListener('dirty', e => { P.setDirty(e.detail); this.updateTitle(); });
    onFontsChanged(() => this.view.invalidate());
    P.setPortChooser(list => this.dialogs.choosePort(list));
    if (P.isElectron) P.bf.onOpenFile(f => {
      const file = P.wrapFile(f), gcode = ['nc', 'tap', 'ngc', 'gc'].includes(file.ext);
      if (gcode && this.mode !== 'router') { if (this.ctl.job) { toast('Finish or stop the running job first.', 'warn'); return; } this.setMode('router'); }
      return this.mode === 'router' ? this.router.loadFile(file) : this.actions.openFile(file);
    });
    this.updateTitle();
    P.loadSystemFonts().then(n => n && console.info(`${n} system font faces available`));
    this.offerRecovery();
    if (P.isElectron) P.bf.appInfo().then(i => { this.canUninstall = !!i.canUninstall; });
    // in a browser, closing the tab during a job stops the machine mid-cut
    window.addEventListener('beforeunload', e => { if (!P.isElectron && (this.doc.dirty || this.ctl.job)) { e.preventDefault(); e.returnValue = ''; } });
    if (!P.hasSerial) setTimeout(() => toast('This browser can design and save .nc files. To control the machine, open Beaver in Chrome or Microsoft Edge on a computer.', 'info', 9000), 1200);
  }

  on(type, fn) { this.bus.addEventListener(type, e => fn(e.detail)); }
  emit(type, detail) { this.bus.dispatchEvent(new CustomEvent(type, { detail })); }
  emitView() { this.emit('view'); }
  savePrefs() { saveJSON('prefs', this.prefs); }
  setPrefs(p) { this.prefs = p; this.savePrefs(); this.emit('prefs'); this.view.invalidate(); this.refreshNumbar(); }
  setDevice(d) {
    const sizeChanged = d.width !== this.device.width || d.height !== this.device.height || d.origin !== this.device.origin;
    this.device = d; saveJSON('device', d);
    this.emit('device');
    if (sizeChanged) this.view.zoomFit(); else this.view.invalidate();
  }
  setRouterDevice(d) { this.routerDevice = d; saveJSON('routerDevice', d); this.emit('device'); }
  /** Switch between the laser design workspace and the CNC router workspace. */
  setMode(mode, initial = false) {
    if (!initial && mode === this.mode) return;
    if (!initial && this.ctl.job) { toast('Finish or stop the running job first.', 'warn'); return; }
    if (!initial && this.ctl.transport) { this.ctl.disconnect(); toast('Disconnected — reconnect in the new workspace.', 'info'); }
    this.mode = mode; this.prefs.mode = mode; this.savePrefs();
    document.body.classList.toggle('mode-router', mode === 'router');
    document.body.classList.toggle('mode-laser', mode === 'laser');
    this.modeSwitch?.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
    this.router.attachConsole(mode === 'router');
    this.rebuildMenus();
    this.updateTitle();
    if (mode === 'laser') requestAnimationFrame(() => { this.view.resize?.(); this.view.invalidate(); });
    else requestAnimationFrame(() => this.router.viewer.resize());
  }
  updateTitle() {
    if (this.mode === 'router') P.setTitle(`${this.router?.job?.name || 'CNC Router'} — Beaver`);
    else P.setTitle(`${this.doc.fileName}${this.doc.dirty ? ' •' : ''} — Beaver`);
  }

  // ------------------------------------------------------------ autosave / recovery
  autosave = debounce(() => {
    try {
      const s = JSON.stringify(this.doc.toProject());
      if (s.length < 4.5e6) saveJSON('autosave', { at: Date.now(), name: this.doc.fileName, project: s });
    } catch { /* quota */ }
  }, 2000);
  async offerRecovery() {
    const a = loadJSON('autosave', null);
    if (!a || !a.project) return;
    let o; try { o = JSON.parse(a.project); } catch { return; }
    if (!o.shapes || !o.shapes.length) return;
    await new Promise(r => setTimeout(r, 300));
    if (this.doc.shapes.length) return;
    if (await confirmDialog('Recover work?', `An auto-saved copy of "${a.name}" from ${new Date(a.at).toLocaleString()} was found (${o.shapes.length} object(s)). Restore it?`, 'Restore')) {
      this.doc.loadProject(o, a.name);
      this.doc.setDirty(true);
      this.view.zoomFit();
    } else saveJSON('autosave', null);
  }

  // ------------------------------------------------------------ menus
  menuDefs() {
    const A = this.actions, D = this.dialogs, doc = this.doc, v = this.view;
    const has = () => doc.selection.size > 0;
    const conn = () => !!this.ctl.transport;
    if (this.mode === 'router') return this.routerMenuDefs();
    return {
      File: () => [
        { label: 'New', key: 'Ctrl+N', action: () => A.newDoc() },
        { label: 'Open…', key: 'Ctrl+O', action: () => A.openProject() },
        { label: 'Save', key: 'Ctrl+S', action: () => A.saveProject() },
        { label: 'Save as…', key: 'Ctrl+Shift+S', action: () => A.saveProject(true) },
        '-',
        { label: 'Import…', key: 'Ctrl+I', action: () => A.importDialog() },
        { label: 'Export SVG…', key: 'Ctrl+E', action: () => A.exportSVG() },
        { label: 'Save G-code…', action: () => A.saveGcode() },
        '-',
        { label: 'Settings…', action: () => D.preferences() },
        { label: 'Exit', hidden: !P.isElectron, action: () => window.close() },
      ],
      Edit: () => [
        { label: 'Undo', key: 'Ctrl+Z', action: () => doc.undo(), disabled: !doc.canUndo() },
        { label: 'Redo', key: 'Ctrl+Y', action: () => doc.redo(), disabled: !doc.canRedo() },
        '-',
        { label: 'Cut', key: 'Ctrl+X', action: () => A.cut(), disabled: !has() },
        { label: 'Copy', key: 'Ctrl+C', action: () => A.copy(), disabled: !has() },
        { label: 'Paste', key: 'Ctrl+V', action: () => A.paste(), disabled: !A.clipboard },
        { label: 'Paste in place', key: 'Ctrl+Alt+V', action: () => A.paste(true), disabled: !A.clipboard },
        { label: 'Duplicate', key: 'Ctrl+D', action: () => A.duplicate(), disabled: !has() },
        { label: 'Delete', key: 'Del', action: () => A.deleteSel(), disabled: !has() },
        '-',
        { label: 'Select all', key: 'Ctrl+A', action: () => A.selectAll() },
        { label: 'Invert selection', action: () => A.invertSelection() },
        { label: 'Select open shapes', action: () => A.selectOpen() },
        { label: 'Select all in current layer', action: () => A.selectLayer(this.currentLayer) },
        '-',
        { label: 'Convert to path', key: 'Ctrl+Shift+C', action: () => A.convertToPath(), disabled: !has() },
        { label: 'Close open paths', action: () => A.closePaths(), disabled: !has() },
        { label: 'Break apart', action: () => A.breakApart(), disabled: !has() },
      ],
      Tools: () => [
        { label: 'Select', key: 'V', action: () => v.setTool('select'), checked: v.tool === 'select' },
        { label: 'Edit nodes', key: 'N', action: () => v.setTool('node'), checked: v.tool === 'node' },
        { label: 'Line / polyline', key: 'L', action: () => v.setTool('line'), checked: v.tool === 'line' },
        { label: 'Rectangle', key: 'R', action: () => v.setTool('rect'), checked: v.tool === 'rect' },
        { label: 'Ellipse', key: 'E', action: () => v.setTool('ellipse'), checked: v.tool === 'ellipse' },
        { label: 'Polygon', key: 'P', action: () => v.setTool('polygon'), checked: v.tool === 'polygon' },
        { label: 'Text', key: 'T', action: () => v.setTool('text'), checked: v.tool === 'text' },
        '-',
        { label: 'Offset shapes…', action: () => D.offsetDialog(), disabled: !has() },
        { label: 'Weld / union', action: () => A.booleanOp('union'), disabled: !has() },
        { label: 'Boolean subtract', action: () => A.booleanOp('difference'), disabled: doc.selection.size < 2 },
        { label: 'Boolean intersect', action: () => A.booleanOp('intersection'), disabled: doc.selection.size < 2 },
        '-',
        { label: 'Grid array…', action: () => D.gridArrayDialog(), disabled: !has() },
        { label: 'Circular array…', action: () => D.circularArrayDialog(), disabled: !has() },
        '-',
        { label: 'Adjust image…', action: () => A.imageSettings() },
        { label: 'Trace image…', action: () => A.traceImage() },
      ],
      Arrange: () => [
        { label: 'Group', key: 'Ctrl+G', action: () => A.group(), disabled: doc.selection.size < 2 },
        { label: 'Ungroup', key: 'Ctrl+U', action: () => A.ungroup(), disabled: !has() },
        '-',
        { label: 'Align left', action: () => A.align('left'), disabled: !has() },
        { label: 'Align horizontal centres', action: () => A.align('hcenter'), disabled: !has() },
        { label: 'Align right', action: () => A.align('right'), disabled: !has() },
        { label: 'Align top', action: () => A.align('top'), disabled: !has() },
        { label: 'Align vertical centres', action: () => A.align('vcenter'), disabled: !has() },
        { label: 'Align bottom', action: () => A.align('bottom'), disabled: !has() },
        { label: 'Distribute horizontally', action: () => A.distribute('h'), disabled: doc.selection.size < 3 },
        { label: 'Distribute vertically', action: () => A.distribute('v'), disabled: doc.selection.size < 3 },
        { label: 'Move to bed centre', action: () => A.centerOnBed(), disabled: !has() },
        '-',
        { label: 'Mirror horizontal', action: () => A.mirror('h'), disabled: !has() },
        { label: 'Mirror vertical', action: () => A.mirror('v'), disabled: !has() },
        { label: 'Rotate 90° clockwise', action: () => A.rotate(90), disabled: !has() },
        { label: 'Rotate 90° counter-clockwise', action: () => A.rotate(-90), disabled: !has() },
        '-',
        { label: 'Bring to front', action: () => A.zorder('front'), disabled: !has() },
        { label: 'Send to back', action: () => A.zorder('back'), disabled: !has() },
      ],
      Laser: () => [
        { label: conn() ? 'Disconnect' : 'Connect', action: () => this.panels.laser.toggleConnect(false) },
        { label: 'Connect to simulator', action: () => this.panels.laser.toggleConnect(true), hidden: conn() },
        { label: 'Device settings…', action: () => D.deviceSettings() },
        '-',
        { label: 'Preview', key: 'Alt+P', action: () => A.preview() },
        { label: 'Frame', key: 'Alt+F', action: () => A.frame(), disabled: !conn() },
        { label: 'Start', key: 'Alt+S', action: () => A.start(), disabled: !conn() || !!this.ctl.job },
        { label: 'Pause / resume', action: () => this.ctl.job?.paused ? this.ctl.resumeJob() : this.ctl.pauseJob(), disabled: !this.ctl.job },
        { label: 'Stop', action: () => this.ctl.stopJob(), disabled: !conn() },
        '-',
        { label: 'Home', action: () => this.ctl.home(), disabled: !conn() || !this.device.homing },
        { label: 'Unlock ($X)', action: () => this.ctl.unlock(), disabled: !conn() },
        { label: 'Set origin here', action: () => this.ctl.setOrigin(), disabled: !conn() },
        '-',
        { label: 'Save G-code…', action: () => A.saveGcode() },
        { label: 'Run G-code file…', action: () => A.runGcodeFile() },
        { label: 'Material test…', action: () => D.materialTest() },
      ],
      View: () => [
        { label: 'Zoom to bed', key: 'F', action: () => v.zoomFit() },
        { label: 'Zoom to selection', key: 'Shift+F', action: () => v.zoomFit(doc.selectionBox()), disabled: !has() },
        { label: 'Zoom to all objects', action: () => v.zoomFit(doc.bounds()) },
        { label: 'Zoom in', key: '+', action: () => v.zoomAt(1.25) },
        { label: 'Zoom out', key: '−', action: () => v.zoomAt(0.8) },
        '-',
        { label: 'Snap to grid', checked: this.prefs.snapGrid, action: () => { this.prefs.snapGrid = !this.prefs.snapGrid; this.savePrefs(); } },
        { label: 'Show travel in preview', checked: this.prefs.showTravel, action: () => { this.prefs.showTravel = !this.prefs.showTravel; this.savePrefs(); } },
      ],
      Help: () => [
        { label: 'AtomStack C4 Pro quick start', action: () => D.c4Guide() },
        { label: 'Keyboard shortcuts', action: () => D.shortcuts() },
        { label: 'About Beaver', action: () => D.about() },
        ...this.uninstallItem(),
      ],
    };
  }
  routerMenuDefs() {
    const R = this.router, ctl = this.ctl, D = this.dialogs;
    const conn = () => !!ctl.transport, idle = () => conn() && !ctl.job && ctl.state !== 'Alarm';
    return {
      File: () => [
        { label: 'Open picture or drawing…', key: 'Ctrl+O', action: () => R.openPicture() },
        { label: 'Open .nc file to view or run…', action: () => R.openNc() },
        '-',
        { label: 'Save .nc…', key: 'Ctrl+S', action: () => R.saveNc(), disabled: !R.job },
        '-',
        { label: 'Settings…', action: () => D.preferences() },
        { label: 'Exit', action: () => window.close(), hidden: !P.isElectron },
      ],
      Machine: () => [
        { label: conn() ? 'Disconnect' : 'Connect', action: () => R.toggleConnect(false) },
        { label: 'Connect to simulator', action: () => R.toggleConnect(true), hidden: conn() },
        { label: 'Router settings…', action: () => R.deviceSettings() },
        '-',
        { label: 'Home ($H)', action: () => ctl.home(), disabled: !conn() || !!ctl.job },
        { label: 'Unlock ($X)', action: () => ctl.unlock(), disabled: !conn() },
        { label: 'Zero X and Y here', action: () => ctl.zero('XY'), disabled: !idle() },
        { label: 'Zero Z here', action: () => ctl.zero('Z'), disabled: !idle() },
        { label: 'Zero X, Y and Z here', action: () => ctl.zero('XYZ'), disabled: !idle() },
        { label: 'Probe Z with touch plate…', action: () => R.probe(), disabled: !idle() },
        { label: 'Go to X0 Y0 (safe height)', action: () => ctl.goToZero({ safeZ: +R.O.safeZ || 5 }), disabled: !idle() },
        '-',
        { label: 'Carve', action: () => R.carve(), disabled: !R.job || !!ctl.job },
        { label: 'Step-by-step setup guide…', action: () => R.guide(), disabled: !R.job || !!ctl.job },
        { label: 'Spindle test…', action: () => R.spindleTest(), disabled: !conn() || !!ctl.job },
        { label: 'Pause / resume', action: () => ctl.job?.paused ? ctl.resumeJob() : ctl.pauseJob(), disabled: !ctl.job },
        { label: 'Stop', action: () => R.stop(), disabled: !conn() },
      ],
      View: () => [
        { label: '3D view', action: () => R.viewer.setView('iso') },
        { label: 'Top (X/Y)', action: () => R.viewer.setView('top') },
        { label: 'Front (X/Z)', action: () => R.viewer.setView('front') },
        { label: 'Side (Y/Z)', action: () => R.viewer.setView('right') },
      ],
      Help: () => [
        { label: 'CNC router quick start', action: () => routerGuide() },
        { label: 'About Beaver', action: () => D.about() },
        ...this.uninstallItem(),
      ],
    };
  }
  /** Help → Uninstall (installed Windows copies, and Beaver.app on a Mac). */
  uninstallItem() {
    if (!P.isElectron || !this.canUninstall) return [];
    return ['-', { label: 'Uninstall Beaver…', action: async () => {
      if (this.ctl.job) { toast('Finish or stop the running job first.', 'warn'); return; }
      const r = await P.bf.uninstall();
      if (!r.ok && !r.cancelled) toast(r.msg, 'warn', 8000);
    } }];
  }
  rebuildMenus() { const bar = document.getElementById('menubar'); bar.replaceChildren(); closeMenus(); this.buildMenus(); }
  buildMenus() {
    const bar = document.getElementById('menubar');
    const defs = this.menuDefs();
    let active = null;
    const open = (name, el) => {
      closeMenus();
      el.classList.add('open'); active = name;
      const r = el.getBoundingClientRect();
      const m = showMenu(this.menuDefs()[name](), r.left, r.bottom);
      m.classList.add('from-bar');
      const obs = new MutationObserver(() => { if (!m.isConnected) { el.classList.remove('open'); active = null; obs.disconnect(); } });
      obs.observe(document.body, { childList: true });
    };
    for (const name of Object.keys(defs)) {
      const el = h('div', { class: 'mb-item', tabindex: -1 }, name);
      el.onmousedown = e => { e.preventDefault(); if (active === name) { closeMenus(); active = null; } else open(name, el); };
      el.onmouseenter = () => { if (active && active !== name) open(name, el); };
      bar.append(el);
    }
    this.modeSwitch = h('div', { class: 'mode-switch', title: 'Choose the machine you are working with' },
      ...[['laser', 'Laser engraver'], ['router', 'CNC router']].map(([m, l]) => h('button', { type: 'button', 'data-mode': m, class: m === this.mode ? 'on' : '', onclick: () => this.setMode(m) }, l)));
    bar.append(h('div', { class: 'grow' }), this.modeSwitch, h('div', { class: 'brand' }, h('img', { src: 'icon.png', alt: '', width: 18, height: 18 }), ' Beaver'));
  }

  buildToolbar() {
    const A = this.actions, D = this.dialogs, v = this.view, doc = this.doc;
    const tb = document.getElementById('toolbar');
    const sep = () => h('span', { class: 'sep' });
    tb.append(
      iconButton('new', 'New (Ctrl+N)', () => A.newDoc()), iconButton('open', 'Open project (Ctrl+O)', () => A.openProject()), iconButton('save', 'Save (Ctrl+S)', () => A.saveProject()),
      sep(), iconButton('import', 'Import SVG / DXF / image (Ctrl+I)', () => A.importDialog()), iconButton('export', 'Export SVG', () => A.exportSVG()),
      sep(), iconButton('undo', 'Undo (Ctrl+Z)', () => doc.undo()), iconButton('redo', 'Redo (Ctrl+Y)', () => doc.redo()),
      sep(), iconButton('cut', 'Cut', () => A.cut()), iconButton('copy', 'Copy', () => A.copy()), iconButton('paste', 'Paste', () => A.paste()), iconButton('trash', 'Delete', () => A.deleteSel()),
      sep(), iconButton('zoomIn', 'Zoom in', () => v.zoomAt(1.25)), iconButton('zoomOut', 'Zoom out', () => v.zoomAt(0.8)), iconButton('zoomFit', 'Zoom to bed (F)', () => v.zoomFit()), iconButton('zoomSel', 'Zoom to selection (Shift+F)', () => v.zoomFit(doc.selectionBox())),
      sep(), iconButton('group', 'Group (Ctrl+G)', () => A.group()), iconButton('ungroup', 'Ungroup (Ctrl+U)', () => A.ungroup()),
      sep(), iconButton('mirrorH', 'Mirror horizontally', () => A.mirror('h')), iconButton('mirrorV', 'Mirror vertically', () => A.mirror('v')), iconButton('rotCCW', 'Rotate 90° CCW', () => A.rotate(-90)), iconButton('rotCW', 'Rotate 90° CW', () => A.rotate(90)),
      sep(), iconButton('alignL', 'Align left', () => A.align('left')), iconButton('alignCH', 'Align centres horizontally', () => A.align('hcenter')), iconButton('alignR', 'Align right', () => A.align('right')),
      iconButton('alignT', 'Align top', () => A.align('top')), iconButton('alignCV', 'Align centres vertically', () => A.align('vcenter')), iconButton('alignB', 'Align bottom', () => A.align('bottom')),
      iconButton('distH', 'Distribute horizontally', () => A.distribute('h')), iconButton('distV', 'Distribute vertically', () => A.distribute('v')), iconButton('center', 'Move to bed centre', () => A.centerOnBed()),
      sep(), iconButton('array', 'Grid array', () => D.gridArrayDialog()), iconButton('circArray', 'Circular array', () => D.circularArrayDialog()), iconButton('offset', 'Offset shapes', () => D.offsetDialog()),
      iconButton('union', 'Weld / union', () => A.booleanOp('union')), iconButton('subtract', 'Subtract', () => A.booleanOp('difference')), iconButton('intersect', 'Intersect', () => A.booleanOp('intersection')),
      sep(), iconButton('trace', 'Trace image', () => A.traceImage()), iconButton('test', 'Material test', () => D.materialTest()),
      h('span', { class: 'grow' }),
      iconButton('preview', 'Preview (Alt+P)', () => A.preview(), { label: 'Preview', class: 'labeled' }),
      iconButton('device', 'Device settings', () => D.deviceSettings(), { label: 'Device', class: 'labeled' }),
    );
  }

  buildToolbox() {
    const tb = document.getElementById('toolbox');
    const tools = [['select', 'Select (V)'], ['node', 'Edit nodes (N)'], ['line', 'Line / polyline (L): click points, double-click to finish'], ['rect', 'Rectangle (R)'], ['ellipse', 'Ellipse (E)'], ['polygon', 'Polygon (P)'], ['text', 'Text (T)'], ['pan', 'Pan (Space + drag)']];
    for (const [t, title] of tools) tb.append(iconButton(t, title, () => this.view.setTool(t), { cmd: 'tool-' + t, size: 20 }));
    tb.append(h('div', { class: 'tb-sep' }), iconButton('weld', 'Weld (union)', () => this.actions.booleanOp('union'), { size: 20 }), iconButton('convert', 'Convert to path', () => this.actions.convertToPath(), { size: 20 }), iconButton('breakApart', 'Break apart', () => this.actions.breakApart(), { size: 20 }));
    const upd = t => tb.querySelectorAll('[data-cmd^="tool-"]').forEach(b => b.classList.toggle('active', b.dataset.cmd === 'tool-' + t));
    this.on('tool', upd); upd('select');
  }

  buildNumbar() {
    const nb = document.getElementById('numbar');
    this.numAnchor = [0, 1];
    const mk = (id, label, title) => {
      const inp = h('input', { type: 'number', step: 'any', id: 'num-' + id, title });
      const commit = () => {
        const lu = units.len(this.prefs);
        let v = parseFloat(inp.value); if (!isFinite(v)) { this.refreshNumbar(); return; }
        if (id !== 'rot') v /= lu.k;
        this.actions.applyNumeric(id, v, this.numAnchor, this.lockRatio);
        if (id === 'rot') inp.value = '';
        this.refreshNumbar();
      };
      inp.onchange = commit;
      inp.onkeydown = e => { if (e.key === 'Enter') { commit(); inp.select(); } e.stopPropagation(); };
      return [h('label', { class: 'nf' }, h('span', {}, label), inp), inp];
    };
    const [xl, xi] = mk('x', 'X', 'Position of the anchor point'), [yl, yi] = mk('y', 'Y'), [wl, wi] = mk('w', 'W', 'Width'), [hl, hi] = mk('h', 'H', 'Height'), [rl, ri] = mk('rot', 'Rotate', 'Rotate the selection by this many degrees (Enter)');
    const anchor = h('div', { class: 'anchor-grid', title: 'Reference point for X/Y and scaling' });
    for (const ay of [0, 0.5, 1]) for (const ax of [0, 0.5, 1]) {
      const c = h('button', { class: 'og', type: 'button' }); c.dataset.a = `${ax},${ay}`;
      c.onclick = () => { this.numAnchor = [ax, ay]; this.refreshNumbar(); };
      anchor.append(c);
    }
    const lock = iconButton('lock', 'Lock aspect ratio', () => { this.lockRatio = !this.lockRatio; this.refreshNumbar(); });
    this.unitLabel = h('span', { class: 'unit' });
    this.num = { xi, yi, wi, hi, ri, anchor, lock };
    nb.append(anchor, xl, yl, this.unitLabel, wl, lock, hl, h('span', { class: 'sep' }), rl, h('span', { class: 'unit' }, '°'), h('span', { class: 'grow' }), h('span', { class: 'hint', id: 'hint' }));
    this.doc.addEventListener('selection', () => this.refreshNumbar());
    this.doc.addEventListener('change', () => this.refreshNumbar());
    this.on('selection-geom', () => this.refreshNumbar());
    this.refreshNumbar();
  }
  refreshNumbar() {
    if (!this.num) return;
    const { xi, yi, wi, hi, anchor, lock } = this.num;
    const lu = units.len(this.prefs);
    this.unitLabel.textContent = lu.label;
    const b = this.doc.selectionBox();
    const ok = G.boxValid(b);
    for (const i of [xi, yi, wi, hi, this.num.ri]) i.disabled = !ok;
    anchor.querySelectorAll('.og').forEach(c => c.classList.toggle('on', c.dataset.a === this.numAnchor.join(',')));
    lock.classList.toggle('active', this.lockRatio);
    lock.replaceChildren(icon(this.lockRatio ? 'lock' : 'unlockRatio', 16));
    if (!ok) { for (const i of [xi, yi, wi, hi]) i.value = ''; return; }
    const [ax, ay] = G.boxAnchor(b, this.numAnchor[0], this.numAnchor[1]);
    const [dx, dy] = this.view.dispCoord(ax, ay);
    if (document.activeElement !== xi) xi.value = fmtNum(dx * lu.k, lu.dec + 1);
    if (document.activeElement !== yi) yi.value = fmtNum(dy * lu.k, lu.dec + 1);
    if (document.activeElement !== wi) wi.value = fmtNum((b.maxX - b.minX) * lu.k, lu.dec + 1);
    if (document.activeElement !== hi) hi.value = fmtNum((b.maxY - b.minY) * lu.k, lu.dec + 1);
  }

  buildPalette() {
    const pal = document.getElementById('palette');
    PALETTE.forEach((c, i) => {
      const sw = h('button', { class: 'pal', type: 'button', title: `Layer ${String(i).padStart(2, '0')} — click to put the selection on this layer`, style: { background: c } }, h('span', {}, String(i).padStart(2, '0')));
      sw.onclick = () => this.actions.setLayer(i);
      pal.append(sw);
    });
    const upd = () => pal.querySelectorAll('.pal').forEach((b, i) => b.classList.toggle('on', i === this.currentLayer));
    this.on('layer-current', upd); upd();
  }

  buildTabs() {
    const tabs = document.getElementById('tabs');
    const defs = [['laser', 'Laser', 'laser'], ['move', 'Move', 'move'], ['console', 'Console', 'console'], ['library', 'Library', 'library'], ['shape', 'Shape', 'select']];
    const show = id => {
      document.querySelectorAll('.tab-body').forEach(t => t.classList.toggle('on', t.id === 'tab-' + id));
      tabs.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === id));
      this.prefs.tab = id; this.savePrefs();
    };
    for (const [id, label, ic] of defs) tabs.append(h('button', { class: 'tab', type: 'button', 'data-tab': id, onclick: () => show(id) }, icon(ic, 14), ' ' + label));
    show(this.prefs.tab || 'laser');
  }

  buildStatusbar() {
    const sb = document.getElementById('statusbar');
    const pos = h('span', { class: 'sb-pos' }), sel = h('span'), zoom = h('span'), mach = h('span', { class: 'sb-mach' }), hint = h('span', { class: 'grow sb-hint' });
    sb.append(pos, sel, zoom, hint, mach);
    this.on('cursor', ([x, y]) => { const lu = units.len(this.prefs); pos.textContent = `X ${fmtNum(x * lu.k, lu.dec)}  Y ${fmtNum(y * lu.k, lu.dec)} ${lu.label}`; });
    const upd = () => {
      const lu = units.len(this.prefs); const b = this.doc.selectionBox();
      sel.textContent = G.boxValid(b) ? `Selection ${fmtNum((b.maxX - b.minX) * lu.k, lu.dec)} × ${fmtNum((b.maxY - b.minY) * lu.k, lu.dec)} ${lu.label}` : `${this.doc.shapes.length} object(s)`;
    };
    this.doc.addEventListener('selection', upd); this.doc.addEventListener('change', upd); this.on('selection-geom', upd); upd();
    this.on('view', () => { zoom.textContent = `${Math.round(this.view.zoom / 3.78 * 100)}%`; });
    this.on('machine-status', s => { mach.textContent = s.connected ? `${s.state}` : ''; mach.className = 'sb-mach ' + (s.state || '').toLowerCase(); });
    const hints = { select: 'Click to select, drag to move. Drag left→right to select enclosed shapes, right→left to select touching shapes.', node: 'Drag nodes or handles. Double-click a segment to add a node, Del removes the selected node.', line: 'Click to add points. Double-click or Enter to finish, click the first point to close. Shift = 45°.', rect: 'Drag to draw. Shift = square, Ctrl/Alt = from centre.', ellipse: 'Drag to draw. Shift = circle, Ctrl/Alt = from centre.', polygon: 'Drag from the centre outwards.', text: 'Click where the text should start.', pan: 'Drag to pan the view.' };
    this.on('tool', t => { hint.textContent = hints[t] || ''; });
    hint.textContent = hints.select;
    if (!serialSupported()) toast('This browser has no Web Serial support: machine control needs the desktop app, Chrome or Edge. Design and G-code export still work.', 'warn', 8000);
  }

  bindSplitter() {
    const sp = document.getElementById('splitter'), right = document.getElementById('right');
    const w = this.prefs.rightWidth; if (w) right.style.width = w + 'px';
    sp.addEventListener('pointerdown', e => {
      sp.setPointerCapture(e.pointerId);
      const x0 = e.clientX, w0 = right.getBoundingClientRect().width;
      const mv = ev => { right.style.width = Math.max(280, Math.min(640, w0 - (ev.clientX - x0))) + 'px'; };
      const up = () => { sp.removeEventListener('pointermove', mv); sp.removeEventListener('pointerup', up); this.prefs.rightWidth = right.getBoundingClientRect().width; this.savePrefs(); };
      sp.addEventListener('pointermove', mv); sp.addEventListener('pointerup', up);
    });
  }

  // ------------------------------------------------------------ keyboard
  bindKeys() {
    window.addEventListener('keydown', e => {
      if (anyModalOpen() || isTyping(e)) return;
      const A = this.actions, v = this.view, doc = this.doc;
      const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
      const run = fn => { e.preventDefault(); fn(); };
      if (this.mode === 'router') {
        if (ctrl && k === 'o') return run(() => this.router.openPicture());
        if (ctrl && k === 's') return run(() => this.router.saveNc());
        if (!ctrl && !e.altKey) this.router.onKey(e);
        return;
      }
      if (ctrl) {
        if (k === 'z' && !e.shiftKey) return run(() => doc.undo());
        if (k === 'y' || (k === 'z' && e.shiftKey)) return run(() => doc.redo());
        if (k === 'n') return run(() => A.newDoc());
        if (k === 'o') return run(() => A.openProject());
        if (k === 's') return run(() => A.saveProject(e.shiftKey));
        if (k === 'i') return run(() => A.importDialog());
        if (k === 'e') return run(() => A.exportSVG());
        if (k === 'c' && e.shiftKey) return run(() => A.convertToPath());
        if (k === 'c') return run(() => A.copy());
        if (k === 'x') return run(() => A.cut());
        if (k === 'v' && e.altKey) return run(() => A.paste(true));
        if (k === 'v') { this._pasteKey = true; setTimeout(() => { if (this._pasteKey) { this._pasteKey = false; A.paste(); } }, 60); return; }
        if (k === 'd') return run(() => A.duplicate());
        if (k === 'a') return run(() => A.selectAll());
        if (k === 'g' && e.shiftKey) return run(() => A.ungroup());
        if (k === 'g') return run(() => A.group());
        if (k === 'u') return run(() => A.ungroup());
      }
      if (e.altKey && !ctrl) {
        if (k === 'p') return run(() => A.preview());
        if (k === 's') return run(() => A.start());
        if (k === 'f') return run(() => A.frame());
      }
      if (ctrl || e.altKey) return;
      const step = e.shiftKey ? 10 : 1;
      const fine = e.getModifierState && e.getModifierState('Control') ? 0.1 : step;
      switch (e.key) {
        case 'Delete': case 'Backspace': return run(() => A.deleteSel());
        case 'Escape': return run(() => { if (v.draft) v.cancelDraft(); else if (v.tool !== 'select') v.setTool('select'); else doc.clearSelection(); });
        case 'Enter': if (v.draft && v.tool === 'line') return run(() => v.finishLine(false)); break;
        case 'ArrowLeft': return run(() => A.nudge(-fine, 0));
        case 'ArrowRight': return run(() => A.nudge(fine, 0));
        case 'ArrowUp': return run(() => A.nudge(0, -fine));
        case 'ArrowDown': return run(() => A.nudge(0, fine));
        case '+': case '=': return run(() => v.zoomAt(1.25));
        case '-': return run(() => v.zoomAt(0.8));
      }
      if (/^[0-9]$/.test(e.key) && !e.shiftKey) return run(() => A.setLayer(+e.key));
      const tools = { v: 'select', n: 'node', l: 'line', r: 'rect', e: 'ellipse', p: 'polygon', t: 'text' };
      if (tools[k]) return run(() => v.setTool(tools[k]));
      if (k === 'f') return run(() => e.shiftKey ? v.zoomFit(doc.selectionBox()) : v.zoomFit());
    });
  }

  bindDropPaste() {
    const wrap = document.getElementById('canvas-wrap');
    window.addEventListener('dragover', e => { e.preventDefault(); wrap.classList.add('drop'); });
    window.addEventListener('dragleave', e => { if (!e.relatedTarget) wrap.classList.remove('drop'); });
    window.addEventListener('drop', async e => {
      e.preventDefault(); wrap.classList.remove('drop');
      const files = [...(e.dataTransfer?.files || [])];
      if (!files.length) return;
      const wrapped = await Promise.all(files.map(P.fileFromBlob));
      if (this.mode === 'router') { this.router.loadFile(wrapped[0]); return; }
      const proj = wrapped.find(f => f.ext === 'bfp' || ['gc', 'nc', 'gcode', 'ngc'].includes(f.ext));
      if (proj && wrapped.length === 1) this.actions.openFile(proj);
      else this.actions.importFiles(wrapped);
    });
    window.addEventListener('paste', async e => {
      if (anyModalOpen() || isTyping(e)) return;
      if (this.mode === 'router') {
        const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/'));
        if (f) { e.preventDefault(); this.router.loadFile(await P.fileFromBlob(f)); }
        return;
      }
      this._pasteKey = false;
      const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); this.actions.importFiles(await Promise.all(files.map(P.fileFromBlob))); return; }
      const text = e.clipboardData?.getData('text/plain') || '';
      if (/^\s*(<\?xml[\s\S]*?)?<svg[\s>]/i.test(text)) { e.preventDefault(); this.actions.importFiles([{ name: 'clipboard.svg', ext: 'svg', text: () => text }]); return; }
      e.preventDefault(); this.actions.paste();
    });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  // hosted web version (built by tools/build-web.mjs): installable, works offline after the first visit
  if (!P.isElectron && 'serviceWorker' in navigator && document.querySelector('meta[name="beaver-version"]')) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline support unavailable:', e.message));
  }
  try { window.app = new App(); }
  catch (e) { console.error(e); document.body.innerHTML = `<pre style="color:#f88;padding:20px">Beaver failed to start:\n${e.stack || e}</pre>`; }
});
export { LAYER_MODES };
