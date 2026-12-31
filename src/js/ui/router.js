// CNC Router workspace — a simple, guided way to carve pictures on the AtomStack C4 Pro:
// pick material + bit, open a picture, choose what to carve, check the 3D preview, then the
// Carve wizard walks through clamping, homing, zeroing X/Y/Z and starting the job.
import { h, icon, iconButton, modal, toast, form, confirmDialog, alertDialog, fmtNum, debounce } from './dom.js';
import * as cam from '../core/cam.js';
import { parseToolpath, estimateToolpath } from '../core/gcode3d.js';
import { formatDuration } from '../core/estimate.js';
import { importSVG, svgLooksLikePicture } from '../core/svg.js';
import { importDXF } from '../core/dxf.js';
import { worldPolys, makeShape } from '../core/shapes.js';
import { fontFamilies, isSingleLine, registerFontBuffer, whenFontsIdle, onFontsChanged, textPath } from '../core/text.js';
import { mul as geomMul } from '../core/geom.js';
import { toGray, toInk, toShade, looksLikeLineArt, loadImageElement, colorLayers, defaultLayerDepths, colorName } from '../core/image.js';
import { loadJSON, saveJSON, mergeDefaults, defaultRouterDevice, PALETTE, hexToRgb } from '../core/settings.js';
import { openFiles, saveFile, fileFromBlob, mimeOf, powerBlock, requestSerialPort, setAutoPort, isElectron, hasSerial, canAskLocalFonts, allowLocalFonts, canAddFontFolder, addFontFolder } from '../platform.js';
import { SimulatorTransport } from '../machine/simulator.js';
import { SerialTransport } from '../machine/transport.js';
import { createViewer } from './viewer3d.js';

const PICTURE_EXT = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'];
const OPEN_FILTERS = [{ name: 'Pictures and drawings', extensions: [...PICTURE_EXT, 'svg', 'dxf'] }, { name: 'All files', extensions: ['*'] }];
const NC_FILTERS = [{ name: 'G-code for CNC (.nc)', extensions: ['nc'] }];
const RUN_FILTERS = [{ name: 'G-code', extensions: ['nc', 'gcode', 'gc', 'ngc', 'tap', 'txt'] }, { name: 'All files', extensions: ['*'] }];

const OP_INFO = {
  photo: { title: 'Photo engraving', text: 'Sharp V-bit lines that get wider where the picture is darker. The best choice for photos and portraits.', bit: 'v30', depth: 0.6 },
  vcarve: { title: 'V-carve', text: 'The sharpest lines, letters, cartoons and logos: the V-bit runs along the middle of each line and goes deeper where it is wider.', bit: 'v60', depth: 3 },
  relief: { title: '3D carving', text: 'Dark areas are carved deeper — great for photos, logos with shading and lithophane-style reliefs.', bit: 'ball-1588', depth: 3 },
  pocket: { title: 'Carve out', text: 'Clears the dark areas to a flat depth, like a sign or an inlay pocket.', bit: 'flat-3175', depth: 2 },
  layers: { title: 'Colour layers', text: 'Each colour of the picture is a layer, and you choose how deep each one is cut.', bit: 'flat-3175', depth: 3 },
  outline: { title: 'Engrave lines', text: 'Follows the outlines of the dark areas, like drawing with the bit.', bit: 'v60', depth: 1 },
  outside: { title: 'Cut out', text: 'Cuts the shape out of the material along the outside, with tabs to hold it.', bit: 'flat-3175', depth: null },
  inside: { title: 'Cut inside', text: 'Cuts along the inside of the outlines, e.g. to cut holes.', bit: 'flat-3175', depth: null },
};
/** The three main carving buttons. 3D cut and High resolution carve are 3D carving; Outline trace engraves the outlines. */
const QUICK = {
  q3d: { title: '3D cut', icon: 'cube', op: 'relief', hires: false, styles: true, text: 'Carves the picture in 3D. Choose Normal, Hand carved, Raised or Shaded.' },
  outline: { title: 'Outline trace', icon: 'trace', op: 'outline', text: 'The bit follows the outlines of the shapes, like drawing with it.' },
  hires: { title: 'High resolution carve', icon: 'fine', op: 'relief', hires: true, styles: true, text: '3D carving with every line 0.085 mm apart (300 dpi): the most detail. Takes longer.' },
};
const STYLE_INFO = {
  normal: { title: 'Normal', text: 'The picture is carved into the wood: the darkest parts are deepest.' },
  carved: { title: 'Hand carved', text: 'Like hand-carved lettering: each letter or shape is cut into the wood with two sloping walls that meet in a sharp crease down the middle of every stroke. Wider strokes go deeper and corners get crisp facets. Made for text and fonts; use a V-bit.' },
  raised: { title: 'Raised', text: 'The picture stands up with a flat top at the surface of the wood, and the background around it is cleared flat to the depth. "Dark / light split" under Picture adjustments sets where the edge is.' },
  shaded: { title: 'Shaded', text: 'For pictures with colour gradients: the shading of each colour becomes a 3D shape. Darker shading stands up and lighter shading is carved down, so a colour that is lighter in the middle dips down there, and one that is lighter at the sides rises to its darker middle. Each colour\'s shading uses the full depth; the light background is carved down to the depth.' },
};
/** End bits that suit each button (and style), the recommended one first. */
const QUICK_BITS = {
  q3d: { normal: ['ball-1588', 'ball-3175', 'v60', 'v30', 'flat-3175'], carved: ['v60', 'v90', 'v60-6', 'v30', 'ball-1588'], raised: ['flat-3175', 'flat-2', 'flat-1', 'v60', 'ball-1588'], shaded: ['ball-1588', 'ball-3175', 'v60', 'flat-3175'] },
  hires: { normal: ['v60', 'v30', 'ball-1588', 'flat-1'], carved: ['v60', 'v90', 'v60-6', 'v30', 'ball-1588'], raised: ['v60', 'flat-1', 'flat-2', 'flat-3175'], shaded: ['ball-1588', 'v60', 'v30', 'flat-1'] },
  outline: ['v60', 'v30', 'flat-1', 'flat-2', 'flat-3175', 'ball-1588'],
};
/** Why this kind of bit, for this button. */
function bitWhy(q, style, t) {
  if (!t) return '';
  if (q === 'outline') return t.type === 'vbit' ? 'A V-bit draws fine, crisp lines: the deeper it goes, the wider the line.' : t.type === 'ball' ? 'A ball nose draws soft, rounded grooves as wide as the bit.' : 'A flat end mill cuts grooves with straight sides, as wide as the bit.';
  if (style === 'carved' && q !== 'outline') {
    if (t.type === 'vbit') return `A V-bit's point cuts the sharp crease down the middle of each stroke and the sloping walls. It carves no deeper than its V is long (${fmtNum(cam.vbitConeDepth(t), 2)} mm here). A wider V-bit (such as 6 mm) can carve deeper letters.`;
    return 'This bit cannot cut a sharp crease: the strokes get a rounded or flat bottom instead. For the hand-carved look choose a V-bit.';
  }
  if (t.type === 'vbit') return `A V-bit has a sharp point, so it carves the finest detail and the crispest edges${style === 'raised' ? ', with sloped sides around the picture' : ''}. It can only go as deep as its V (${fmtNum(cam.vbitConeDepth(t), 2)} mm here).`;
  if (t.type === 'ball') return `A ball nose leaves smooth, rounded 3D shapes. A ${fmtNum(+t.dia, 2)} mm ball cannot carve detail finer than about ${fmtNum(+t.dia / 2, 2)} mm; the smaller the ball, the finer the detail.`;
  return style === 'raised' ? 'A flat end mill leaves a flat background and straight walls around the picture, and clears the background fastest.' : `A flat end mill leaves flat steps, not smooth slopes, and no detail narrower than ${fmtNum(+t.dia, 2)} mm. For smooth 3D shapes use a ball nose or a V-bit.`;
}

export class RouterWorkspace {
  constructor(app, el) {
    this.app = app;
    this.el = el;
    this.O = mergeDefaults(cam.defaultCam(), loadJSON('routerCam', {}));
    // settings saved by older versions: their coarser defaults become the 300 dpi ones (once)
    if (!(this.O.detailVersion >= 2)) {
      if (+this.O.smooth === 1) this.O.smooth = 0;
      if (+this.O.minArea === 1) this.O.minArea = 0.1;
      if (!(+this.O.resolution <= cam.DOT)) this.O.resolution = 0.08;
      this.O.detailVersion = 2;
    }
    // 0.2.9 carved from the top, every line left to right: now like a laser engraver, from the bottom, back and forth (once)
    if (!(this.O.scanVersion >= 1)) Object.assign(this.O, { lineDir: 'zigzag', scanStart: 'bottom', cutOrder: 'planner', scanVersion: 1 });
    // the 60° V-bit preset is now the 1.7 mm engraving bit: update settings saved with the old 6 mm size
    if (this.O.bit === 'v60' && this.O.tool?.type === 'vbit' && +this.O.tool.dia === 6) this.applyBit('v60');
    // Emboss is no longer one of the style buttons (Hand carved took its place): carve such settings Normal
    if (cam.reliefStyle(this.O) === 'emboss') Object.assign(this.O, { reliefStyle: 'normal', darkIsDeep: true });
    // your depths: one for carving, one for cutting out. Beaver never changes them; only you do
    if (!this.O.myDepth || typeof this.O.myDepth !== 'object') {
      const k = this.depthKind(this.O.op), d = Math.abs(+this.O.depth || 0);
      this.O.myDepth = { carve: k === 'carve' && d > 0 ? d : null, cut: null };
    }
    delete this.O.depthWanted;
    this.src = null;           // { kind: 'image'|'vector', name, gray,w,h | polys,natW,natH, thumb }
    this.job = null;           // { name, gcode, tp, est, stock, tool, warnings, fromFile }
    this.genToken = 0;
    this.build();
    this.regenerate = debounce(() => this.generate(), 450);
    app.ctl.addEventListener('status', e => this.onStatus(e.detail));
    app.ctl.addEventListener('job', e => this.onJob(e.detail));
    app.ctl.addEventListener('jobdone', e => this.onJobDone(e.detail));
    app.ctl.addEventListener('connection', () => this.refresh());
    app.ctl.addEventListener('firmware', () => { this.refresh(); this.checkSpindleSettings(); });
    app.ctl.addEventListener('notice', e => { if (app.mode === 'router') alertDialog(e.detail.reason ? 'Z probe' : 'Machine', e.detail.msg); });
    this.refresh();
  }
  get device() { return this.app.routerDevice; }
  save() { saveJSON('routerCam', this.O); }

  // ============================================================ layout
  build() {
    this.left = h('aside', { class: 'rt-left' });
    this.center = h('section', { class: 'rt-center' });
    this.right = h('aside', { class: 'rt-right' });
    this.el.replaceChildren(this.left, this.center, this.right);
    this.buildLeft();
    this.buildCenter();
    this.buildRight();
  }

  buildLeft() {
    const O = this.O, app = this.app;
    const step = (n, title, ...body) => h('section', { class: 'rt-step' }, h('div', { class: 'rt-step-head' }, h('span', { class: 'rt-num' }, String(n)), h('span', {}, title)), ...body);
    // 1. material
    const matForm = form([
      { key: 'material', label: 'Material', type: 'select', options: cam.materialOptions() },
      { type: 'heading', label: 'Material size' },
      { key: 'stockW', label: 'Width (X, left to right)', type: 'len', min: 1, help: 'Size of your board from left to right.' },
      { key: 'stockH', label: 'Length (Y, front to back)', type: 'len', min: 1, help: 'Size of your board from front to back.' },
      { key: 'thickness', label: 'Depth (thickness)', type: 'len', min: 0.5, help: 'How thick the board is. Cut-outs go just through it.' },
    ], O, { prefs: app.prefs, onChange: (k) => { if (k === 'material') this.onMaterial(); if (k === 'stockW' || k === 'stockH' || k === 'thickness') this.limitStock(k); this.changed(); } });
    this.matTip = h('div', { class: 'rt-tip' });
    this.bedMap = h('div', { class: 'rt-bed', title: 'Your material (brown) and design (blue) on the machine work area' });
    // 2. bit
    const bitOpts = [...cam.TOOL_PRESETS.map(t => [t.id, t.name]), ['custom', 'Custom bit…']];
    const bitForm = form([
      { key: 'bit', label: 'Bit', type: 'select', options: bitOpts },
      { key: 'tool.type', label: 'Bit type', type: 'select', options: cam.TOOL_TYPES, show: o => o.bit === 'custom' },
      { key: 'tool.dia', label: 'Bit width', type: 'len', min: 0.1, help: 'Measure your bit across its cutting part. For a V-bit, measure the top of the V, where the point meets the straight part.' },
      { key: 'tool.angle', label: 'V angle (°)', type: 'number', min: 10, max: 170, show: o => o.tool.type === 'vbit' },
      { key: 'tool.tip', label: 'Tip width', type: 'len', min: 0, show: o => o.tool.type === 'vbit', help: 'The flat at the very point. 0 for a sharp point.' },
      { key: 'tool.flutes', label: 'Flutes (cutting edges)', type: 'select', numeric: true, options: [[1, '1'], [2, '2'], [3, '3'], [4, '4']], help: 'Count the spiral cutting edges on your bit. Feed speed depends on it.' },
    ], O, { prefs: app.prefs, onChange: (k, v) => {
      if (k === 'bit') { this.applyBit(v); O.bitManual = true; }
      else if (k.startsWith('tool.') && O.bit !== 'custom') {
        // remember the user's measurement for this bit, and keep it when the carving type changes
        const t = O.tool; O.bitSizes = { ...(O.bitSizes || {}), [O.bit]: { dia: +t.dia, angle: +t.angle, tip: +t.tip, flutes: +t.flutes } };
        O.bitManual = true;
      }
      this.changed();
    } });
    this.speedForm = form([
      { key: 'autoFeeds', label: 'Use the suggested settings', type: 'check' },
      { key: 'feed', label: 'Feed rate', type: 'speed', min: 10, show: o => !o.autoFeeds },
      { key: 'plunge', label: 'Plunge rate', type: 'speed', min: 5, show: o => !o.autoFeeds },
      { key: 'passDepth', label: 'Max depth per pass', type: 'len', min: 0.01, show: o => !o.autoFeeds },
      { key: 'rpm', label: 'Spindle speed (rpm)', type: 'number', min: 0, max: 12000, int: true, show: o => !o.autoFeeds },
    ], O, { prefs: app.prefs, onChange: () => this.changed() });
    this.speedCard = h('div', { class: 'rt-speeds' });
    this.forms = [matForm, bitForm, this.speedForm];
    // 3. picture
    this.thumb = h('div', { class: 'rt-thumb', title: 'Click to open a picture, or drop one here' }, h('div', { class: 'rt-drop' }, icon('image', 28), h('div', {}, 'Open a picture'), h('small', {}, 'JPG, PNG, BMP, GIF, WebP, SVG or DXF')));
    this.thumb.onclick = () => this.openPicture();
    this.srcInfo = h('div', { class: 'rt-src-info' });
    const pb = (ic, label, fn, title) => { const b = h('button', { class: 'btn small', type: 'button', title }, icon(ic, 14), ' ' + label); b.onclick = fn; return b; };
    this.picTools = h('div', { class: 'rt-pic-tools' },
      pb('rotCCW', 'Rotate left', () => this.rotatePicture(-1), 'Turn the picture 90° to the left'),
      pb('rotCW', 'Rotate right', () => this.rotatePicture(1), 'Turn the picture 90° to the right'),
      pb('zoomFit', 'Fit to material', () => this.fitToMaterial(), 'Make the design as big as the material allows (5 mm margin) and centre it'),
      this.textBtn = pb('text', 'Text', () => this.textDialog(), 'Type words in any font installed on this computer and carve them (Hand carved, like carved lettering)'));
    // how the colours are read: photos by brightness, cartoons and logos by their black ink
    this.colorForm = form([
      { key: 'svgAs', label: 'Read the drawing as', type: 'select', options: { picture: 'A picture: every line and shade (3D detail)', shapes: 'Shapes and outlines (each colour a layer)' }, show: () => !!this.src?.svgFile, help: 'A picture: the drawing is carved like a photo or cartoon, with all its colours and shading, for detailed 3D carving. Shapes and outlines: its filled shapes and lines are used, exactly, and each colour is a layer.' },
      { key: 'colors', label: 'Read as', type: 'select', options: { brightness: 'Shades of grey (photos)', ink: 'Black lines only (cartoons, logos)' }, show: o => this.src?.kind === 'image' && o.op !== 'layers' && !(o.op === 'relief' && cam.reliefStyle(o) === 'shaded') },
      { type: 'note', label: 'Shaded 3D reads the shading of each colour, so "Read as" is not used.', show: o => this.src?.kind === 'image' && o.op === 'relief' && cam.reliefStyle(o) === 'shaded' },
    ], O, { prefs: app.prefs, onChange: () => this.changed() });
    this.forms.push(this.colorForm);
    // 4. what to carve
    this.quickBtns = h('div', { class: 'rt-quick' }, ...Object.entries(QUICK).map(([k, v]) => {
      const b = h('button', { class: 'rt-qbtn', type: 'button', 'data-q': k, title: v.text }, icon(v.icon, 22), h('b', {}, v.title));
      b.onclick = () => this.setQuick(k);
      return b;
    }));
    this.quickPanel = h('div', { class: 'rt-qpanel', style: 'display:none' });
    this.opCards = h('div', { class: 'rt-ops' }, ...Object.entries(OP_INFO).filter(([k]) => !Object.values(QUICK).some(q => q.op === k)).map(([k, v]) => {
      const c = h('button', { class: 'rt-op', type: 'button', 'data-op': k, title: v.text }, h('b', {}, v.title), h('small', {}, v.text));
      c.onclick = () => this.setOp(k);
      return c;
    }));
    // 5. size & depth
    this.sizeForm = form([
      { key: 'width', label: 'Design width', type: 'len', min: 1 },
      { key: 'height', label: 'Design height', type: 'len', min: 1 },
      { key: 'lockAspect', label: 'Keep proportions', type: 'check' },
      { key: 'placeX', label: 'From left edge', type: 'len' },
      { key: 'placeY', label: 'From front edge', type: 'len' },
      { type: 'button', label: 'Centre on material', onClick: () => { this.centre(); } },
      { key: 'depth', label: 'Carving depth', type: 'len', min: 0.01, help: 'How deep the bit goes at the deepest point (3D carving) or for the whole cut. Beaver never changes this number; only you do.', show: o => o.op !== 'photo' && o.op !== 'layers' },
      { type: 'note', label: o => this.depthNote(o), warn: o => this.depthLimit(o).limited, show: o => !!this.depthKind(o.op) },
      { key: 'passMode', label: 'Passes', type: 'select', options: { auto: 'Automatic (safe for the bit)', count: 'Choose the number of passes' }, help: 'The bit goes down a little at a time instead of plunging to the full depth at once.', show: o => !['photo', 'layers', 'vcarve'].includes(o.op) },
      { key: 'passes', label: 'Number of passes', type: 'number', int: true, min: 1, max: 500, show: o => o.passMode === 'count' && !['photo', 'layers', 'vcarve'].includes(o.op) },
      { key: 'vStep', label: 'Detail', type: 'select', numeric: true, options: [[0.03, 'Finest: 850 dpi (slowest to calculate)'], [0.05, 'Fine: 500 dpi'], [0.08, 'Standard: 300 dpi']], show: o => o.op === 'vcarve' && !cam.inLines(o), help: 'How finely Beaver finds the middle of each line. Every choice is at least 300 dpi.' },
      { key: 'lineSpacing', label: 'Detail (line spacing)', type: 'select', numeric: true, options: [[0.3, 'Fine: 0.3 mm lines (slowest)'], [0.45, 'Normal: 0.45 mm lines'], [0.7, 'Bold: 0.7 mm lines (fastest)']], show: o => o.op === 'photo', help: 'Closer lines show more detail but take longer. The grooves get deeper with wider spacing.' },
      { key: 'finish', label: 'Board surface', type: 'select', options: { bare: 'Bare wood: the grooves look dark', painted: 'Painted dark first: the grooves show light wood (most contrast)' }, show: o => o.op === 'photo' },
      { key: 'stepover', label: 'Detail (bit overlap)', type: 'select', numeric: true, options: o => o.op === 'relief' || o.op === 'vcarve' ? [[5, 'Finest (slowest)'], [8, 'Fine'], [15, 'Normal'], [25, 'Draft (fastest)']] : [[30, 'Fine'], [40, 'Normal'], [55, 'Fast']], show: o => ['relief', 'vcarve', 'pocket', 'layers'].includes(o.op) && (o.op !== 'vcarve' || cam.inLines(o)) && !(o.op === 'relief' && o.hires), help: 'How far apart the lines are, as a share of the bit width. Closer lines carve finer detail but take longer.' },
      { key: 'tabs', label: 'Holding tabs', type: 'check', show: o => o.op === 'outside' || o.op === 'inside' },
    ], O, { prefs: app.prefs, onChange: (k, v) => this.onSize(k, v) });
    this.forms.push(this.sizeForm);
    // 6. picture adjustments
    this.adjForm = form([
      { key: 'brightness', label: 'Brightness', type: 'range', min: -100, max: 100, show: o => o.op !== 'layers' },
      { key: 'contrast', label: 'Contrast', type: 'range', min: -100, max: 100, show: o => o.op !== 'layers' },
      { key: 'gamma', label: 'Gamma', type: 'range', min: 0.2, max: 3, step: 0.05, show: o => o.op !== 'layers' },
      { key: 'sharpen', label: 'Sharpen (more detail)', type: 'range', min: 0, max: 100, show: o => o.op !== 'layers', help: 'Gives fine edges more contrast, so small details stand out in the carving.' },
      { key: 'smooth', label: 'Smoothing', type: 'range', min: 0, max: 4, show: o => o.op !== 'layers' },
      { key: 'invert', label: 'Invert (swap light and dark)', type: 'check', show: o => o.op !== 'layers' },
      { key: 'threshold', label: 'Dark / light split', type: 'range', min: 0.05, max: 0.95, step: 0.01, show: o => !['photo', 'layers'].includes(o.op) && (o.op !== 'relief' || cam.reliefStyle(o) === 'raised') },
      { key: 'traceSmooth', label: 'Outline smoothing', type: 'range', min: 0, max: 3, show: o => o.op !== 'relief' && o.op !== 'photo' },
    ], O, { prefs: app.prefs, onChange: () => this.changed(), live: false });
    this.forms.push(this.adjForm);
    // 7. advanced
    this.advForm = form([
      { type: 'heading', label: 'Toolpaths' },
      { key: 'order', label: 'Reading', type: 'select', options: { ltr: 'In lines, like a laser engraver', shapes: 'Follow the shapes (older way)' }, help: 'In lines: the way a laser engraver fills shapes and engraves pictures. The bit carves straight lines along X across the whole picture, starting at the bottom (the front), going up and down with the highs and lows of the picture on every pass. Follow the shapes: V-carve, Carve out and Colour layers follow the outlines instead (often quicker for line art).' },
      { key: 'lineDir', label: 'Scanning', type: 'select', options: { zigzag: 'Back and forth (faster)', oneway: 'One direction, left to right' }, show: o => cam.inLines(o) && cam.cutInLines(o), help: 'Back and forth: the bit stays down and cuts every other line right to left, about twice as fast, like a laser engraver normally does. One direction: every line is cut left to right for an even finish; the bit lifts and goes back to the left between lines.' },
      { key: 'scanStart', label: 'Start at', type: 'select', options: { bottom: 'Bottom (front), working back', top: 'Top (back), working forward' }, show: o => cam.inLines(o) && cam.cutInLines(o), help: 'A laser engraver starts at the bottom of the picture and works up. Start at the top to carve the picture in reading order.' },
      { key: 'edgePass', label: 'Fill + edge: one pass around the edges at the end', type: 'check', show: o => cam.inLines(o) && (o.op === 'pocket' || (o.op === 'layers' && this.src?.kind !== 'vector')), help: 'After the lines, one pass along the edge of each shape at its depth, so the walls are crisp instead of stepped by the lines.' },
      { key: 'scan', label: 'Scan angle', type: 'select', options: { x: '0°: lines along X', y: '90°: lines along Y', xy: 'Cross-hatch: X, then Y (smoothest 3D)' }, show: o => cam.cutInLines(o) && o.op !== 'photo' },
      { key: 'cutOrder', label: 'Cut order', type: 'select', options: { planner: 'Inner first, shortest travel', ltr: 'Left to right' }, show: o => ['outline', 'outside', 'inside', 'pocket', 'layers'].includes(o.op), help: 'Inner shapes first, shortest travel: like a laser cut planner, holes are cut before the shape around them (so the part stays put), then the bit goes to the nearest next shape and starts at its nearest point.' },
      { key: 'roughStepover', label: 'Roughing overlap (%)', type: 'number', min: 5, max: 90, show: o => o.op === 'relief' },
      { key: 'leave', label: 'Leave for finishing pass', type: 'len', min: 0, show: o => o.op === 'relief' },
      { key: 'resolution', label: 'Sample spacing along the lines', type: 'len', min: 0.02, step: 0.01, show: o => o.op === 'relief' || o.op === 'photo', help: 'At most 0.085 mm (300 dpi).' },
      { key: 'direction', label: 'Cutting direction', type: 'select', options: { conventional: 'Conventional (recommended)', climb: 'Climb' }, show: o => !['relief', 'photo', 'outline'].includes(o.op) },
      { key: 'tabCount', label: 'Tabs per cut', type: 'number', int: true, min: 1, max: 20, show: o => o.tabs && (o.op === 'outside' || o.op === 'inside') },
      { key: 'tabWidth', label: 'Tab width', type: 'len', min: 0.5, show: o => o.tabs && (o.op === 'outside' || o.op === 'inside') },
      { key: 'tabHeight', label: 'Tab height', type: 'len', min: 0.2, show: o => o.tabs && (o.op === 'outside' || o.op === 'inside') },
      { key: 'minArea', label: 'Ignore specks smaller than (mm²)', type: 'number', min: 0, show: o => o.op !== 'relief' && o.op !== 'photo' },
      { type: 'heading', label: 'Machine' },
      { key: 'safeZ', label: 'Safe height above material', type: 'len', min: 1 },
      { key: 'spinup', label: 'Spindle spin-up wait (s)', type: 'number', min: 0, max: 30 },
      { key: 'origin', label: 'X0 Y0 is at', type: 'select', options: cam.ORIGINS },
    ], O, { prefs: app.prefs, onChange: k => { if (k === 'order' && O.op === 'vcarve') O.stepover = cam.inLines(O) ? 8 : 40; this.changed(); } });
    this.forms.push(this.advForm);
    // layer 2: cut the piece out of the material along a perimeter, after the artwork (like a second layer in a laser program)
    const cutBits = { same: 'Same bit as the artwork', ...Object.fromEntries(cam.TOOL_PRESETS.filter(t => t.type !== 'vbit').map(t => [t.id, t.name])) };
    const cutOn = o => !!o.cut?.on;
    this.cutForm = form([
      { key: 'cut.on', label: 'Layer 2: cut the piece out', type: 'check', help: 'After the artwork, the bit cuts the piece out of the material along a perimeter around it, outside the line, so the piece keeps its full size.' },
      { key: 'cut.shape', label: 'Shape', type: 'select', options: cam.CUT_SHAPES, show: cutOn },
      { type: 'button', label: 'Choose the shape file…', show: o => cutOn(o) && o.cut.shape === 'file', onClick: () => this.pickCutShape() },
      { type: 'note', label: o => o.cut.file ? `Your shape: ${o.cut.file.name}, ${o.cut.file.outer} outline${o.cut.file.outer === 1 ? '' : 's'}${o.cut.file.holes ? ` and ${o.cut.file.holes} hole${o.cut.file.holes === 1 ? '' : 's'}` : ''}.` : 'Open a PNG or SVG with the shape to cut out (JPG, BMP, GIF, WebP and DXF work too). In a picture the shape is the solid part of a PNG with a see-through background, or the dark part on a light background.', show: o => cutOn(o) && o.cut.shape === 'file' },
      { key: 'cut.fit', label: 'Size', type: 'select', options: cam.CUT_FITS, show: o => cutOn(o) && o.cut.shape === 'file', help: 'Big enough to hold the design: the smallest size, keeping its proportions, with the whole design and the margin inside it. Stretched: the shape is stretched to the design plus the margin. Set its width: you choose the width and the height keeps its proportions.' },
      { key: 'cut.fileW', label: 'Shape width', type: 'len', min: 1, show: o => cutOn(o) && o.cut.shape === 'file' && o.cut.fit === 'size' },
      { key: 'cut.margin', label: 'Margin around the artwork', type: 'len', min: 0, show: o => cutOn(o) && !(o.cut.shape === 'file' && o.cut.fit === 'size'), help: 'How far the cut-out line is from the edge of the design (for Circle / oval: from the oval that just fits the design; for your own shape: the space kept clear around the design inside it).' },
      { key: 'cut.offX', label: 'Move the shape right', type: 'len', show: o => cutOn(o) && o.cut.shape === 'file', help: 'Moves your shape over the design (a negative number moves it left).' },
      { key: 'cut.offY', label: 'Move the shape up', type: 'len', show: o => cutOn(o) && o.cut.shape === 'file', help: 'Moves your shape over the design, away from you (a negative number moves it towards you).' },
      { key: 'cut.holes', label: 'Also cut out the holes in the shape', type: 'check', show: o => cutOn(o) && o.cut.shape === 'file' && o.cut.file?.holes > 0, help: 'Off: only the outside edge of your shape is cut. On: holes inside the shape (like the middle of an O) are cut out too.' },
      { key: 'cut.radius', label: 'Corner radius', type: 'len', min: 0, show: o => cutOn(o) && o.cut.shape === 'round' },
      { key: 'cut.through', label: 'Cut right through the material', type: 'check', show: cutOn, help: 'The cut goes 0.3 mm deeper than the material, so put a spare board under it.' },
      { key: 'cut.depth', label: 'Cut depth', type: 'len', min: 0.1, show: o => cutOn(o) && o.cut.through === false },
      { key: 'cut.bit', label: 'Bit for the cut-out', type: 'select', options: cutBits, show: cutOn, help: 'A flat end mill cuts straight walls. With another bit than the artwork\'s, Beaver stops after the artwork so you can change the bit and set Z zero again.' },
      { key: 'cut.tabs', label: 'Holding tabs', type: 'check', show: cutOn, help: 'Small bridges left at the bottom of the cut keep the piece from coming loose and catching the bit. Cut them with a knife afterwards.' },
      { key: 'cut.tabCount', label: 'Number of tabs', type: 'number', int: true, min: 1, max: 24, show: o => cutOn(o) && o.cut.tabs !== false },
      { key: 'cut.tabWidth', label: 'Tab width', type: 'len', min: 1, show: o => cutOn(o) && o.cut.tabs !== false },
      { key: 'cut.tabHeight', label: 'Tab height', type: 'len', min: 0.2, show: o => cutOn(o) && o.cut.tabs !== false },
    ], O, { prefs: app.prefs, onChange: () => this.changed() });
    this.forms.push(this.cutForm);
    this.cutNote = h('div', { class: 'rt-passes', style: 'display:none' });
    const fold = (title, body, open = false) => { const d = h('details', { class: 'rt-fold' }, h('summary', {}, title), body); d.open = open; return d; };
    this.left.replaceChildren(
      step(1, 'Material', matForm, this.matTip, this.bedMap),
      step(2, 'Bit and speeds', bitForm, this.speedCard, this.speedForm),
      step(3, 'Picture', this.thumb, this.picTools, this.colorForm, this.srcInfo),
      step(4, 'What to carve', this.quickBtns, this.quickPanel, this.moreOps = h('details', { class: 'rt-fold rt-more' }, h('summary', {}, 'More carving types'), this.opCards), this.opNote = h('div', { class: 'rt-passes', style: 'display:none' }), this.layerPanel = h('div', { class: 'rt-layers', style: 'display:none' })),
      step(5, 'Size and depth', this.sizeForm, this.passNote = h('div', { class: 'rt-passes' })),
      step(6, 'Cut out (layer 2)', this.cutForm, this.cutNote),
      fold('Picture adjustments', this.adjForm),
      fold('Advanced settings', this.advForm),
    );
    this.highlightOp();
    this.drawBed();
  }

  buildCenter() {
    const vbtn = (label, v) => { const b = h('button', { class: 'chip', type: 'button' }, label); b.onclick = () => this.viewer.setView(v); return b; };
    this.togs = {};
    const tog = (label, key, on) => {
      const c = this.togs[key] = h('input', { type: 'checkbox', checked: on });
      c.onchange = () => {
        this.viewer.setOptions({ [key]: c.checked });
        // never an empty view: hiding the material brings the toolpath back
        if (key === 'stock' && !c.checked && !this.togs.lines.checked) { this.togs.lines.checked = true; this.viewer.setOptions({ lines: true }); }
      };
      return h('label', { class: 'check' }, c, ' ' + label);
    };
    this.banner = h('div', { class: 'rt-banner' });
    const bar = h('div', { class: 'rt-vbar' },
      vbtn('3D', 'iso'), vbtn('Top (X/Y)', 'top'), vbtn('Front (X/Z)', 'front'), vbtn('Side (Y/Z)', 'right'),
      h('span', { class: 'grow' }), tog('Material', 'stock', true), tog('Toolpath', 'lines', true), tog('Rapids', 'rapids', true), this.zSel = h('select', { title: 'Stretch Z so shallow carving is easier to see (preview only)' }, ...[[1, 'Z ×1'], [2, 'Z ×2'], [5, 'Z ×5'], [10, 'Z ×10']].map(([v, l]) => h('option', { value: v }, l))));
    this.zSel.onchange = () => this.viewer.setZScale(+this.zSel.value);
    this.vwrap = h('div', { class: 'rt-view' });
    this.busy = h('div', { class: 'rt-busy' }, h('div', { class: 'rt-spin' }), h('span', {}, 'Calculating…'));
    this.empty = h('div', { class: 'rt-empty' }, icon('image', 40), h('h3', {}, 'Open a picture to get started'), h('p', {}, 'Choose your material and bit on the left, open any picture or drawing, and the 3D preview shows exactly what will be carved.'),
      h('div', { class: 'row gap', style: 'justify-content:center' }, h('button', { class: 'btn primary', type: 'button', onclick: () => this.openPicture() }, icon('image', 16), ' Open picture…'), h('button', { class: 'btn', type: 'button', onclick: () => this.openNc() }, icon('gcode', 16), ' Open .nc file…')));
    this.vwrap.append(this.busy, this.empty);
    // playback
    this.play = h('button', { class: 'btn', type: 'button', title: 'Play the toolpath' }, icon('play', 14), h('span', {}, ' Play'));
    this.slider = h('input', { type: 'range', min: 0, max: 1000, value: 1000, class: 'grow' });
    this.speed = h('select', { title: 'Playback speed' }, ...[[10, '10×'], [50, '50×'], [200, '200×'], [1000, '1000×']].map(([v, l]) => h('option', { value: v }, l)));
    this.speed.value = '200';
    this.readout = h('span', { class: 'rt-readout' });
    this.play.onclick = () => this.togglePlay();
    this.slider.oninput = () => { this.stopPlay(); this.scrubTo(+this.slider.value / 1000); };
    this.stats = h('div', { class: 'rt-stats' });
    this.ncBtns = h('div', { class: 'row gap' },
      h('button', { class: 'btn', type: 'button', onclick: () => this.openNc() }, icon('open', 14), ' Open .nc'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => this.saveNc() }, icon('save', 14), ' Save .nc'));
    this.center.replaceChildren(this.banner, bar, this.vwrap, h('div', { class: 'rt-play' }, this.play, this.slider, this.speed, this.readout), h('div', { class: 'rt-bottom' }, this.stats, h('span', { class: 'grow' }), this.ncBtns));
    this.viewer = createViewer(this.vwrap);
  }

  buildRight() {
    const app = this.app, ctl = app.ctl;
    const b = (ic, label, fn, title, cls = '') => { const x = h('button', { class: 'btn ' + cls, type: 'button', title: title || label }, icon(ic, 15), h('span', {}, ' ' + label)); x.onclick = fn; return x; };
    this.devName = h('b', {});
    this.connBtn = b('connect', 'Connect', () => this.toggleConnect(false), 'Connect to the machine over USB', 'primary');
    this.portBtn = b('settings', 'Port…', () => this.toggleConnect(false, true), 'Choose a different serial port');
    this.simBtn = b('device', 'Simulator', () => this.toggleConnect(true), 'Try everything with a simulated GRBL router');
    this.stateEl = h('span', { class: 'state' }, 'Disconnected');
    this.fwEl = h('span', { class: 'fw' });
    this.probeLed = h('span', { class: 'led', title: 'Probe input: lights up when the bit touches the plate' }, 'Probe');
    // DRO
    const axisRow = a => {
      const v = h('span', { class: 'dro-v' }, '0.000');
      const z = h('button', { class: 'btn small', type: 'button', title: `Set ${a} zero here` }, `Zero ${a}`);
      z.onclick = () => ctl.zero(a);
      this['dro' + a] = v; this['zero' + a] = z;
      return h('div', { class: 'dro-row' }, h('span', { class: 'dro-a ' + a.toLowerCase() }, a), v, z);
    };
    this.mposEl = h('div', { class: 'dro-m' });
    this.dro = h('div', { class: 'dro' }, axisRow('X'), axisRow('Y'), axisRow('Z'), this.mposEl);
    this.homeBtn = b('home', 'Home', () => ctl.home(), 'Home the machine with its limit switches ($H)');
    this.unlockBtn = b('unlock', 'Unlock', () => ctl.unlock(), 'Clear an alarm ($X)');
    this.resetBtn = b('stop', 'Reset', () => ctl.softReset(), 'Soft reset the controller (Ctrl-X)');
    this.zeroAllBtn = b('origin', 'Zero X Y Z', () => ctl.zero('XYZ'), 'Make the current position X0 Y0 Z0');
    this.zeroXYBtn = b('origin', 'Zero X Y', () => ctl.zero('XY'), 'Make the current position X0 Y0');
    this.gotoBtn = b('frame', 'Go to zero', () => ctl.goToZero({ safeZ: +this.O.safeZ || 5 }), 'Lift Z to the safe height, then move to X0 Y0');
    this.probeBtn = b('down', 'Probe Z', () => this.probe(), 'Touch plate: find the material surface automatically');
    this.checkZBtn = b('check', 'Check Z', () => this.probe({ check: true }), 'Touch plate: check that Z zero is still on the material surface, without changing it');
    this.liftBtn = b('up', 'Lift Z', () => ctl.liftZ(+this.O.safeZ || 5), 'Raise the bit to the safe height');
    this.backBtn = b('undo', 'Back to start', () => this.backToStart(), 'Move the head back to where the last carve started, to run it again');
    // jog
    const J = this.device.jog || { step: 10, zStep: 1, feed: 1500, zFeed: 400 };
    this.jogStep = J.step; this.jogZStep = J.zStep;
    const jb = (label, dx, dy, title) => { const x = h('button', { class: 'btn jogb', type: 'button', title }, label); x.onclick = () => this.jog(dx, dy, 0); return x; };
    const zb = (label, dz, title) => { const x = h('button', { class: 'btn jogb', type: 'button', title }, label); x.onclick = () => this.jog(0, 0, dz); return x; };
    this.jogPad = h('div', { class: 'rt-jog' },
      h('div', { class: 'jog' }, jb('↖', -1, 1, 'X− Y+'), jb('↑', 0, 1, 'Y+ (away)'), jb('↗', 1, 1, 'X+ Y+'), jb('←', -1, 0, 'X−'), h('span', { class: 'jog-c' }, 'XY'), jb('→', 1, 0, 'X+'), jb('↙', -1, -1, 'X− Y−'), jb('↓', 0, -1, 'Y− (towards you)'), jb('↘', 1, -1, 'X+ Y−')),
      h('div', { class: 'jogz' }, zb('Z ▲', 1, 'Raise the bit'), h('span', { class: 'jog-c' }, 'Z'), zb('Z ▼', -1, 'Lower the bit')));
    const chips = (vals, cur, set) => { const row = h('div', { class: 'row gap wrap' }); for (const v of vals) { const c = h('button', { class: 'chip' + (v === cur ? ' on' : ''), type: 'button' }, v + ' mm'); c.onclick = () => { set(v); row.querySelectorAll('.chip').forEach(x => x.classList.toggle('on', x === c)); }; row.append(c); } return row; };
    this.stepChips = h('div', {}, h('small', { class: 'muted' }, 'XY step'), chips([0.1, 1, 5, 10, 50], this.jogStep, v => { this.jogStep = v; }), h('small', { class: 'muted' }, 'Z step'), chips([0.05, 0.1, 0.5, 1, 5], this.jogZStep, v => { this.jogZStep = v; }));
    // spindle
    this.rpmIn = h('input', { type: 'number', min: 0, max: 12000, step: 500, value: this.O.rpm });
    this.spOn = b('play', 'Spindle on', () => this.spindle(true));
    this.spOff = b('stop', 'Off', () => ctl.spindle(false));
    // job
    this.carveBtn = b('play', 'Carve', () => this.carve(), 'Start carving now (set X/Y/Z zero first)', 'go big');
    // the layers, stacked like a laser program's layer list: tick to carve a layer, click one to carve it next
    this.layerStack = h('div', { class: 'rt-stack', style: 'display:none' });
    this.partNote = h('div', { class: 'rt-passes rt-partnote', style: 'display:none' });
    // copies: after a carve the head can go back to where it started, ready for the next piece
    this.againBtn = b('undo', 'Back to start', () => this.backToStart(), 'Move the head back to where the last carve started (lifted clear), to carve another copy');
    this.copiesEl = h('span', { class: 'rt-copies muted' });
    this.pauseBtn = b('pause', 'Pause', () => (ctl.job?.paused ? ctl.resumeJob() : ctl.pauseJob()));
    this.stopBtn = b('stop', 'Stop', () => this.stop(), 'Stop the job (lifts nothing; spindle stops)', 'danger');
    this.progress = h('div', { class: 'progress' }, h('div', { class: 'bar' }), h('span', { class: 'label' }));
    const ov = (label, a, b100, c) => h('div', { class: 'row gap rt-ov' }, h('span', { class: 'grow' }, label), ...[['−10%', a], ['100%', b100], ['+10%', c]].map(([t, k]) => h('button', { class: 'chip', type: 'button', onclick: () => ctl.override(k) }, t)));
    this.ovEl = h('div', { class: 'rt-ovs' }, ov('Feed', 'feedDown', 'feed100', 'feedUp'), ov('Spindle', 'spindleDown', 'spindle100', 'spindleUp'));
    this.consoleBox = h('div', { class: 'rt-console' });
    const fold = (title, body, open = false) => { const d = h('details', { class: 'rt-fold' }, h('summary', {}, title), body); d.open = open; return d; };
    this.consoleFold = fold('Console', this.consoleBox);
    this.right.replaceChildren(
      h('div', { class: 'row gap' }, icon('device', 16), this.devName, h('span', { class: 'grow' }), iconButton('settings', 'Router settings', () => this.deviceSettings())),
      h('div', { class: 'row gap' }, this.connBtn, this.portBtn, this.simBtn),
      h('div', { class: 'row gap status-row' }, this.stateEl, this.probeLed, h('span', { class: 'grow' }), this.fwEl),
      this.dro,
      h('div', { class: 'btn-grid three' }, this.homeBtn, this.unlockBtn, this.resetBtn),
      h('div', { class: 'btn-grid' }, this.zeroXYBtn, this.zeroAllBtn, this.gotoBtn, this.liftBtn, this.backBtn),
      h('div', { class: 'btn-grid' }, this.probeBtn, this.checkZBtn),
      fold('Jog', h('div', {}, this.jogPad, this.stepChips), true),
      fold('Spindle', h('div', { class: 'row gap' }, h('span', {}, 'rpm'), this.rpmIn, this.spOn, this.spOff), h('button', { class: 'btn small', type: 'button', style: 'margin-top:6px', title: 'Find the command that starts your spindle', onclick: () => this.spindleTest() }, 'Spindle test…')),
      h('div', { class: 'rt-jobbox' }, this.layerStack, this.carveBtn, this.partNote, h('div', { class: 'btn-grid' }, this.pauseBtn, this.stopBtn), h('div', { class: 'row gap rt-again' }, this.againBtn, this.copiesEl), this.progress, this.ovEl),
      this.consoleFold,
    );
  }
  /** The console panel is shared with laser mode; move it into this workspace while it is shown. */
  attachConsole(on) {
    const c = this.app.panels.console.el;
    if (on) this.consoleBox.append(c);
    else document.querySelector('.tabs-panel')?.append(c);
  }

  // ============================================================ settings changes
  changed() {
    if (this.src?.svgFile && this.lastFile && this.O.svgAs && this.O.svgAs !== this.src.svgAs) { this.loadFile(this.lastFile, { svgAs: this.O.svgAs, keepSize: true }); return; }   // read the drawing the other way
    this.save(); this.forms.forEach(f => f.refresh()); this.updateFeedNote(); this.highlightOp(); this.drawBed(); this.showSrcInfo(); this.renderStack(); if (this.src) { this.showBusy(true); this.regenerate(); } }
  applyBit(id) {
    const t = cam.toolFromPreset(id, this.O.bitSizes || {});   // with the user's own measurements of this bit
    if (t) this.O.tool = t;
  }
  /** A new material: make sure the bit, operation and depth are ones that will not ruin the bit. */
  onMaterial() {
    const O = this.O, m = cam.MATERIALS[O.material];
    if (!m) return;
    const notes = [];
    if (!cam.bitSuits(O.material, O.tool)) {
      const id = m.needs === 'diamond' ? 'diamond' : m.needs === 'engrave' ? 'v30' : (OP_INFO[O.op]?.bit || 'flat-3175');
      O.bit = id; this.applyBit(id); O.bitManual = false;
      notes.push(`bit changed to ${cam.TOOL_PRESETS.find(t => t.id === id).name}`);
    }
    if (m.engraveOnly && ['outside', 'inside', 'pocket', 'layers'].includes(O.op)) { O.op = 'outline'; notes.push('switched to Engrave lines'); }
    if (m.maxDepth && Math.abs(O.depth) > m.maxDepth) notes.push(`it is carved no deeper than ${m.maxDepth} mm, so your ${fmtNum(Math.abs(O.depth), 2)} mm depth stops there`);
    if (notes.length) toast(`${m.name}: ${notes.join(', ')}.`, 'info', 6000);
  }
  setOp(op, quick = null) {
    const O = this.O, info = OP_INFO[op], prevKind = this.depthKind(O.op);
    O.op = op;
    if (!quick && op === 'relief') O.hires = false;
    const m = cam.MATERIALS[O.material] || {};
    if (quick) this.pickQuickBit(quick);
    else {
      // 3D carving: the finer the bit, the finer the detail (a V-bit is sharpest for cartoons and logos)
      const bit = op === 'relief' ? (this.src?.lineArt || O.colors === 'ink' || cam.reliefStyle(O) === 'carved' ? 'v60' : 'ball-1588') : info.bit;
      if (!O.bitManual && bit && !m.needs) { O.bit = bit; this.applyBit(bit); }
    }
    if (op === 'vcarve' && O.tool?.type !== 'vbit' && !m.needs) { O.bit = 'v60'; this.applyBit('v60'); toast('V-carve uses a V-bit: Beaver switched to the 60° V-bit. Change it under Bit if yours is different.', 'info', 7000); }
    // your depth: the same carving depth for every carving button; cut-outs go just through the material unless you set theirs
    const k = this.depthKind(op), my = O.myDepth || (O.myDepth = { carve: null, cut: null });
    if (k === 'carve') O.depth = my.carve > 0 ? my.carve : (my.carve = prevKind === 'carve' && Math.abs(+O.depth || 0) > 0 ? Math.abs(+O.depth) : info.depth);
    else if (k === 'cut') O.depth = my.cut > 0 ? my.cut : Math.round((+O.thickness + 0.3) * 10) / 10;
    O.stepover = op === 'relief' ? 15 : op === 'vcarve' && cam.inLines(O) ? 8 : 40;   // V-carve in lines: close lines keep thin lines crisp
    if (op === 'photo') { O.smooth = 0; if (!O.lineSpacing) O.lineSpacing = 0.45; }
    this.changed();
  }
  /** Hand carved: what the walls came out as for this design (known once the carving is worked out). */
  carvedNote() {
    const c = this.job?.O && cam.reliefStyle(this.job.O) === 'carved' ? this.job.carved : null, t = this.O.tool || {};
    let s = 'Hand carved: each stroke is cut in with two sloping walls that meet in a sharp crease down the middle; wider strokes go deeper. ';
    if (!c) return s;
    s += `The walls are ${Math.round(c.angle)}° apart, so the widest stroke (${fmtNum(c.width, 2)} mm) gets a crease ${fmtNum(c.crease, 2)} mm deep`;
    if (c.limit === 'bit') s += `; steeper walls would need a narrower V than this ${t.angle}° bit, so it stays shallower than the Depth`;
    else if (c.limit === 'vlength') s += `; this ${fmtNum(+t.dia, 2)} mm V-bit's V is only ${fmtNum(c.depth, 2)} mm long, so the carving stops there (a wider V-bit, such as 6 mm, can go deeper)`;
    return s + '. ';
  }
  /** Your depth as a control: type it, or step it down and up. */
  depthControl() {
    const O = this.O, inch = this.app.prefs?.units === 'in', k = inch ? 25.4 : 1, step = inch ? 0.254 : 0.1;
    const show = v => fmtNum(v / k, inch ? 3 : 2);
    const inp = h('input', { type: 'number', class: 'rt-depth-in', min: inch ? 0.004 : 0.1, step: inch ? 0.01 : 0.1, value: show(Math.abs(+O.depth || 0)), 'aria-label': 'Carving depth' });
    const set = v => { if (!(v > 0)) { inp.value = show(Math.abs(+O.depth || 0)); return; } O.depth = Math.round(Math.max(0.01, v) * 1000) / 1000; this.onSize('depth', O.depth); };
    inp.onchange = () => set(parseFloat(inp.value) * k);
    inp.onkeydown = e => { if (e.key === 'Enter') inp.onchange(); };
    const btn = (label, d, title) => { const b = h('button', { type: 'button', class: 'btn rt-depth-btn', title }, label); b.onclick = () => set(Math.max(step, Math.round((Math.abs(+O.depth || 0) + d) / step) * step)); return b; };
    return h('div', { class: 'rt-depth' }, btn('−', -step, 'Shallower'), h('span', { class: 'inp-unit' }, inp, h('em', {}, inch ? 'in' : 'mm')), btn('+', step, 'Deeper'));
  }
  /** Which of the three buttons the current carving is, if any. */
  quickKey() { const O = this.O; return O.op === 'relief' ? (O.hires ? 'hires' : 'q3d') : O.op === 'outline' ? 'outline' : null; }
  /** The bits that suit a button, the recommended one first. */
  quickBits(q) {
    const O = this.O, style = cam.reliefStyle(O), list = QUICK_BITS[q];
    let ids = Array.isArray(list) ? [...list] : [...list[style]];
    // a cartoon or logo in 3D: the fine black lines need a pointed bit
    if (q === 'q3d' && style === 'normal' && (this.src?.lineArt || O.colors === 'ink')) ids = ['v60', ...ids.filter(i => i !== 'v60')];
    return ids;
  }
  /** Use the recommended bit for the button, unless the bit already chosen suits it (or the material needs its own). */
  pickQuickBit(q) {
    const O = this.O, m = cam.MATERIALS[O.material] || {}, ids = this.quickBits(q);
    if (m.needs) return;
    if (O.bitManual && ids.includes(O.bit)) return;
    O.bit = ids[0]; this.applyBit(ids[0]);
  }
  setQuick(q) {
    const Q = QUICK[q], O = this.O;
    O.hires = !!Q.hires;
    if (Q.styles) O.reliefStyle = cam.reliefStyle(O);
    this.setOp(Q.op, q);
  }
  /** A 3D style. The depth stays yours: a style never changes it. */
  setStyle(style) {
    const O = this.O, q = this.quickKey();
    O.reliefStyle = style;
    if (q) this.pickQuickBit(q);
    this.changed();
  }
  /** Which of your depths a carving type uses: the carving depth, the cut-out depth, or none (photo and colour layers have their own). */
  depthKind(op = this.O.op) { return op === 'outside' || op === 'inside' ? 'cut' : op === 'photo' || op === 'layers' || !op ? null : 'carve'; }
  /**
   * How deep the job really goes. Always your depth, unless the bit or the material cannot go that deep: a V-bit cuts
   * no deeper than its V (above it, it only rubs) and tile or steel only take shallow engraving. Then it is shallower, never deeper.
   */
  depthLimit(O = this.O, want = Math.abs(+O.depth || 0)) {
    const m = cam.MATERIALS[O.material] || {}, t = O.tool || {};
    let depth = want, why = '', fix = '';
    if (m.maxDepth && depth > m.maxDepth + 1e-9) { depth = m.maxDepth; why = `${m.name.split(' (')[0]} is only engraved ${fmtNum(m.maxDepth, 2)} mm deep at the most`; }
    if (t.type === 'vbit' && O.op !== 'photo') {
      const cone = Math.floor(cam.vbitConeDepth(t) * 100) / 100;
      if (depth > cone + 1e-9) { depth = cone; why = `the ${fmtNum(+t.dia, 2)} mm ${t.angle}° V-bit's V is only ${fmtNum(cone, 2)} mm long (above it the bit does not cut, it rubs)`; fix = this.depthKind(O.op) === 'cut' ? 'To cut through, choose a flat end mill.' : 'For the full depth choose a wider V-bit, such as the 6 mm one.'; }
    }
    return { depth, want, why, fix, limited: depth < want - 1e-9 };
  }
  /** Under your depth: what the job will do with it. */
  depthNote(O = this.O) {
    const k = this.depthKind(O.op);
    if (!k) return '';
    const L = this.depthLimit(O);
    if (!(L.want > 0)) return 'Set how deep to carve.';
    const cut = k === 'cut';
    return L.limited ? `⚠ This ${cut ? 'cuts' : 'carves'} ${fmtNum(L.depth, 2)} mm deep, not your ${fmtNum(L.want, 2)} mm: ${L.why}. ${L.fix}`.trim()
      : cut ? `Beaver cuts exactly ${fmtNum(L.want, 2)} mm deep${L.want > +O.thickness ? ', just through the material' : ''}, never deeper. Only you change this number.`
      : `Beaver carves exactly ${fmtNum(L.want, 2)} mm deep at the deepest point, never deeper. Only you change this number.`;
  }
  /** The panel under the three buttons: the style and the end bit for the project. */
  renderQuick() {
    if (!this.quickBtns) return;
    const O = this.O, q = this.quickKey(), P = this.quickPanel;
    this.quickBtns.querySelectorAll('.rt-qbtn').forEach(b => b.classList.toggle('on', b.dataset.q === q));
    if (!q) { P.style.display = 'none'; P.replaceChildren(); this.moreOps.open = true; return; }
    P.style.display = '';
    const kids = [h('div', { class: 'rt-qhelp' }, QUICK[q].text)];
    if (QUICK[q].styles) {
      const style = cam.reliefStyle(O);
      kids.push(h('div', { class: 'rt-qlabel' }, 'Style'),
        h('div', { class: 'rt-seg' }, ...Object.entries(STYLE_INFO).map(([k, v]) => {
          const b = h('button', { type: 'button', class: 'rt-segbtn' + (k === style ? ' on' : ''), 'data-style': k, title: v.text }, v.title);
          b.onclick = () => this.setStyle(k);
          return b;
        })),
        h('div', { class: 'rt-qhelp' }, STYLE_INFO[style].text));
    }
    const ids = this.quickBits(q), name = id => cam.TOOL_PRESETS.find(t => t.id === id)?.name || 'Custom bit';
    const sel = h('select', { class: 'rt-qbit' }, ...ids.map((id, i) => h('option', { value: id }, (i === 0 ? '★ ' : '') + name(id))));
    if (!ids.includes(O.bit)) sel.append(h('option', { value: O.bit }, name(O.bit) + (O.bit === 'custom' ? '' : ' (your choice)')));
    sel.value = O.bit;
    sel.onchange = () => {
      O.bit = sel.value; O.bitManual = true; this.applyBit(sel.value);
      this.changed();
    };
    kids.push(h('div', { class: 'rt-qlabel' }, 'End bit for this project ', h('span', { style: 'text-transform:none;font-weight:400' }, '(★ recommended)')), sel, h('div', { class: 'rt-qhelp' }, bitWhy(q, cam.reliefStyle(O), O.tool)));
    kids.push(h('div', { class: 'rt-qlabel' }, 'Carving depth'), this.depthControl(), h('div', { class: 'rt-qhelp rt-depth-note' + (this.depthLimit().limited ? ' warn' : '') }, this.depthNote()));
    if (QUICK[q].styles) {
      // the finish: lines along X, or cross-hatched (along X, then along Y) for the smoothest floors and edges
      const cross = O.scan === 'xy';
      const fin = (k, label, title) => { const b = h('button', { type: 'button', class: 'rt-segbtn' + ((k === 'xy') === cross ? ' on' : ''), 'data-finish': k, title }, label); b.onclick = () => { O.scan = k; this.changed(); }; return b; };
      kids.push(h('div', { class: 'rt-qlabel' }, 'Finish'),
        h('div', { class: 'rt-seg' }, fin('x', 'Lines along X', 'One finishing pass in lines along X, like a laser engraver'), fin('xy', 'Cross-hatch', 'After the lines along X, the bit goes over the carving again along Y')),
        h('div', { class: 'rt-qhelp' }, cross ? 'Cross-hatch: after the lines along X the bit goes over the carving again along Y. It smooths the ridges between lines and the edges they leave, for the cleanest result; it takes about 1.8 times as long.' : 'One finishing pass in lines along X. Choose Cross-hatch for the smoothest floors and edges (about 1.8 times as long).'));
    }
    P.replaceChildren(...kids);
  }
  highlightOp() {
    this.renderQuick();
    this.opCards?.querySelectorAll('.rt-op').forEach(c => {
      c.classList.toggle('on', c.dataset.op === this.O.op);
      if (c.dataset.op === 'layers') c.style.display = this.src?.kind === 'vector' && !this.src.layers?.colors.length ? 'none' : '';
    });
    this.renderLayers();
    // cartoons and logos: the fine black lines need a pointed bit
    const lineArt = this.src?.kind === 'image' && this.O.colors === 'ink' && this.O.op !== 'layers';
    // a wide bit is what limits detail most: say so, and what gives more
    const dia = +this.O.tool?.dia || 0, wideBit = this.src && dia > 2 && ['relief', 'pocket', 'layers'].includes(this.O.op);
    if (this.opNote && !lineArt && wideBit) {
      this.opNote.style.display = '';
      this.opNote.textContent = `💡 A ${fmtNum(dia, 2)} mm bit cannot carve anything narrower than itself. For finer detail: ${this.O.op === 'relief' ? 'a 1/16" ball nose or the 60° V-bit, or ' : ''}V-carve or Photo engraving with a V-bit.`;
      return;
    }
    if (this.opNote) {
      this.opNote.style.display = lineArt ? '' : 'none';
      this.opNote.textContent = lineArt ? (['photo', 'outline'].includes(this.O.op)
        ? '💡 Good for a cartoon or logo. For the sharpest result, try V-carve.'
        : this.O.op === 'vcarve' ? '💡 The best choice for a cartoon or logo: every black line becomes a crisp V-groove.'
        : this.O.op === 'relief' && this.O.tool?.type === 'vbit' ? '💡 A V-bit gives 3D carving its sharpest detail. For crisp lines on a flat surface, V-carve is quicker.'
        : '💡 For a cartoon or logo, V-carve gives the sharpest result. Carve out and 3D carving need a bit narrower than the lines, so thin lines are lost.') : '';
    }
  }
  /** Split the picture into colour layers and give them starting depths. */
  makeLayers() {
    const src = this.src;
    if (src?.kind === 'vector' && src.layers) {
      const d = cam.vectorLayerDefaults(src.layers, Math.min(3, Math.max(0.5, Math.round((+this.O.thickness || 12) * 0.5 * 10) / 10)));
      this.O.layerDepths = d.depths; this.O.layerModes = d.modes; this.layersShown = null;
      return;
    }
    if (src?.kind !== 'image' || !src.lrgba) return;
    src.layers = colorLayers(src.lrgba, src.lw, src.lh, +this.O.layerCount || 0);
    const max = Math.min(3, Math.max(0.5, Math.round((+this.O.thickness || 12) * 0.5 * 10) / 10));
    this.O.layerDepths = defaultLayerDepths(src.layers, max);
    this.layersShown = null;
  }
  /** The list of colours with a depth for each (Colour layers only). */
  renderLayers() {
    const P = this.layerPanel, L = this.src?.layers, O = this.O;
    if (!P) return;
    const on = O.op === 'layers' && !!L;
    P.style.display = on ? '' : 'none';
    if (!on) return;
    if (this.layersShown === L) { this.layerForm?.refresh(); return; }
    this.layersShown = L;
    const drawing = !!L.vector;
    if (O.layerDepths.length !== L.colors.length) { if (drawing) this.makeLayers(); else this.O.layerDepths = defaultLayerDepths(L, 3); }
    if (drawing && (O.layerModes || []).length !== L.colors.length) O.layerModes = cam.vectorLayerDefaults(L, 3).modes;
    const count = h('select', {}, h('option', { value: '0' }, `Found by itself (${L.colors.filter(c => !c.bg).length})`), ...[2, 3, 4, 5, 6, 7, 8, 10, 12].map(n => h('option', { value: String(n) }, String(n))));
    count.value = String(+O.layerCount || 0);
    count.onchange = () => { O.layerCount = +count.value; this.makeLayers(); this.renderLayers(); this.changed(); };
    const share = c => drawing ? `${c.count} shape${c.count === 1 ? '' : 's'}` : `${c.share < 0.001 ? '<0.1' : fmtNum(c.share * 100, 1)} % of the picture`;
    this.layerForm = form(L.colors.map((c, i) => ({ key: `layerDepths.${i}`, label: c.name, type: 'len', min: 0, help: `${c.name}: ${share(c)}. 0 = not cut.` })), O, { prefs: this.app.prefs, onChange: () => this.changed() });
    [...this.layerForm.children].forEach((row, i) => {
      const c = L.colors[i]; if (!c) return;
      const sw = h('i', { class: 'rt-swatch' + (c.bg ? ' bg' : '') }); if (!c.bg) sw.style.background = `rgb(${c.rgb.join(',')})`;
      row.firstChild?.prepend(sw);
      row.firstChild?.append(h('small', { class: 'muted' }, ` ${drawing ? share(c) : share(c).replace(' of the picture', '')}`));
      if (drawing) {
        // the kind of cut for this colour, like a laser program's layer mode
        const sel = h('select', { class: 'rt-layer-cut', title: 'How this colour is cut' }, ...Object.entries({ both: 'Fill + edge', fill: 'Fill', line: 'Line' }).filter(([k]) => c.closed || k === 'line').map(([k, v]) => h('option', { value: k }, v)));
        sel.value = O.layerModes[i] || 'line';
        sel.onchange = () => { O.layerModes[i] = sel.value; this.changed(); };
        row.append(sel);
      }
    });
    P.replaceChildren(
      drawing ? h('div', { class: 'rt-layer-head muted' }, `Each colour of the drawing is a layer${L.colors.length > 1 ? `: ${L.colors.length} colours` : ''}.`) : h('label', { class: 'field' }, h('span', {}, 'Colours'), count),
      h('div', { class: 'rt-layer-head muted' }, drawing ? 'Depth and cut of each colour (0 = not cut)' : 'Depth of each colour (0 = not cut)'),
      this.layerForm,
      h('div', { class: 'rt-passes' }, drawing
        ? '💡 Fill carves the whole area of the colour\'s shapes, in lines like a laser engraver. Fill + edge adds one pass around the edge for crisp walls. Line follows the colour\'s lines at its depth. Fills are carved first, then the lines, one colour after another.'
        : '💡 Lighter colours start shallow and darker ones go deeper. Set two colours to the same depth to carve them as one. A flat bit cannot reach into parts narrower than itself.'));
  }
  effectiveCam() {
    const O = structuredClone(this.O);
    if (O.autoFeeds) { const s = cam.materialSettings(O.material, O.tool, this.device); Object.assign(O, { feed: s.feed, plunge: s.plunge, passDepth: s.passDepth, rpm: s.rpm }); }
    if (O.op === 'photo') { O.depth = cam.photoMaxDepth(O); O.safePassDepth = O.passDepth; O.passDepth = O.depth; O.passCount = 1; return O; }
    if (O.op !== 'layers') O.depth = this.depthLimit(O).depth;          // never deeper than yours, nor than the bit or material allow
    if (O.op === 'vcarve') {
      // no deeper than the V-bit's point; each line is cut in passes no deeper than the safe depth
      O.depth = Math.min(Math.abs(+O.depth || 0), cam.vbitConeDepth(O.tool)); O.safePassDepth = O.passDepth;
      O.passCount = Math.max(1, Math.ceil(O.depth / (+O.passDepth || 1) - 1e-9));
      return O;
    }
    if (O.op === 'layers') {
      // every colour to its own depth, each band in equal passes no deeper than the safe depth
      const colors = this.src?.layers?.colors || [], d = colors.map((c, i) => this.depthLimit(O, Math.abs(+O.layerDepths[i] || 0)).depth);
      const steps = [...new Set(d.filter(v => v > 0))].sort((a, b) => a - b);
      O.depth = steps.length ? steps[steps.length - 1] : 0; O.safePassDepth = O.passDepth;
      O.passCount = steps.reduce((n, v, k) => n + Math.max(1, Math.ceil((v - (steps[k - 1] || 0)) / (+O.passDepth || 1) - 1e-9)), 0);
      O.layerList = colors.map((c, i) => ({ name: c.name, depth: d[i], mode: this.src?.layers?.vector ? (O.layerModes || [])[i] : undefined }));
      return O;
    }
    // split the depth into equal passes (no deeper than the safe depth per pass, or the chosen count)
    const depth = O.op === 'relief' ? Math.max(0, Math.abs(+O.depth || 0) - (+O.leave || 0)) : Math.abs(+O.depth || 0);
    if (depth > 0) { const p = cam.passPlan({ ...O, depth }); O.safePassDepth = O.passDepth; O.passDepth = p.each; O.passCount = p.passes; }
    return O;
  }
  /** What the two layers do: the artwork, then the cut-out with its bit, depth and passes. */
  updateCutNote(E) {
    const el = this.cutNote; if (!el) return;
    if (!E.cut?.on) { el.style.display = 'none'; return; }
    const C = cam.cutLayerCam(E, this.device), op = OP_INFO[E.op]?.title || cam.OPERATIONS[E.op] || E.op;
    const bitName = id => cam.TOOL_PRESETS.find(t => t.id === id)?.name || cam.toolLabel(E.tool);
    const size = E.cut.shape === 'outline' ? `along the shape of the artwork, ${fmtNum(+E.cut.margin || 0, 1)} mm out` : (() => { const b = cam.perimeterPolys(E).flatMap(p => p.pts).reduce((a, p) => [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[2], p[0]), Math.max(a[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]); return E.cut.shape === 'file' ? (E.cut.file ? `your shape (${E.cut.file.name}), ${fmtNum(b[2] - b[0], 1)} × ${fmtNum(b[3] - b[1], 1)} mm` : 'a rectangle until you choose your shape file') : `a ${fmtNum(b[2] - b[0], 1)} × ${fmtNum(b[3] - b[1], 1)} mm ${(cam.CUT_SHAPES[E.cut.shape] || 'rectangle').toLowerCase()}`; })();
    el.style.display = '';
    el.textContent = `Layer 1: ${op} with the ${bitName(E.bit)}. Layer 2: cut out ${size}, ${fmtNum(C.depth, 2)} mm deep in ${C.passCount} passes${C.tabs ? ` with ${Math.round(C.tabCount)} tabs` : ''}, ${C.sameBit ? 'with the same bit, straight after the artwork.' : `with the ${bitName(C.bit)}. Beaver stops after layer 1 so you can change the bit and set Z zero again.`}`
      + (C.tool.type === 'vbit' ? ' ⚠ A V-bit cannot cut straight through: choose a flat end mill for the cut-out.' : '');
  }
  /** Show the suggested starting speeds for this material and bit, and check the ones in use. */
  updateFeedNote() {
    const O = this.O, E = this.effectiveCam(), S = cam.materialSettings(O.material, O.tool, this.device), m = cam.MATERIALS[O.material] || cam.MATERIALS.wood;
    if (O.autoFeeds) Object.assign(O, { feed: E.feed, plunge: E.plunge, passDepth: E.safePassDepth ?? E.passDepth, rpm: E.rpm });
    const n = E.passCount || 1, each = fmtNum(E.passDepth, 2);
    // the depth each pass reaches, so the stepping down is clear before carving
    const lv = Array.from({ length: n }, (_, i) => fmtNum(Math.min(E.passDepth * (i + 1), Math.abs(+E.depth || 0) || Infinity), 2));
    const steps = (n > 6 ? [...lv.slice(0, 2), '…', ...lv.slice(-2)] : lv).join(' → ') + ' mm';
    this.passNote.className = 'rt-passes' + (E.passDepth > S.passDepth * 1.25 ? ' warn' : '');
    const lines = cam.cutInLines(O) && O.op !== 'photo' || (O.op === 'photo' && cam.inLines(O));
    const top = cam.inLines(O) && O.scanStart === 'top', alongY = O.scan === 'y' && O.op !== 'photo';
    const how = lines ? `Scanned in lines like a laser engraver: lines along ${alongY ? 'Y' : 'X'}${O.scan === 'xy' && O.op !== 'photo' ? ', then along Y' : ''}, starting at the ${alongY ? (top ? 'left, from the back' : 'left') : top ? 'top' : 'bottom'}, ${O.lineDir === 'zigzag' || !cam.inLines(O) ? 'back and forth' : 'every line left to right'}, the bit going up and down with the highs and lows. `
      : ['outline', 'outside', 'inside'].includes(O.op) ? (O.cutOrder === 'ltr' ? 'The shapes are cut in order from left to right. ' : O.op === 'outline' ? 'The shapes are cut in the order with the least travel. ' : 'Inner shapes are cut first, then the nearest next shape. ') : '';
    this.passNote.textContent = how + (O.op === 'vcarve' && cam.inLines(O)
      ? (O.tool.type !== 'vbit' ? 'V-carve needs a V-bit: choose one under Bit.'
        : `Every line becomes a V-groove exactly as wide as it is in the picture, up to ${fmtNum(E.depth, 2)} mm deep where a shape is ${fmtNum(2 * (E.depth * Math.tan((+O.tool.angle || 60) * Math.PI / 360) + (+O.tool.tip || 0) / 2), 2)} mm wide or wider; wider shapes get a flat floor. ${n > 1 ? `${n} passes (${steps}), then a last pass that follows the grooves exactly.` : 'One pass.'}`)
      : O.op === 'vcarve'
      ? (O.tool.type !== 'vbit' ? 'V-carve needs a V-bit: choose one under Bit.'
        : `The bit follows the middle of each line, up to ${fmtNum(E.depth, 2)} mm deep where a shape is ${fmtNum(2 * (E.depth * Math.tan((+O.tool.angle || 60) * Math.PI / 360) + (+O.tool.tip || 0) / 2), 2)} mm wide or wider; narrower lines become V-grooves exactly as wide as the line. Wider shapes get a flat floor. Deep parts are cut in ${E.passCount} passes of up to ${fmtNum(S.passDepth, 2)} mm.`)
      : O.op === 'layers'
      ? ((E.layerList || []).some(l => l.depth > 0)
        ? `${E.layerList.filter(l => l.depth > 0).length} colour layers, shallowest first: ${E.layerList.filter(l => l.depth > 0).sort((a, b) => a.depth - b.depth).map(l => `${l.name} ${fmtNum(l.depth, 2)} mm${l.mode ? ` (${cam.LAYER_CUTS[l.mode].toLowerCase()})` : ''}`).join(' → ')}. ${E.passCount} passes in all, none deeper than ${fmtNum(S.passDepth, 2)} mm. Colours set to 0 are not cut.`
        : 'Give each colour you want carved a depth below.')
      : O.op === 'photo'
      ? `One pass. Lines ${fmtNum(cam.photoSpacing(O), 2)} mm apart; each groove is ${O.finish === 'painted' ? 'widest where the picture is lightest' : 'widest where the picture is darkest'}, up to ${fmtNum(E.depth, 2)} mm deep.`
      : O.op === 'relief'
      ? (O.hires ? `High resolution: finishing lines ${fmtNum(cam.DOT, 3)} mm apart (300 dpi). ` : '') + ({ carved: this.carvedNote(), emboss: 'Emboss: the picture stands up, the background is carved down. ', raised: 'Raised: the picture stands up with a flat top, the background is cleared flat. ', shaded: 'Shaded: each colour\'s shading becomes 3D, darker standing up and lighter carved down; the background is carved down. ' }[cam.reliefStyle(O)] || '') + `${n > 1 ? `${n} roughing passes, each ${each} mm deeper than the last (${steps})` : 'No roughing needed'}, then one finishing pass that follows the picture. Nothing goes deeper than the Depth. Safe depth per pass: ${fmtNum(S.passDepth, 2)} mm.`
      : (n > 1 ? `${n} passes, each ${each} mm deeper than the last (${steps}). Only the last pass reaches the full ${fmtNum(Math.abs(+O.depth || 0), 2)} mm.` : `One pass, ${fmtNum(Math.abs(+O.depth || 0), 2)} mm deep.`) + ` Safe depth per pass: ${fmtNum(S.passDepth, 2)} mm.` + (E.passDepth > S.passDepth * 1.25 ? ' Use more passes to protect the bit.' : ''));
    if (this.rpmIn) this.rpmIn.value = E.rpm;
    this.updateCutNote(E);
    this.matTip.textContent = '💡 ' + m.note;
    const v = (label, val, unit) => h('div', { class: 'rt-sv' }, h('small', {}, label), h('b', {}, val), unit ? h('em', {}, unit) : null);
    const checks = cam.checkCutting(E, this.device);
    this.checks = checks;
    this.speedCard.replaceChildren(
      h('div', { class: 'rt-sp-head' }, O.autoFeeds ? 'Suggested start settings' : 'Your settings', h('span', { class: 'muted' }, ` · ${m.name.split(' (')[0]}, ${cam.toolLabel(O.tool)}`)),
      h('div', { class: 'rt-sv-row' }, v('Feed', fmtNum(E.feed, 0), 'mm/min'), v('Plunge', fmtNum(E.plunge, 0), 'mm/min'), v('Per pass', fmtNum(E.passDepth, 2), 'mm'), v('Spindle', fmtNum(E.rpm, 0), 'rpm')),
      ...checks.map(c => h('div', { class: 'rt-check ' + c.level }, ({ ok: '✓ ', info: 'ℹ ', warn: '⚠ ' }[c.level] || '⛔ ') + c.msg)),
      ...(O.autoFeeds ? [] : [h('div', { class: 'muted small' }, `Suggested: ${S.feed} mm/min, plunge ${S.plunge}, ${S.passDepth} mm per pass, ${S.rpm} rpm.`)]),
    );
  }
  onSize(k, v) {
    const O = this.O, a = this.src ? this.src.aspect : O.width / O.height;
    if (k === 'depth') { O.depth = Math.abs(+O.depth || 0); const kind = this.depthKind(); if (kind) (O.myDepth || (O.myDepth = {}))[kind] = O.depth; }
    if (O.lockAspect && a) { if (k === 'width') O.height = +(v / a).toFixed(3); else if (k === 'height') O.width = +(v * a).toFixed(3); }
    if (k === 'width' || k === 'height') this.clampPlacement();
    this.changed();
  }
  /** Keep the material inside the machine: 400 x 400 mm work area, and no thicker than the Z travel allows. */
  limitStock(k) {
    const O = this.O, d = this.device, W = +d.width || 400, H = +d.height || 400, Zt = +d.zTravel || 60;
    if (k === 'stockW' && O.stockW > W) { O.stockW = W; toast(`The work area is ${W} × ${H} mm, so the width is limited to ${W} mm.`, 'warn', 5000); }
    if (k === 'stockH' && O.stockH > H) { O.stockH = H; toast(`The work area is ${W} × ${H} mm, so the length is limited to ${H} mm.`, 'warn', 5000); }
    if (k === 'thickness' && O.thickness > Zt - 10) toast(`Check the clearance: ${fmtNum(O.thickness, 1)} mm is thick for ${Zt} mm of Z travel.`, 'warn', 5000);
    // cut-outs go just through the material, unless you set their depth yourself
    if (k === 'thickness' && this.depthKind() === 'cut') {
      if (!(O.myDepth?.cut > 0)) O.depth = Math.round((+O.thickness + 0.3) * 10) / 10;
      else if (O.myDepth.cut < +O.thickness) toast(`Your cut-out depth is ${fmtNum(O.myDepth.cut, 2)} mm, less than the ${fmtNum(+O.thickness, 2)} mm material: it will not cut all the way through. Change the depth under Size and depth if it should.`, 'warn', 8000);
    }
    if (k === 'stockW' || k === 'stockH') { this.clampPlacement(); this.firstView = true; }
  }
  /** Small map of the work area with the material at the front-left corner and the design on it. */
  drawBed() {
    const O = this.O, d = this.device, W = +d.width || 400, H = +d.height || 400;
    const S = 260 / Math.max(W, H), pw = W * S, ph = H * S, pad = 16;
    const y = v => pad + ph - v * S;
    const NS = 'http://www.w3.org/2000/svg';
    const el = (tag, a, text) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); if (text) e.textContent = text; return e; };
    const svg = el('svg', { viewBox: `0 0 ${pw + pad * 2} ${ph + pad * 2 + 4}`, width: '100%' });
    svg.append(el('rect', { x: pad, y: pad, width: pw, height: ph, class: 'bed' }));
    for (let g = 50; g < Math.max(W, H); g += 50) {
      if (g < W) svg.append(el('line', { x1: pad + g * S, y1: pad, x2: pad + g * S, y2: pad + ph, class: 'grid' }));
      if (g < H) svg.append(el('line', { x1: pad, y1: y(g), x2: pad + pw, y2: y(g), class: 'grid' }));
    }
    const sw = Math.min(O.stockW, W), sh = Math.min(O.stockH, H);
    svg.append(el('rect', { x: pad, y: y(sh), width: sw * S, height: sh * S, class: 'stock' }));
    if (this.src) svg.append(el('rect', { x: pad + O.placeX * S, y: y(O.placeY + O.height), width: O.width * S, height: O.height * S, class: 'design' + (O.placeX + O.width > O.stockW + 0.01 || O.placeY + O.height > O.stockH + 0.01 ? ' over' : '') }));
    if (this.src && O.cut?.on) {
      const d = cam.perimeterPolys(O).map(p => 'M' + p.pts.map(([x, yy]) => `${(pad + (O.placeX + x) * S).toFixed(1)},${y(O.placeY + yy).toFixed(1)}`).join('L') + 'Z').join('');
      svg.append(el('path', { d, class: 'cutline' }));
    }
    svg.append(el('circle', { cx: pad, cy: pad + ph, r: 3.5, class: 'zero' }));
    svg.append(el('text', { x: pad + pw / 2, y: pad - 4, class: 'lbl' }, `Work area ${W} × ${H} mm`));
    svg.append(el('text', { x: pad + 2, y: pad + ph + 13, class: 'lbl0' }, 'X0 Y0'));
    svg.append(el('text', { x: pad + Math.max(28, sw * S / 2), y: y(sh) - 4, class: 'lbl' }, `${fmtNum(O.stockW, 1)} × ${fmtNum(O.stockH, 1)} × ${fmtNum(O.thickness, 1)} mm`));
    this.bedMap.replaceChildren(svg);
  }
  /** Turn the picture or drawing 90° (dir 1 = right, -1 = left); the design keeps its centre on the material. */
  rotatePicture(dir) {
    if (!this.src) { toast('Open a picture first.', 'info'); return; }
    const O = this.O, cx = O.placeX + O.width / 2, cy = O.placeY + O.height / 2;
    this.src = rotateSource(this.src, dir);
    [O.width, O.height] = [O.height, O.width];
    O.placeX = +(cx - O.width / 2).toFixed(2); O.placeY = +(cy - O.height / 2).toFixed(2);
    this.thumb.replaceChildren(this.src.thumb);
    this.showSrcInfo();
    if (O.placeX < 0 || O.placeY < 0 || O.placeX + O.width > O.stockW + 0.01 || O.placeY + O.height > O.stockH + 0.01) {
      if (O.width > O.stockW || O.height > O.stockH) this.fitToMaterial(true); else { this.clampPlacement(); this.changed(); }
    } else this.changed();
  }
  /** Largest size that fits the material with a margin, keeping proportions; centred. */
  fitToMaterial(quiet = false) {
    if (!this.src) { toast('Open a picture first.', 'info'); return; }
    const O = this.O, a = this.src.aspect, margin = Math.min(5, O.stockW * 0.05, O.stockH * 0.05);
    const fit = asp => { const w = Math.min(O.stockW - 2 * margin, (O.stockH - 2 * margin) * asp); return { w, h: w / asp }; };
    const f = fit(a), turned = fit(1 / a);
    O.width = +f.w.toFixed(1); O.height = +f.h.toFixed(1); O.lockAspect = true;
    O.placeX = +((O.stockW - O.width) / 2).toFixed(2); O.placeY = +((O.stockH - O.height) / 2).toFixed(2);
    if (!quiet && turned.w * turned.h > f.w * f.h * 1.15) toast(`Tip: rotate the picture 90° and fit again to make it ${Math.round((turned.w * turned.h / (f.w * f.h) - 1) * 100)}% bigger on this material.`, 'info', 7000);
    this.changed();
  }
  showSrcInfo() {
    const src = this.src; if (!src) { this.srcInfo.textContent = ''; return; }
    const turn = src.turns ? ` · turned ${src.turns * 90}°` : '';
    const nc = src.layers?.vector ? src.layers.colors.length : 0;
    let info = `${src.name} — ${src.kind === 'image' ? (src.svgFile ? `drawing read as a picture, ${src.pw} × ${src.ph} px` : `${src.pw} × ${src.ph} px picture`) : `${src.polys.length} shape(s)${nc > 1 ? ` in ${nc} colours` : ''}`}${turn}`;
    // how much detail the picture itself has at this size (Beaver always works to at least 300 dpi)
    const dpi = src.kind === 'image' ? Math.round(src.pw / (+this.O.width / 25.4)) : 0;
    if (dpi) {
      info += ` · ${dpi} dpi at this size`;
      if (dpi < cam.DETAIL_DPI) info += `. Beaver carves at 300 dpi or finer, but this picture has fewer pixels than that, so its edges are smoothed. For full detail at this size, use a picture of at least ${Math.ceil(this.O.width / 25.4 * cam.DETAIL_DPI)} × ${Math.ceil(this.O.height / 25.4 * cam.DETAIL_DPI)} px.`;
    }
    this.srcInfo.textContent = info;
    this.srcInfo.classList.toggle('warn', dpi > 0 && dpi < cam.DETAIL_DPI);
  }
  centre() { const O = this.O; O.placeX = +((O.stockW - O.width) / 2).toFixed(2); O.placeY = +((O.stockH - O.height) / 2).toFixed(2); this.changed(); }
  clampPlacement() {
    const O = this.O;
    if (O.width > O.stockW || O.height > O.stockH) toast('The design is bigger than the material.', 'warn');
    O.placeX = Math.max(0, Math.min(O.placeX, Math.max(0, O.stockW - O.width)));
    O.placeY = Math.max(0, Math.min(O.placeY, Math.max(0, O.stockH - O.height)));
  }

  // ============================================================ pictures
  async openPicture() {
    const [f] = await openFiles({ title: 'Open a picture or drawing', filters: OPEN_FILTERS });
    if (f) await this.loadFile(f);
  }
  async loadFile(f, opts = {}) {
    try {
      if (['nc', 'gcode', 'gc', 'ngc', 'tap', 'txt'].includes(f.ext)) return this.showNc(f.name, f.text());
      let src;
      if (PICTURE_EXT.includes(f.ext)) src = await pictureSource(f.name, f.dataURL(mimeOf(f.name)));
      else if (f.ext === 'svg') {
        // a drawing made like a picture (shaded, many colours) is read as a picture; a plain drawing by its shapes
        const text = f.text(), r = importSVG(text, { doc: fakeDoc() });
        const as = opts.svgAs || (svgLooksLikePicture(text) ? 'picture' : 'shapes');
        src = as === 'picture' ? await svgPictureSource(f.name, text, r.size) : Object.assign(vectorSource(f.name, r), { svgFile: true, svgAs: 'shapes' });
        this.O.svgAs = as;
        if (as === 'picture' && !opts.svgAs) toast('This drawing is made of many shaded pieces, so Beaver reads it as a picture, with every line and shade, for detailed 3D carving. To use its outlines instead, change "Read the drawing as" under Picture.', 'info', 12000);
      }
      else if (f.ext === 'dxf') src = vectorSource(f.name, importDXF(f.text()));
      else throw new Error('This file type is not supported. Use a picture (JPG, PNG, BMP, GIF, WebP) or a drawing (SVG, DXF).');
      if (src.kind === 'vector' && !src.polys.length) {
        if (/text element/.test((src.warnings || []).join(' '))) throw new Error('The words in this drawing are still text, not shapes, so there is nothing to carve. In your drawing program turn the text into outlines before saving (in Illustrator: Type > Create Outlines), or type the words in Beaver with the Text button under Picture.');
        throw new Error('No shapes were found in this drawing.');
      }
      this.lastFile = f;
      this.useSource(src, opts);
    } catch (e) {
      console.error(e);
      alertDialog('Could not open the file', `${f.name}: ${e.message || e}`);
    }
  }
  /** Start carving a picture, drawing or text (src): its colours, the bit for it, its size, then the toolpaths. */
  useSource(src, opts = {}) {
    {
      this.src = src;
      if (src.kind === 'image') {
        this.O.colors = src.lineArt ? 'ink' : 'brightness';
        this.makeLayers();
        // colour gradients: carve them in 3D by their shading
        if (src.gradient) {
          this.O.reliefStyle = 'shaded';
          if (this.O.op !== 'relief') this.setQuick('q3d'); else this.pickQuickBit(this.quickKey() || 'q3d');
          toast('This picture has colour gradients, so Beaver carves it in 3D by its shading (3D cut, Shaded): darker shading stands up and lighter shading is carved down. Choose another button or style to carve it differently.', 'info', 12000);
        }
        else {
          if (this.O.reliefStyle === 'shaded') this.O.reliefStyle = 'normal';   // chosen for an earlier picture with gradients
          const q = this.quickKey(); if (q) this.pickQuickBit(q);             // the bit for this picture (a V-bit for a cartoon)
        }
        if (!src.gradient && src.lineArt && this.O.op !== 'layers') toast('This picture looks like a cartoon or logo, so Beaver carves its black lines and treats the colours as light. To carve the colours as shades instead, change "Read as" under Picture.', 'info', 10000);
      }
      const O = this.O;
      if (src.kind === 'vector') {
        this.makeLayers();
        const n = src.layers.colors.length;
        if (n > 1 && O.op !== 'layers') toast(`This drawing has ${n} colours. Like a laser program, Beaver can carve each colour as its own layer, with its own depth, filled or following its lines: choose Colour layers under More carving types.`, 'info', 12000);
      }
      // size: fit into 80 % of the material, keep proportions, centre it (reading a drawing another way keeps its size)
      if (!(opts.keepSize && Math.abs(O.width / O.height - src.aspect) < 0.01 * src.aspect)) {
        let w = src.natW || O.stockW * 0.8, hh = w / src.aspect;
        const k = Math.min(1, O.stockW * 0.8 / w, O.stockH * 0.8 / hh);
        w *= k; hh *= k;
        O.width = +w.toFixed(1); O.height = +hh.toFixed(1); O.lockAspect = true;
        O.placeX = +((O.stockW - O.width) / 2).toFixed(1); O.placeY = +((O.stockH - O.height) / 2).toFixed(1);
      }
      this.thumb.replaceChildren(src.thumb);
      this.showSrcInfo();
      if (src.warnings?.length) toast(src.warnings.join(' '), 'warn', 6000);
      this.job = null; this.firstView = true;
      this.changed();
    }
  }
  /**
   * Text: type words in a font installed on this computer (or a font file). The letters become shapes, overlapping
   * letters joined, and are carved Hand carved with the 60° V-bit, like carved lettering; single-line fonts are
   * engraved along their lines (Outline trace).
   */
  textDialog() {
    const fonts = () => { const f = fontFamilies(); return [...f.ttf.map(n => [n, n]), ...f.hershey.map(n => [n, n + '  (single line: engraves one line per stroke)'])]; };
    const pickDefault = () => {
      const { ttf } = fontFamilies();
      return ttf.find(n => /^(Times New Roman|Georgia|Book Antiqua|Palatino Linotype|Garamond|Cambria)$/i.test(n)) || ttf.find(n => /serif/i.test(n) && !/sans/i.test(n)) || ttf[0] || 'Hershey Serif';
    };
    const was = this.src?.textOpts;
    const T = { text: '', font: '', size: 30, bold: false, italic: false, align: 'center', spacing: 0, lineHeight: 1.3, ...loadJSON('routerText', {}), ...(was || {}) };
    if (!was) T.text = T.text || '';
    // your carving depth: the same number as under Size and depth (a change in either place is the same change)
    T.depth = this.O.myDepth?.carve > 0 ? this.O.myDepth.carve : this.depthKind() === 'carve' && Math.abs(+this.O.depth) > 0 ? Math.abs(+this.O.depth) : 1.5;
    if (!fontFamilies().ttf.includes(T.font) && !fontFamilies().hershey.includes(T.font)) T.font = pickDefault();
    const ta = h('textarea', { rows: 3, class: 'text-input', autofocus: true, placeholder: 'Type the words to carve' }, T.text);
    // which typed letters the font does not have (decorative fonts often lack some)
    const miss = h('div', { class: 'note text-miss', style: 'margin:4px 0 6px;min-height:1.2em' });
    const checkLetters = () => {
      if (!miss.isConnected && miss.dataset.shown) return;
      miss.dataset.shown = '1';
      const P = { text: ta.value, font: T.font, size: 10, bold: !!T.bold, italic: !!T.italic };
      if (isSingleLine(T.font) || !ta.value.trim()) { miss.textContent = ''; return; }
      const r = textPath(P);
      if (r.failed) { miss.innerHTML = ''; miss.append(h('b', {}, 'Beaver cannot read this font: '), r.failed + ' Choose another font.'); return; }
      if (!r.ready) { miss.textContent = 'Reading the font…'; return; }
      const parts = [];
      const show = a => a.map(c => (c === ' ' ? 'space' : '“' + c + '”')).join(' ');
      if (r.missing?.length) parts.push(`${T.font} has no ${show(r.missing)}: ${r.missing.length > 1 ? 'they are' : 'it is'} left out.`);
      if (r.swapped?.length) parts.push(`${T.font} has no ${r.swapped.some(c => c === c.toLowerCase()) ? 'small' : 'capital'} letters for ${show(r.swapped)}: the ${r.swapped.some(c => c === c.toLowerCase()) ? 'capitals' : 'small letters'} are used.`);
      miss.textContent = parts.join(' ');
      miss.style.color = r.missing?.length ? '#b45309' : '';
    };
    ta.addEventListener('input', checkLetters);
    const offFonts = onFontsChanged(() => checkLetters());
    const schema = [
      { key: 'font', label: 'Font', type: 'select', options: fonts },
      { key: 'size', label: 'Height of the capital letters', type: 'len', min: 1 },
      { key: 'bold', label: 'Bold', type: 'check', show: o => !isSingleLine(o.font) },
      { key: 'italic', label: 'Italic', type: 'check' },
      { key: 'align', label: 'Lines of text', type: 'select', options: { left: 'Left', center: 'Centred', right: 'Right' } },
      { key: 'spacing', label: 'Extra space between letters', type: 'len' },
      { key: 'lineHeight', label: 'Line spacing (× letter height)', type: 'number', min: 0.5, step: 0.1 },
      { key: 'depth', label: 'Carving depth (deepest point)', type: 'len', min: 0.1, help: 'How deep the deepest part of the letters is cut. Beaver never cuts deeper than this, and never changes it; only you do.' },
      { type: 'note', label: o => this.textDepthNote(o), warn: o => /^⚠/.test(this.textDepthNote(o)) },
      { type: 'note', label: o => isSingleLine(o.font) ? 'A single-line font is engraved along one line per stroke (Outline trace). For carved letters choose an outline font.' : 'The letters are carved Hand carved: each stroke cut in with sloping walls meeting in a sharp crease, like carved lettering. Script fonts with joined letters work too.' },
    ];
    let f = form(schema, T, { prefs: this.app.prefs, onChange: () => { f.refresh(); checkLetters(); } });
    const rebuild = () => { const nf = form(schema, T, { prefs: this.app.prefs, onChange: () => { nf.refresh(); checkLetters(); } }); f.replaceWith(nf); f = nf; checkLetters(); };
    const loadFont = h('button', { class: 'btn', type: 'button', title: 'TrueType, OpenType, font collections (.ttc) and PostScript Type 1 (.pfb) fonts' }, 'Load font file…');
    loadFont.onclick = async () => {
      const files = await openFiles({ title: 'Load fonts', multiple: true, filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'ttc', 'otc', 'pfb', 'pfa', 'woff'] }] });
      if (!files.length) return;
      const bad = [];
      let first = '';
      for (const file of files) {
        try { const fam = registerFontBuffer(file.bytes().slice().buffer); first = first || fam; }
        catch (e) { bad.push(`${file.name}: ${e.message}`); }
      }
      if (first) { T.font = first; toast(files.length > 1 ? `Loaded ${files.length - bad.length} fonts` : `Loaded the font ${first}`, 'ok'); rebuild(); }
      if (bad.length) alertDialog('Some fonts could not be read', bad.join('\n'));
    };
    const addFolder = canAddFontFolder ? h('button', { class: 'btn', type: 'button', title: isElectron ? 'Use the fonts in a folder of your own (a font library). Beaver remembers the folder.' : 'Use the fonts in a folder of your own (a font library) for this visit' }, 'Add a font folder…') : null;
    if (addFolder) addFolder.onclick = async () => {
      try {
        const r = await addFontFolder();
        if (!r) return;
        if (!r.files) { toast(`No font files Beaver can read in ${r.folder}`, 'warn', 6000); return; }
        toast(`${r.files} font files in ${r.folder}${r.families.length ? `: ${r.families.length} new fonts added to the list` : ''}`, 'ok', 6000);
        if (r.families.length) T.font = r.families[0];
        rebuild();
      } catch (e) { if (e?.name !== 'AbortError') toast('Could not read the folder: ' + e.message, 'warn', 6000); }
    };
    const localFonts = canAskLocalFonts && !fontFamilies().ttf.length ? h('button', { class: 'btn', type: 'button' }, "Use this computer's fonts…") : null;
    if (localFonts) localFonts.onclick = async () => {
      try {
        const n = await allowLocalFonts();
        if (!n) { toast('The browser did not share any fonts. Allow fonts for this site in the address bar, or load a font file.', 'warn', 7000); return; }
        toast(`${n} fonts are ready`, 'ok'); localFonts.remove(); T.font = pickDefault(); rebuild();
      } catch (e) { toast('The fonts were not shared: ' + e.message, 'warn', 6000); }
    };
    modal({
      title: was ? 'Edit the text' : 'Carve text', width: 480,
      body: h('div', {}, ta, miss, f, h('div', { class: 'row gap wrap' }, loadFont, addFolder, localFonts)),
      onClose: () => offFonts(),
      buttons: [{ label: 'Cancel' }, {
        label: 'OK', primary: true, onClick: () => {
          T.text = ta.value;
          if (!T.text.trim()) { toast('Type the words to carve first.', 'warn'); return false; }
          saveJSON('routerText', { ...T, text: '' });
          this.loadText({ ...T });
        },
      }],
    });
    checkLetters();
  }
  async loadText(T) {
    try {
      const s = makeShape('text', { text: T.text, font: T.font, size: +T.size || 30, bold: !!T.bold, italic: !!T.italic, align: T.align, spacing: +T.spacing || 0, lineHeight: +T.lineHeight || 1.3, weld: !isSingleLine(T.font), layer: 0 });
      worldPolys(s, null, 0.02);                       // starts loading the font
      await whenFontsIdle();
      const check = isSingleLine(T.font) ? {} : textPath({ text: T.text, font: T.font, size: 10, bold: !!T.bold, italic: !!T.italic });
      if (check.failed) throw new Error(`Beaver cannot read the font ${T.font}: ${check.failed} Choose another font.`);
      const name = T.text.trim().split(/\s+/).slice(0, 4).join(' ').slice(0, 40);
      const src = vectorSource(name, { shapes: [s] });
      if (!src.polys.length) throw new Error('This font has no letters for this text.');
      src.textOpts = T; src.natW = src.natW || undefined;
      this.lastFile = null;
      const O = this.O, single = isSingleLine(T.font);
      // carved lettering: 3D cut, Hand carved, with the V-bit; a single-line font is engraved along its lines
      if (single) { if (O.op !== 'outline') this.setQuick('outline'); }
      else {
        if (cam.reliefStyle(O) !== 'carved') this.setStyleQuiet('carved');
        if (O.op !== 'relief') this.setQuick(this.quickKey() === 'hires' ? 'hires' : 'q3d');
        else this.pickQuickBit(this.quickKey() || 'q3d');
      }
      // your depth, exactly as typed: it is also the carving depth under Size and depth
      const want = Math.max(0.01, Math.abs(+T.depth || 0) || 1.5);
      O.depth = want; (O.myDepth || (O.myDepth = {})).carve = want;
      const d = this.depthLimit(O);
      this.useSource(src, {});
      if (check.missing?.length) toast(`${T.font} has no ${check.missing.map(c => '“' + c + '”').join(' ')}: left out of the text.`, 'warn', 9000);
      toast((single ? 'The text is engraved along its lines with Outline trace' : 'The text is carved Hand carved: each letter cut in with sloping walls meeting in a sharp crease, like carved lettering')
        + (d.limited ? `. ⚠ It carves ${fmtNum(d.depth, 2)} mm deep, not your ${fmtNum(d.want, 2)} mm: ${d.why}. ${d.fix}` : `, ${fmtNum(d.depth, 2)} mm deep at the deepest point, as you set.`), d.limited ? 'warn' : 'info', 10000);
    } catch (e) {
      console.error(e);
      alertDialog('Could not make the text', e.message || String(e));
    }
  }
  /** Choose a 3D style without making the toolpaths yet (they follow when the picture is in place). */
  setStyleQuiet(style) { this.O.reliefStyle = style; }
  /** Under the depth in the Text window: the bit the text will be carved with, and what it does with your depth. */
  textDepthNote(o) {
    const O = this.O, single = isSingleLine(o.font), q = single ? 'outline' : 'q3d';
    const ids = Array.isArray(QUICK_BITS[q]) ? QUICK_BITS[q] : QUICK_BITS[q].carved;
    const keep = (cam.MATERIALS[O.material] || {}).needs || (O.bitManual && ids.includes(O.bit));
    const tool = keep ? O.tool : cam.toolFromPreset(ids[0], O.bitSizes || {});
    if (!tool) return '';
    const name = cam.TOOL_PRESETS.find(t => t.id === (keep ? O.bit : ids[0]))?.name || cam.toolLabel(tool);
    const d = this.depthLimit({ ...O, op: single ? 'outline' : 'relief', tool }, Math.abs(+o.depth || 0));
    return d.limited ? `⚠ With the ${name} this carves ${fmtNum(d.depth, 2)} mm deep, not your ${fmtNum(d.want, 2)} mm: ${d.why}. ${d.fix}`.trim()
      : `Carved with the ${name}, exactly ${fmtNum(d.want, 2)} mm deep at the deepest point, never deeper. This is the same Carving depth as under Size and depth.`;
  }
  /** Your own cut-out shape, from a picture or a drawing: Beaver traces its outline. */
  async pickCutShape() {
    const [f] = await openFiles({ title: 'Open your cut-out shape (PNG, SVG…)', filters: OPEN_FILTERS });
    if (!f) return;
    try {
      let F;
      if (PICTURE_EXT.includes(f.ext)) {
        const im = await loadImageElement(f.dataURL(mimeOf(f.name)));
        const k = Math.min(1, 1600 / Math.max(im.naturalWidth, im.naturalHeight));
        const w = Math.max(1, Math.round(im.naturalWidth * k)), hh = Math.max(1, Math.round(im.naturalHeight * k));
        const c = document.createElement('canvas'); c.width = w; c.height = hh;
        const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0, w, hh);   // see-through parts kept
        F = cam.cutShapeFromImage(g.getImageData(0, 0, w, hh).data, w, hh, f.name);
      } else if (f.ext === 'svg' || f.ext === 'dxf') {
        const r = f.ext === 'svg' ? importSVG(f.text(), { doc: fakeDoc() }) : importDXF(f.text());
        F = cam.cutShapeFromPolys(vectorSource(f.name, r).polys, f.name);
      } else throw new Error('Use a picture (PNG, JPG, BMP, GIF, WebP) or a drawing (SVG, DXF).');
      if (F.error) throw new Error(F.error);
      const C = this.O.cut;
      Object.assign(C, { on: true, shape: 'file', file: { name: F.name, aspect: F.aspect, rings: F.rings, outer: F.outer, holes: F.holes }, offX: 0, offY: 0 });
      C.fileW = Math.round((+this.O.width || 50) + 2 * (+C.margin || 0));
      toast(`Cut-out shape: ${f.name}, ${F.outer} outline${F.outer === 1 ? '' : 's'}${F.holes ? ` and ${F.holes} hole${F.holes === 1 ? '' : 's'} (cut only if you tick "Also cut out the holes")` : ''}. It is sized to hold the design: change Size to set it yourself.`, 'ok', 9000);
      this.changed();
    } catch (e) {
      console.error(e);
      alertDialog('Could not use this shape', `${f.name}: ${e.message || e}`);
    }
  }
  async openNc() {
    const [f] = await openFiles({ title: 'Open a G-code file', filters: RUN_FILTERS });
    if (f) this.showNc(f.name, f.text());
  }
  showNc(name, text) {
    const tp = parseToolpath(text);
    if (tp.n < 2) { alertDialog('Nothing to show', `${name} contains no moves.`); return; }
    const est = estimateToolpath(tp, this.device);
    this.job = { name, gcode: text, tp, est, stock: null, tool: this.O.tool, warnings: tp.warnings, fromFile: true };
    this.viewer.setJob({ tp, stock: null, tool: this.O.tool, bed: this.bedSize() });
    this.autoPathLines();
    this.afterJob();
    toast(`Showing ${name}. The 3D material preview uses the bit selected on the left.`, 'info', 5000);
  }

  // ============================================================ toolpaths
  bedSize() { return { w: +this.device.width || 400, h: +this.device.height || 400 }; }
  showBusy(on, msg) { this.busy.classList.toggle('on', on); if (msg) this.busy.lastChild.textContent = msg; }
  async generate() {
    if (!this.src) { this.showBusy(false); return; }
    const token = ++this.genToken;
    const O = this.effectiveCam();
    this.showBusy(true, 'Calculating toolpaths…');
    try {
      const src = this.src.kind === 'vector' ? { polys: cam.fitPolys(this.src.polys, O.width, O.height), layers: this.src.layers } : this.src;
      const name = this.src.name;
      const res = await cam.buildRouterJob(src, O, this.device, { name }, (p, msg) => { if (token === this.genToken) this.showBusy(true, `${msg || 'Calculating…'} ${Math.round(p * 100)}%`); });
      if (token !== this.genToken) return;
      let tp = parseToolpath(res.gcode);
      let est = estimateToolpath(tp, this.device);
      const MO = res.mainO || O;                       // only the cut-out: its own bit and speeds
      const g = cam.routerGcode(res.chains, MO, this.device, { name, estimate: formatDuration(est.seconds), notes: cam.cutNotes(res.cut) });
      // the cut-out layer with its own bit: a second program, run after the bit is changed
      let parts = null, toolChanges = null;
      if (res.cut && !res.cut.same) {
        const tp2 = parseToolpath(res.cutGcode), est2 = estimateToolpath(tp2, this.device);
        const g2 = cam.cutLayerGcode(res.cut, this.device, { name, estimate: formatDuration(est2.seconds) });
        const n1 = tp.n, lines1 = tp.lineCount, est1 = est;
        tp = parseToolpath(g.text + g2.text); est = estimateToolpath(tp, this.device);
        parts = [{ n: 1, what: 'artwork', gcode: g.text, tool: O.tool, est: est1, lineOffset: 0 }, { n: 2, what: 'cut out', gcode: g2.text, tool: res.cut.O.tool, est: est2, lineOffset: lines1 }];
        toolChanges = [{ at: n1, tool: res.cut.O.tool }];
      }
      // the time of each layer, for the layer list
      let layerTimes = { art: est.seconds, cut: 0 };
      if (parts) layerTimes = { art: parts[0].est.seconds, cut: parts[1].est.seconds };
      else if (res.cut?.only) layerTimes = { art: 0, cut: est.seconds };
      else if (res.cut) { const c = estimateToolpath(parseToolpath(cam.cutLayerGcode(res.cut, this.device, { name }).text), this.device).seconds; layerTimes = { art: Math.max(0, est.seconds - c), cut: c }; }
      this.job = { name: name.replace(/\.\w+$/, '') + '.nc', gcode: g.text, tp, est, stock: cam.stockBox(O), tool: MO.tool, warnings: res.warnings, O: MO, chains: res.chains, srcName: name, interval: res.interval || res.photo?.spacing || 0, parts, cut: res.cut, layerTimes, nothing: !res.chains.length, carved: res.carved || null };
      this.partIdx = 0;
      this.viewer.setJob({ tp, stock: this.job.stock, tool: MO.tool, bed: this.bedSize(), toolChanges }, { keepView: !this.firstView });
      this.firstView = false;
      this.autoPathLines();
      if (res.carved) this.updateFeedNote();
      this.afterJob();
      this.app.updateTitle();
    } catch (e) {
      console.error(e);
      if (token === this.genToken) toast('Could not calculate toolpaths: ' + (e.message || e), 'err', 6000);
    } finally { if (token === this.genToken) this.showBusy(false); }
  }
  afterJob() {
    const j = this.job;
    this.empty.style.display = j ? 'none' : '';
    this.slider.value = 1000;
    this.renderStack();
    if (!j) { this.stats.replaceChildren(); this.banner.replaceChildren(); this.refresh(); return; }
    const c = j.tp.cutBounds;
    const stat = (k, v) => h('div', { class: 'rt-stat' }, h('small', {}, k), h('b', {}, v));
    this.stats.replaceChildren(stat('Carving time', '≈ ' + formatDuration(j.est.seconds) + (j.parts ? ` (${j.parts.map(p => formatDuration(p.est.seconds)).join(' + ')} + bit change)` : '')), stat('Size X × Y', `${fmtNum(c.maxX - c.minX, 1)} × ${fmtNum(c.maxY - c.minY, 1)} mm`), stat('Deepest cut', `${fmtNum(-Math.min(0, c.minZ), 2)} mm`), stat('Lines', String(j.tp.lineCount)), ...(j.interval > 0 ? [stat('Line interval', `${fmtNum(j.interval, 3)} mm · ${Math.round(25.4 / j.interval)} lines/inch`)] : []));
    const notes = [...(j.warnings || []), ...(j.fromFile ? [] : (this.checks || []).filter(c => c.level === 'warn' || c.level === 'danger').map(c => c.msg))];
    if (j.O && (j.O.placeX + j.O.width > j.O.stockW + 0.01 || j.O.placeY + j.O.height > j.O.stockH + 0.01)) notes.push('The design hangs over the edge of the material.');
    if (j.O && Math.abs(j.O.depth) > +j.O.thickness + 0.5) notes.push('The cut is deeper than the material — check the thickness.');
    const d = this.device;
    if (c.maxX - c.minX > d.width || c.maxY - c.minY > d.height) notes.push(`The job is larger than the machine's ${d.width} × ${d.height} mm work area.`);
    this.banner.replaceChildren(...(j.fromFile ? [h('div', { class: 'rt-note' }, icon('gcode', 14), ` Showing ${j.name} (opened file). `, h('a', { href: '#', onclick: e => { e.preventDefault(); this.job = null; this.src ? this.generate() : this.afterJob(); this.viewer.setJob(null); } }, 'Back to my design'))] : []),
      ...notes.map(n => h('div', { class: 'rt-note warn' }, '⚠ ' + n)));
    this.updateReadout(j.tp.n);
    this.refresh();
  }
  async saveNc() {
    if (!this.job) { toast('Open a picture first', 'warn'); return; }
    const base = this.job.name.replace(/\.\w+$/, '');
    if (this.job.parts) {
      // two bits: one file per layer, run one after the other with the bit change in between
      const saved = [];
      for (const p of this.job.parts) {
        const r = await saveFile({ title: `Save layer ${p.n} (${p.what})`, defaultName: `${base} - ${p.n} ${p.what}.nc`, filters: NC_FILTERS, data: p.gcode });
        if (!(r && (r.path || r.name))) break;
        saved.push(r.name || r.path);
      }
      if (saved.length) toast(`Saved ${saved.join(' and ')}. Run layer 1 first, then change the bit, set Z zero again and run layer 2.`, 'ok', 9000);
      return;
    }
    const r = await saveFile({ title: 'Save G-code', defaultName: base + '.nc', filters: NC_FILTERS, data: this.job.gcode });
    if (r && (r.path || r.name)) toast(`Saved ${r.name || r.path}`, 'ok');
  }

  /**
   * A carving made of thousands of close lines hides under its own toolpath, so for those the Toolpath box is
   * unticked and the preview shows the wood being carved, with a short trail behind the bit. Your own choice
   * stays until you open a carving of the other kind.
   */
  autoPathLines() {
    const v = this.viewer, c = this.togs?.lines; if (!c || v.is2D || !v.job) return;
    const dense = !!v.dense; if (dense === this.lastDense) return;
    this.lastDense = dense;
    const show = !dense || !this.togs.stock.checked;   // with the material hidden, the lines are all there is to see
    if (c.checked === show) return;
    c.checked = show; v.setOptions({ lines: show });
    if (show) return;
    if (!this.denseTold) { this.denseTold = true; toast('This carving is made of thousands of close cutting lines. They show while the 3D preview is being built, then make way for the carved wood, so you can see the carving (when playing, a short trail follows the bit). Tick Toolpath above the preview to keep every line shown.', 'info', 10000); }
  }

  // ============================================================ playback
  togglePlay() { if (this.timer) this.stopPlay(); else this.startPlay(); }
  startPlay() {
    const j = this.job; if (!j || this.app.ctl.job) return;
    let t = +this.slider.value >= 1000 ? 0 : j.est.seconds * (+this.slider.value / 1000);
    let last = performance.now();
    this.play.lastChild.textContent = ' Pause';
    this.timer = setInterval(() => {
      const now = performance.now(); t += (now - last) / 1000 * +this.speed.value; last = now;
      if (t >= j.est.seconds) { t = j.est.seconds; this.stopPlay(); }
      this.slider.value = Math.round(t / Math.max(1e-6, j.est.seconds) * 1000);
      this.showTime(t);
    }, 40);
  }
  stopPlay() { clearInterval(this.timer); this.timer = null; this.play.lastChild.textContent = ' Play'; }
  scrubTo(f) { const j = this.job; if (j) this.showTime(f * j.est.seconds); }
  showTime(t) {
    const j = this.job, times = j.est.times;
    let lo = 1, hi = j.tp.n - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; }
    const idx = t >= j.est.seconds ? j.tp.n : lo + 1;
    this.viewer.setIndex(idx);
    this.updateReadout(idx, t);
  }
  updateReadout(idx, t) {
    const j = this.job; if (!j) { this.readout.textContent = ''; return; }
    const k = Math.min(j.tp.n - 1, idx - 1);
    this.readout.textContent = `X ${fmtNum(j.tp.x[k], 2)}  Y ${fmtNum(j.tp.y[k], 2)}  Z ${fmtNum(j.tp.z[k], 2)}  ·  line ${j.tp.line[k] + 1}  ·  ${formatDuration(t ?? j.est.seconds)}`;
  }

  // ============================================================ machine
  async toggleConnect(sim, choosePort = false) {
    const app = this.app, ctl = app.ctl, d = this.device;
    if (ctl.transport) { await ctl.disconnect(); return; }
    try {
      let t;
      if (sim) t = new SimulatorTransport({ router: true, version: '1.1h', speed: 1, width: d.width, height: d.height, homing: !!d.homing, zTravel: d.zTravel || 60 });
      else {
        if (!hasSerial) { alertDialog('Use Chrome or Edge to control the machine', 'This browser cannot talk to USB devices. Open this page in Google Chrome or Microsoft Edge on a Windows, Mac or Linux computer (not a phone or tablet).\n\nYou can still design, preview and save .nc files here, and try everything with the Simulator.'); return; }
        if (isElectron && !choosePort && app.prefs.lastPort) setAutoPort(app.prefs.lastPort);
        const port = await requestSerialPort(choosePort);
        if (!port) return;
        t = new SerialTransport(port, +d.baud || 115200);
      }
      this.connBtn.disabled = true;
      await ctl.connect(t);
      if (ctl.state === 'Alarm') toast(ctl.fw.homingEnabled ? 'The machine is locked until it is homed. Click Home (or Unlock).' : 'The machine is in alarm. Click Unlock.', 'warn', 6000);
    } catch (e) {
      if (e && e.name === 'NotFoundError') return;
      console.error(e);
      alertDialog('Connection failed', `${e.message || e}\n\nCheck that the C4 Pro is switched on, the USB cable is plugged in, no other program has the port open, and the speed is ${d.baud} baud.`);
      await ctl.disconnect();
    } finally { this.connBtn.disabled = false; this.refresh(); }
  }
  jog(dx, dy, dz) {
    const J = this.device.jog || {};
    if (dz) this.app.ctl.jog(0, 0, dz * this.jogZStep, +J.zFeed || 400);
    else this.app.ctl.jog(dx * this.jogStep, dy * this.jogStep, 0, +J.feed || 1500);
  }
  async spindle(on) {
    if (cam.spindleMode(this.device) === 'hand') { toast('Your spindle is set to be switched on and off by hand (Router settings).', 'info', 6000); return; }
    if (on && !(await confirmDialog('Start the spindle?', 'The bit will start spinning. Keep hands and loose clothing clear, and wear eye protection.', 'Start spindle', true))) return;
    this.app.ctl.spindle(on, +this.rpmIn.value || this.O.rpm);
  }
  /** Touch-plate probe. A touch test comes first, so the bit never goes down unless the controller can sense the plate. */
  probe({ check = false } = {}) {
    const app = this.app, ctl = app.ctl, D = this.device;
    const p = D.probe = { plate: 15, maxTravel: 25, feed: 60, retract: 5, ...(D.probe || {}) };
    const reportsPins = !/^0\./.test(ctl.fw.version || '');
    return new Promise(resolve => {
      let seen = false, startBtn = null;
      const led = h('div', { class: 'probe-test' });
      const skip = h('input', { type: 'checkbox' }); skip.checked = !reportsPins;
      const update = () => {
        const on = ctl.probeTouching();
        if (on) seen = true;
        led.className = 'probe-test' + (on ? ' on' : seen ? ' seen' : '');
        led.textContent = on ? '● Touching: the controller senses the plate' : seen ? '✓ The probe works. Put the plate under the bit, then Start.' : '○ Not touching yet: hold the plate against the bit';
        if (startBtn) startBtn.disabled = on || !(seen || skip.checked);
      };
      skip.onchange = update;
      const plateForm = form([{ key: 'plate', label: 'Plate thickness (measure it)', type: 'len', min: 0 }], p, { prefs: app.prefs });
      const body = h('div', { class: 'probe-dlg' },
        h('ol', { class: 'probe-steps' },
          h('li', {}, 'Plug the touch plate into the controller\'s PROBE socket and put the clip or magnet on the bit.'),
          h('li', {}, h('b', {}, 'Touch test: '), 'hold the plate against the bit for a second. The bar below must light up.'),
          h('li', {}, 'Lay the plate flat on the material, right under the bit, with the bit a few millimetres above it.')),
        led,
        reportsPins ? null : h('p', { class: 'muted' }, 'This controller does not report the probe signal, so Beaver cannot check the touch test.'),
        h('label', { class: 'field check' }, skip, h('span', {}, 'Skip the touch test (I have checked the wiring)')),
        plateForm,
        h('p', { class: 'muted' }, `The bit then moves down slowly (${p.feed} mm/min), at most ${p.maxTravel} mm, and stops as soon as it touches the plate. ` + (check
          ? 'Z zero is not changed: Beaver tells you whether it is still on the top of the material, or how far it has moved. Use it after a carve, on a part of the material that was not cut.'
          : 'Z zero is set to the top of the material.')),
        h('p', { class: 'muted' }, 'Bar lit all the time with nothing touching? The probe input is set the wrong way round: type $6=1 in the console (or $6=0 if it was 1).'));
      const dlg = modal({
        title: check ? 'Check Z zero with the touch plate' : 'Probe Z with the touch plate', width: 500, body,
        buttons: [{ label: 'Cancel', value: false }, { label: check ? 'Check Z zero' : 'Start probing', primary: true, value: 'start' }],
        onClose: async v => {
          ctl.removeEventListener('status', update);
          if (v !== 'start') { resolve(null); return; }
          app.setRouterDevice(D);
          const r = await ctl.probeZ({ plate: +p.plate || 0, maxTravel: +p.maxTravel || 25, feed: +p.feed || 60, retract: +p.retract || 5, checkOnly: check });
          if (r.ok && check) this.showZCheck(r);
          else if (r.ok) toast('Z zero set to the top of the material. Remove the plate and the clip.', 'ok', 6000);
          resolve(r);
        },
      });
      startBtn = dlg.el.querySelector('.modal-footer .primary');
      ctl.addEventListener('status', update);
      update();
    });
  }
  /** The result of a Z check: still right, or how far Z has moved and why. */
  showZCheck(r) {
    const d = r.drift, mm = fmtNum(Math.abs(d), 2), ok = Math.abs(d) <= 0.05;
    const body = h('div', { class: 'probe-dlg' },
      h('p', {}, h('b', {}, ok ? `✓ Z zero is still right (off by ${fmtNum(Math.abs(d), 3)} mm).`
        : d > 0 ? `⚠ The bit is ${mm} mm lower than Z zero says, so carving comes out ${mm} mm too deep.`
        : `⚠ The bit is ${mm} mm higher than Z zero says, so carving comes out ${mm} mm too shallow.`)),
      ok ? h('p', {}, 'If a carving still came out too deep, the depths in the job are the cause: check Depth and the passes note.')
        : h('div', {},
          h('p', {}, 'The machine has lost its Z position since Z zero was set. Beaver\'s programs never go below the depth you set, so this comes from the machine:'),
          h('ul', {},
            h('li', {}, h('b', {}, 'Bit slipping in the collet: '), 'tighten the collet nut firmly. Before the next carve, draw a line on the bit right at the collet: if the line has moved after the job, the bit slid down.'),
            h('li', {}, h('b', {}, 'Z motor losing steps: '), 'lower "Lift and lower speed" in Router settings (for example to 200 mm/min), and check the Z top speed on the controller ($112) is not set higher than the machine can manage.'),
            h('li', {}, h('b', {}, 'Loose coupling: '), 'check the small screws that hold the Z motor to its lead screw.')),
          h('p', { class: 'muted' }, 'Run Check Z again after a short carve to see whether it keeps moving.')));
    modal({
      title: 'Z check', width: 520, body,
      buttons: ok ? [{ label: 'OK', primary: true, value: false }] : [{ label: 'Keep it as it is', value: false }, { label: 'Set Z zero again', primary: true, value: 'fix' }],
      onClose: async v => {
        if (v !== 'fix') return;
        if (await this.app.ctl.rezeroFromCheck(r)) toast('Z zero set again to the top of the material. Remove the plate and the clip.', 'ok', 6000);
      },
    });
  }
  async stop() {
    const ctl = this.app.ctl; if (!ctl.job) { ctl.softReset(); return; }
    ctl.stopJob();
  }
  onStatus(s) {
    const st = s.state || 'Disconnected';
    this.stateEl.textContent = st + (s.subState && st === 'Hold' ? '' : '');
    this.stateEl.className = 'state ' + st.toLowerCase();
    const w = s.wpos, m = s.mpos;
    if (s.connected) {
      this.droX.textContent = w.x.toFixed(3); this.droY.textContent = w.y.toFixed(3); this.droZ.textContent = w.z.toFixed(3);
      this.mposEl.textContent = `Machine  X ${m.x.toFixed(2)}  Y ${m.y.toFixed(2)}  Z ${m.z.toFixed(2)}`;
    }
    this.probeLed.classList.toggle('on', /P/.test(s.pins || ''));
    if (s.ov) this.ovEl.querySelectorAll('.rt-ov span.grow').forEach((el, i) => { el.textContent = (i ? 'Spindle ' : 'Feed ') + (i ? s.ov.spindle : s.ov.feed) + '%'; });
    if (this.app.ctl.job && this.job) this.viewer.setToolPos(w.x, w.y, w.z);
    if (this.lastState !== st) { this.lastState = st; this.refresh(); }
  }
  onJob(info) {
    const bar = this.progress.querySelector('.bar'), label = this.progress.querySelector('.label');
    if (!info) { this.progress.classList.remove('on'); this.refresh(); return; }
    this.progress.classList.add('on');
    const pct = info.total ? info.acked / info.total * 100 : 0;
    bar.style.width = pct.toFixed(1) + '%';
    const remain = info.estimate ? Math.max(0, info.estimate - info.elapsed) : null;
    label.textContent = `${pct.toFixed(0)}% · ${formatDuration(info.elapsed)}${remain !== null ? ' · ~' + formatDuration(remain) + ' left' : ''}${info.paused ? ' · PAUSED' : ''}`;
    this.pauseBtn.querySelector('span').textContent = info.paused ? ' Resume' : ' Pause';
    // live preview: show what has been sent and acknowledged so far
    if (this.liveJob && this.job && this.liveJob === this.job) {
      const lines = this.job.tp.line; let lo = 1, hi = this.job.tp.n;
      const acked = info.acked + (this.runPart?.lineOffset || 0);   // layer 2 is the second program in the preview
      while (lo < hi) { const m = (lo + hi) >> 1; if (lines[m] < acked) lo = m + 1; else hi = m; }
      const now = performance.now();
      if (now - (this.lastLive || 0) > 250) { this.lastLive = now; this.viewer.setIndex(lo); this.viewer.liveTool = true; }
    }
    this.refresh();
  }
  onJobDone(info) {
    powerBlock(false);
    this.viewer.liveTool = false;
    if (this.liveJob === this.job && this.job) this.viewer.setIndex(this.job.tp.n);
    this.liveJob = null;
    this.progress.classList.remove('on');
    this.pauseBtn.querySelector('span').textContent = ' Pause';
    if (this.app.mode !== 'router') return;
    if (info.aborted && info.error) this.explainJobError(info.error);
    else if (info.aborted) toast(`Job stopped: ${info.reason}`, 'warn', 6000);
    else if (this.job?.parts && this.runPart && this.runPart.n < this.job.parts.length) {
      // layer 1 done: change the bit and set Z zero again, then layer 2
      const next = this.job.parts[this.runPart.n];
      this.partIdx = next.n - 1;
      const back = this.device.returnToStart !== false && this.backToStart();
      this.renderStack();
      toast(`Layer ${this.runPart.n} finished in ${formatDuration(info.elapsed)}${back ? '. The head is going back to where it started' : ''}. Next: change the bit for layer ${next.n} (${next.what}).`, 'ok', 9000);
    } else {
      const back = this.device.returnToStart !== false && this.backToStart();
      const twoBits = !!this.job?.parts;
      if (twoBits) this.partIdx = 0;
      if (this.job && !this.job.fromFile) this.copies = (this.copies || 0) + 1;
      const n = this.copies || 1, first = twoBits ? this.job.parts[0] : null;
      const nextCopy = twoBits ? ` For copy ${n + 1}: put in the next piece of material, put the ${cam.toolLabel(first.tool)} back in, set Z zero and click Carve layer 1.` : ` For copy ${n + 1}: put in the next piece of material and click Carve.`;
      this.explainWaits(info);
      toast(`${this.job && !this.job.fromFile ? `Copy ${n} finished` : 'Carving finished'} in ${formatDuration(info.elapsed)}${cam.spindleMode(this.device) === 'hand' ? '. Switch the spindle off' : ''}${back ? '. The head is going back to where it started.' + (this.job && !this.job.fromFile ? nextCopy : ' Click Carve to run it again.') : '.'}`, 'ok', 12000);
      this.renderStack();
    }
    this.runPart = null;
    this.refresh();
  }
  /** The layers, stacked: the artwork on top, the cut-out under it. Tick to carve a layer; with two bits, click one to carve it next. */
  renderStack() {
    const el = this.layerStack; if (!el) return;
    const O = this.O, j = this.job && !this.job.fromFile ? this.job : null;
    if (!this.src) { el.style.display = 'none'; this.partNote.style.display = 'none'; this.carveBtn.querySelector('span').textContent = ' Carve'; this.copiesEl.textContent = ''; return; }
    el.style.display = '';
    const E = this.effectiveCam(), CO = cam.cutLayerCam(E, this.device), parts = j?.parts || null, T = j?.layerTimes || {};
    const nextN = parts ? parts[this.partIdx || 0].n : null, runN = this.app.ctl.job && this.liveJob ? (this.runPart?.n || 'all') : null;
    const artOn = O.artOn !== false, cutOn = !!O.cut?.on;
    const time = s => !(s > 0) ? '' : s < 600 ? '≈ ' + formatDuration(s) : s < 3600 ? `≈ ${Math.round(s / 60)} min` : `≈ ${Math.floor(s / 3600)}h ${Math.round(s % 3600 / 60)}m`;
    // the artwork's picture, and the cut-out's shape
    const thumb = h('canvas', { class: 'rt-lthumb', width: 40, height: 40 });
    const tg = thumb.getContext('2d'), im = this.src.thumb;
    try { const iw = im.naturalWidth || im.width, ih = im.naturalHeight || im.height, k = Math.min(40 / iw, 40 / ih); tg.fillStyle = '#fff'; tg.fillRect(0, 0, 40, 40); tg.drawImage(im, (40 - iw * k) / 2, (40 - ih * k) / 2, iw * k, ih * k); } catch { /* not loaded yet */ }
    const NS = 'http://www.w3.org/2000/svg', shape = document.createElementNS(NS, 'svg');
    shape.setAttribute('viewBox', '0 0 40 40'); shape.setAttribute('class', 'rt-lthumb');
    const sh = { rect: '<rect x="5" y="8" width="30" height="24"/>', round: '<rect x="5" y="8" width="30" height="24" rx="7"/>', ellipse: '<ellipse cx="20" cy="20" rx="15" ry="12"/>', outline: '<path d="M8 26 C4 14 14 5 22 9 C30 6 37 14 32 24 C28 34 13 35 8 26 Z"/>' }[O.cut?.shape] || '';
    const own = O.cut?.shape === 'file' && O.cut.file?.rings?.length ? (() => {
      const F = O.cut.file, a = F.aspect || 1, bw = a >= 1 ? 30 : 30 * a, bh = a >= 1 ? 30 / a : 30, x0 = (40 - bw) / 2, y0 = (40 - bh) / 2;
      const d = F.rings.filter(r => O.cut.holes || !r.hole).map(r => 'M' + r.pts.map(([u, v]) => `${(x0 + u * bw).toFixed(1)},${(y0 + (1 - v) * bh).toFixed(1)}`).join('L') + 'Z').join('');
      return `<path d="${d}" fill-rule="evenodd"/>`;
    })() : '';
    shape.innerHTML = `<g fill="none" stroke="#f5a524" stroke-width="2" stroke-dasharray="4 3">${own || sh}</g>`;
    const goTo = n => { const st = this.left.querySelectorAll('.rt-step')[n - 1]; st?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    const row = (n, on, title, sub, secs, pic, toggle, step) => {
      const cb = h('input', { type: 'checkbox', title: on ? 'This layer is carved: untick to leave it out' : 'This layer is left out: tick to carve it' });
      cb.checked = on; cb.onclick = e => e.stopPropagation(); cb.onchange = () => toggle(cb.checked);
      const set = iconButton('settings', 'Settings for this layer', e => { e?.stopPropagation?.(); goTo(step); }, { class: 'rt-lset', size: 14 });
      const r = h('div', { class: 'rt-lrow' + (on ? '' : ' off') + (nextN === n && on ? ' next' : '') + (runN === n || (runN === 'all' && on) ? ' running' : ''), title: parts && on ? `Click to carve layer ${n} next` : '' },
        cb, h('span', { class: 'rt-ln' }, String(n)), pic, h('div', { class: 'rt-lt' }, h('b', {}, title), h('small', {}, sub)), h('div', { class: 'rt-lr' }, h('small', {}, on ? time(secs) : 'off'), set));
      if (parts && on) r.onclick = () => { const k = parts.findIndex(p => p.n === n); if (k >= 0 && !this.app.ctl.job) { this.partIdx = k; this.renderStack(); } };
      return r;
    };
    const opTitle = OP_INFO[O.op]?.title || cam.OPERATIONS[O.op] || O.op;
    const bit = t => cam.toolLabel(t);
    el.replaceChildren(
      h('div', { class: 'rt-stack-head' }, h('b', {}, 'Layers'), h('small', { class: 'muted' }, parts ? 'two bits: one layer at a time' : artOn && cutOn ? 'carved together, top first' : '')),
      row(1, artOn, 'Artwork', `${opTitle} · ${bit(E.tool)} · ${fmtNum(Math.abs(+E.depth || 0), 2)} mm`, T.art, thumb, v => { O.artOn = v; this.changed(); }, 4),
      row(2, cutOn, 'Cut out', cutOn ? `${O.cut.shape === 'file' ? (O.cut.file ? O.cut.file.name : 'your shape: choose its file') : `${cam.CUT_SHAPES[O.cut.shape] || 'Rectangle'}, ${fmtNum(+O.cut.margin || 0, 1)} mm out`} · ${bit(CO.tool)} · ${fmtNum(CO.depth, 2)} mm${CO.tabs ? ', tabs' : ''}` : 'Tick to cut the piece out after the artwork', T.cut, shape, v => { O.cut.on = v; this.changed(); }, 6));
    // what Carve does, and what to do first
    const p = parts ? parts[this.partIdx || 0] : null;
    this.carveBtn.querySelector('span').textContent = p ? ` Carve layer ${p.n}` : ' Carve';
    this.partNote.style.display = p ? '' : 'none';
    if (p) this.partNote.textContent = p.n === 1
      ? `Two bits: Carve runs layer 1 (the ${p.what}) with the ${bit(p.tool)}, then Beaver stops so you can change the bit for layer 2. Click a layer to carve it on its own.`
      : `Before layer ${p.n} (${p.what}): 1. Lift Z and put in the ${bit(p.tool)}. 2. Set Z zero on the top of the material: Probe Z, or jog down and Zero Z. Leave X and Y as they are. 3. Click Carve layer ${p.n}.`;
    this.copiesEl.textContent = this.copies ? `${this.copies} cop${this.copies === 1 ? 'y' : 'ies'} carved` : '';
  }

  /** Move the head back to where the last carve started. */
  backToStart() {
    const p = this.startPos; if (!p) return false;
    return this.app.ctl.returnTo(p, { safeZ: cam.endLift(this.device, Math.max(0.5, +(this.job?.O || this.O).safeZ || 5)), zFeed: +this.device.zLiftFeed || cam.ZLIFT_FEED });
  }
  startJob() {
    const ctl = this.app.ctl, j = this.job;
    if (!j) return;
    try {
      this.stopPlay();
      const part = !j.fromFile && j.parts ? j.parts[this.partIdx || 0] : null;
      const gcode = j.fromFile ? cam.adaptSpindle(j.gcode, cam.spindleMode(this.device)) : part ? part.gcode : j.gcode;
      // where the head is now: it comes back here when the carve is done, ready to run it again
      const start = ctl.wpos && [ctl.wpos.x, ctl.wpos.y, ctl.wpos.z].every(isFinite) ? { ...ctl.wpos } : null;
      ctl.startJob(gcode, { name: part ? `${j.name} (layer ${part.n}: ${part.what})` : j.name, estimate: (part ? part.est : j.est).seconds, stopOnError: true });
      if (!part || part.n === 1 || !this.startPos) this.startPos = start;
      this.runPart = part;
      this.liveJob = j;
      this.renderStack();
      if (!part || part.n === 1) this.viewer.setIndex(1);
      powerBlock(true);
      if (!isElectron) toast('Keep this Beaver tab open until the carve finishes. Closing it stops the machine.', 'info', 8000);
    } catch (e) { alertDialog('Cannot start', e.message); }
  }
  refresh() {
    const ctl = this.app.ctl, conn = !!ctl.transport && !!ctl.ready, job = !!ctl.job, alarm = ctl.state === 'Alarm';
    this.devName.textContent = this.device.name;
    const open = !!ctl.transport;
    this.connBtn.querySelector('span').textContent = open ? ' Disconnect' : ' Connect';
    this.connBtn.classList.toggle('primary', !open);
    this.portBtn.disabled = open; this.simBtn.disabled = open;
    this.fwEl.textContent = conn && ctl.fw.version ? `GRBL ${ctl.fw.version}` : '';
    if (!open) { this.stateEl.textContent = 'Disconnected'; this.stateEl.className = 'state'; for (const a of 'XYZ') this['dro' + a].textContent = '—'; this.mposEl.textContent = ''; }
    const idle = conn && !job && !alarm;
    for (const el of [this.zeroX, this.zeroY, this.zeroZ, this.zeroAllBtn, this.zeroXYBtn, this.gotoBtn, this.probeBtn, this.checkZBtn, this.liftBtn, this.spOn, ...this.jogPad.querySelectorAll('button')]) el.disabled = !idle;
    this.backBtn.disabled = !idle || !this.startPos;
    this.homeBtn.disabled = !conn || job;
    this.unlockBtn.disabled = !conn || job;
    this.resetBtn.disabled = !conn;
    this.spOff.disabled = !conn || job;
    this.carveBtn.disabled = !this.job || job || !!this.job.nothing;
    this.againBtn.disabled = !idle || !this.startPos;
    this.againBtn.title = this.startPos ? `Move the head back to where the last carve started (X ${fmtNum(this.startPos.x, 2)}, Y ${fmtNum(this.startPos.y, 2)}), lifted clear, to carve another copy` : 'After a carve, this moves the head back to where it started, to carve another copy';
    this.pauseBtn.disabled = !job; this.stopBtn.disabled = !conn;
    this.ovEl.style.display = job && ctl.fw.jog ? '' : 'none';
    this.homeBtn.title = conn && ctl.fw.homingEnabled === false ? 'Homing is switched off in this controller ($22=0) — use Zero X/Y/Z instead' : 'Home the machine with its limit switches ($H)';
  }

  /** The controller refused a line: say which one, what the machine replied, and what usually fixes it. */
  explainJobError(e) {
    const code = +(/error:\s*(\d+)/i.exec(e.error || '') || [])[1];
    if (cam.isSpindleLine(e.line) && /M0?[34]|^S/i.test(e.line) && code !== 9) return this.spindleRefused(e);
    const hint = {
      1: 'The line arrived garbled. In Router settings set Sending to "One line at a time (safest)" and try again.',
      2: 'The line arrived garbled. In Router settings set Sending to "One line at a time (safest)" and try again.',
      9: 'The machine was locked (alarm). Click Home, or Unlock if it has no limit switches, then Carve again.',
      14: 'The line is too long for this controller.',
      15: 'The move goes past the machine\'s travel. Check the X/Y zero and the design position.',
      20: 'This controller\'s firmware does not understand this command.',
      22: 'No feed rate was set before this move.',
    }[code] || 'Check the console (bottom right) for more messages from the machine.';
    alertDialog('The carve stopped', `The machine refused line ${e.n} of the job, so Beaver stopped it to protect the bit and the work:\n\n${e.line}\n\nMachine reply: ${e.error}\n\n${hint}\n\nIf this keeps happening, take a photo of this message so it can be fixed.`);
  }

  // ============================================================ carve
  /** Start the job straight away: no checklist. Only things the machine itself requires are checked. */
  async carve() {
    const ctl = this.app.ctl;
    if (!this.job || ctl.job || this._carving) return;
    if (!ctl.transport || !ctl.ready) { alertDialog('Connect the machine first', 'Click Connect at the top right (or Simulator to try it), then Carve.'); return; }
    // a jog or move still finishing would make the controller refuse the first lines (error:9)
    this._carving = true;
    try {
      const t0 = performance.now();
      while (/^(Jog|Run|Home)$/.test(ctl.state) && performance.now() - t0 < 10000) await new Promise(r => setTimeout(r, 100));
    } finally { this._carving = false; }
    if (!ctl.transport || ctl.job) return;
    if (ctl.state === 'Alarm') { alertDialog('The machine is locked', 'Click Home, or Unlock if it has no limit switches, then Carve.'); return; }
    if (/^(Hold|Door|Sleep)$/.test(ctl.state)) { alertDialog('The machine is not ready', `It reports "${ctl.state}". ${ctl.state === 'Hold' ? 'Click Pause to resume it, or Reset.' : ctl.state === 'Door' ? 'Close the safety door.' : 'Wait until it shows Idle.'} Then Carve.`); return; }
    const danger = this.job.fromFile ? [] : (this.checks || []).filter(c => c.level === 'danger');
    if (cam.spindleMode(this.device) === 'hand') {
      if (!(await confirmDialog('Switch the spindle on', `Beaver does not start your spindle. Switch it on now (${Math.round(+(this.job.O || this.O).rpm || 0)} rpm), then click Start carving.`, 'Start carving'))) return;
      if (!ctl.transport || ctl.job || ctl.state === 'Alarm') return;
    }
    if (danger.length) toast('⛔ ' + danger.map(c => c.msg).join(' '), 'warn', 9000);
    this.startJob();
  }
  /** Optional step-by-step setup (Machine menu). */
  guide() { new CarveWizard(this).open(); }

  /** The controller refused the spindle command: nothing was cut. Offer the two other ways to run the spindle. */
  spindleRefused(e) {
    const hadSpeed = /S[\d.]/i.test(e.line);
    const body = h('div', {},
      h('p', { class: 'msg' }, `Your machine refused line ${e.n}, `, h('b', {}, e.line), `, the command that starts the spindle. Nothing was cut: the bit stopped at the safe height.`),
      h('p', { class: 'msg muted' }, `Machine reply: ${e.error}`),
      h('p', { class: 'msg' }, hadSpeed
        ? 'Click Test the spindle: Beaver tries each way of starting a spindle and asks you whether it turns, then uses the one that works. If your spindle has its own power switch, choose I switch the spindle on myself and Beaver starts the carve again.'
        : 'Your controller does not start the spindle from G-code. If the spindle has its own switch, Beaver can leave it to you:'));
    const again = async mode => {
      this.setSpindleMode(mode);
      // the stop that followed the refusal resets and unlocks the controller: let it finish first
      const ctl = this.app.ctl, t0 = performance.now();
      await new Promise(r => setTimeout(r, 400));
      while (ctl.transport && ctl.state !== 'Idle' && performance.now() - t0 < 8000) await new Promise(r => setTimeout(r, 150));
      this.carve();
    };
    modal({
      title: 'The machine refused the spindle command', width: 520, body,
      buttons: [
        { label: 'Close', left: true },
        { label: 'I switch the spindle on myself', onClick: () => { again('hand'); } },
        { label: 'Test the spindle', primary: true, onClick: () => { this.spindleTest(); } },
      ],
    });
  }
  /** Rewrite the current job's G-code for the machine settings (spindle commands, S range) without recalculating. */
  rewriteGcode() {
    const j = this.job;
    if (j && !j.fromFile && j.chains) j.gcode = cam.routerGcode(j.chains, j.O, this.device, { name: j.srcName, estimate: formatDuration(j.est.seconds) }).text;
  }
  /** On connect: use the controller's own spindle range ($30), and warn when laser mode ($32=1) would stop a spindle between cuts. */
  checkSpindleSettings() {
    const ctl = this.app.ctl, st = ctl.fw?.settings || {};
    if (this.app.mode !== 'router' || !ctl.transport) return;
    const s30 = +st[30];
    if (s30 > 0 && s30 !== +this.device.sMax) {
      this.app.setRouterDevice({ ...this.device, sMax: s30 });
      this.rewriteGcode();
      toast(`The controller's top spindle value is S${s30} ($30). Beaver now uses it for spindle speeds.`, 'info', 7000);
    }
    if (!(ctl.transport instanceof SimulatorTransport)) this.checkMotorHold();   // a real machine: the simulator has nothing to save
    if (+st[32] === 1 && cam.spindleMode(this.device) !== 'hand') toast('Laser mode is on in the controller ($32=1): a spindle then only turns during cutting moves. Click Spindle test (in the Spindle panel) to check and fix it.', 'warn', 12000);
  }
  /**
   * GRBL switches the motors off whenever the machine comes to a stop ($1, 25 ms out of the box): at a pause, and
   * every time a detailed carving's stream of tiny moves runs dry for a moment. Each time the Z motor lets go, the
   * weight of the spindle can let the head slip a little lower, and the machine does not know: the rest of the carving
   * is that much deeper, which shows as a step. $1=255 keeps the motors holding all the time.
   */
  async checkMotorHold(ask = true) {
    const ctl = this.app.ctl, st = ctl.fw?.settings || {};
    if (ctl.fw?.type !== 'grbl' || st[1] === undefined) return null;
    const hold = +st[1] === 255;
    if (hold || !ask || this.motorHoldAsked) return hold;
    this.motorHoldAsked = true;
    const yes = await confirmDialog('Keep the motors holding?',
      `Your machine switches its motors off ${+st[1] === 0 ? 'the moment' : `${+st[1]} ms after`} it stops ($1=${st[1]}). That happens at every pause, and many times in a detailed carving when the machine waits a moment for the next moves. Each time the Z motor lets go, the weight of the spindle can let the head slip a little lower without the machine knowing, so the rest of the carving goes deeper and leaves a step.\n\nBeaver can set $1=255 so the motors always hold their position (they stay a little warm while switched on). This is saved in the machine.`,
      'Keep them holding ($1=255)');
    if (!yes) { toast('Motors left as they are. You can change this later: send $1=255 in the console.', 'info', 7000); return false; }
    return this.setMotorHold();
  }
  async setMotorHold() {
    const ctl = this.app.ctl;
    if (!ctl.canAct()) { toast('Finish or stop the carve first, then try again.', 'warn'); return false; }
    const r = await ctl.sendLine('$1=255');
    await ctl.request('$$', 4000, { silent: true }).catch(() => null);
    const ok = r.ok && +ctl.fw.settings[1] === 255;
    toast(ok ? 'Done: the motors now hold their position all the time ($1=255).' : `The machine did not take $1=255${r.error ? ` (${r.error})` : ''}. Send it in the console when the machine is idle.`, ok ? 'ok' : 'warn', 8000);
    return ok;
  }
  /** The machine ran out of moves during the carve and stopped to wait: harmless when the motors hold, a cause of steps when they let go. */
  explainWaits(info) {
    const n = +info?.waits || 0, st = this.app.ctl.fw?.settings || {};
    if (!n) return;
    const lets = st[1] !== undefined && +st[1] !== 255;
    this.app.ctl.log?.('sys', `During the carve the machine stopped ${n} time${n > 1 ? 's' : ''} to wait for the next moves.`);
    if (lets) alertDialog('The machine waited for moves', `During this carve the machine stopped ${n} time${n > 1 ? 's' : ''} for a moment to wait for the next moves, and with $1=${st[1]} its motors let go each time. If the carving has steps (the head going lower part way through), this is the likely cause. Set $1=255 so the motors always hold (Beaver asks when you connect), and close other programs while carving so the computer keeps up.`);
  }
  /** Try each way of starting a spindle, ask whether it turns, and keep the one that works. */
  async spindleTest() {
    const app = this.app, ctl = app.ctl;
    if (!ctl.transport || !ctl.ready) { alertDialog('Connect the machine first', 'Click Connect at the top right, then run the spindle test.'); return; }
    if (ctl.job) { toast('Finish or stop the carve first.', 'warn'); return; }
    if (ctl.state === 'Alarm') { alertDialog('The machine is locked', 'Click Home, or Unlock if it has no limit switches, then run the spindle test.'); return; }
    const st = ctl.fw.settings || {}, D = this.device;
    const sMax = +st[30] > 0 ? +st[30] : (+D.sMax || 1000);
    const rpm = +this.rpmIn?.value || +this.O.rpm || 10000;
    const S = Math.max(1, Math.round(Math.min(1, rpm / (+D.spindleMaxRpm || 12000)) * sMax));
    const tries = ['speed', 'sfirst', 'onoff'].map(mode => ({ mode, lines: cam.spindleOnLines(mode, S) }));
    const results = [`Beaver ${document.querySelector('meta[name="beaver-version"]')?.content || ''} · ${ctl.fw.type.toUpperCase()} ${ctl.fw.version || '?'} · $30=${st[30] ?? '?'} $31=${st[31] ?? '?'} $32=${st[32] ?? '?'} · ${rpm} rpm → S${S}`];
    let closed = false, answer = null;
    const log = h('ol', { class: 'sp-log' }), ask = h('div', { class: 'sp-ask' }), info = h('div', {});
    const showInfo = () => {
      const s = ctl.fw.settings || {};
      info.replaceChildren(h('p', { class: 'msg muted' }, `Controller: ${ctl.fw.type.toUpperCase()} ${ctl.fw.version || ''} · top spindle value $30 = ${s[30] ?? 'not reported'} · laser mode $32 = ${s[32] ?? 'not reported'}`));
      if (+s[32] === 1) {
        const off = h('button', { class: 'btn small primary', type: 'button' }, 'Switch laser mode off ($32=0)');
        off.onclick = async () => { off.disabled = true; const r = await ctl.sendLine('$32=0'); await ctl.request('$$', 4000, { silent: true }).catch(() => null); results.push(`$32=0: ${r.ok ? 'ok' : r.error}`); showInfo(); };
        info.append(h('div', { class: 'rt-check warn' }, '⚠ Laser mode is on ($32=1). The controller then runs the spindle only during cutting moves, so it stands still in this test and when a carve starts. For a router, switch it off. (Switch it back on with $32=1 in the Console before you use a laser module.) ', off));
      }
    };
    showInfo();
    const body = h('div', {}, h('p', { class: 'msg' }, 'Beaver tries each way of starting a spindle, one at a time, and asks you whether it turns. Keep the bit clear of the material and your hands away from it.'), info, log, ask);
    modal({ title: 'Spindle test', width: 600, body, buttons: [{ label: 'Close' }], onClose: () => { closed = true; if (answer) answer(null); if (ctl.transport && !ctl.job) ctl.sendLine('M5'); } });
    const btn = (label, fn, cls = '') => { const b = h('button', { class: 'btn ' + cls, type: 'button' }, label); b.onclick = fn; return b; };
    const start = btn('Start the test', null, 'primary');
    await new Promise(res => { start.onclick = res; ask.replaceChildren(start); answer = () => res(); });
    if (closed) return;
    for (const t of tries) {
      if (closed || !ctl.transport) return;
      const li = h('li', {}, h('code', {}, t.lines.join(', then ')), ' … ');
      log.append(li); ask.replaceChildren(h('p', { class: 'muted' }, 'Sending…'));
      let refused = null;
      for (const line of t.lines) { const r = await ctl.sendLine(line); if (!r.ok) { refused = r.error || 'no answer'; break; } }
      if (closed) return;
      if (refused) { li.append(h('span', { class: 'sp-bad' }, `refused: ${refused}`)); results.push(`${t.lines.join(' / ')}: refused (${refused})`); await ctl.sendLine('M5'); continue; }
      li.append('accepted. ');
      const spinning = await new Promise(res => { answer = res; ask.replaceChildren(h('p', { class: 'msg' }, h('b', {}, 'Is the spindle turning now?')), h('div', { class: 'row gap' }, btn('Yes, it is turning', () => res(true), 'primary'), btn('No', () => res(false)))); });
      answer = null;
      if (closed || spinning === null) return;
      await ctl.sendLine('M5');
      li.append(h('span', { class: spinning ? 'sp-good' : 'sp-bad' }, spinning ? 'the spindle turned' : 'the spindle did not turn'));
      results.push(`${t.lines.join(' / ')}: accepted, spindle ${spinning ? 'turned' : 'did not turn'}`);
      if (spinning) {
        this.setSpindleMode(t.mode);
        ask.replaceChildren(h('p', { class: 'msg sp-good' }, `Found it. Beaver will start your spindle with ${t.lines.join(', then ')}. Click Close, then Carve.`));
        return;
      }
    }
    const copy = btn('Copy the results', async () => { try { await navigator.clipboard.writeText(results.join('\n')); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the text above and copy it'; } });
    ask.replaceChildren(
      h('p', { class: 'msg' }, h('b', {}, 'None of these started the spindle. '), 'If it has its own power switch, choose the button below. Otherwise check that the spindle is plugged into the controller and powered, and send these results to whoever helps you with Beaver:'),
      h('textarea', { class: 'sp-results', readonly: true, rows: 5 }, results.join('\n')),
      h('div', { class: 'row gap' }, btn('My spindle has its own switch', () => { this.setSpindleMode('hand'); ask.replaceChildren(h('p', { class: 'msg sp-good' }, 'Done. When you click Carve, Beaver reminds you to switch the spindle on.')); }, 'primary'), copy));
  }
  /** Change how the spindle is started, save it, and rewrite the current job's G-code to match. */
  setSpindleMode(mode) {
    this.app.setRouterDevice({ ...this.device, spindle: mode });
    this.rewriteGcode();
    const label = { speed: 'Beaver starts the spindle at the set speed', onoff: 'Beaver starts the spindle with "M3" (no speed)', hand: 'You switch the spindle on and off yourself' }[mode];
    toast(`${label}. You can change this in Router settings.`, 'info', 7000);
  }

  // ============================================================ settings
  deviceSettings() {
    const app = this.app, D = structuredClone(this.device);
    const f = form([
      { type: 'heading', label: 'Machine' },
      { key: 'name', label: 'Profile name', type: 'text' },
      { key: 'width', label: 'Work area X', type: 'len', min: 10 },
      { key: 'height', label: 'Work area Y', type: 'len', min: 10 },
      { key: 'zTravel', label: 'Z travel', type: 'len', min: 5 },
      { key: 'homing', label: 'Machine has limit switches (homing with $H)', type: 'check' },
      { key: 'homeOnConnect', label: 'Home when connecting', type: 'check', show: o => o.homing },
      { type: 'heading', label: 'Spindle and controller' },
      { key: 'spindleMaxRpm', label: 'Spindle top speed (rpm)', type: 'number', min: 100, int: true },
      { key: 'spindle', label: 'Spindle on/off', type: 'select', options: cam.SPINDLE_MODES },
      { key: 'sMax', label: 'S value at top speed ($30)', type: 'number', min: 1, int: true, show: o => o.spindle !== 'hand' && o.spindle !== 'onoff' },
      { key: 'baud', label: 'Baud rate', type: 'select', numeric: true, options: [[115200, '115200'], [250000, '250000'], [57600, '57600'], [9600, '9600']] },
      { key: 'transfer', label: 'Sending', type: 'select', options: { buffered: 'Buffered (fast)', sync: 'One line at a time (safest)' } },
      { key: 'rxBuffer', label: 'Controller buffer (bytes)', type: 'number', int: true, min: 16, max: 1024 },
      { key: 'unlockAfterStop', label: 'Unlock automatically after Stop', type: 'check' },
      { key: 'returnToStart', label: 'Go back to the start position after a carve (ready to carve again)', type: 'check' },
      { key: 'returnToOrigin', label: 'End saved programs at X0 Y0', type: 'check' },
      { type: 'heading', label: 'Z axis (keeps the depth exact)' },
      { type: 'note', label: () => { const st = this.app.ctl.fw?.settings || {}; return this.app.ctl.fw?.type !== 'grbl' || st[1] === undefined ? 'Motors holding ($1): connect the machine to check.' : +st[1] === 255 ? 'Motors holding ($1=255): the motors keep their position all the time, so the head cannot slip lower.' : `⚠ Motors let go when the machine stops ($1=${st[1]}): the head can slip a little lower at each stop, which leaves steps in a carving.`; }, warn: () => { const st = this.app.ctl.fw?.settings || {}; return st[1] !== undefined && +st[1] !== 255; } },
      { type: 'button', label: 'Keep the motors holding ($1=255)', onClick: async (o, root) => { await this.setMotorHold(); root.refresh?.(); }, show: () => { const st = this.app.ctl.fw?.settings || {}; return this.app.ctl.fw?.type === 'grbl' && st[1] !== undefined && +st[1] !== 255; } },
      { key: 'zLiftFeed', label: 'Lift and lower speed', type: 'speed', min: 10, help: 'Every Z move between cuts runs at this speed instead of full speed, so the Z motor does not slip and leave the bit deeper.' },
      { key: 'hopZ', label: 'Lift between cuts', type: 'len', min: 0.5, help: 'How high above the material the bit lifts to move to the next cut (5 mm unless you change it). Beaver lifts exactly this high. Raise it if the bit catches clamps or a board that is not flat; each lift costs a little time. At the start the bit goes to the higher of this and the safe height.' },
      { key: 'rideZ', label: 'Clearance over uncut wood', type: 'len', min: 0.1, max: 5, help: 'While carving in lines, the bit skips short stretches that stay uncut (white parts of a picture) by riding this far above the wood instead of lifting all the way (1 mm unless you change it). Raise it if the bit marks the surface there; lower it to save a little time.' },
      { key: 'endLift', label: 'Lift when finished', type: 'len', min: 1, help: 'When a carve is done, the bit goes straight up this high above the material (10 mm unless you change it) before the head moves back to the start.' },
      { type: 'heading', label: 'Speeds (for time estimates)' },
      { key: 'rapid', label: 'X/Y top speed', type: 'speed', min: 1 },
      { key: 'zRate', label: 'Z top speed', type: 'speed', min: 1 },
      { key: 'accel', label: 'X/Y acceleration (mm/s²)', type: 'number', min: 1 },
      { key: 'zAccel', label: 'Z acceleration (mm/s²)', type: 'number', min: 1 },
      { type: 'heading', label: 'Touch plate (Probe Z)' },
      { key: 'probe.plate', label: 'Plate thickness', type: 'len', min: 0 },
      { key: 'probe.maxTravel', label: 'Search distance', type: 'len', min: 1 },
      { key: 'probe.feed', label: 'Probe speed', type: 'speed', min: 1 },
      { key: 'probe.retract', label: 'Lift after touching', type: 'len', min: 0 },
      { type: 'heading', label: 'Jogging' },
      { key: 'jog.feed', label: 'X/Y jog speed', type: 'speed', min: 1 },
      { key: 'jog.zFeed', label: 'Z jog speed', type: 'speed', min: 1 },
    ], D, { prefs: app.prefs });
    const note = h('div', { class: 'form-note' });
    const detect = h('button', { class: 'btn', type: 'button' }, icon('device', 14), ' Read settings from the machine');
    detect.onclick = async () => {
      if (!app.ctl.transport) { note.textContent = 'Connect to the machine first.'; return; }
      try {
        const r = await app.ctl.detect();
        if (r.width) D.width = r.width; if (r.height) D.height = r.height; if (r.zTravel) D.zTravel = r.zTravel;
        if (r.maxSpeed) D.rapid = r.maxSpeed; if (r.zRate) D.zRate = r.zRate; if (r.accel) D.accel = r.accel; if (r.zAccel) D.zAccel = r.zAccel;
        if (r.sMax) D.sMax = r.sMax; if (r.homing !== undefined) D.homing = r.homing;
        f.refresh();
        note.textContent = `GRBL ${r.version}: work area ${D.width} × ${D.height} × ${D.zTravel} mm, homing ${D.homing ? 'on' : 'off'} ($22), spindle S range 0–${D.sMax} ($30).`;
      } catch (e) { note.textContent = 'Could not read settings: ' + e.message; }
    };
    const reset = h('button', { class: 'btn', type: 'button', onclick: () => { Object.assign(D, defaultRouterDevice()); f.refresh(); } }, 'C4 Pro defaults');
    modal({
      title: 'Router settings', width: 520, className: 'tall',
      body: h('div', {}, h('div', { class: 'row gap' }, detect, reset), note, f),
      buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: () => { app.setRouterDevice(D); this.limitStock('stockW'); this.limitStock('stockH'); this.changed(); this.refresh(); } }],
    });
  }

  onKey(e) {
    // arrow keys jog X/Y, Page Up/Down jog Z (when connected and idle)
    const ctl = this.app.ctl; if (!ctl.transport || ctl.job) return false;
    const map = { ArrowLeft: [-1, 0, 0], ArrowRight: [1, 0, 0], ArrowUp: [0, 1, 0], ArrowDown: [0, -1, 0], PageUp: [0, 0, 1], PageDown: [0, 0, -1] };
    const m = map[e.key]; if (!m) return false;
    e.preventDefault(); this.jog(...m); return true;
  }
}

// ---------------------------------------------------------------- carve wizard
class CarveWizard {
  constructor(ws) { this.ws = ws; this.app = ws.app; this.i = 0; this.done = {}; }
  steps() {
    const ws = this.ws, ctl = this.app.ctl, j = ws.job, O = j.O || ws.O, d = ws.device;
    const conn = !!ctl.transport;
    const btn = (label, fn, cls = '') => h('button', { class: 'btn ' + cls, type: 'button', onclick: async () => { await fn(); this.render(); } }, label);
    const check = (key, label) => { const c = h('input', { type: 'checkbox', checked: !!this.done[key] }); c.onchange = () => { this.done[key] = c.checked; this.render(); }; return h('label', { class: 'check wz-check' }, c, ' ' + label); };
    const miniJog = (z = false) => {
      const st = z ? [0.05, 0.1, 0.5, 1, 5] : [0.5, 1, 10, 50];
      const sel = h('select', {}, ...st.map(v => h('option', { value: v }, v + ' mm'))); sel.value = String(z ? 1 : 10);
      const J = d.jog || {};
      const mv = (dx, dy, dz) => () => ctl.jog(dx * +sel.value, dy * +sel.value, dz * +sel.value, dz ? (+J.zFeed || 400) : (+J.feed || 1500));
      const b = (t, f) => h('button', { class: 'btn jogb', type: 'button', onclick: f }, t);
      return h('div', { class: 'wz-jog' }, z
        ? h('div', { class: 'row gap' }, b('Z ▲', mv(0, 0, 1)), b('Z ▼', mv(0, 0, -1)), sel)
        : h('div', { class: 'row gap' }, h('div', { class: 'jog small' }, h('span'), b('↑', mv(0, 1, 0)), h('span'), b('←', mv(-1, 0, 0)), h('span'), b('→', mv(1, 0, 0)), h('span'), b('↓', mv(0, -1, 0)), h('span')), h('div', { class: 'col gap' }, b('Z ▲', mv(0, 0, 1)), b('Z ▼', mv(0, 0, -1)), sel)));
    };
    const pos = h('div', { class: 'wz-pos' }, conn ? `Now at  X ${ctl.wpos.x.toFixed(2)}  Y ${ctl.wpos.y.toFixed(2)}  Z ${ctl.wpos.z.toFixed(2)}` : '');
    const xy0 = O.origin === 'material' || !O.origin ? 'the lower-left (front-left) corner of the material' : cam.ORIGINS[O.origin].toLowerCase() + ' of the design';
    return [
      { key: 'connect', title: 'Connect to the machine', ok: () => conn,
        body: () => h('div', {}, h('p', {}, conn ? `Connected to ${ctl.transport.name}.` : 'Switch the C4 Pro on, plug in the USB cable and connect.'),
          conn ? null : h('div', { class: 'row gap' }, btn('Connect', () => ws.toggleConnect(false), 'primary'), btn('Use the simulator', () => ws.toggleConnect(true)))) },
      { key: 'secure', title: 'Secure your material', ok: () => this.done.secure,
        body: () => h('div', {}, h('p', {}, `Clamp your ${cam.MATERIALS[O.material]?.name.toLowerCase() || 'material'} (${fmtNum(O.stockW, 1)} × ${fmtNum(O.stockH, 1)} × ${fmtNum(O.thickness, 1)} mm) flat on the bed. Keep clamps away from the carving area and below the bit's travel.`), check('secure', 'The material is clamped and the bed is clear')) },
      { key: 'bit', title: 'Install the bit', ok: () => this.done.bit,
        body: () => h('div', {}, h('p', {}, `Fit the ${cam.toolLabel(O.tool)} in the spindle collet and tighten it firmly.`), check('bit', 'The correct bit is installed')) },
      { key: 'home', title: 'Home the machine (optional)', ok: () => true,
        body: () => h('div', {}, h('p', {}, d.homing ? 'Homing drives each axis to its limit switch so the machine knows where it is. If your C4 Pro has no limit switches, skip this step.' : 'This machine is set up without limit switches, so homing is skipped.'),
          d.homing ? h('div', { class: 'row gap' }, btn('Home now', async () => { await ctl.home(); }), btn('Unlock (skip homing)', () => ctl.unlock())) : null, h('p', { class: 'muted' }, `State: ${ctl.state}`)) },
      { key: 'xy', title: 'Set X and Y zero', ok: () => this.done.xy,
        body: () => h('div', {}, h('p', {}, `Jog the bit so its tip is exactly over ${xy0}.`), miniJog(), pos,
          h('div', { class: 'row gap' }, btn('Set X/Y zero here', () => { ctl.zero('XY'); this.done.xy = true; }, 'primary'), this.done.xy ? h('span', { class: 'ok' }, '✓ X/Y zero set') : null)) },
      { key: 'z', title: 'Set Z zero on the material surface', ok: () => this.done.z,
        body: () => h('div', {}, h('p', {}, 'Use the touch plate, or lower the bit until it just pinches a sheet of paper on the material, then set Z zero.'),
          h('div', { class: 'row gap' }, btn('Probe with the touch plate…', async () => { const r = await ws.probe(); if (r && r.ok) this.done.z = true; }, 'primary')),
          h('p', { class: 'muted' }, 'Paper method:'), miniJog(true), pos,
          h('div', { class: 'row gap' }, btn('Set Z zero here', () => { ctl.zero('Z'); this.done.z = true; }), this.done.z ? h('span', { class: 'ok' }, '✓ Z zero set') : null)) },
      { key: 'go', title: 'Ready to carve', ok: () => true,
        body: () => h('div', {}, h('table', { class: 'wz-sum' },
          ...[['File', j.name], ['Carving time', '≈ ' + formatDuration(j.est.seconds)], ['Deepest cut', fmtNum(-j.tp.cutBounds.minZ, 2) + ' mm'], ...(j.O ? [['Passes', ws.passNote.textContent.split('. Safe')[0]]] : []), ['Bit', cam.toolLabel(O.tool)], ['Feed / plunge', `${O.feed} / ${O.plunge} mm/min`], ['Spindle', `${O.rpm} rpm`]].map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', {}, h('b', {}, v))))),
          ...(j.fromFile ? [] : (ws.checks || []).filter(c => c.level === 'warn' || c.level === 'danger').map(c => h('div', { class: 'rt-check ' + c.level }, (c.level === 'warn' ? '⚠ ' : '⛔ ') + c.msg))),
          h('p', {}, 'The bit lifts to the safe height, the spindle starts, and carving begins.')) },
    ];
  }
  open() {
    if (!this.ws.job) return;
    this.body = h('div', { class: 'wizard' });
    this.m = modal({ title: 'Carve — step by step', width: 680, body: this.body, buttons: [], className: 'wz' });
    this.app.ctl.addEventListener('status', this.onStatus = () => { if (this.body.isConnected) this.refreshPos(); else this.app.ctl.removeEventListener('status', this.onStatus); });
    const ctl = this.app.ctl;
    if (ctl.transport) this.i = 1;
    this.render();
  }
  refreshPos() { const p = this.body.querySelector('.wz-pos'); const c = this.app.ctl; if (p && c.transport) p.textContent = `Now at  X ${c.wpos.x.toFixed(2)}  Y ${c.wpos.y.toFixed(2)}  Z ${c.wpos.z.toFixed(2)}`; }
  render() {
    const steps = this.steps(), s = steps[this.i];
    const nav = h('ol', { class: 'wz-steps' }, ...steps.map((st, k) => h('li', { class: (k === this.i ? 'on ' : '') + (k < this.i || (st.ok() && k !== this.i && st.key !== 'go') ? 'done' : '') }, st.title)));
    const back = h('button', { class: 'btn', type: 'button', disabled: this.i === 0 }, 'Back'); back.onclick = () => { this.i--; this.render(); };
    const last = this.i === steps.length - 1;
    const next = h('button', { class: 'btn ' + (last ? 'go' : 'primary'), type: 'button', disabled: !s.ok() }, last ? 'Start carving' : 'Next');
    next.onclick = () => {
      if (last) { this.close(); this.ws.carve(); return; }
      this.i++; this.render();
    };
    const skip = h('a', { href: '#', class: 'muted' }, 'Skip');
    skip.onclick = e => { e.preventDefault(); this.i = Math.min(steps.length - 1, this.i + 1); this.render(); };
    this.body.replaceChildren(nav, h('div', { class: 'wz-main' }, h('h3', {}, s.title), s.body(), h('div', { class: 'wz-nav row gap' }, back, h('span', { class: 'grow' }), s.key !== 'go' && s.key !== 'connect' ? skip : null, next)));
  }
  close() { this.m.close(null); }
}

// ---------------------------------------------------------------- sources
/** A copy of the source turned 90° (dir 1 = clockwise as seen on screen, -1 = anticlockwise). */
export function rotateSource(src, dir) {
  const cw = dir > 0, out = { ...src, turns: ((src.turns || 0) + (cw ? 1 : 3)) % 4, aspect: 1 / src.aspect };
  if (src.kind === 'image') {
    const { w, h: H } = src;                                        // row 0 is the top of the picture
    const turn = gray => { const g = new Float32Array(w * H); for (let y = 0; y < w; y++) for (let x = 0; x < H; x++) g[y * H + x] = cw ? gray[(H - 1 - x) * w + y] : gray[x * w + (w - 1 - y)]; return g; };
    Object.assign(out, { gray: turn(src.gray), w: H, h: w, pw: src.ph, ph: src.pw });
    if (src.grayInk) out.grayInk = turn(src.grayInk);
    // colour layers: the picture copy (4 values a pixel) and the colour of each pixel
    const turnN = (a, w, H, n, T) => { const g = new T(w * H * n); for (let y = 0; y < w; y++) for (let x = 0; x < H; x++) { const s = (cw ? (H - 1 - x) * w + y : x * w + (w - 1 - y)) * n, d = (y * H + x) * n; for (let c = 0; c < n; c++) g[d + c] = a[s + c]; } return g; };
    if (src.lrgba) Object.assign(out, { lrgba: turnN(src.lrgba, src.lw, src.lh, 4, Uint8ClampedArray), lw: src.lh, lh: src.lw, shade: undefined });
    if (src.layers) out.layers = { ...src.layers, labels: turnN(src.layers.labels, src.layers.w, src.layers.h, 1, Uint8Array), w: src.layers.h, h: src.layers.w };
  } else {
    const W = src.natW, H = src.natH;                              // Y up, origin at the lower left
    out.polys = src.polys.map(p => ({ ...p, pts: p.pts.map(([x, y]) => cw ? [y, W - x] : [H - y, x]) }));
    Object.assign(out, { natW: H, natH: W });
  }
  if (src.thumb && typeof document !== 'undefined') {
    const t = src.thumb, tw = t.naturalWidth || t.width, th = t.naturalHeight || t.height;
    const k = Math.min(1, 480 / Math.max(tw, th)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(th * k)); c.height = Math.max(1, Math.round(tw * k));
    const g = c.getContext('2d');
    g.translate(c.width / 2, c.height / 2); g.rotate(cw ? Math.PI / 2 : -Math.PI / 2);
    g.drawImage(t, -tw * k / 2, -th * k / 2, tw * k, th * k);
    out.thumb = c;
  }
  return out;
}
/** Draw a drawing as a picture, sharp at 300 dpi or more (3600 px on its long side), and read it like one. */
async function svgPictureSource(name, text, size) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), root = doc.documentElement;
  if (root.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) throw new Error('This SVG file could not be read.');
  const wmm = +size?.w || 100, hmm = +size?.h || 100;
  // a drawing sized in real units (mm, cm, inches, points) opens at that size; one in screen pixels fills the material
  const real = /^\s*[\d.]+\s*(mm|cm|in|pt|pc)\s*$/i.test(root.getAttribute('width') || '');
  if (!root.getAttribute('viewBox')) {
    // without a viewBox, the drawing's own units are pixels: keep its whole area when drawing it bigger
    root.setAttribute('viewBox', `0 0 ${(wmm / 25.4 * 96).toFixed(3)} ${(hmm / 25.4 * 96).toFixed(3)}`);
  }
  const long = 3600, pw = wmm >= hmm ? long : Math.max(1, Math.round(long * wmm / hmm)), ph = wmm >= hmm ? Math.max(1, Math.round(long * hmm / wmm)) : long;
  root.setAttribute('width', String(pw)); root.setAttribute('height', String(ph));
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(doc));
  const src = await pictureSource(name, url);
  return Object.assign(src, { natW: real ? wmm : undefined, aspect: wmm / hmm, svgFile: true, svgAs: 'picture' });
}

function fakeDoc() { const assets = {}; let n = 0; return { assets, addAsset(url) { const id = 'a' + (n++); assets[id] = url; return id; } }; }

async function pictureSource(name, dataURL) {
  const im = await loadImageElement(dataURL);
  // colour gradients? (looked for on a small copy; the full shading is worked out when a shaded 3D carving needs it)
  const ks = Math.min(1, 600 / Math.max(im.naturalWidth, im.naturalHeight)), sw = Math.max(1, Math.round(im.naturalWidth * ks)), sh = Math.max(1, Math.round(im.naturalHeight * ks));
  const cs = document.createElement('canvas'); cs.width = sw; cs.height = sh;
  const gs = cs.getContext('2d', { willReadFrequently: true }); gs.drawImage(im, 0, 0, sw, sh);
  const gradient = toShade(gs.getImageData(0, 0, sw, sh).data, sw, sh).gradient;
  let w = im.naturalWidth, hgt = im.naturalHeight;
  const k = Math.min(1, 3600 / Math.max(w, hgt));   // enough for 300 dpi on designs up to about 300 mm
  w = Math.max(1, Math.round(w * k)); hgt = Math.max(1, Math.round(hgt * k));
  const c = document.createElement('canvas'); c.width = w; c.height = hgt;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, hgt); g.drawImage(im, 0, 0, w, hgt);
  const rgba = g.getImageData(0, 0, w, hgt).data;
  const gray = toGray(rgba, w, hgt), grayInk = toInk(rgba, w, hgt), lineArt = looksLikeLineArt(rgba);
  // colour layers: up to 3000 px, see-through parts kept
  const kl = Math.min(1, 3000 / Math.max(w, hgt)), lw = Math.max(1, Math.round(w * kl)), lh = Math.max(1, Math.round(hgt * kl));
  const cl = document.createElement('canvas'); cl.width = lw; cl.height = lh;
  const gl = cl.getContext('2d', { willReadFrequently: true }); gl.drawImage(im, 0, 0, lw, lh);
  const lrgba = gl.getImageData(0, 0, lw, lh).data;
  const thumb = h('img', { src: dataURL, alt: name });
  return { kind: 'image', name, gray, grayInk, lineArt, gradient, lrgba, lw, lh, w, h: hgt, pw: im.naturalWidth, ph: im.naturalHeight, aspect: w / hgt, thumb, natW: im.naturalWidth * 25.4 / 96 };
}

function vectorSource(name, r) {
  // like a laser program: every colour of the drawing (the line colour before the fill colour) is a layer
  const polys = [];
  const walk = (s, m) => {
    if (s.type === 'group') { for (const c of s.children || []) walk(c, m ? geomMul(m, s.m) : s.m); return; }
    for (const p of worldPolys(s, m, 0.02)) if (p.pts.length > 1) polys.push({ closed: p.closed, pal: s.layer | 0, pts: p.pts.map(([x, y]) => [x, -y]) });
  };
  for (const s of r.shapes) walk(s, null);
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const p of polys) for (const [x, y] of p.pts) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; }
  const natW = Math.max(1, c - a), natH = Math.max(1, d - b);
  // the colours in palette order, as the layer list
  const pals = [...new Set(polys.map(p => p.pal))].sort((x, y) => x - y), seen = {};
  const colors = pals.map(pal => {
    const rgb = hexToRgb(PALETTE[pal] || '#000000'), base = colorName(...rgb);
    seen[base] = (seen[base] || 0) + 1;
    const mine = polys.filter(p => p.pal === pal);
    return { pal, rgb, name: seen[base] > 1 ? `${base} ${seen[base]}` : base, count: mine.length, closed: mine.filter(p => p.closed).length };
  });
  const norm = polys.map(p => ({ closed: p.closed, li: pals.indexOf(p.pal), pts: p.pts.map(([x, y]) => [x - a, y - b]) }));
  // thumbnail: each colour's shapes filled lightly and drawn in its colour
  const cv = document.createElement('canvas'), S = 240 / Math.max(natW, natH);
  cv.width = Math.max(1, Math.round(natW * S)); cv.height = Math.max(1, Math.round(natH * S));
  const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
  colors.forEach((col, li) => {
    g.beginPath();
    for (const p of norm) if (p.li === li) { p.pts.forEach(([x, y], i) => (i ? g.lineTo : g.moveTo).call(g, x * S, cv.height - y * S)); if (p.closed) g.closePath(); }
    const rgb = col.rgb.join(',');
    if (col.closed) { g.fillStyle = colors.length > 1 ? `rgba(${rgb},0.45)` : '#222'; g.fill('evenodd'); }
    g.strokeStyle = `rgb(${rgb})`; g.lineWidth = colors.length > 1 ? 1.5 : 1; g.stroke();
  });
  return { kind: 'vector', name, polys: norm, natW, natH, aspect: natW / natH, thumb: cv, warnings: r.warnings || [], layers: { vector: true, colors } };
}

export function routerGuide() {
  const body = h('div', { class: 'guide' });
  body.innerHTML = `
    <h3>Carving with the AtomStack C4 Pro CNC router</h3>
    <ol>
      <li><b>Material</b> — pick what you are carving (wood, aluminium, ceramic tile, acrylic, mild steel and more) and type its width, length and depth (thickness). It must fit the 400 × 400 mm work area.</li>
      <li><b>Bit and speeds</b> — choose the bit in the spindle and how many flutes it has. Beaver suggests starting feeds and speeds that keep the chip load in the safe range, so the bit neither rubs and overheats nor snaps. Change them if you like: each value is checked. A 1/8" ball nose gives smooth 3D carvings; a flat end mill is best for pockets and cut-outs; V-bits for fine engraving and steel; a diamond bit for tile.</li>
      <li><b>Picture</b> — open any JPG, PNG, BMP, GIF, WebP, SVG or DXF (or drag it onto the window, or paste it), or click <b>Text</b> to type words in any installed font: they are carved like hand-carved lettering.</li>
      <li><b>What to carve</b> — 3D carving turns brightness into depth (dark = deep); its <b>Hand carved</b> style cuts letters and shapes in with V walls meeting in a crease down the middle. Carve out, Engrave lines, Cut out and Cut inside use the picture's dark shapes.</li>
      <li><b>Size and depth</b> — set how big and how deep. <b>Passes</b> splits the depth into several shallow passes so the bit never goes too deep at once: leave it on Automatic, or choose the number of passes yourself.</li>
      <li><b>Check the 3D preview</b> — drag to orbit, right-drag to pan, scroll to zoom. Use Top (X/Y), Front (X/Z) and Side (Y/Z) for flat views, and Play to watch the bit move.</li>
      <li><b>Save .nc</b> to keep the G-code, or click <b>Carve</b> to run it.</li>
    </ol>
    <h3>Zero and homing</h3>
    <p><b>Home</b> sends <code>$H</code>: each axis runs to its limit switch. It only works when the controller has homing enabled (<code>$22=1</code>) and switches are fitted.
    Without switches, skip homing and just set zero.</p>
    <p><b>Zero X / Y / Z</b> sends <code>G10 L20 P1</code>, which makes the current position zero in the work coordinates. By default X0 Y0 is the <b>front-left corner of your material</b> and Z0 is the <b>top surface</b>.</p>
    <p><b>Probe Z</b> uses a touch plate: put the plate under the bit, clip the lead on, and the bit is lowered slowly with <code>G38.2</code> until it touches. Z zero is set using the plate thickness from Router settings.</p>
    <h3>Safety</h3>
    <p>Clamp the material firmly, keep clamps out of the carving area, wear eye and ear protection, and never leave the machine running unattended. <b>Stop</b> holds the motion, then resets the controller and switches the spindle off.</p>
    <p class="muted">Beaver writes plain, older-style GRBL G-code (G0/G1 only, no arcs or canned cycles, M3/M5 spindle control) that the C4 Pro controller and other GRBL 0.9/1.1 machines accept.</p>`;
  modal({ title: 'CNC router quick start', body, width: 640, className: 'tall' });
}

export { fileFromBlob };
