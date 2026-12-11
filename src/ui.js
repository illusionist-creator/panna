// Small DOM + UI helpers shared by every tool.

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

const ICONS = {
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  sign: '<path d="M3 17c3-3 5-9 7-9s-1 9 2 9 3-4 5-4 2 3 4 3"/><path d="M3 21h18"/>',
  merge: '<path d="M8 3v5a4 4 0 0 0 4 4h0a4 4 0 0 1 4 4v5"/><path d="M16 3v5a4 4 0 0 1-4 4"/><path d="m5 18 3 3 3-3"/>',
  split: '<path d="M12 3v18"/><path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/>',
  organize: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
  rotate: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  rotateLeft: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  compress: '<path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="m14 10 7-7"/><path d="m3 21 7-7"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  fileImage: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6"/><circle cx="10" cy="13" r="1.5"/><path d="m20 17-3-3-7 7"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5Z"/><path d="m3 13 9 5 9-5"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
  watermark: '<path d="M12 2.7C9 7 6 10.3 6 14a6 6 0 0 0 12 0c0-3.7-3-7-6-11.3Z"/>',
  numbers: '<path d="M4 9h16"/><path d="M4 15h16"/><path d="M10 3 8 21"/><path d="M16 3l-2 18"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M4 16V5a1 1 0 0 1 1-1h11"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  cursor: '<path d="M4 4l7 17 2.5-7.5L21 11Z"/>',
  text: '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>',
  editText: '<path d="M4 7V4h10v3"/><path d="M9 4v12"/><path d="M6 16h6"/><path d="M14 20l6.5-6.5a1.4 1.4 0 0 0-2-2L12 18v2Z"/>',
  whiteout: '<path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l10-10a1 1 0 0 1 1.4 0l5.6 5.6a1 1 0 0 1 0 1.4L11 21Z"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
  highlight: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  pen: '<path d="M3 21c3-1 5-5 9-9s7-6 9-9"/><path d="M14 4l6 6"/>',
  square: '<rect x="4" y="4" width="16" height="16" rx="1"/>',
  circle: '<circle cx="12" cy="12" r="8.5"/>',
  line: '<path d="M5 19 19 5"/>',
  form: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10"/><path d="M7 13h6"/><path d="M7 17h4"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>',
  redo: '<path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 15-6.7L21 13"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/><path d="M8 11h6"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  blank: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6"/>',
  reverse: '<path d="m3 16 4 4 4-4"/><path d="M7 20V4"/><path d="m21 8-4-4-4 4"/><path d="M17 4v16"/>',
  bold: '<path d="M6 4h8a4 4 0 0 1 0 8H6Z"/><path d="M6 12h9a4 4 0 0 1 0 8H6Z"/>',
  italic: '<path d="M19 4h-9"/><path d="M14 20H5"/><path d="M15 4 9 20"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  sort: '<path d="m3 8 4-4 4 4"/><path d="M7 4v16"/><path d="M11 12h10"/><path d="M11 16h7"/><path d="M11 20h4"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8Z"/>',
  wifiOff: '<path d="M2 2l20 20"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M5 12.9a10 10 0 0 1 5.2-2.8"/><path d="M19 12.9a10 10 0 0 0-2.3-1.7"/><circle cx="12" cy="20" r="1"/>',
};

export function icon(name, size = 18) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return span;
}

export function button(label, opts = {}) {
  const { icon: ic, variant = 'secondary', onClick, title, size, disabled } = opts;
  return h(
    'button',
    {
      class: `btn btn-${variant}${size ? ' btn-' + size : ''}${label ? '' : ' btn-icon'}`,
      type: 'button',
      title: title || (label ? null : opts.ariaLabel),
      'aria-label': label ? null : title || opts.ariaLabel,
      onClick,
      disabled,
    },
    ic ? icon(ic, size === 'sm' ? 16 : 18) : null,
    label ? h('span', null, label) : null,
  );
}

// ---------- file input ----------

export function fileDrop({ accept = 'application/pdf,.pdf', multiple = false, title, hint, onFiles, compact = false }) {
  const input = h('input', { type: 'file', accept, multiple, hidden: true });
  const zone = h(
    'div',
    { class: `drop${compact ? ' drop-compact' : ''}`, tabindex: 0, role: 'button' },
    h('div', { class: 'drop-icon' }, icon('upload', compact ? 20 : 28)),
    h('div', { class: 'drop-title' }, title || (multiple ? 'Choose PDF files' : 'Choose a PDF file')),
    h('div', { class: 'drop-hint' }, hint || 'or drop it here'),
    input,
  );
  const pick = () => input.click();
  zone.addEventListener('click', pick);
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick();
    }
  });
  input.addEventListener('change', () => {
    if (input.files.length) onFiles([...input.files]);
    input.value = '';
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag');
    const files = [...e.dataTransfer.files];
    if (files.length) onFiles(multiple ? files : files.slice(0, 1));
  });
  return zone;
}

export function pickFiles(accept, multiple = false) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, hidden: true });
    input.addEventListener('change', () => resolve([...input.files]));
    input.addEventListener('cancel', () => resolve([]));
    document.body.append(input);
    input.click();
    setTimeout(() => input.remove(), 60000);
  });
}

export async function readBytes(file) {
  return new Uint8Array(await file.arrayBuffer());
}

export function isPdf(file) {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export function isImage(file) {
  return /^image\//.test(file.type) || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name);
}

// ---------- feedback ----------

let toastHost;
export function toast(message, type = 'info', ms = 4200) {
  if (!toastHost) {
    toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const t = h('div', { class: `toast toast-${type}` }, message);
  toastHost.append(t);
  setTimeout(() => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 300);
  }, ms);
}

export function busy(message = 'Working…') {
  const label = h('div', { class: 'busy-label' }, message);
  const bar = h('div', { class: 'busy-bar-fill' });
  const overlay = h(
    'div',
    { class: 'busy' },
    h('div', { class: 'busy-card' }, h('div', { class: 'spinner' }), label, h('div', { class: 'busy-bar' }, bar)),
  );
  document.body.append(overlay);
  return {
    update(msg, fraction) {
      if (msg) label.textContent = msg;
      if (fraction != null) bar.style.width = `${Math.round(fraction * 100)}%`;
    },
    done() {
      overlay.remove();
    },
  };
}

// Yield to the browser so progress text paints during long loops.
export const tick = () => new Promise((r) => setTimeout(r, 0));

export function modal({ title, body, actions = [], wide = false, onClose }) {
  return new Promise((resolve) => {
    const close = (value) => {
      document.removeEventListener('keydown', onKey);
      back.remove();
      onClose?.();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
    };
    const footer = h(
      'div',
      { class: 'modal-actions' },
      actions.map((a) =>
        button(a.label, {
          variant: a.variant || 'secondary',
          onClick: async () => {
            const v = a.value === undefined ? a.label : typeof a.value === 'function' ? await a.value() : a.value;
            if (v !== false) close(v);
          },
        }),
      ),
    );
    const card = h(
      'div',
      { class: `modal${wide ? ' modal-wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h2', null, title), button('', { icon: 'x', variant: 'ghost', title: 'Close', onClick: () => close(null) })),
      h('div', { class: 'modal-body' }, body),
      actions.length ? footer : null,
    );
    const back = h('div', { class: 'modal-back' }, card);
    back.addEventListener('mousedown', (e) => {
      if (e.target === back) close(null);
    });
    document.addEventListener('keydown', onKey);
    document.body.append(back);
    const focusable = card.querySelector('input, textarea, select');
    (focusable || card.querySelector('.modal-actions .btn-primary'))?.focus();
  });
}

// ---------- output ----------

export function download(data, filename, mime = 'application/pdf') {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function baseName(name) {
  return (name || 'document').replace(/\.[^.]+$/, '');
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 2 : 1)} MB`;
}

// ---------- layout used by most tools ----------

export function toolShell({ title, lead, iconName, tint }) {
  const body = h('div', { class: 'tool-body' });
  const root = h(
    'section',
    { class: 'tool' },
    h(
      'header',
      { class: 'tool-head' },
      h('a', { class: 'back', href: '#/' }, icon('arrowLeft', 16), h('span', null, 'All tools')),
      h(
        'div',
        { class: 'tool-title' },
        h('span', { class: 'tile-icon', style: { '--tint': tint } }, icon(iconName, 22)),
        h('div', null, h('h1', null, title), h('p', null, lead)),
      ),
    ),
    body,
  );
  return { root, body };
}

// Labelled form row
export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);
}

export function segmented(options, value, onChange) {
  const wrap = h('div', { class: 'seg', role: 'radiogroup' });
  const render = () => {
    wrap.replaceChildren(
      ...options.map((o) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            'aria-checked': String(o.value === value),
            class: o.value === value ? 'on' : '',
            onClick: () => {
              value = o.value;
              render();
              onChange(value);
            },
          },
          o.label,
        ),
      ),
    );
  };
  render();
  return wrap;
}

// Simple drag-to-reorder for a container whose children carry data-key.
export function sortable(container, onReorder) {
  let dragKey = null;
  container.addEventListener('dragstart', (e) => {
    const item = e.target.closest('[data-key]');
    if (!item) return;
    dragKey = item.dataset.key;
    item.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragKey);
  });
  container.addEventListener('dragend', (e) => {
    e.target.closest('[data-key]')?.classList.remove('dragging');
    container.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    dragKey = null;
  });
  container.addEventListener('dragover', (e) => {
    if (dragKey == null) return;
    e.preventDefault();
    const item = e.target.closest('[data-key]');
    container.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    if (!item || item.dataset.key === dragKey) return;
    const r = item.getBoundingClientRect();
    const horizontal = getComputedStyle(container).display.includes('grid') || getComputedStyle(container).flexDirection === 'row';
    const after = horizontal ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
    item.classList.add(after ? 'drop-after' : 'drop-before');
  });
  container.addEventListener('drop', (e) => {
    if (dragKey == null) return;
    e.preventDefault();
    const item = e.target.closest('[data-key]');
    if (!item || item.dataset.key === dragKey) return;
    const after = item.classList.contains('drop-after');
    onReorder(dragKey, item.dataset.key, after);
  });
}

export function moveKey(list, keyOf, fromKey, toKey, after) {
  const from = list.findIndex((x) => keyOf(x) === fromKey);
  const [moved] = list.splice(from, 1);
  let to = list.findIndex((x) => keyOf(x) === toKey);
  if (after) to += 1;
  list.splice(to, 0, moved);
  return list;
}
