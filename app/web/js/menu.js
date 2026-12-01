// One menu of actions for the whole app, opened by a right-click or a ⋯ button. An item is
// { label, icon, run, danger, disabled, confirm, key }; '-' splits groups; a falsy item is left out. An item with `confirm`
// ({ title, body, action }) asks in the confirm dialog before it runs; one with `key` also runs on that key while the menu
// is open.
import { confirmAction } from './confirm.js';
const svg = (body) => '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
export const MENU_ICON = {
  branch: svg('<circle cx="3.5" cy="2.8" r="1.3"/><circle cx="3.5" cy="9.2" r="1.3"/><circle cx="8.5" cy="4.2" r="1.3"/><path d="M3.5 4.1v3.8M8.5 5.5c0 2-5 1.4-5 2.4"/>'),
  terminal: svg('<path d="M2 3.5 4.5 6 2 8.5M6 8.5h4"/>'),
  agent: svg('<path d="M6 2.5v7M2.5 6h7"/>'),
  rename: svg('<path d="M7.5 2.5 9.5 4.5 4 10H2V8Z"/>'),
  folder: svg('<path d="M1.5 3.5h3l1 1h5v5h-9Z"/>'),
  tasks: svg('<rect x="1.5" y="1.5" width="9" height="9" rx="2"/><path d="M3.8 6.1 5.3 7.6 8.2 4.6"/>'),
  remove: svg('<path d="M2 3.5h8M4.5 3.5V2h3v1.5M3 3.5l.5 6.5h5l.5-6.5"/>'),
  pin: svg('<path d="M4.5 1.5h3M5 1.5v3L3 7h6L7 4.5v-3M6 7v3.5"/>'),
  read: svg('<path d="M2.5 6.2 4.8 8.5 9.5 3.5"/>'),
  unread: svg('<circle cx="6" cy="6" r="2.5"/>'),
  stop: svg('<rect x="3" y="3" width="6" height="6" rx="1"/>'),
  resume: svg('<path d="M3.5 2.5 9 6l-5.5 3.5Z"/>'),
  send: svg('<path d="M1.5 6h8M6.5 3l3 3-3 3"/>'),
  undo: svg('<path d="M3.5 4.5h4a2.5 2.5 0 0 1 0 5H5M5.5 2.5l-2 2 2 2"/>'),
  // keeps a row without an icon in line with the rows that have one
  none: svg(''),
};

const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const el = Object.assign(document.createElement('div'), { className: 'sg-popover sg-menu', id: 'cmenu', hidden: true, tabIndex: -1 });
el.setAttribute('role', 'menu');
document.body.append(el);
let shown = [];

/** Opens the menu at a point ({ x, y }) or under an element. */
export function openMenu(at, items) {
  shown = items.filter(Boolean).filter((it, i, all) => it !== '-' || (i > 0 && i < all.length - 1 && all[i - 1] !== '-'));
  el.innerHTML = shown.map((it, i) => it === '-' ? '<div class="sg-popover__rule" role="separator"></div>'
    : '<button type="button" role="menuitem" class="sg-menu__item' + (it.danger ? ' sg-menu__item--danger' : '') + '" data-i="' + i + '"' + (it.disabled ? ' disabled' : '') + (it.key ? ' aria-keyshortcuts="' + esc(it.key) + '"' : '') + '>' + (it.icon || '') + '<span>' + esc(it.label) + '</span>' + (it.key ? '<kbd>' + esc(it.key) + '</kbd>' : '') + '</button>').join('');
  const box = at instanceof Element ? at.getBoundingClientRect() : { left: at.x, bottom: at.y };
  el.hidden = false;
  const { width, height } = el.getBoundingClientRect();
  el.style.left = Math.max(4, Math.min(box.left, innerWidth - width - 4)) + 'px';
  el.style.top = Math.max(4, Math.min(box.bottom + (at instanceof Element ? 4 : 0), innerHeight - height - 4)) + 'px';
  const first = el.querySelector('button:not(:disabled)');
  (first || el).focus({ preventScroll: true });
}
export const closeMenu = () => { el.hidden = true; shown = []; };
/** Whether the menu is open on these items, so a caller that waited can redraw it without reopening a closed one. */
export const menuShows = (items) => !el.hidden && shown.length === items.length && shown.every((it, i) => it.label === items[i].label);
/** Opens the menu where a right-click happened; the browser's own menu stays shut. */
export function menuAt(e, items) { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, items); }

el.addEventListener('click', (e) => {
  const b = e.target.closest('[data-i]'), it = b && shown[+b.dataset.i]; if (!it || it.disabled) return;
  choose(it);
});
/** Runs an item, after the confirm dialog when it has one: the same path for a click and for its key. */
async function choose(it) { closeMenu(); if (!it.confirm || (await confirmAction(it.confirm))) it.run(); }
el.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
  const keyed = shown.findIndex((it) => it && it !== '-' && it.key === e.key && !it.disabled);
  if (keyed >= 0) { e.preventDefault(); choose(shown[keyed]); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const all = [...el.querySelectorAll('button:not(:disabled)')], i = all.indexOf(document.activeElement);
  const next = all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]; if (next) next.focus();
});
document.addEventListener('mousedown', (e) => { if (!el.hidden && !el.contains(e.target)) closeMenu(); }, true);
['blur', 'resize'].forEach((type) => window.addEventListener(type, closeMenu));
document.addEventListener('wheel', (e) => { if (!el.contains(e.target)) closeMenu(); }, { capture: true, passive: true });
// the web view's own menu (Back, Forward, Stop) means nothing in an app; text fields and the terminal keep theirs
document.addEventListener('contextmenu', (e) => { if (!e.defaultPrevented && !e.target.closest('input, textarea, [contenteditable], .xterm')) e.preventDefault(); });
