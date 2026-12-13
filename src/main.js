import './styles.css';
import { h, icon, fileDrop, toast, isPdf, isImage } from './ui.js';
import { UserFacingError } from './pdf.js';

export const TOOLS = [
  { id: 'edit', group: 'Edit', name: 'Edit PDF', desc: 'Change existing text, add text, images, shapes, highlights and whiteout.', icon: 'edit', tint: '#0f7a55', load: () => import('./editor/editor.js') },
  { id: 'sign', group: 'Edit', name: 'Fill & Sign', desc: 'Fill in forms and add your signature, drawn, typed or uploaded.', icon: 'sign', tint: '#7c4dcc', load: () => import('./editor/editor.js') },
  { id: 'watermark', group: 'Edit', name: 'Watermark', desc: 'Stamp text over pages, centred or tiled, at any angle.', icon: 'watermark', tint: '#2f6fd6', load: () => import('./tools/watermark.js') },
  { id: 'overlay', group: 'Edit', name: 'Overlay PDF', desc: 'Copy part of a page from one PDF onto pages of another: a letterhead, logo, stamp or signature.', icon: 'layers', tint: '#0e7c99', load: () => import('./tools/overlay.js') },
  { id: 'crop', group: 'Edit', name: 'Crop PDF', desc: 'Cut pages down to the part you need, or trim the white edges automatically.', icon: 'crop', tint: '#8a4fd1', load: () => import('./tools/crop.js') },
  { id: 'page-numbers', group: 'Edit', name: 'Page numbers', desc: 'Number pages with your choice of position and format.', icon: 'numbers', tint: '#c2571a', load: () => import('./tools/pagenumbers.js') },
  { id: 'merge', group: 'Organize', name: 'Merge PDF', desc: 'Combine several PDFs into one, in the order you want.', icon: 'merge', tint: '#d6453d', load: () => import('./tools/merge.js') },
  { id: 'split', group: 'Organize', name: 'Split PDF', desc: 'Pull out page ranges or split into separate files.', icon: 'split', tint: '#d6453d', load: () => import('./tools/split.js') },
  { id: 'organize', group: 'Organize', name: 'Organize pages', desc: 'Reorder, rotate, delete, duplicate and insert pages.', icon: 'organize', tint: '#b7791f', load: () => import('./tools/organize.js') },
  { id: 'rotate', group: 'Organize', name: 'Rotate PDF', desc: 'Turn some or all pages the right way up.', icon: 'rotate', tint: '#b7791f', load: () => import('./tools/organize.js') },
  { id: 'compress', group: 'Optimize', name: 'Compress PDF', desc: 'Shrink file size for email and upload limits.', icon: 'compress', tint: '#14866d', load: () => import('./tools/compress.js') },
  { id: 'jpg-to-pdf', group: 'Convert', name: 'Images to PDF', desc: 'Turn JPG, PNG or WebP images into a single PDF.', icon: 'fileImage', tint: '#c9a227', load: () => import('./tools/img2pdf.js') },
  { id: 'pdf-to-jpg', group: 'Convert', name: 'PDF to images', desc: 'Save every page, or chosen pages, as JPG or PNG.', icon: 'image', tint: '#c9a227', load: () => import('./tools/pdf2img.js') },
];

// Files dropped on the home page are handed to the tool that opens next.
let handoff = null;
export function takeHandoff() {
  const f = handoff;
  handoff = null;
  return f;
}

const app = document.getElementById('app');
let cleanup = null;

function header() {
  return h(
    'header',
    { class: 'topbar' },
    h('a', { class: 'brand', href: '#/' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('span', { class: 'brand-name' }, 'Panna')),
    h('nav', { class: 'topnav' }, ...['edit', 'merge', 'split', 'compress'].map((id) => {
      const t = TOOLS.find((x) => x.id === id);
      return h('a', { href: `#/${t.id}` }, t.name.replace(' PDF', ''));
    })),
    h('span', { class: 'private-pill', title: 'Files are processed on this device. Nothing is uploaded.' }, icon('lock', 14), 'Files stay on your device'),
  );
}

function home() {
  const groups = [...new Set(TOOLS.map((t) => t.group))];
  const drop = fileDrop({
    accept: 'application/pdf,.pdf,image/*',
    multiple: true,
    title: 'Open a PDF to edit',
    hint: 'Drop it here, or choose a tool below. Several PDFs? We’ll merge them. Images? We’ll make a PDF.',
    onFiles: (files) => {
      handoff = files;
      if (files.every(isImage)) location.hash = '#/jpg-to-pdf';
      else if (files.filter(isPdf).length > 1) location.hash = '#/merge';
      else location.hash = '#/edit';
    },
  });
  return h(
    'main',
    { class: 'home' },
    h(
      'section',
      { class: 'hero' },
      h('h1', null, 'Every PDF tool you need,', h('br'), h('em', null, 'without uploading a thing.')),
      h('p', { class: 'lead' }, 'Edit, sign, merge, split, compress and convert PDFs right in your browser. Free, no sign-up, and your files never leave this device.'),
      drop,
      h(
        'ul',
        { class: 'promises' },
        h('li', null, icon('shield', 16), 'Private by design: no server ever sees your files'),
        h('li', null, icon('bolt', 16), 'Fast, with no upload or download wait'),
        h('li', null, icon('check', 16), 'Free, with no sign-up and no watermark on your files'),
      ),
    ),
    ...groups.map((g) =>
      h(
        'section',
        { class: 'tool-group' },
        h('h2', null, g),
        h(
          'div',
          { class: 'tool-grid' },
          TOOLS.filter((t) => t.group === g).map((t) =>
            h(
              'a',
              { class: 'tool-card', href: `#/${t.id}` },
              h('span', { class: 'tile-icon', style: { '--tint': t.tint } }, icon(t.icon, 22)),
              h('span', { class: 'tool-card-name' }, t.name),
              h('span', { class: 'tool-card-desc' }, t.desc),
            ),
          ),
        ),
      ),
    ),
    h('footer', { class: 'foot' }, 'Panna runs entirely in your browser using pdf.js and pdf-lib. Close the tab and your work is gone. Nothing is stored.'),
  );
}

async function route() {
  const id = location.hash.replace(/^#\/?/, '').split('?')[0];
  try {
    cleanup?.();
  } catch (err) {
    console.error('tool cleanup failed', err);
  }
  cleanup = null;
  document.body.classList.remove('editor-mode');
  const tool = TOOLS.find((t) => t.id === id);
  app.replaceChildren(header());
  if (!tool) {
    app.append(home());
    document.title = 'Panna: free, private PDF editor';
    window.scrollTo(0, 0);
    return;
  }
  document.title = `${tool.name} · Panna`;
  const holder = h('div', { class: 'tool-holder' });
  app.append(holder);
  try {
    const mod = await tool.load();
    cleanup = mod.mount(holder, { tool, files: takeHandoff() }) || null;
  } catch (err) {
    console.error(err);
    // After a new release the old tool files are gone from the server, so a tab
    // that was opened before it cannot fetch them. Reload once to pick up the new build.
    const stale = /dynamically imported module|module script|error loading/i.test(String(err?.message));
    let last = 0;
    try {
      last = Number(sessionStorage.getItem('panna-reloaded')) || 0;
    } catch {}
    if (stale && Date.now() - last > 30000) {
      try {
        sessionStorage.setItem('panna-reloaded', String(Date.now()));
        location.reload();
        return;
      } catch {}
    }
    holder.replaceChildren(h('p', { class: 'error-box' }, 'This tool failed to load. Refresh the page and try again.'));
  }
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
window.addEventListener('unhandledrejection', (e) => {
  const err = e.reason;
  if (err instanceof UserFacingError) {
    toast(err.message, 'error', 7000);
    e.preventDefault();
  } else {
    console.error(err);
    toast('Something went wrong. Try again, or try a different file.', 'error');
  }
});
route();
