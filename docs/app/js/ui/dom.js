// Tiny DOM toolkit: element builder, icons, modals, toasts, menus and a schema-driven form builder.
import { ICONS } from './icons.js';

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

export function icon(name, size = 18) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size); s.setAttribute('height', size);
  s.setAttribute('class', 'ico');
  s.innerHTML = ICONS[name] || ICONS.dot;
  return s;
}

export function iconButton(name, title, onClick, extra = {}) {
  return h('button', { class: 'ibtn ' + (extra.class || ''), title, onclick: onClick, 'data-cmd': extra.cmd || name, type: 'button' }, icon(name, extra.size || 18), extra.label ? h('span', {}, extra.label) : null);
}

// ---------- units
export const units = {
  len(prefs) { return prefs.units === 'in' ? { k: 1 / 25.4, label: 'in', dec: 3 } : { k: 1, label: 'mm', dec: 2 }; },
  speed(prefs) { return prefs.speedUnits === 'mm/s' ? { k: 1 / 60, label: 'mm/s', dec: 1 } : { k: 1, label: 'mm/min', dec: 0 }; },
};
export function fmtNum(v, dec = 2) { if (!isFinite(v)) return ''; const r = +(+v).toFixed(dec); return String(Object.is(r, -0) ? 0 : r); }

// ---------- modals
let modalStack = [];
export function modal({ title, body, buttons = [{ label: 'Close', primary: true }], width = 480, onClose, className = '' }) {
  const overlay = h('div', { class: 'modal-overlay' });
  const box = h('div', { class: 'modal ' + className, style: { width: typeof width === 'number' ? width + 'px' : width }, role: 'dialog' });
  const close = (result) => {
    overlay.remove();
    modalStack = modalStack.filter(m => m !== api);
    document.removeEventListener('keydown', onKey, true);
    onClose && onClose(result);
  };
  const footer = h('div', { class: 'modal-footer' });
  for (const b of buttons) {
    const btn = h('button', { class: 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''), type: 'button' }, b.label);
    btn.onclick = async () => { const r = b.onClick ? await b.onClick(api) : undefined; if (r !== false) close(b.value ?? b.label); };
    if (b.left) btn.classList.add('left');
    footer.append(btn);
  }
  const head = h('div', { class: 'modal-head' }, h('span', {}, title), h('button', { class: 'ibtn close-x', title: 'Close', onclick: () => close(null), type: 'button' }, icon('close', 16)));
  box.append(head, h('div', { class: 'modal-body' }, body), footer);
  overlay.append(box);
  overlay.addEventListener('mousedown', e => { if (e.target === overlay) overlay.dataset.down = '1'; });
  overlay.addEventListener('mouseup', e => { if (e.target === overlay && overlay.dataset.down) close(null); overlay.dataset.down = ''; });
  const onKey = e => {
    if (modalStack[modalStack.length - 1] !== api) return;
    if (e.key === 'Escape') { e.stopPropagation(); close(null); }
    if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
      const p = buttons.find(b => b.primary);
      if (p) { e.preventDefault(); footer.querySelector('.primary').click(); }
    }
  };
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  const api = { close, el: box, body, overlay };
  modalStack.push(api);
  setTimeout(() => { const f = box.querySelector('[autofocus], input, select, textarea'); f && f.focus(); }, 0);
  return api;
}
export function anyModalOpen() { return modalStack.length > 0; }

export function confirmDialog(title, message, okLabel = 'OK', danger = false) {
  return new Promise(res => modal({ title, body: h('p', { class: 'msg' }, message), width: 420, buttons: [{ label: 'Cancel', value: false }, { label: okLabel, primary: true, danger, value: true }], onClose: r => res(r === true) }));
}
export function alertDialog(title, message) {
  return new Promise(res => modal({ title, body: typeof message === 'string' ? h('p', { class: 'msg' }, message) : message, width: 460, onClose: () => res() }));
}
export function promptDialog(title, label, value = '') {
  const inp = h('input', { type: 'text', value, autofocus: true, class: 'wide' });
  return new Promise(res => modal({ title, body: h('label', { class: 'field col' }, h('span', {}, label), inp), width: 420, buttons: [{ label: 'Cancel', value: null }, { label: 'OK', primary: true, onClick: () => { inp.dataset.ok = '1'; } }], onClose: () => res(inp.dataset.ok ? inp.value : null) }));
}

// ---------- toasts
export function toast(msg, type = 'info', ms = 3500) {
  let host = document.getElementById('toasts');
  if (!host) { host = h('div', { id: 'toasts' }); document.body.append(host); }
  const t = h('div', { class: 'toast ' + type }, msg);
  host.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, ms);
}

// ---------- dropdown / context menus
let openMenu = null;
export function closeMenus() { if (openMenu) { openMenu.remove(); openMenu = null; } document.querySelectorAll('.menubar .open').forEach(e => e.classList.remove('open')); }
export function showMenu(items, x, y) {
  closeMenus();
  const m = h('div', { class: 'popup-menu' });
  for (const it of items) {
    if (it === '-') { m.append(h('div', { class: 'sep' })); continue; }
    if (it.hidden) continue;
    const row = h('div', { class: 'mi' + (it.disabled ? ' disabled' : '') + (it.checked ? ' checked' : '') },
      h('span', { class: 'chk' }, it.checked ? '✓' : ''), h('span', { class: 'lbl' }, it.label), h('span', { class: 'key' }, keyLabel(it.key)));
    if (!it.disabled) row.onclick = e => { e.stopPropagation(); closeMenus(); it.action && it.action(); };
    m.append(row);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 4) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 4) + 'px';
  openMenu = m;
  return m;
}
document.addEventListener('mousedown', e => { if (openMenu && !openMenu.contains(e.target) && !e.target.closest('.menubar')) closeMenus(); });

// ---------- form builder
const getPath = (o, p) => p.split('.').reduce((a, k) => a == null ? a : a[k], o);
const setPath = (o, p, v) => { const ks = p.split('.'); const last = ks.pop(); const t = ks.reduce((a, k) => (a[k] ??= {}), o); t[last] = v; };

/**
 * schema: [{ key, label, type, options, min, max, step, unit, help, show(obj), disabled(obj), width }]
 * types: number | len | speed | percent | select | check | text | textarea | heading | note | button | range | color
 * opts: { prefs, onChange(key, value, obj), live: boolean (fire on input) }
 */
export function form(schema, obj, opts = {}) {
  const prefs = opts.prefs || { units: 'mm', speedUnits: 'mm/min' };
  const root = h('div', { class: 'form' + (opts.compact ? ' compact' : '') });
  const rows = [];
  for (const f of schema) {
    let row, input, refresh;
    const fire = v => { setPath(obj, f.key, v); opts.onChange && opts.onChange(f.key, v, obj); rows.forEach(r => r.vis && r.vis()); };
    switch (f.type) {
      case 'heading': row = h('div', { class: 'form-heading' }, f.label); break;
      case 'note': {
        const warn = () => !!(typeof f.warn === 'function' ? f.warn(obj) : f.warn);
        row = h('div', { class: 'form-note' + (warn() ? ' warn' : '') }, typeof f.label === 'function' ? f.label(obj) : f.label);
        refresh = () => { if (typeof f.label === 'function') row.textContent = f.label(obj); row.classList.toggle('warn', warn()); };
        break;
      }
      case 'button': row = h('div', { class: 'field' }, h('span'), h('button', { class: 'btn', type: 'button', onclick: () => f.onClick(obj, root) }, f.label)); break;
      case 'check': {
        input = h('input', { type: 'checkbox' });
        input.onchange = () => fire(input.checked);
        refresh = () => { input.checked = !!getPath(obj, f.key); };
        row = h('label', { class: 'field check' }, input, h('span', {}, f.label));
        break;
      }
      case 'select': {
        input = h('select');
        const options = typeof f.options === 'function' ? f.options(obj) : f.options;
        const entries = Array.isArray(options) ? options : Object.entries(options);
        // [label, [[value, text], ...]] entries become <optgroup>s
        for (const [v, l] of entries) input.append(Array.isArray(l) ? h('optgroup', { label: v }, ...l.map(([ov, ol]) => h('option', { value: ov }, ol))) : h('option', { value: v }, l));
        input.onchange = () => { const raw = input.value; fire(f.numeric ? +raw : raw); };
        refresh = () => { input.value = String(getPath(obj, f.key) ?? ''); };
        row = h('label', { class: 'field' }, h('span', {}, f.label), input);
        break;
      }
      case 'text': case 'textarea': {
        input = f.type === 'text' ? h('input', { type: 'text' }) : h('textarea', { rows: f.rows || 4, spellcheck: false });
        input.onchange = () => fire(input.value);
        if (opts.live) input.oninput = () => fire(input.value);
        refresh = () => { input.value = getPath(obj, f.key) ?? ''; };
        row = h('label', { class: 'field' + (f.type === 'textarea' ? ' col' : '') }, h('span', {}, f.label), input);
        break;
      }
      case 'range': {
        input = h('input', { type: 'range', min: f.min ?? 0, max: f.max ?? 100, step: f.step ?? 1 });
        const out = h('output');
        input.oninput = () => { out.textContent = input.value; if (opts.live !== false) fire(+input.value); };
        input.onchange = () => fire(+input.value);
        refresh = () => { input.value = getPath(obj, f.key) ?? 0; out.textContent = input.value; };
        row = h('label', { class: 'field range' }, h('span', {}, f.label), input, out);
        break;
      }
      default: { // number-ish
        const conv = f.type === 'len' ? units.len(prefs) : f.type === 'speed' ? units.speed(prefs) : { k: 1, label: f.unit || (f.type === 'percent' ? '%' : ''), dec: f.dec ?? 3 };
        input = h('input', { type: 'number', step: f.step ?? (f.type === 'len' ? (prefs.units === 'in' ? 0.001 : 0.1) : 'any'), min: f.min, max: f.max });
        const commit = () => {
          let v = parseFloat(input.value);
          if (!isFinite(v)) { refresh(); return; }
          v = v / conv.k;
          if (f.min !== undefined && f.type !== 'len' && f.type !== 'speed') v = Math.max(f.min, v);
          if (f.max !== undefined && f.type !== 'len' && f.type !== 'speed') v = Math.min(f.max, v);
          if (f.int) v = Math.round(v);
          fire(v);
        };
        input.onchange = commit;
        input.onkeydown = e => { if (e.key === 'Enter') { commit(); input.select(); } };
        refresh = () => { const v = getPath(obj, f.key); input.value = v === undefined || v === null || v === '' ? '' : fmtNum(v * conv.k, conv.dec); };
        row = h('label', { class: 'field' }, h('span', {}, f.label), h('span', { class: 'inp-unit' }, input, conv.label ? h('em', {}, conv.label) : null));
      }
    }
    if (f.help) row.title = f.help;
    if (f.id) row.id = f.id;
    const rec = { row, refresh, vis: () => { if (f.show) row.style.display = f.show(obj) ? '' : 'none'; if (f.disabled && input) input.disabled = !!f.disabled(obj); } };
    rows.push(rec);
    root.append(row);
  }
  root.refresh = () => rows.forEach(r => { r.refresh && r.refresh(); r.vis(); });
  root.refresh();
  return root;
}

export function debounce(fn, ms = 150) {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Shortcut text for menus: "Ctrl+Shift+S" on Windows, "⇧⌘S" on a Mac. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');
export function keyLabel(k) {
  if (!k) return '';
  if (!IS_MAC) return k;
  const parts = k.split('+'), key = parts.pop();
  const mods = { Ctrl: '⌘', Shift: '⇧', Alt: '⌥' };
  return ['Ctrl', 'Alt', 'Shift'].filter(m => parts.includes(m)).map(m => mods[m]).sort((a, b) => '⌥⇧⌘'.indexOf(a) - '⌥⇧⌘'.indexOf(b)).join('') + key;
}
