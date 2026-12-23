// Right-hand panels: Cuts/Layers, Laser, Move, Console, Library, Shape.
import { h, icon, iconButton, form, toast, units, fmtNum, promptDialog, confirmDialog, alertDialog } from './dom.js';
import { PALETTE, LAYER_MODES, DITHER_MODES, saveJSON, loadJSON } from '../core/settings.js';
import { shapeBox, touch, leaves, countNodes, shapeLabel } from '../core/shapes.js';
import { SerialTransport } from '../machine/transport.js';
import { SimulatorTransport } from '../machine/simulator.js';
import { requestSerialPort, setAutoPort, isElectron, powerBlock, openFiles, saveFile } from '../platform.js';
import { formatDuration } from '../core/estimate.js';
import * as G from '../core/geom.js';

export class Panels {
  constructor(app) {
    this.app = app;
    this.cuts = new CutsPanel(app);
    this.laser = new LaserPanel(app);
    this.move = new MovePanel(app);
    this.console = new ConsolePanel(app);
    this.library = new LibraryPanel(app);
    this.shape = new ShapePanel(app);
  }
}

// ============================================================ CUTS / LAYERS
class CutsPanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('cuts');
    this.selected = null;
    const rerender = () => this.render();
    app.doc.addEventListener('layers', rerender);
    app.doc.addEventListener('change', rerender);
    app.on('layer-current', i => { if (i != null) this.selected = i; rerender(); });
    app.on('prefs', rerender);
    this.render();
  }
  render() {
    const { app } = this, doc = app.doc;
    const order = doc.layerOrder;
    if (this.selected === null || !order.includes(this.selected)) this.selected = order.includes(app.currentLayer) ? app.currentLayer : order[0] ?? null;
    const su = units.speed(app.prefs);
    const tbl = h('table', { class: 'layers' },
      h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Layer'), h('th', {}, 'Mode'), h('th', {}, `Speed`), h('th', {}, 'Pwr'), h('th', { title: 'Output' }, 'Out'), h('th', { title: 'Show' }, 'Show'))),
      h('tbody', {}, order.map(i => {
        const L = doc.layer(i);
        const out = h('input', { type: 'checkbox', checked: L.output, title: 'Burn this layer' });
        out.onclick = e => { e.stopPropagation(); doc.change('Toggle output', () => { doc.layer(i).output = out.checked; }); };
        const show = h('input', { type: 'checkbox', checked: L.show, title: 'Show on canvas' });
        show.onclick = e => { e.stopPropagation(); doc.change('Toggle show', () => { doc.layer(i).show = show.checked; }); };
        const tr = h('tr', { class: i === this.selected ? 'sel' : '' },
          h('td', {}, h('span', { class: 'swatch', style: { background: PALETTE[i] } }), String(i).padStart(2, '0')),
          h('td', {}, L.name), h('td', {}, LAYER_MODES[L.mode]),
          h('td', {}, fmtNum(L.speed * su.k, su.dec)), h('td', {}, fmtNum(L.power, 1)),
          h('td', {}, out), h('td', {}, show));
        tr.onclick = () => { this.selected = i; app.currentLayer = i; app.emit('layer-current', i); };
        tr.ondblclick = () => app.dialogs.layerSettings(i);
        return tr;
      })));
    const empty = !order.length ? h('div', { class: 'empty' }, 'No layers yet. Draw or import something, then click a colour in the palette to put shapes on a layer.') : null;
    const move = d => {
      const k = order.indexOf(this.selected); const j = k + d;
      if (k < 0 || j < 0 || j >= order.length) return;
      doc.change('Reorder layers', () => { const o = doc.layerOrder; [o[k], o[j]] = [o[j], o[k]]; });
    };
    const head = h('div', { class: 'panel-head' }, h('span', {}, 'Cuts / Layers'), h('span', { class: 'grow' }),
      iconButton('up', 'Move layer up (cut earlier)', () => move(-1)), iconButton('down', 'Move layer down (cut later)', () => move(1)),
      iconButton('settings', 'Edit all cut settings', () => this.selected !== null && app.dialogs.layerSettings(this.selected)));
    const quick = this.selected !== null ? this.quickEditor(this.selected) : null;
    this.el.replaceChildren(...[head, h('div', { class: 'layers-wrap' }, tbl, empty), quick].filter(Boolean));
  }
  quickEditor(i) {
    const { app } = this, doc = app.doc;
    const L = structuredClone(doc.layer(i));
    const f = form([
      { key: 'mode', label: 'Mode', type: 'select', options: LAYER_MODES },
      { key: 'speed', label: 'Speed', type: 'speed', min: 1 },
      { key: 'power', label: 'Max power', type: 'percent', min: 0, max: 100, dec: 1 },
      { key: 'minPower', label: 'Min power', type: 'percent', min: 0, max: 100, dec: 1, show: o => o.mode === 'image' },
      { key: 'passes', label: 'Passes', type: 'number', min: 1, int: true },
      { key: 'interval', label: 'Interval', type: 'len', min: 0.01, show: o => o.mode !== 'line' },
      { key: 'dither', label: 'Image mode', type: 'select', options: DITHER_MODES, show: o => o.mode === 'image' },
    ], L, { prefs: app.prefs, compact: true, onChange: (k, v) => doc.change('Layer ' + k, () => { doc.layer(i)[k] = v; }) });
    return h('div', { class: 'quick' }, h('div', { class: 'quick-title' }, h('span', { class: 'swatch', style: { background: PALETTE[i] } }), `${L.name}`, h('button', { class: 'link', type: 'button', onclick: () => app.dialogs.layerSettings(i) }, 'More…')), f);
  }
}

// ============================================================ LASER
class LaserPanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('tab-laser');
    this.build();
    const ctl = app.ctl;
    ctl.addEventListener('status', e => this.onStatus(e.detail));
    ctl.addEventListener('connection', () => this.refresh());
    ctl.addEventListener('firmware', () => this.refresh());
    ctl.addEventListener('job', e => this.onJob(e.detail));
    ctl.addEventListener('jobstart', () => { powerBlock(true); this.refresh(); });
    ctl.addEventListener('jobdone', e => {
      powerBlock(false);
      const d = e.detail;
      if (app.mode === 'router') { /* the router workspace reports its own jobs */ }
      else if (d && d.aborted) toast(`Job stopped: ${d.reason}`, 'warn', 5000);
      else if (d) toast(`Job finished in ${formatDuration(d.elapsed)}`, 'ok', 6000);
      this.onJob(null); this.refresh();
    });
    ctl.addEventListener('alarm', e => toast(e.detail.msg, 'err', 8000));
    app.on('device', () => this.refresh());
    app.on('prefs', () => this.refresh());
    this.refresh();
  }
  build() {
    const app = this.app;
    this.devName = h('span', { class: 'dev-name' });
    this.connBtn = h('button', { class: 'btn primary', type: 'button' }, icon('connect', 16), h('span', {}, ' Connect'));
    this.connBtn.onclick = () => this.toggleConnect(false);
    this.portBtn = h('button', { class: 'btn', type: 'button', title: 'Choose a different serial port' }, 'Port…');
    this.portBtn.onclick = () => this.toggleConnect(false, true);
    this.simBtn = h('button', { class: 'btn', type: 'button', title: 'Connect to the built-in GRBL simulator (no hardware needed)' }, 'Simulator');
    this.simBtn.onclick = () => this.toggleConnect(true);
    this.state = h('span', { class: 'state' }, 'Disconnected');
    this.fw = h('span', { class: 'fw' });
    this.pos = h('div', { class: 'pos' });
    const b = (ic, label, fn, title) => { const x = h('button', { class: 'btn', type: 'button', title: title || label }, icon(ic, 16), h('span', {}, ' ' + label)); x.onclick = fn; return x; };
    this.homeBtn = b('home', 'Home', () => app.ctl.home(), 'Home the machine ($H)');
    this.unlockBtn = b('unlock', 'Unlock', () => app.ctl.unlock(), 'Clear alarm lock ($X)');
    this.frameBtn = b('frame', 'Frame', () => app.actions.frame(), 'Trace the job outline (Alt+F)');
    this.previewBtn = b('preview', 'Preview', () => app.actions.preview(), 'Preview the toolpath (Alt+P)');
    this.startBtn = b('play', 'Start', () => app.actions.start(), 'Start the job (Alt+S)'); this.startBtn.classList.add('go');
    this.pauseBtn = b('pause', 'Pause', () => app.ctl.job?.paused || app.ctl.job?.pauseAtSafe ? app.ctl.resumeJob() : app.ctl.pauseJob());
    this.stopBtn = b('stop', 'Stop', () => app.ctl.stopJob(), 'Stop immediately (soft reset)'); this.stopBtn.classList.add('danger');
    this.progress = h('div', { class: 'progress' }, h('div', { class: 'bar' }), h('span', { class: 'label' }));
    // start-from + job origin
    this.startFrom = h('select', {}, h('option', { value: 'absolute' }, 'Absolute coords'), h('option', { value: 'user' }, 'User origin'), h('option', { value: 'current' }, 'Current position'));
    this.startFrom.onchange = () => { app.prefs.startFrom = this.startFrom.value; app.savePrefs(); app.view.invalidate(); this.refresh(); };
    this.originGrid = h('div', { class: 'origin-grid', title: 'Job origin: which point of the job sits at the start position' });
    for (const ay of [0, 0.5, 1]) for (const ax of [0, 0.5, 1]) {
      const c = h('button', { class: 'og', type: 'button', 'data-a': `${ax},${ay}` });
      c.onclick = () => { app.prefs.jobOrigin = [ax, ay]; app.savePrefs(); app.view.invalidate(); this.refresh(); };
      this.originGrid.append(c);
    }
    this.selOnly = h('input', { type: 'checkbox' });
    this.selOnly.onchange = () => { app.prefs.cutSelectedOnly = this.selOnly.checked; app.savePrefs(); app.view.invalidate(); };
    const save = b('gcode', 'Save G-code', () => app.actions.saveGcode());
    const run = b('open', 'Run G-code', () => app.actions.runGcodeFile(), 'Open and send an existing G-code file');
    const devBtn = iconButton('settings', 'Device settings', () => app.dialogs.deviceSettings());
    this.el.replaceChildren(
      h('div', { class: 'row gap' }, icon('device', 16), this.devName, h('span', { class: 'grow' }), devBtn),
      h('div', { class: 'row gap' }, this.connBtn, this.portBtn, this.simBtn),
      h('div', { class: 'row gap status-row' }, this.state, this.fw),
      this.pos,
      h('div', { class: 'btn-grid' }, this.homeBtn, this.unlockBtn, this.frameBtn, this.previewBtn),
      h('div', { class: 'btn-grid three' }, this.startBtn, this.pauseBtn, this.stopBtn),
      this.progress,
      h('div', { class: 'row gap' }, h('label', { class: 'field col' }, h('span', {}, 'Start from'), this.startFrom), h('div', { class: 'field col' }, h('span', {}, 'Job origin'), this.originGrid)),
      h('label', { class: 'check' }, this.selOnly, ' Cut selected graphics only'),
      h('div', { class: 'btn-grid' }, save, run),
    );
  }
  async toggleConnect(sim, choosePort = false) {
    const app = this.app, ctl = app.ctl;
    if (ctl.transport) { await ctl.disconnect(); return; }
    try {
      let t;
      if (sim) {
        const d = app.device;
        t = new SimulatorTransport({ version: d.dialect === 'legacy' && d.sMax === 255 ? '0.9j' : '1.1h', laserMode: d.dialect === 'grbl' || d.dialect === 'grblM3', speed: 1, width: d.width, height: d.height, homing: d.homing });
      } else {
        if (isElectron && !choosePort && app.prefs.lastPort) setAutoPort(app.prefs.lastPort);
        const port = await requestSerialPort(choosePort);
        if (!port) return;
        t = new SerialTransport(port, +app.device.baud || 115200);
      }
      this.connBtn.disabled = true;
      await ctl.connect(t);
    } catch (e) {
      if (e && e.name === 'NotFoundError') return; // user cancelled the port chooser
      console.error(e);
      alertDialog('Connection failed', `${e.message || e}\n\nCheck that the machine is powered, the USB cable is connected, no other program (LightBurn, LaserGRBL…) has the port open, and the baud rate is ${app.device.baud}.`);
      await ctl.disconnect();
    } finally { this.connBtn.disabled = false; this.refresh(); }
  }
  onStatus(s) {
    const lu = units.len(this.app.prefs);
    const st = s.state;
    this.state.textContent = st;
    this.state.className = 'state ' + (st || '').toLowerCase();
    const show = this.app.device.homing ? s.mpos : s.wpos;
    this.pos.innerHTML = s.connected ? `<span>X <b>${fmtNum(show.x * lu.k, lu.dec)}</b></span><span>Y <b>${fmtNum(show.y * lu.k, lu.dec)}</b></span><span>Z <b>${fmtNum(show.z * lu.k, lu.dec)}</b></span>` : '';
    this.app.view.invalidate();
    this.app.emit('machine-status', s);
  }
  onJob(info) {
    const bar = this.progress.querySelector('.bar'), label = this.progress.querySelector('.label');
    if (!info) { bar.style.width = '0'; label.textContent = ''; this.progress.classList.remove('on'); this.refresh(); return; }
    this.progress.classList.add('on');
    const pct = info.total ? info.acked / info.total * 100 : 0;
    bar.style.width = pct.toFixed(1) + '%';
    const remain = info.estimate ? Math.max(0, info.estimate - info.elapsed) : null;
    label.textContent = `${pct.toFixed(0)}% · ${formatDuration(info.elapsed)}${remain !== null ? ' · ~' + formatDuration(remain) + ' left' : ''}${info.paused ? ' · PAUSED' : ''}`;
    this.pauseBtn.querySelector('span').textContent = info.paused ? ' Resume' : ' Pause';
    this.refresh();
  }
  refresh() {
    const app = this.app, ctl = app.ctl, on = !!ctl.transport, job = !!ctl.job;
    this.devName.textContent = app.device.name;
    this.connBtn.querySelector('span').textContent = on ? ' Disconnect' : ' Connect';
    this.connBtn.classList.toggle('primary', !on);
    this.portBtn.disabled = on; this.simBtn.disabled = on;
    this.fw.textContent = on && ctl.fw.type !== 'unknown' ? `${ctl.fw.type.toUpperCase()} ${ctl.fw.version}` : '';
    if (!on) { this.state.textContent = 'Disconnected'; this.state.className = 'state'; this.pos.innerHTML = ''; }
    for (const b of [this.homeBtn, this.frameBtn]) b.disabled = !on || job;
    this.homeBtn.disabled = !on || job || !app.device.homing;
    this.unlockBtn.disabled = !on;
    this.startBtn.disabled = !on || job;
    this.pauseBtn.disabled = !job;
    this.stopBtn.disabled = !on;
    if (!job) this.pauseBtn.querySelector('span').textContent = ' Pause';
    this.startFrom.value = app.prefs.startFrom;
    this.selOnly.checked = !!app.prefs.cutSelectedOnly;
    const [ax, ay] = app.prefs.jobOrigin;
    this.originGrid.querySelectorAll('.og').forEach(c => c.classList.toggle('on', c.dataset.a === `${ax},${ay}`));
    this.originGrid.classList.toggle('disabled', app.prefs.startFrom === 'absolute');
  }
}

// ============================================================ MOVE
class MovePanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('tab-move');
    const jp = app.prefs.jog;
    const pad = h('div', { class: 'jog' });
    const dirs = [[-1, 1, '↖'], [0, 1, '▲'], [1, 1, '↗'], [-1, 0, '◀'], [0, 0, '⌂'], [1, 0, '▶'], [-1, -1, '↙'], [0, -1, '▼'], [1, -1, '↘']];
    for (const [dx, dy, label] of dirs) {
      const b = h('button', { class: 'btn jogb', type: 'button', title: dx || dy ? 'Jog' : 'Go to origin (0,0)' }, label);
      b.onclick = () => {
        if (!dx && !dy) { app.ctl.goOrigin(); return; }
        // jog in machine axes; screen-up is +Y for front-left origin machines
        const d = app.device;
        const sx = d.origin === 'tr' || d.origin === 'br' ? -1 : 1, sy = d.origin === 'tl' || d.origin === 'tr' ? -1 : 1;
        app.ctl.jog(dx * sx * jp.step, dy * sy * jp.step, 0, jp.speed);
      };
      pad.append(b);
    }
    const f = form([
      { key: 'step', label: 'Step', type: 'len', min: 0.01 },
      { key: 'speed', label: 'Speed', type: 'speed', min: 1 },
      { key: 'zStep', label: 'Z step', type: 'len', min: 0.01 },
    ], jp, { prefs: app.prefs, compact: true, onChange: () => app.savePrefs() });
    const quick = h('div', { class: 'row gap wrap' }, ...[0.1, 1, 5, 10, 50].map(v => h('button', { class: 'chip', type: 'button', onclick: () => { jp.step = v; f.refresh(); app.savePrefs(); } }, `${v}`)));
    const zrow = h('div', { class: 'row gap' }, h('button', { class: 'btn', type: 'button', onclick: () => app.ctl.jog(0, 0, jp.zStep, Math.min(jp.speed, 600)) }, 'Z +'), h('button', { class: 'btn', type: 'button', onclick: () => app.ctl.jog(0, 0, -jp.zStep, Math.min(jp.speed, 600)) }, 'Z −'));
    const originRow = h('div', { class: 'btn-grid' },
      h('button', { class: 'btn', type: 'button', title: 'Make the current position the work origin (G10 L20 P1 X0 Y0)', onclick: () => app.ctl.setOrigin() }, 'Set origin here'),
      h('button', { class: 'btn', type: 'button', onclick: () => app.ctl.goOrigin() }, 'Go to origin'),
      h('button', { class: 'btn', type: 'button', title: 'Reset the work origin to machine zero', onclick: () => app.ctl.clearOrigin() }, 'Clear origin'),
      h('button', { class: 'btn', type: 'button', onclick: () => app.actions.moveSelToLaser() }, 'Move selection here'));
    const gx = h('input', { type: 'number', step: 'any', placeholder: 'X' }), gy = h('input', { type: 'number', step: 'any', placeholder: 'Y' });
    const go = h('button', { class: 'btn', type: 'button', onclick: () => { const k = units.len(app.prefs).k; if (gx.value !== '' && gy.value !== '') app.ctl.jogTo(+gx.value / k, +gy.value / k, app.device.rapid); } }, 'Go');
    this.fire = h('button', { class: 'btn danger fire', type: 'button', title: 'Hold to fire the laser at low power' }, icon('fire', 16), ' Fire (hold)');
    const stopFire = () => app.ctl.fire(false);
    this.fire.addEventListener('pointerdown', () => app.ctl.fire(true, app.device.firePower));
    this.fire.addEventListener('pointerup', stopFire); this.fire.addEventListener('pointerleave', stopFire);
    this.el.replaceChildren(pad, quick, f, zrow, originRow, h('div', { class: 'row gap' }, gx, gy, go), this.fire);
    const refresh = () => { this.fire.style.display = app.device.fireEnabled ? '' : 'none'; zrow.style.display = app.device.zEnabled ? '' : 'none'; };
    app.on('device', refresh); refresh();
  }
}

// ============================================================ CONSOLE
class ConsolePanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('tab-console');
    this.log = h('div', { class: 'console-log' });
    this.input = h('input', { type: 'text', placeholder: 'Type G-code or $ command, Enter to send', spellcheck: false });
    this.history = loadJSON('consoleHistory', []); this.hi = this.history.length;
    this.showOk = h('input', { type: 'checkbox' });
    this.input.onkeydown = e => {
      if (e.key === 'Enter') { const v = this.input.value.trim(); if (!v) return; this.send(v); this.input.value = ''; }
      else if (e.key === 'ArrowUp') { if (this.hi > 0) { this.hi--; this.input.value = this.history[this.hi]; } e.preventDefault(); }
      else if (e.key === 'ArrowDown') { if (this.hi < this.history.length) { this.hi++; this.input.value = this.history[this.hi] || ''; } e.preventDefault(); }
    };
    const quick = h('div', { class: 'row gap wrap' }, ...['$$', '$I', '$G', '$#', '$X', '?', 'M5'].map(c => h('button', { class: 'chip', type: 'button', onclick: () => this.send(c) }, c)),
      h('span', { class: 'grow' }), h('button', { class: 'chip', type: 'button', onclick: () => this.log.replaceChildren() }, 'Clear'));
    this.el.replaceChildren(this.log, h('div', { class: 'row gap' }, this.input, h('button', { class: 'btn', type: 'button', onclick: () => { this.send(this.input.value); this.input.value = ''; } }, 'Send')), quick, h('label', { class: 'check' }, this.showOk, ' Show "ok" responses'));
    app.ctl.addEventListener('log', e => this.add(e.detail));
  }
  send(v) {
    v = String(v).trim(); if (!v) return;
    if (!this.app.ctl.transport) { this.add({ dir: 'sys', text: 'Not connected.' }); return; }
    if (this.history[this.history.length - 1] !== v) { this.history.push(v); if (this.history.length > 100) this.history.shift(); saveJSON('consoleHistory', this.history); }
    this.hi = this.history.length;
    this.app.ctl.sendLine(v);
  }
  add({ dir, text }) {
    if (dir === 'in' && text === 'ok' && !this.showOk.checked) return;
    const atBottom = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - 4;
    this.log.append(h('div', { class: 'cl ' + dir }, dir === 'out' ? '> ' + text : text));
    while (this.log.childNodes.length > 1500) this.log.firstChild.remove();
    if (atBottom) this.log.scrollTop = this.log.scrollHeight;
  }
}

// ============================================================ LIBRARY
const LIB_KEYS = ['mode', 'speed', 'power', 'minPower', 'passes', 'interval', 'angle', 'bidir', 'crossHatch', 'overscan', 'dither', 'passThrough', 'zOffset', 'zStep', 'kerf', 'air'];
class LibraryPanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('tab-library');
    this.items = loadJSON('library', [
      { name: '3 mm plywood — cut (example)', material: 'Plywood', thickness: 3, mode: 'line', speed: 300, power: 100, passes: 3 },
      { name: 'Plywood — engrave (example)', material: 'Plywood', thickness: 3, mode: 'fill', speed: 1500, power: 45, interval: 0.1 },
      { name: 'Photo on wood (example)', material: 'Wood', mode: 'image', speed: 1500, power: 55, interval: 0.1, dither: 'jarvis' },
    ]);
    this.sel = -1;
    this.render();
  }
  save() { saveJSON('library', this.items); }
  render() {
    const su = units.speed(this.app.prefs);
    const list = h('div', { class: 'lib-list' }, this.items.map((it, i) => {
      const row = h('div', { class: 'lib-item' + (i === this.sel ? ' sel' : '') }, h('b', {}, it.name), h('span', {}, `${LAYER_MODES[it.mode]} · ${fmtNum(it.speed * su.k, su.dec)} ${su.label} · ${it.power}%${it.passes > 1 ? ` · ${it.passes}×` : ''}`));
      row.onclick = () => { this.sel = i; this.render(); };
      row.ondblclick = () => { this.sel = i; this.apply(); };
      return row;
    }));
    if (!this.items.length) list.append(h('div', { class: 'empty' }, 'No presets yet. Open a layer\'s cut settings and click "Save to library".'));
    this.el.replaceChildren(
      h('div', { class: 'form-note' }, 'Material presets. Double-click to apply to the selected layer.'),
      list,
      h('div', { class: 'btn-grid' },
        h('button', { class: 'btn', type: 'button', onclick: () => this.apply() }, 'Apply to layer'),
        h('button', { class: 'btn', type: 'button', onclick: () => this.saveFromLayer(this.app.doc.layer(this.app.panels.cuts.selected ?? this.app.currentLayer)) }, 'Save layer…'),
        h('button', { class: 'btn', type: 'button', onclick: () => this.remove() }, 'Delete'),
        h('button', { class: 'btn', type: 'button', onclick: () => this.exportLib() }, 'Export…'),
        h('button', { class: 'btn', type: 'button', onclick: () => this.importLib() }, 'Import…')));
  }
  async saveFromLayer(L) {
    const name = await promptDialog('Save to library', 'Preset name (e.g. "3 mm birch — cut")', L.name);
    if (!name) return;
    const it = { name };
    for (const k of LIB_KEYS) if (L[k] !== undefined) it[k] = L[k];
    this.items.push(it); this.save(); this.sel = this.items.length - 1; this.render();
    toast('Preset saved', 'ok');
  }
  apply() {
    const it = this.items[this.sel]; if (!it) { toast('Choose a preset first', 'warn'); return; }
    const idx = this.app.panels.cuts.selected;
    if (idx === null || idx === undefined) { toast('Select a layer in the Cuts panel first', 'warn'); return; }
    const doc = this.app.doc;
    doc.change('Apply preset', () => { const L = doc.layer(idx); for (const k of LIB_KEYS) if (it[k] !== undefined) L[k] = it[k]; });
    toast(`Applied "${it.name}" to layer ${idx}`, 'ok');
  }
  async remove() {
    const it = this.items[this.sel]; if (!it) return;
    if (!(await confirmDialog('Delete preset', `Delete "${it.name}"?`, 'Delete', true))) return;
    this.items.splice(this.sel, 1); this.sel = -1; this.save(); this.render();
  }
  async exportLib() { await saveFile({ title: 'Export library', defaultName: 'beaver-library.json', data: JSON.stringify(this.items, null, 2), filters: [{ name: 'JSON', extensions: ['json'] }] }); }
  async importLib() {
    const [f] = await openFiles({ title: 'Import library', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (!f) return;
    try { const arr = JSON.parse(f.text()); if (!Array.isArray(arr)) throw new Error('Expected a list of presets'); this.items.push(...arr.filter(x => x && x.name && x.mode)); this.save(); this.render(); toast(`Imported ${arr.length} preset(s)`, 'ok'); }
    catch (e) { alertDialog('Import failed', e.message); }
  }
}

// ============================================================ SHAPE PROPERTIES
class ShapePanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('tab-shape');
    const r = () => this.render();
    app.doc.addEventListener('selection', r);
    app.doc.addEventListener('change', r);
    this.render();
  }
  render() {
    const { app } = this, doc = app.doc, sel = doc.selected();
    if (!sel.length) { this.el.replaceChildren(h('div', { class: 'empty' }, 'Nothing selected.'), h('div', { class: 'form-note' }, `${doc.shapes.length} object(s) in the project.`)); return; }
    const lu = units.len(app.prefs);
    const b = doc.selectionBox();
    const items = [h('div', { class: 'form-note' }, sel.length === 1 ? shapeLabel(sel[0]) : `${sel.length} objects`, ` · ${fmtNum((b.maxX - b.minX) * lu.k, lu.dec)} × ${fmtNum((b.maxY - b.minY) * lu.k, lu.dec)} ${lu.label}`)];
    if (sel.length === 1) {
      const s = sel[0];
      const P = structuredClone(s);
      const commit = (k, v) => doc.change('Edit ' + k, () => { s[k] = v; touch(s); });
      if (s.type === 'rect') items.push(form([{ key: 'r', label: 'Corner radius', type: 'len', min: 0 }], P, { prefs: app.prefs, onChange: commit }));
      if (s.type === 'polygon') items.push(form([{ key: 'sides', label: 'Sides', type: 'number', int: true, min: 3, max: 200 }, { key: 'star', label: 'Star inner ratio (0 = polygon)', type: 'number', min: 0, max: 0.99, step: 0.05 }], P, { onChange: (k, v) => { commit(k, v); if (k === 'sides') app.polygonSides = v; } }));
      if (s.type === 'text') items.push(h('button', { class: 'btn', type: 'button', onclick: () => app.actions.editText(s) }, 'Edit text…'));
      if (s.type === 'image') items.push(h('div', { class: 'btn-grid' }, h('button', { class: 'btn', type: 'button', onclick: () => app.actions.imageSettings(s) }, 'Adjust image…'), h('button', { class: 'btn', type: 'button', onclick: () => app.actions.traceImage(s) }, 'Trace image…')));
      if (s.type === 'path') items.push(h('div', { class: 'form-note' }, `${countNodes(s)} nodes · ${s.path.filter(sp => sp.closed).length} closed / ${s.path.filter(sp => !sp.closed).length} open`));
    }
    const layers = [...new Set(sel.flatMap(s => [...leaves(s)].map(l => l.s.layer)))];
    items.push(h('div', { class: 'row gap wrap' }, h('span', { class: 'form-note' }, 'Layer:'), ...layers.map(i => h('span', { class: 'chip' }, h('span', { class: 'swatch', style: { background: PALETTE[i] } }), String(i).padStart(2, '0')))));
    items.push(h('div', { class: 'btn-grid' },
      h('button', { class: 'btn', type: 'button', onclick: () => app.actions.convertToPath() }, 'Convert to path'),
      h('button', { class: 'btn', type: 'button', onclick: () => app.view.setTool('node') }, 'Edit nodes'),
      h('button', { class: 'btn', type: 'button', onclick: () => app.dialogs.offsetDialog() }, 'Offset…'),
      h('button', { class: 'btn', type: 'button', onclick: () => app.actions.closePaths() }, 'Close paths')));
    this.el.replaceChildren(...items);
  }
}

export { G, shapeBox };
