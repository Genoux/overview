// Ctrl+K searches everything (projects, sessions, actions) in Signal's palette. "Add project" browses folders on this
// computer or a machine: typing filters the folders of the current one, Enter goes into the highlighted folder,
// Backspace past a "/" goes back up, and "add project" (Ctrl+Enter) adds the folder you are in and opens a terminal there.
import { live, meta, act, where, refreshNow } from './source.js';
import { agentIcon, agentName } from './agents.js';
import { activate, registerSelect, selectTrigger } from './listbox.js';

const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const FOLDER = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 3.5h3l1 1h5v5h-9Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';
const UP = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 9.5v-7M3 5.5l3-3 3 3" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const BOLT = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6.5 1 2.5 7h3l-1 4 4-6h-3Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';
const CROSS = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3 3 9" stroke="currentColor" stroke-width="1.5"/></svg>';

/** Fuzzy match: every query character in order. Returns a score (higher is better) and the matched positions, or null. */
export function fuzzy(query, text) {
  const q = query.toLowerCase(), t = text.toLowerCase();
  if (!q) return { score: 0, at: [] };
  let i = 0, score = 0, prev = -2; const at = [];
  for (let j = 0; j < t.length && i < q.length; j++) {
    if (t[j] !== q[i]) continue;
    score += 1 + (j === prev + 1 ? 3 : 0) + (j === 0 || /[\s/._-]/.test(t[j - 1]) ? 4 : 0);
    at.push(j); prev = j; i++;
  }
  return i === q.length ? { score: score - t.length * 0.01, at } : null;
}
const marked = (text, at) => { const set = new Set(at); return [...text].map((c, i) => (set.has(i) ? '<mark>' + esc(c) + '</mark>' : esc(c))).join(''); };

let hooks = { toast: () => {}, openProject: () => {}, openSession: () => {}, start: async () => null, showOverview: () => {}, openSettings: () => {}, addMachine: () => {}, addTask: () => {}, markAllRead: () => {}, toggleSplit: () => {} };

/** Mounts an overlay with its scrim and remembers what had focus; the returned function closes it and gives focus back. */
function mount(overlay, backdrop) {
  const before = document.activeElement;
  backdrop.hidden = false; overlay.hidden = false;
  return () => {
    if (overlay.contains(document.activeElement)) document.activeElement.blur();
    overlay.hidden = true; backdrop.hidden = true;
    if (before && before.isConnected && before.focus) before.focus();
  };
}

/* ---------------- Ctrl+K ---------------- */
let pal = { results: [], active: -1, close: null };
const SESSION_WORD = (s) => (!s.live ? 'ended' : s.state === 'wait' ? 'needs you' : 'running');
export function openPalette() {
  if (pal.close) return;
  closeAddProject();
  pal.close = mount($('palette'), $('palette-backdrop'));
  $('pal-q').value = ''; renderPalette(); $('pal-q').focus();
}
export function closePalette() { if (pal.close) { const close = pal.close; pal.close = null; close(); } }
function renderPalette() {
  const q = $('pal-q').value.trim();
  const actions = [
    { label: 'Add project…', run: () => openAddProject() },
    { label: 'Add a machine…', run: () => hooks.addMachine() },
    { label: 'Import projects from Orca', run: importOrca },
    { label: 'Add a task…', run: () => hooks.addTask() },
    { label: 'Overview', run: () => hooks.showOverview('brief') },
    { label: 'Tasks', run: () => hooks.showOverview('tasks') },
    { label: 'Settings', run: () => hooks.openSettings() },
    { label: 'Mark all as read', run: () => hooks.markAllRead() },
    { label: 'Split or unsplit the project', run: () => hooks.toggleSplit() },
  ];
  const scored = (arr, text) => arr.map((x) => ({ x, m: fuzzy(q, text(x)) })).filter((r) => r.m).sort((a, b) => b.m.score - a.m.score);
  const name = (s) => { const p = meta.projects.find((x) => x.id === s.project); return (p ? p.name + ' · ' : '') + (s.agent === 'terminal' ? 'terminal' : (s.summary && s.summary.title) || s.title || agentName(s.agent)); };
  const groups = [
    ['projects', scored(meta.projects, (p) => p.name).slice(0, 8).map(({ x: p, m }) => ({ icon: FOLDER, title: marked(p.name, m.at), meta: p.machine === 'local' ? where(p.path) : p.machine + ':' + p.path, run: () => hooks.openProject(p.id) }))],
    ['sessions', scored(meta.sessions, name).slice(0, 8).map(({ x: s, m }) => ({ icon: agentIcon(s.agent), title: marked(name(s), m.at), meta: SESSION_WORD(s), run: () => hooks.openSession(s.id) }))],
    ['actions', scored(actions, (a) => a.label).map(({ x: a, m }) => ({ icon: BOLT, title: marked(a.label, m.at), run: a.run }))],
  ].filter(([, results]) => results.length);
  pal.results = groups.flatMap(([, results]) => results);
  let at = 0;
  $('pal-list').innerHTML = groups.map(([head, results]) => '<li class="sg-palette__group" role="presentation">' + head + '</li>' +
    results.map((r) => '<li class="sg-palette__item" role="option" id="pal-' + at + '" data-at="' + at++ + '" aria-selected="false">' + r.icon +
      '<span class="sg-palette__title">' + r.title + '</span>' + (r.meta ? '<span class="sg-palette__meta">' + esc(r.meta) + '</span>' : '') + '</li>').join('')).join('');
  $('pal-list').hidden = !pal.results.length;
  $('pal-empty').hidden = !!pal.results.length;
  $('pal-empty').textContent = pal.results.length ? '' : 'Nothing matches “' + q + '”. Try a project, a session or an action.';
  $('pal-q').setAttribute('aria-expanded', String(!!pal.results.length));
  movePalette(0, true);
}
function movePalette(index, absolute) {
  pal.active = activate($('pal-q'), $('pal-list'), absolute ? index : pal.active + index, { selectActive: true });
}
function choosePalette(at) { const result = pal.results[at]; if (!result) return; closePalette(); result.run(); }

/* ---------------- Add project ---------------- */
let ap = { machine: 'local', dir: '~', items: [], active: 0, req: 0, cache: new Map(), listing: null, close: null };

/** The folder part and the filter part of what was typed. "~/Pro" -> ["~", "Pro"]; "Projects/jo" -> ["~/Projects", "jo"]:
 *  a path that starts with neither "/" nor "~" is read from home. */
export function splitPath(text) {
  const t = !text ? '~/' : text.startsWith('/') || text.startsWith('~') ? text : '~/' + text;
  if (t === '~') return ['~', ''];
  const cut = t.lastIndexOf('/');
  return [t.slice(0, cut) || '/', t.slice(cut + 1)];
}
async function listing(dir) {
  const key = ap.machine + '\n' + dir;
  if (ap.cache.has(key)) return ap.cache.get(key);
  const r = live ? await act('browse', null, { machine: ap.machine, path: dir }) : { ok: true, value: { path: dir === '~' ? '/home/you' : dir, dirs: ['Projects', 'Desktop', 'code', 'notes'] } };
  const v = r.ok ? r.value : { error: r.error };
  if (r.ok) ap.cache.set(key, v);
  return v;
}
const shown = (path) => (ap.machine === 'local' ? where(path) : path);
const machineList = () => [{ alias: 'local', name: 'This computer' }, ...meta.machines];

export function openAddProject(machine) {
  closePalette();
  ap.machine = machine || ap.machine || 'local'; ap.active = 0;
  if (!machineList().some((m) => m.alias === ap.machine)) ap.machine = 'local';
  showMachine();
  if (!ap.close) ap.close = mount($('addproj'), $('addproj-backdrop'));
  $('ap-q').value = '~/'; renderAddProject(); $('ap-q').focus();
}
export function closeAddProject() { if (ap.close) { const close = ap.close; ap.close = null; close(); } }

registerSelect('machine', {
  options: () => machineList().map((m) => ({ value: m.alias, label: m.name + (m.status === 'offline' ? ' · offline' : ''), selected: m.alias === ap.machine })),
  choose: (alias) => { ap.machine = alias; ap.listing = null; showMachine(); $('ap-q').value = '~/'; renderAddProject(); $('ap-q').focus(); },
});
function showMachine() {
  const m = machineList().find((x) => x.alias === ap.machine);
  $('ap-machine-slot').innerHTML = selectTrigger('machine', m ? m.name : ap.machine, { id: 'ap-machine', labelledby: 'ap-machine-label' });
}

function showError(message) {
  $('ap-error').hidden = !message;
  $('ap-error').innerHTML = message ? CROSS + '<span>' + esc(message) + '</span>' : '';
  if (message) $('ap-q').setAttribute('aria-invalid', 'true'); else $('ap-q').removeAttribute('aria-invalid');
}
// the root is its own crumb ("/"), so no separator follows it: "/ DATA / AppData", not "/ / DATA / AppData"
function crumbs(path) {
  const text = shown(path), root = text.startsWith('/') ? '/' : '', names = text.split('/').filter(Boolean);
  const steps = (root ? [{ name: '/', path: '/' }] : []).concat(names.map((name, i) => ({ name, path: root + names.slice(0, i + 1).join('/') })));
  return steps.map((step, i) => (i > (root ? 1 : 0) ? '<span aria-hidden="true">/</span>' : '') + (i === steps.length - 1
    ? '<span aria-current="location">' + esc(step.name) + '</span>'
    : '<button type="button" class="sg-link sg-link--subtle" data-jump="' + esc(step.path) + '">' + esc(step.name) + '</button>')).join('');
}

async function renderAddProject() {
  const [dir, q] = splitPath($('ap-q').value), req = ++ap.req;
  const list = $('ap-list'), add = $('ap-add');
  if (!ap.listing || ap.listing.dir !== dir) {
    list.setAttribute('aria-busy', 'true');
    list.innerHTML = [60, 45, 70, 35].map((w) => '<span class="sg-skeleton" style="--sg-skeleton-w:' + w + '%" aria-hidden="true"></span>').join('');
    add.disabled = true;
  }
  const l = await listing(dir);
  if (req !== ap.req || !ap.close) return;   // something newer was typed, or the dialog closed
  list.removeAttribute('aria-busy');
  if (l.error) {
    const missing = /no such folder/i.test(l.error);
    ap.listing = null; ap.items = []; add.disabled = true;
    $('ap-crumbs').innerHTML = ''; list.innerHTML = '';
    showError(missing ? 'No folder at ' + dir + '. Check the path, or go back with Backspace.' : 'Could not read ' + dir + ': ' + l.error);
    return;
  }
  showError('');
  ap.listing = { dir, path: l.path };
  $('ap-crumbs').innerHTML = crumbs(l.path);
  const known = meta.projects.find((p) => p.machine === ap.machine && p.path === l.path);
  add.disabled = false; add.innerHTML = '<kbd>Ctrl ↵</kbd>' + (known ? 'open project' : 'add project');
  add.title = (known ? 'Open ' : 'Add ') + shown(l.path) + ' and open a terminal there';
  const found = l.dirs.map((d) => ({ d, m: fuzzy(q, d) })).filter((x) => x.m).sort((a, b) => (q ? b.m.score - a.m.score : 0));
  const full = (d) => l.path.replace(/\/$/, '') + '/' + d;
  ap.items = (l.path !== '/' && !q ? [{ up: true }] : []).concat(found.map(({ d }) => ({ d, path: full(d), project: meta.projects.some((p) => p.machine === ap.machine && p.path === full(d)) })));
  list.innerHTML = ap.items.length ? ap.items.map((x, i) => '<div class="sg-listbox__option" role="option" id="ap-' + i + '" data-at="' + i + '"' + (x.up ? ' aria-label="up one folder"' : '') + '>' +
    (x.up ? UP + '<span>..</span>' : FOLDER + '<span>' + esc(x.d) + '</span>' + (x.project ? '<span class="sg-tag">project</span>' : '')) + '</div>').join('')
    : '<div class="sg-empty">' + (q ? 'No folder matches “' + esc(q) + '”. Keep typing, or press Backspace.' : 'No subfolders. Add this one or go up.') + '</div>';
  ap.active = activate($('ap-q'), list, Math.min(ap.active, ap.items.length - 1));
}
function into(i) {
  const x = ap.items[i]; if (!x) return;
  const target = x.up ? ap.listing.path.replace(/\/[^/]+\/?$/, '') || '/' : x.path;
  $('ap-q').value = shown(target).replace(/\/?$/, '/'); ap.active = 0; renderAddProject();
}
async function addHere() {
  if (!ap.listing) return;
  const path = ap.listing.path, add = $('ap-add');
  add.disabled = true; add.textContent = 'adding…';
  const r = live ? await act('project_add', null, { machine: ap.machine, path }) : { ok: true, value: { id: 'demo', name: path.split('/').pop(), machine: ap.machine, path } };
  if (!r.ok) { hooks.toast(r.error); renderAddProject(); return; }
  closeAddProject();
  // a new project opens on a terminal; one that already had a running session just opens
  const running = meta.sessions.some((s) => s.project === r.value.id && s.live);
  if (running) hooks.openProject(r.value.id); else await hooks.start(r.value.id, 'terminal');
}

async function importOrca() {
  const r = await act('project_import_orca');
  if (!r.ok) { hooks.toast(r.error); return; }
  await refreshNow();
  hooks.toast(r.value ? 'Imported ' + r.value + ' project' + (r.value === 1 ? '' : 's') + ' from Orca' : 'Every Orca project is already here');
}

/* ---------------- wiring ---------------- */
export function initFinder(h) {
  hooks = Object.assign(hooks, h);
  $('pal-q').addEventListener('input', renderPalette);
  $('pal-q').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); movePalette(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Enter') { e.preventDefault(); choosePalette(pal.active); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); }
    else if (e.key === 'Tab') e.preventDefault();
  });
  // mousedown, so the field keeps focus; hovering moves the active row as the arrows do
  $('pal-list').addEventListener('mousedown', (e) => { const row = e.target.closest('[data-at]'); if (row) { e.preventDefault(); choosePalette(+row.dataset.at); } });
  $('pal-list').addEventListener('mousemove', (e) => { const row = e.target.closest('[data-at]'); if (row && +row.dataset.at !== pal.active) movePalette(+row.dataset.at, true); });
  $('palette-backdrop').addEventListener('mousedown', closePalette);

  $('ap-q').addEventListener('input', () => { ap.active = 0; renderAddProject(); });
  $('ap-q').addEventListener('keydown', (e) => {
    const n = ap.items.length;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n) { e.preventDefault(); ap.active = activate($('ap-q'), $('ap-list'), ap.active + (e.key === 'ArrowDown' ? 1 : -1)); return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addHere(); return; }
    if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && n)) { e.preventDefault(); into(ap.active); }
  });
  $('ap-list').addEventListener('mousedown', (e) => { const row = e.target.closest('[data-at]'); if (row) { e.preventDefault(); into(+row.dataset.at); $('ap-q').focus(); } });
  $('ap-crumbs').addEventListener('click', (e) => { const c = e.target.closest('[data-jump]'); if (c) { $('ap-q').value = c.dataset.jump.replace(/\/?$/, '/'); ap.active = 0; renderAddProject(); $('ap-q').focus(); } });
  $('addproj').addEventListener('submit', (e) => { e.preventDefault(); addHere(); });
  $('addproj').addEventListener('click', (e) => {
    if (e.target.closest('[data-apclose]')) closeAddProject();
    if (e.target.closest('[data-apaddmachine]')) { closeAddProject(); hooks.addMachine(); }
  });
  // Escape anywhere in the dialog closes it; an open dropdown inside takes its own Escape first (listbox.js).
  // Tab stays inside the dialog, as a modal's focus must.
  $('addproj').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAddProject(); return; }
    if (e.key !== 'Tab' || e.defaultPrevented) return;
    const stops = [...$('addproj').querySelectorAll('button:not(:disabled), input')], at = stops.indexOf(document.activeElement);
    const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : -1) : (at === stops.length - 1 ? 0 : -1);
    if (next >= 0) { e.preventDefault(); stops[next].focus(); }
  });
  $('addproj-backdrop').addEventListener('mousedown', closeAddProject);
}
