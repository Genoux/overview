// Behaviour for Signal's listbox and palette, which ship as CSS only. Both follow the WAI-ARIA APG combobox: focus
// stays on the field or button that owns the list, and aria-activedescendant names the active option.
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Makes option `index` of `list` active (wrapping around), names it on `owner`, and returns its index, or -1. */
export function activate(owner, list, index, { selectActive = false } = {}) {
  const options = [...list.querySelectorAll('[role="option"]:not([aria-disabled="true"])')];
  const active = options.length ? (index + options.length) % options.length : -1;
  options.forEach((option, at) => {
    option.classList.toggle('is-active', at === active);
    if (selectActive) option.setAttribute('aria-selected', String(at === active));
  });
  if (active < 0) owner.removeAttribute('aria-activedescendant');
  else { owner.setAttribute('aria-activedescendant', options[active].id); options[active].scrollIntoView({ block: 'nearest' }); }
  return active;
}

/* ---------------- dropdowns: a .sg-select > button[role="combobox"] that opens one shared .sg-listbox ---------------- */
// A trigger carries data-select="<name>"; register(name, { options, choose }) says what it lists and what choosing does.
// options() returns [{ value, label, disabled }] with the chosen one marked `selected`.
const selects = new Map();
const list = Object.assign(document.createElement('div'), { className: 'sg-popover sg-listbox', id: 'listbox', hidden: true });
list.setAttribute('role', 'listbox');
document.body.append(list);
let open = null;

export function registerSelect(name, source) { selects.set(name, source); }

/** The trigger's markup: the chosen label in Signal's select well. */
export function selectTrigger(name, label, { id = '', labelledby = '' } = {}) {
  return '<span class="sg-select"><button type="button" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="listbox" data-select="' + esc(name) + '"' +
    (id ? ' id="' + esc(id) + '"' : '') + (labelledby ? ' aria-labelledby="' + esc(labelledby) + ' ' + esc(id) + '"' : '') + '>' + esc(label) + '</button></span>';
}

function show(trigger) {
  const options = selects.get(trigger.dataset.select).options();
  open = { trigger, options, active: Math.max(0, options.findIndex((option) => option.selected)) };
  list.innerHTML = options.map((option, at) => '<div class="sg-listbox__option" role="option" id="listbox-' + at + '" data-at="' + at + '" aria-selected="' + !!option.selected + '"' +
    (option.disabled ? ' aria-disabled="true"' : '') + '>' + esc(option.label) + '</div>').join('');
  const box = trigger.getBoundingClientRect();
  list.style.minWidth = box.width + 'px';
  // measured at the window's corner, so its own width is not squeezed by where it opened last
  list.style.left = '0px'; list.style.top = '0px';
  list.hidden = false;
  const { width, height } = list.getBoundingClientRect(), below = box.bottom + 4;
  list.style.left = (box.left + width > innerWidth - 4 ? Math.max(4, box.right - width) : box.left) + 'px';
  list.style.top = (below + height > innerHeight - 4 ? Math.max(4, box.top - 4 - height) : below) + 'px';
  trigger.setAttribute('aria-expanded', 'true');
  move(0);
}
function hide() {
  if (!open) return;
  open.trigger.setAttribute('aria-expanded', 'false');
  open.trigger.removeAttribute('aria-activedescendant');
  list.hidden = true; open = null;
}
function move(step) {
  const enabled = open.options.map((option, at) => (option.disabled ? -1 : at)).filter((at) => at >= 0);
  const from = enabled.indexOf(open.active);
  open.active = enabled[Math.min(enabled.length - 1, Math.max(0, (from < 0 ? 0 : from) + step))] ?? -1;
  activate(open.trigger, list, enabled.indexOf(open.active));
}
function choose(at) {
  const { trigger, options } = open, option = options[at];
  hide();
  trigger.focus();
  if (option && !option.disabled) selects.get(trigger.dataset.select).choose(option.value);
}

document.addEventListener('click', (e) => {
  const trigger = e.target.closest('[data-select]');
  if (trigger) { const same = open && open.trigger === trigger; hide(); if (!same) show(trigger); return; }
  const option = e.target.closest('#listbox [data-at]');
  if (option && open) { choose(+option.dataset.at); return; }
  if (open && !list.contains(e.target)) hide();
});
document.addEventListener('keydown', (e) => {
  const trigger = e.target.closest && e.target.closest('[data-select]');
  if (!trigger) return;
  if (!open || open.trigger !== trigger) {
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); show(trigger); }
    return;
  }
  const jumps = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity, PageDown: 10, PageUp: -10 };
  if (e.key in jumps) { e.preventDefault(); move(Math.max(-1e6, Math.min(1e6, jumps[e.key]))); return; }
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(open.active); return; }
  // Escape closes the list only, so the dialog around it stays open
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hide(); return; }
  if (e.key === 'Tab') { hide(); return; }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const at = open.options.findIndex((option) => !option.disabled && option.label.toLowerCase().startsWith(e.key.toLowerCase()));
    if (at >= 0) { open.active = at; move(0); }
  }
}, true);
['blur', 'resize'].forEach((type) => window.addEventListener(type, hide));
