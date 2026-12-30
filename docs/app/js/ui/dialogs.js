// Dialog windows.
import * as G from '../core/geom.js';
import { h, modal, form, toast, alertDialog, confirmDialog, icon, units, fmtNum, debounce } from './dom.js';
import { PALETTE, LAYER_MODES, DITHER_MODES, DIALECTS, DEVICE_PRESETS, defaultLayer } from '../core/settings.js';
import { makeShape, touch, shapeBox } from '../core/shapes.js';
import { fontFamilies, isSingleLine, onFontsChanged, registerFontBuffer } from '../core/text.js';
import { planJob, imageBurnMap } from '../core/planner.js';
import { generateGcode, parseGcodeMoves } from '../core/gcode.js';
import { estimateOps, formatDuration } from '../core/estimate.js';
import { assetGray, cachedGray, burnToRGBA, processImage } from '../core/image.js';
import { traceMask, maskFromGray } from '../core/trace.js';
import { openFiles, canAskLocalFonts, allowLocalFonts } from '../platform.js';

export class Dialogs {
  constructor(app) { this.app = app; }
  get doc() { return this.app.doc; }

  // ------------------------------------------------------------ layer settings
  layerSettings(index) {
    const doc = this.doc;
    const L = structuredClone(doc.layer(index));
    const isImg = o => o.mode === 'image', isFill = o => o.mode === 'fill', isLine = o => o.mode === 'line', isOffset = o => o.mode === 'offset';
    const schema = [
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'mode', label: 'Mode', type: 'select', options: LAYER_MODES },
      { key: 'output', label: 'Output (burn this layer)', type: 'check' },
      { key: 'show', label: 'Show on canvas', type: 'check' },
      { type: 'heading', label: 'Power & speed' },
      { key: 'speed', label: 'Speed', type: 'speed', min: 1 },
      { key: 'power', label: 'Max power', type: 'percent', min: 0, max: 100, dec: 1 },
      { key: 'minPower', label: 'Min power', type: 'percent', min: 0, max: 100, dec: 1, help: 'Lowest power for grayscale images (and M4 corners).' },
      { key: 'passes', label: 'Number of passes', type: 'number', min: 1, max: 999, int: true },
      { key: 'air', label: 'Air assist (M8/M9)', type: 'check', show: () => this.app.device.airAssist },
      { type: 'heading', label: 'Scanning', show: o => !isLine(o) },
      { key: 'interval', label: 'Line interval', type: 'len', min: 0.01, show: o => !isLine(o), help: 'Distance between scan lines. 0.1 mm = 254 DPI.' },
      { type: 'note', label: o => `≈ ${Math.round(25.4 / (o.interval || 0.1))} DPI`, show: o => !isLine(o) },
      { key: 'angle', label: 'Scan angle (°)', type: 'number', show: isFill },
      { key: 'crossHatch', label: 'Cross-hatch', type: 'check', show: isFill },
      { key: 'bidir', label: 'Bi-directional scanning', type: 'check', show: o => isFill(o) || isImg(o) },
      { key: 'overscan', label: 'Overscan', type: 'len', min: 0, show: o => isFill(o) || isImg(o), help: 'Extra travel at each line end so the head is at full speed while burning.' },
      { key: 'fillGroup', label: 'Fill shapes', type: 'select', options: { all: 'All at once', each: 'Individually' }, show: isFill },
      { key: 'dither', label: 'Image mode', type: 'select', options: DITHER_MODES, show: isImg },
      { key: 'passThrough', label: 'Pass-through (use image grayscale as-is)', type: 'check', show: isImg },
      { type: 'heading', label: 'Cutting', show: o => isLine(o) },
      { key: 'kerf', label: 'Kerf offset', type: 'len', show: isLine, help: 'Positive grows closed shapes (outside cut); holes shrink.' },
      { key: 'tabs', label: 'Tabs / bridges', type: 'check', show: isLine },
      { key: 'tabCount', label: 'Tabs per shape', type: 'number', int: true, min: 1, show: o => isLine(o) && o.tabs },
      { key: 'tabSize', label: 'Tab width', type: 'len', show: o => isLine(o) && o.tabs },
      { type: 'heading', label: 'Z axis', show: () => this.app.device.zEnabled },
      { key: 'zOffset', label: 'Z offset', type: 'len', show: () => this.app.device.zEnabled },
      { key: 'zStep', label: 'Z step per pass', type: 'len', show: () => this.app.device.zEnabled },
      { type: 'heading', label: 'Notes' },
      { key: 'notes', label: '', type: 'textarea', rows: 2 },
    ];
    const f = form(schema, L, { prefs: this.app.prefs, onChange: (k) => { if (k === 'mode' && L.mode === 'image') Object.assign(L, { interval: L.interval || 0.1 }); f.refresh(); } });
    const swatch = h('span', { class: 'swatch big', style: { background: PALETTE[index] } });
    modal({
      title: 'Cut settings', width: 520,
      body: h('div', {}, h('div', { class: 'row gap' }, swatch, h('b', {}, `Layer ${index} — ${L.name}`)), f),
      buttons: [
        { label: 'Save to library…', left: true, onClick: () => { this.app.panels.library.saveFromLayer(L); return false; } },
        { label: 'Cancel' },
        { label: 'OK', primary: true, onClick: () => { doc.change('Layer settings', () => { doc.layers[index] = L; }); } },
      ],
    });
  }

  // ------------------------------------------------------------ device settings
  deviceSettings() {
    const app = this.app;
    const D = structuredClone(app.device);
    const presetOpts = Object.fromEntries(Object.entries(DEVICE_PRESETS).filter(([, v]) => v.kind !== 'router').map(([k, v]) => [k, v.name]));
    const schema = [
      { type: 'heading', label: 'Machine' },
      { key: 'name', label: 'Profile name', type: 'text' },
      { key: 'width', label: 'Work area width (X)', type: 'len', min: 1 },
      { key: 'height', label: 'Work area height (Y)', type: 'len', min: 1 },
      { key: 'origin', label: 'Origin (0,0) corner', type: 'select', options: { bl: 'Front left (bottom-left)', tl: 'Rear left (top-left)', tr: 'Rear right (top-right)', br: 'Front right (bottom-right)' } },
      { key: 'homing', label: 'Machine has homing switches ($H)', type: 'check' },
      { key: 'homeOnConnect', label: 'Home on connect', type: 'check', show: o => o.homing },
      { type: 'heading', label: 'Firmware & G-code' },
      { key: 'dialect', label: 'G-code style', type: 'select', options: Object.fromEntries(Object.entries(DIALECTS).map(([k, v]) => [k, v.name])) },
      { type: 'note', label: o => DIALECTS[o.dialect]?.help || '' },
      { key: 'sMax', label: 'S value for 100% power', type: 'number', min: 1, help: 'GRBL $30 (usually 1000; some older boards use 255).' },
      { key: 'baud', label: 'Baud rate', type: 'select', numeric: true, options: [[115200, '115200'], [250000, '250000'], [230400, '230400'], [57600, '57600'], [38400, '38400'], [19200, '19200'], [9600, '9600']] },
      { key: 'transfer', label: 'Transfer mode', type: 'select', options: { buffered: 'Buffered (fast, character counting)', sync: 'Synchronous (one line at a time, safest)' } },
      { key: 'rxBuffer', label: 'Controller RX buffer (bytes)', type: 'number', int: true, min: 16, max: 10000, show: o => o.transfer === 'buffered' },
      { key: 'statusInterval', label: 'Status poll interval (ms)', type: 'number', int: true, min: 100 },
      { key: 'unlockAfterStop', label: 'Unlock ($X) automatically after Stop', type: 'check' },
      { type: 'heading', label: 'Motion' },
      { key: 'rapid', label: 'Travel (rapid) speed', type: 'speed', help: 'Used for time estimates (GRBL $110).' },
      { key: 'maxSpeed', label: 'Max cutting speed', type: 'speed' },
      { key: 'accel', label: 'Acceleration (mm/s²)', type: 'number', min: 1, help: 'GRBL $120. Used for time estimates.' },
      { key: 'returnToOrigin', label: 'Return to origin when job ends', type: 'check' },
      { type: 'heading', label: 'Framing & test fire' },
      { key: 'frameMode', label: 'Frame with', type: 'select', options: { off: 'Laser off (safe)', low: 'Low-power laser' } },
      { key: 'framePower', label: 'Frame power', type: 'percent', show: o => o.frameMode === 'low', min: 0, max: 10 },
      { key: 'frameSpeed', label: 'Frame speed', type: 'speed' },
      { key: 'fireEnabled', label: 'Enable the Fire button (hold to fire)', type: 'check' },
      { key: 'firePower', label: 'Fire power', type: 'percent', show: o => o.fireEnabled, min: 0, max: 20 },
      { type: 'heading', label: 'Accessories' },
      { key: 'airAssist', label: 'Air assist (M8/M9 per layer)', type: 'check' },
      { key: 'zEnabled', label: 'Use Z axis (focus height)', type: 'check' },
      { key: 'focusZ', label: 'Focus Z position', type: 'len', show: o => o.zEnabled },
      { key: 'rotary.enabled', label: 'Rotary attachment on Y', type: 'check' },
      { key: 'rotary.mmPerRev', label: 'Y travel per rotation (mm)', type: 'number', show: o => o.rotary?.enabled, help: 'How far the Y axis moves for one full turn of the roller (measure it).' },
      { key: 'rotary.diameter', label: 'Object diameter', type: 'len', show: o => o.rotary?.enabled },
      { type: 'heading', label: 'Custom G-code' },
      { key: 'header', label: 'Start of job', type: 'textarea', rows: 2 },
      { key: 'footer', label: 'End of job', type: 'textarea', rows: 2 },
    ];
    let f;
    const presetSel = h('select', {}, h('option', { value: '' }, '— load a preset —'), ...Object.entries(presetOpts).map(([k, v]) => h('option', { value: k }, v)));
    presetSel.onchange = () => { if (!presetSel.value) return; Object.assign(D, structuredClone(DEVICE_PRESETS[presetSel.value])); f.refresh(); presetSel.value = ''; };
    const detectBtn = h('button', { class: 'btn', type: 'button' }, icon('device', 16), ' Detect from machine');
    const detectOut = h('div', { class: 'form-note' });
    detectBtn.onclick = async () => {
      if (!app.ctl.transport) { toast('Connect to the machine first', 'warn'); return; }
      detectBtn.disabled = true; detectOut.textContent = 'Reading firmware settings…';
      try {
        const r = await app.ctl.detect();
        const notes = [`Firmware: ${r.type.toUpperCase()} ${r.version || ''}`];
        if (r.type === 'grbl') {
          if (r.laserMode === null) notes.push('No $32 setting (GRBL 0.9 or similar) → Legacy G-code style.');
          else notes.push(`Laser mode $32=${r.laserMode ? 1 : 0} → ${r.laserMode ? 'GRBL laser mode available' : 'spindle mode: Legacy style required (laser would stay lit during rapids otherwise)'}.`);
          if (r.sMax) { D.sMax = r.sMax; notes.push(`$30 = ${r.sMax} → S max.`); }
          if (r.width && r.height) { D.width = r.width; D.height = r.height; notes.push(`Travel $130/$131 = ${r.width} × ${r.height} mm.`); }
          if (r.maxSpeed) { D.rapid = r.maxSpeed; D.maxSpeed = r.maxSpeed; }
          if (r.accel) D.accel = r.accel;
          if (r.homing !== undefined) D.homing = r.homing;
          if (D.dialect === 'grbl' && !r.laserMode) D.dialect = 'legacy';
          if (r.laserMode === null) D.dialect = 'legacy';
        } else if (r.type === 'marlin') { D.dialect = 'marlin'; }
        detectOut.textContent = notes.join('  ');
        f.refresh();
      } catch (e) { detectOut.textContent = 'Detection failed: ' + e.message; }
      detectBtn.disabled = false;
    };
    f = form(schema, D, { prefs: app.prefs, onChange: () => f.refresh() });
    modal({
      title: 'Device settings', width: 620, className: 'tall',
      body: h('div', {}, h('div', { class: 'row gap' }, presetSel, detectBtn), detectOut, f),
      buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: () => { app.setDevice(D); toast('Device settings saved', 'ok'); } }],
    });
  }

  // ------------------------------------------------------------ preferences
  preferences() {
    const P = structuredClone(this.app.prefs);
    const schema = [
      { key: 'units', label: 'Units', type: 'select', options: { mm: 'Millimetres', in: 'Inches' } },
      { key: 'speedUnits', label: 'Speed units', type: 'select', options: { 'mm/min': 'mm/min', 'mm/s': 'mm/s' } },
      { key: 'grid', label: 'Grid spacing (mm)', type: 'number', min: 0.1 },
      { key: 'snapGrid', label: 'Snap to grid', type: 'check' },
      { key: 'curveTolerance', label: 'Curve smoothness (mm)', type: 'number', min: 0.001, help: 'Max deviation when converting curves to lines for output.' },
      { type: 'heading', label: 'Cut optimisation' },
      { key: 'optimize.innerFirst', label: 'Cut inner shapes first', type: 'check' },
      { key: 'optimize.reduceTravel', label: 'Reduce travel moves', type: 'check' },
      { key: 'optimize.bestStart', label: 'Choose best starting point for closed shapes', type: 'check' },
      { key: 'optimize.reverseOpen', label: 'Allow reversing open paths', type: 'check' },
      { key: 'stopOnError', label: 'Stop job when the controller reports an error', type: 'check' },
    ];
    modal({ title: 'Settings', width: 480, body: form(schema, P, { prefs: P }), buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => this.app.setPrefs(P) }] });
  }

  // ------------------------------------------------------------ port chooser (Electron)
  choosePort(list) {
    return new Promise(resolve => {
      let chosen = null;
      const ul = h('div', { class: 'port-list' });
      if (!list.length) ul.append(h('p', { class: 'msg' }, 'No serial ports found. Check the USB cable, power and the CH340/CP210x driver.'));
      for (const p of list) {
        const row = h('div', { class: 'port' }, h('b', {}, p.portName || p.displayName || p.portId), h('span', {}, ' ', p.displayName || ''), p.vendorId ? h('em', {}, ` USB ${(+p.vendorId).toString(16)}:${(+p.productId).toString(16)}`) : '');
        row.onclick = () => { ul.querySelectorAll('.port').forEach(x => x.classList.remove('sel')); row.classList.add('sel'); chosen = p; };
        row.ondblclick = () => { chosen = p; m.close('ok'); };
        ul.append(row);
      }
      const m = modal({
        title: 'Choose serial port', width: 440, body: ul,
        buttons: [{ label: 'Cancel', value: null }, { label: 'Connect', primary: true, value: 'ok' }],
        onClose: r => { if (r === 'ok' && chosen) { this.app.prefs.lastPort = chosen.portName; this.app.savePrefs(); resolve(chosen.portId); } else resolve(null); },
      });
      if (list.length === 1) { chosen = list[0]; ul.firstChild.classList.add('sel'); }
    });
  }

  // ------------------------------------------------------------ preview
  preview(job, { title = 'Preview', onStart } = {}) {
    const app = this.app;
    const segs = [];
    let x = 0, y = 0, first = true;
    const colorOf = new Map();
    let layerColor = '#000';
    for (const o of job.ops) {
      if (o.k === 'layer') { layerColor = PALETTE[o.L.index] || '#000'; continue; }
      if (o.x === undefined) continue;
      if (!first) segs.push({ x0: x, y0: y, x1: o.x, y1: o.y, cut: o.k === 'cut' && o.p > 0, p: o.p || 0, col: layerColor, t: 0 });
      x = o.x; y = o.y; first = false;
    }
    // time along the path for scrubbing
    let t = 0;
    for (const s of segs) { const L = Math.hypot(s.x1 - s.x0, s.y1 - s.y0); t += L / ((s.cut ? 1000 : +app.device.rapid || 3000) / 60); s.t = t; }
    const cv = h('canvas', { class: 'preview-canvas' });
    const slider = h('input', { type: 'range', min: 0, max: 1000, value: 1000, class: 'wide' });
    const showTravel = h('input', { type: 'checkbox', checked: app.prefs.showTravel });
    const play = h('button', { class: 'btn', type: 'button' }, icon('play', 14), ' Play');
    const est = job.est || estimateOps(job.ops, app.device);
    const stats = h('div', { class: 'stats' },
      stat('Estimated time', formatDuration(est.seconds)), stat('Cut length', fmtNum(est.cutLength / 1000, 2) + ' m'), stat('Travel', fmtNum(est.travelLength / 1000, 2) + ' m'),
      stat('G-code lines', job.lineCount ?? '—'), stat('Job size', job.machineBox ? `${fmtNum(job.machineBox.maxX - job.machineBox.minX, 1)} × ${fmtNum(job.machineBox.maxY - job.machineBox.minY, 1)} mm` : '—'));
    const warn = job.warnings && job.warnings.length ? h('div', { class: 'form-note warn' }, job.warnings.join(' ')) : null;
    const body = h('div', { class: 'preview' }, cv, h('div', { class: 'row gap' }, play, slider, h('label', { class: 'check' }, showTravel, ' Show travel')), stats, warn);
    let mb = job.machineBox && G.boxValid(job.machineBox) ? job.machineBox : { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    if (app.prefs.startFrom === 'absolute' || job.absolute) mb = G.boxUnion(mb, { minX: 0, minY: 0, maxX: app.device.width, maxY: app.device.height });
    const draw = () => {
      const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1;
      cv.width = W * dpr; cv.height = H * dpr;
      const g = cv.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = '#fbfbfb'; g.fillRect(0, 0, W, H);
      const pad = 16, bw = Math.max(1, mb.maxX - mb.minX), bh = Math.max(1, mb.maxY - mb.minY);
      const sc = Math.min((W - pad * 2) / bw, (H - pad * 2) / bh);
      const ox = (W - bw * sc) / 2, oy = (H - bh * sc) / 2;
      const X = v => ox + (v - mb.minX) * sc, Y = v => H - oy - (v - mb.minY) * sc;
      if (app.prefs.startFrom === 'absolute') { g.strokeStyle = '#999'; g.strokeRect(X(0), Y(app.device.height), app.device.width * sc, app.device.height * sc); }
      const tEnd = segs.length ? segs[segs.length - 1].t * (+slider.value / 1000) : 0;
      g.lineCap = 'round';
      // cuts batched by colour+power bucket
      const buckets = new Map();
      let headX = null, headY = null;
      for (const s of segs) {
        if (s.t > tEnd) { break; }
        headX = s.x1; headY = s.y1;
        if (!s.cut) continue;
        const key = s.col + '|' + Math.round(s.p * 10);
        let b = buckets.get(key); if (!b) { b = []; buckets.set(key, b); }
        b.push(s);
      }
      for (const [key, list] of buckets) {
        const [col, pb] = key.split('|');
        g.strokeStyle = col; g.globalAlpha = 0.35 + 0.65 * (+pb / 10); g.lineWidth = Math.max(1, sc * 0.1);
        g.beginPath();
        for (const s of list) { g.moveTo(X(s.x0), Y(s.y0)); g.lineTo(X(s.x1), Y(s.y1)); }
        g.stroke();
      }
      g.globalAlpha = 1;
      if (showTravel.checked) {
        g.strokeStyle = 'rgba(229,72,77,.55)'; g.lineWidth = 1; g.setLineDash([3, 3]); g.beginPath();
        for (const s of segs) { if (s.t > tEnd) break; if (!s.cut && Math.hypot(s.x1 - s.x0, s.y1 - s.y0) > 0.5) { g.moveTo(X(s.x0), Y(s.y0)); g.lineTo(X(s.x1), Y(s.y1)); } }
        g.stroke(); g.setLineDash([]);
      }
      if (headX !== null && +slider.value < 1000) { g.fillStyle = '#e5484d'; g.beginPath(); g.arc(X(headX), Y(headY), 4, 0, Math.PI * 2); g.fill(); }
      g.fillStyle = '#e5484d'; g.beginPath(); g.arc(X(0), Y(0), 3, 0, Math.PI * 2); g.fill();
    };
    slider.oninput = draw; showTravel.onchange = () => { app.prefs.showTravel = showTravel.checked; app.savePrefs(); draw(); };
    let timer = null;
    play.onclick = () => {
      if (timer) { clearInterval(timer); timer = null; play.lastChild.textContent = ' Play'; return; }
      if (+slider.value >= 1000) slider.value = 0;
      play.lastChild.textContent = ' Pause';
      timer = setInterval(() => { slider.value = Math.min(1000, +slider.value + 4); draw(); if (+slider.value >= 1000) { clearInterval(timer); timer = null; play.lastChild.textContent = ' Play'; } }, 30);
    };
    const buttons = [
      { label: 'Save G-code…', left: true, onClick: async () => { const { saveFile } = await import('../platform.js'); await saveFile({ title: 'Save G-code', defaultName: (app.doc.fileName || 'job').replace(/\.\w+$/, '') + '.gc', data: job.gcode }); return false; } },
      { label: 'Close' },
    ];
    if (app.ctl.transport) buttons.push({ label: 'Start', primary: true, onClick: () => { onStart ? onStart() : app.actions.startGcode(job.gcode, { name: app.doc.fileName, estimate: est.seconds }); } });
    const m = modal({ title, width: 860, body, buttons, onClose: () => timer && clearInterval(timer) });
    requestAnimationFrame(draw);
    new ResizeObserver(draw).observe(cv);
    return m;
  }

  gcodeFile(name, text) {
    const segs = parseGcodeMoves(text, { sMax: +this.app.device.sMax || 1000 });
    const ops = [];
    let first = true;
    for (const s of segs) {
      if (first) { ops.push({ k: 'move', x: s.x0, y: s.y0 }); first = false; }
      ops.push(s.on ? { k: 'cut', x: s.x1, y: s.y1, p: s.p, f: s.f || 1000 } : { k: 'move', x: s.x1, y: s.y1 });
    }
    const mb = G.emptyBox(); for (const o of ops) G.boxAdd(mb, o.x, o.y);
    const job = { ops, gcode: text, lineCount: text.split('\n').length, machineBox: G.boxValid(mb) ? mb : null, warnings: [], absolute: true };
    const m = this.preview(job, { title: `G-code file: ${name}` });
    if (this.app.ctl.transport && job.machineBox) {
      const fb = h('button', { class: 'btn left', type: 'button' }, 'Frame');
      fb.onclick = () => this.app.ctl.frame(job.machineBox, { power: 0, feed: +this.app.device.frameSpeed || 1500 });
      m.el.querySelector('.modal-footer').prepend(fb);
    }
  }

  // ------------------------------------------------------------ text editor
  textEditor(shape, at) {
    const app = this.app, doc = this.doc;
    const T = shape ? structuredClone({ text: shape.text, font: shape.font, size: shape.size, bold: shape.bold, italic: shape.italic, align: shape.align, spacing: shape.spacing, lineHeight: shape.lineHeight, weld: shape.weld })
      : { ...app.textDefaults };
    const fonts = () => { const f = fontFamilies(); return [...f.hershey.map(n => [n, n + '  (single line)']), ...f.ttf.map(n => [n, n])]; };
    const ta = h('textarea', { rows: 3, class: 'text-input', autofocus: true }, T.text);
    const schema = [
      { key: 'font', label: 'Font', type: 'select', options: fonts },
      { key: 'size', label: 'Height (capital letters)', type: 'len', min: 0.1 },
      { key: 'bold', label: 'Bold', type: 'check', show: o => !isSingleLine(o.font) },
      { key: 'italic', label: 'Italic', type: 'check' },
      { key: 'align', label: 'Alignment', type: 'select', options: { left: 'Left', center: 'Center', right: 'Right' } },
      { key: 'spacing', label: 'Letter spacing', type: 'len' },
      { key: 'lineHeight', label: 'Line spacing (× height)', type: 'number', min: 0.5, step: 0.1 },
      { key: 'weld', label: 'Weld overlapping letters', type: 'check', show: o => !isSingleLine(o.font) },
      { type: 'note', label: o => isSingleLine(o.font) ? 'Single-line fonts engrave as one stroke per line — fastest for Line mode.' : 'Outline font: use Fill mode to engrave solid letters, or Line mode to cut them out.' },
    ];
    const f = form(schema, T, { prefs: app.prefs, onChange: () => f.refresh() });
    let formEl = f;
    const rebuild = () => { const nf = form(schema, T, { prefs: app.prefs, onChange: () => nf.refresh() }); formEl.replaceWith(nf); formEl = nf; };
    const loadFont = h('button', { class: 'btn', type: 'button' }, 'Load font file…');
    loadFont.onclick = async () => {
      const [file] = await openFiles({ title: 'Load font', filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'ttc', 'otc', 'pfb', 'pfa', 'woff'] }] });
      if (!file) return;
      try { T.font = registerFontBuffer(file.bytes().buffer); toast(`Loaded font ${T.font}`, 'ok'); }
      catch (e) { toast('Could not read font: ' + e.message, 'err'); return; }
      rebuild();
    };
    const localFonts = canAskLocalFonts && !fontFamilies().ttf.length ? h('button', { class: 'btn', type: 'button' }, "Use this computer's fonts…") : null;
    if (localFonts) localFonts.onclick = async () => {
      try {
        const n = await allowLocalFonts();
        if (!n) { toast('The browser did not share any fonts. Allow fonts for this site in the address bar, or load a font file.', 'warn', 7000); return; }
        toast(`${n} font families available`, 'ok'); localFonts.remove(); rebuild();
      } catch (e) { toast('Fonts were not shared: ' + e.message, 'warn', 6000); }
    };
    modal({
      title: shape ? 'Edit text' : 'Add text', width: 460,
      body: h('div', {}, ta, f, h('div', { class: 'row' }, loadFont, localFonts)),
      buttons: [{ label: 'Cancel' }, {
        label: 'OK', primary: true, onClick: () => {
          T.text = ta.value;
          if (!T.text.trim()) return;
          const props = { text: T.text, font: T.font, size: T.size, bold: T.bold, italic: T.italic, align: T.align, spacing: T.spacing, lineHeight: T.lineHeight, weld: T.weld };
          app.textDefaults = { ...props, text: 'Text' };
          if (shape) doc.change('Edit text', () => { Object.assign(shape, props); touch(shape); });
          else {
            const s = makeShape('text', { ...props, layer: app.currentLayer });
            s.m = G.translate(at.x, at.y);
            doc.change('Add text', () => doc.add(s));
            app.view.setTool('select');
          }
        },
      }],
    });
  }

  // ------------------------------------------------------------ image settings
  imageSettings(s) {
    const app = this.app, doc = this.doc;
    const A = structuredClone(s.adjust);
    const L = structuredClone(doc.layer(s.layer));
    const before = doc.snapshot();
    const cv = h('canvas', { class: 'img-preview' });
    const apply = debounce(async () => {
      s.adjust = structuredClone(A); touch(s);
      app.view.invalidate();
      const src = await assetGray(s.asset, doc.assets[s.asset]);
      const maxPx = 520;
      const sx = Math.hypot(s.m[0], s.m[1]) * s.w, sy = Math.hypot(s.m[2], s.m[3]) * s.h;
      const interval = Math.max(+L.interval || 0.1, Math.max(sx, sy) / maxPx);
      const { burn, cols, rows } = imageBurnMap(s, s.m, src, { ...L, interval });
      cv.width = cols; cv.height = rows;
      cv.getContext('2d').putImageData(new ImageData(burnToRGBA(burn, cols, rows), cols, rows), 0, 0);
    }, 80);
    const fa = form([
      { key: 'brightness', label: 'Brightness', type: 'range', min: -100, max: 100 },
      { key: 'contrast', label: 'Contrast', type: 'range', min: -100, max: 100 },
      { key: 'gamma', label: 'Gamma', type: 'range', min: 0.2, max: 3, step: 0.05 },
      { key: 'enhance', label: 'Sharpen', type: 'range', min: 0, max: 100 },
      { key: 'invert', label: 'Negative image', type: 'check' },
    ], A, { onChange: apply, live: true });
    const fl = form([
      { key: 'dither', label: 'Image mode', type: 'select', options: DITHER_MODES },
      { key: 'interval', label: 'Line interval', type: 'len', min: 0.02 },
      { type: 'note', label: o => `≈ ${Math.round(25.4 / (o.interval || 0.1))} DPI` },
      { key: 'speed', label: 'Speed', type: 'speed' },
      { key: 'power', label: 'Max power', type: 'percent', min: 0, max: 100 },
      { key: 'minPower', label: 'Min power', type: 'percent', min: 0, max: 100, show: o => o.dither === 'grayscale' || o.passThrough },
      { key: 'overscan', label: 'Overscan', type: 'len' },
      { key: 'bidir', label: 'Bi-directional', type: 'check' },
    ], L, { prefs: app.prefs, onChange: () => { fl.refresh(); apply(); } });
    const info = h('div', { class: 'form-note' }, `${s.pxW}×${s.pxH} px · ${fmtNum(shapeBox(s).maxX - shapeBox(s).minX, 1)} × ${fmtNum(shapeBox(s).maxY - shapeBox(s).minY, 1)} mm on layer ${s.layer}`);
    modal({
      title: 'Adjust image', width: 860,
      body: h('div', { class: 'split' }, h('div', { class: 'img-wrap' }, cv), h('div', {}, info, h('h4', {}, 'Adjustments'), fa, h('h4', {}, 'Layer (shared by all images on it)'), fl)),
      buttons: [
        { label: 'Reset', left: true, onClick: () => { Object.assign(A, { brightness: 0, contrast: 0, gamma: 1, invert: false, enhance: 0 }); fa.refresh(); apply(); return false; } },
        { label: 'Cancel', onClick: () => { doc.restore(before); app.view.invalidate(); } },
        { label: 'OK', primary: true, onClick: () => { doc.restore(before); doc.change('Adjust image', () => { const t = doc.byId(s.id) || s; t.adjust = structuredClone(A); touch(t); doc.layers[s.layer] = { ...doc.layer(s.layer), ...L }; }); } },
      ],
    });
    apply();
  }

  // ------------------------------------------------------------ trace image
  async traceImage(s) {
    const app = this.app, doc = this.doc;
    const src = await assetGray(s.asset, doc.assets[s.asset]);
    const P = { threshold: 50, smooth: 1, simplify: 0.8, ignore: 4, invert: false, res: Math.min(1200, Math.max(src.w, src.h)) };
    const cv = h('canvas', { class: 'img-preview' });
    let loops = [], cols = 0, rows = 0;
    const run = debounce(() => {
      const scale = P.res / Math.max(src.w, src.h);
      cols = Math.max(1, Math.round(src.w * scale)); rows = Math.max(1, Math.round(src.h * scale));
      const g = processImage(src.gray, src.w, src.h, cols, rows, s.adjust, 'grayscale'); // burn values
      const gray = g.map(v => 1 - v);
      const mask = maskFromGray(gray, P.threshold / 100, P.invert);
      loops = traceMask(mask, cols, rows, { simplifyTol: P.simplify, minArea: P.ignore, smooth: P.smooth });
      cv.width = cols; cv.height = rows;
      const ctx = cv.getContext('2d');
      const img = new ImageData(cols, rows);
      for (let i = 0; i < mask.length; i++) { const v = mask[i] ? 200 : 255; img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255; }
      ctx.putImageData(img, 0, 0);
      ctx.strokeStyle = '#1f6feb'; ctx.lineWidth = Math.max(1, cols / 500);
      ctx.beginPath();
      for (const l of loops) { l.pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath(); }
      ctx.stroke();
      note.textContent = `${loops.length} shapes, ${loops.reduce((a, l) => a + l.pts.length, 0)} nodes`;
    }, 120);
    const note = h('div', { class: 'form-note' });
    const f = form([
      { key: 'threshold', label: 'Cutoff (darkness)', type: 'range', min: 1, max: 99 },
      { key: 'invert', label: 'Trace light areas', type: 'check' },
      { key: 'simplify', label: 'Optimize (px)', type: 'range', min: 0, max: 4, step: 0.1 },
      { key: 'smooth', label: 'Smoothness', type: 'range', min: 0, max: 3 },
      { key: 'ignore', label: 'Ignore smaller than (px²)', type: 'range', min: 0, max: 200 },
      { key: 'res', label: 'Trace resolution (px)', type: 'range', min: 100, max: 3000, step: 50 },
    ], P, { onChange: run, live: true });
    modal({
      title: 'Trace image', width: 860,
      body: h('div', { class: 'split' }, h('div', { class: 'img-wrap' }, cv), h('div', {}, f, note)),
      buttons: [{ label: 'Cancel' }, {
        label: 'Create vectors', primary: true, onClick: () => {
          if (!loops.length) return;
          // pixel → image local → world
          const M = G.mul(s.m, G.scale(s.w / cols, s.h / rows));
          const path = G.pathFromPolys(loops.map(l => ({ pts: l.pts.map(p => G.apply(M, p[0], p[1])), closed: true })));
          const vecLayer = [...doc.usedLayerIndices()].find(i => doc.layer(i).mode !== 'image') ?? 0;
          const shape = makeShape('path', { path, layer: vecLayer });
          doc.change('Trace image', () => doc.add(shape));
          toast('Traced vectors added on top of the image', 'ok');
        },
      }],
    });
    run();
  }

  // ------------------------------------------------------------ offset / arrays
  offsetDialog() {
    if (!this.doc.selection.size) { toast('Select shapes to offset', 'warn'); return; }
    const O = { distance: 2, direction: 'out', join: 'round', deleteOriginal: false };
    modal({
      title: 'Offset shapes', width: 400,
      body: form([
        { key: 'distance', label: 'Offset distance', type: 'len', min: 0.001 },
        { key: 'direction', label: 'Direction', type: 'select', options: { out: 'Outward', in: 'Inward', both: 'Both' } },
        { key: 'join', label: 'Corner style', type: 'select', options: { round: 'Round', miter: 'Sharp', square: 'Bevel' } },
        { key: 'deleteOriginal', label: 'Delete original shapes', type: 'check' },
      ], O, { prefs: this.app.prefs }),
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => this.app.actions.offset(O) }],
    });
  }
  gridArrayDialog() {
    if (!this.doc.selection.size) { toast('Select shapes to array', 'warn'); return; }
    const O = { cols: 3, rows: 2, dx: 2, dy: 2, mode: 'gap', alternate: false };
    modal({
      title: 'Grid array', width: 400,
      body: form([
        { key: 'cols', label: 'Columns', type: 'number', int: true, min: 1, max: 500 },
        { key: 'rows', label: 'Rows', type: 'number', int: true, min: 1, max: 500 },
        { key: 'mode', label: 'Spacing is', type: 'select', options: { gap: 'Gap between copies', pitch: 'Centre-to-centre distance' } },
        { key: 'dx', label: 'Horizontal', type: 'len' },
        { key: 'dy', label: 'Vertical', type: 'len' },
        { key: 'alternate', label: 'Offset every other row by half', type: 'check' },
      ], O, { prefs: this.app.prefs }),
      buttons: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: () => this.app.actions.gridArray(O) }],
    });
  }
  circularArrayDialog() {
    if (!this.doc.selection.size) { toast('Select shapes to array', 'warn'); return; }
    const b = this.doc.selectionBox();
    const O = { count: 6, cx: (b.minX + b.maxX) / 2, cy: b.maxY + 30, angle: 360, rotateCopies: true };
    const disp = { ...O, ...Object.fromEntries([['cx', this.app.view.dispCoord(O.cx, O.cy)[0]], ['cy', this.app.view.dispCoord(O.cx, O.cy)[1]]]) };
    modal({
      title: 'Circular array', width: 400,
      body: form([
        { key: 'count', label: 'Number of copies (total)', type: 'number', int: true, min: 2, max: 1000 },
        { key: 'cx', label: 'Centre X', type: 'len' },
        { key: 'cy', label: 'Centre Y', type: 'len' },
        { key: 'angle', label: 'Total angle (°)', type: 'number' },
        { key: 'rotateCopies', label: 'Rotate copies', type: 'check' },
      ], disp, { prefs: this.app.prefs }),
      buttons: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: () => { const [cx, cy] = this.app.view.fromDisp(disp.cx, disp.cy); this.app.actions.circularArray({ ...disp, cx, cy }); } }],
    });
  }

  // ------------------------------------------------------------ material test
  materialTest() {
    const app = this.app;
    const O = app.prefs.materialTest || { mode: 'fill', speedMin: 300, speedMax: 1500, speedSteps: 5, powerMin: 20, powerMax: 100, powerSteps: 5, cell: 8, gap: 3, interval: 0.1, labels: true, labelPower: 30, labelSpeed: 1000 };
    const f = form([
      { key: 'mode', label: 'Cell mode', type: 'select', options: { fill: 'Fill (engrave)', line: 'Line (cut outline)' } },
      { type: 'heading', label: 'Speed (rows)' },
      { key: 'speedMin', label: 'From', type: 'speed' }, { key: 'speedMax', label: 'To', type: 'speed' }, { key: 'speedSteps', label: 'Steps', type: 'number', int: true, min: 1, max: 20 },
      { type: 'heading', label: 'Power (columns)' },
      { key: 'powerMin', label: 'From', type: 'percent' }, { key: 'powerMax', label: 'To', type: 'percent' }, { key: 'powerSteps', label: 'Steps', type: 'number', int: true, min: 1, max: 20 },
      { type: 'heading', label: 'Layout' },
      { key: 'cell', label: 'Cell size', type: 'len', min: 1 }, { key: 'gap', label: 'Gap', type: 'len', min: 0 },
      { key: 'interval', label: 'Fill interval', type: 'len', show: o => o.mode === 'fill' },
      { key: 'labels', label: 'Engrave labels', type: 'check' },
      { key: 'labelPower', label: 'Label power', type: 'percent', show: o => o.labels }, { key: 'labelSpeed', label: 'Label speed', type: 'speed', show: o => o.labels },
    ], O, { prefs: app.prefs, onChange: () => f.refresh() });
    modal({
      title: 'Material test', width: 460, className: 'tall',
      body: h('div', {}, h('p', { class: 'form-note' }, 'Burns a grid of squares with different speed/power so you can pick the best settings for a material. Uses the current Start From / job origin.'), f),
      buttons: [{ label: 'Cancel' }, { label: 'Preview', primary: true, onClick: async () => { app.prefs.materialTest = O; app.savePrefs(); const job = await this.buildMaterialTest(O); this.preview(job, { title: 'Material test', onStart: () => app.actions.startGcode(job.gcode, { name: 'Material test', estimate: job.est.seconds }) }); } }],
    });
  }
  async buildMaterialTest(O) {
    const app = this.app;
    const shapes = [], layers = new Map();
    const lerp = (a, b, i, n) => n <= 1 ? a : a + (b - a) * i / (n - 1);
    const labelLayer = 1000;
    layers.set(labelLayer, { ...defaultLayer(0, 'line'), name: 'Labels', speed: O.labelSpeed, power: O.labelPower });
    const pitch = O.cell + O.gap, left = O.labels ? 16 : 0, top = O.labels ? 10 : 0;
    for (let r = 0; r < O.speedSteps; r++) for (let c = 0; c < O.powerSteps; c++) {
      const idx = 100 + r * 100 + c;
      const speed = Math.round(lerp(O.speedMin, O.speedMax, r, O.speedSteps)), power = +lerp(O.powerMin, O.powerMax, c, O.powerSteps).toFixed(1);
      layers.set(idx, { ...defaultLayer(0, O.mode), name: `${speed}/${power}`, speed, power, interval: O.interval });
      const s = makeShape('rect', { w: O.cell, h: O.cell, layer: idx }); s.m = G.translate(left + c * pitch, top + r * pitch); shapes.push(s);
    }
    if (O.labels) {
      for (let c = 0; c < O.powerSteps; c++) { const t = makeShape('text', { text: String(Math.round(lerp(O.powerMin, O.powerMax, c, O.powerSteps))), size: 3, align: 'center', layer: labelLayer }); t.m = G.translate(left + c * pitch + O.cell / 2, 2); shapes.push(t); }
      const perSec = app.prefs.speedUnits === 'mm/s';
      for (let r = 0; r < O.speedSteps; r++) { const sp = lerp(O.speedMin, O.speedMax, r, O.speedSteps); const t = makeShape('text', { text: String(perSec ? +(sp / 60).toFixed(1) : Math.round(sp)), size: 3, align: 'right', layer: labelLayer }); t.m = G.translate(left - 2, top + r * pitch + O.cell / 2 - 1.5); shapes.push(t); }
      const tp = makeShape('text', { text: 'POWER %', size: 2.5, layer: labelLayer }); tp.m = G.translate(left + O.powerSteps * pitch + 1, 2); shapes.push(tp);
      const ts = makeShape('text', { text: perSec ? 'mm/s' : 'mm/min', size: 2.5, layer: labelLayer }); ts.m = G.translate(0, top + O.speedSteps * pitch + 1); shapes.push(ts);
    }
    const fakeDoc = { shapes, layer: i => layers.get(i), layerOrder: [labelLayer, ...[...layers.keys()].filter(k => k !== labelLayer)], selected: () => shapes };
    const prefs = { ...app.prefs, startFrom: app.prefs.startFrom === 'absolute' ? 'user' : app.prefs.startFrom };
    const currentPos = prefs.startFrom === 'current' && app.ctl.transport ? { ...app.ctl.wpos } : null;
    const job = planJob(fakeDoc, { device: app.device, prefs, currentPos });
    const est = estimateOps(job.ops, app.device);
    const g = generateGcode(job.ops, app.device, { name: 'Material test', estimate: formatDuration(est.seconds) });
    return { ...job, est, gcode: g.text, lineCount: g.lines.length };
  }

  // ------------------------------------------------------------ help
  shortcuts() {
    const rows = [
      ['Ctrl+N / O / S', 'New / Open / Save project'], ['Ctrl+I', 'Import SVG, DXF or image'], ['Ctrl+Z / Ctrl+Y', 'Undo / Redo'],
      ['Ctrl+C / X / V', 'Copy / Cut / Paste'], ['Ctrl+D', 'Duplicate'], ['Del', 'Delete selection (or node in node mode)'], ['Ctrl+A', 'Select all'],
      ['Ctrl+G / Ctrl+U', 'Group / Ungroup'], ['Arrows', 'Nudge 1 mm (Shift 10 mm, Ctrl 0.1 mm)'], ['Ctrl+Shift+C', 'Convert to path'],
      ['V / N / L / R / E / P / T', 'Select, Node edit, Line, Rectangle, Ellipse, Polygon, Text'], ['Space + drag, middle drag', 'Pan'], ['Wheel', 'Zoom'],
      ['F', 'Zoom to fit bed'], ['Shift+F', 'Zoom to selection'], ['Alt+P', 'Preview'], ['Alt+S', 'Start job'], ['Alt+F', 'Frame'], ['Esc', 'Cancel drawing / deselect'],
      ['Shift while dragging', 'Constrain (square, axis, 15° rotation)'], ['Ctrl/Alt while scaling', 'Scale around centre'], ['0–9 (or click the palette)', 'Assign selection to colour layer 00–09'],
    ];
    modal({ title: 'Keyboard shortcuts', width: 560, body: h('table', { class: 'keys' }, rows.map(([k, v]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, v)))) });
  }
  c4Guide() {
    const body = h('div', { class: 'guide' });
    body.innerHTML = `
      <h3>Setting up the AtomStack C4 Pro laser module</h3>
      <ol>
        <li>Fit the laser module and connect the machine to the computer by USB. Install the USB-serial driver (CH340 or CP210x) if the computer does not recognise it.</li>
        <li><b>Laser ▸ Device settings</b>: choose the preset <i>AtomStack C4 Pro (laser module)</i>. Work area is 420 × 420 mm, origin front-left.</li>
        <li>Click <b>Connect</b> in the Laser panel and pick the port (COM… on Windows; usbserial or wchusbserial on a Mac). The console shows the firmware banner.</li>
        <li>Open <b>Device settings ▸ Detect from machine</b>. Beaver reads <code>$I</code> and <code>$$</code>:
          <ul><li>If the controller is in spindle mode (<code>$32=0</code>) or has no <code>$32</code> (older GRBL), keep the <b>Legacy</b> G-code style. It switches the laser off with <code>M5</code> before every rapid move. Otherwise the laser would stay on while travelling.</li>
          <li>If it reports laser mode (<code>$32=1</code>), you can use GRBL-M3 or GRBL M4.</li></ul></li>
        <li>Focus the laser on the material, jog to the material's front-left corner, and leave <b>Start from: Current position</b> with the bottom-left job origin.</li>
        <li><b>Frame</b> to check the outline, then press <b>Start</b>. Use <b>Pause</b>/<b>Stop</b> at any time. On GRBL 0.9 Pause waits for the next laser-off point.</li>
        <li>Run a <b>Material test</b> (Laser menu) on scrap first to find speed and power for each material.</li>
      </ol>
      <p class="warn"><b>Safety:</b> wear laser safety glasses rated for your module's wavelength, ventilate the fumes, keep a fire extinguisher nearby and never leave a running laser unattended.</p>`;
    modal({ title: 'AtomStack C4 Pro quick start', width: 640, body });
  }
  async about() {
    const { appInfo } = await import('../platform.js');
    const i = await appInfo();
    alertDialog('About Beaver', h('div', {},
      h('p', {}, h('b', {}, 'Beaver'), ` ${i.version}${i.electron ? ' · Electron ' + i.electron : ''}`),
      h('p', {}, 'Laser design, G-code generation and machine control for GRBL-family controllers, with a legacy G-code mode for older controllers such as the AtomStack C4 Pro.'),
      h('p', { class: 'form-note' }, 'Includes opentype.js (MIT), Clipper (Boost licence) and Hershey font data (public domain, via hersheytext, MIT).')));
  }
}

function stat(label, value) { return h('div', { class: 'stat' }, h('span', {}, label), h('b', {}, String(value))); }
export { confirmDialog, units, onFontsChanged };
