// Ctrl+K searches everything (projects, sessions, actions). "Add project" browses folders on this computer or a
// machine: typing filters the folders of the current one, Enter goes into the highlighted folder, Backspace past a
// "/" goes back up, and "Add project" (Ctrl+Enter) adds the folder you are in and opens a terminal there.
import { live, meta, act, where } from './source.js';
import { agentIcon, agentName } from './agents.js';
import { openMenu, MENU_ICON } from './menu.js';

const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const SPIN = '<span class="spinner" aria-hidden="true"></span>';
const FOLDER = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 3.5h3l1 1h5v5h-9Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';
const UP = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 9.5v-7M3 5.5l3-3 3 3" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const BOLT = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6.5 1 2.5 7h3l-1 4 4-6h-3Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';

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

let hooks = { toast: () => {}, openProject: () => {}, openSession: () => {}, start: async () => null, showOverview: () => {}, openSettings: () => {}, addMachine: () => {}, addTask: () => {} };

/* ---------------- Ctrl+K ---------------- */
let pal = { items: [], sel: -1 };
const pickable = (items) => items.map((x, i) => (x.run ? i : -1)).filter((i) => i >= 0);
function drawList(el, items, sel) {
  el.innerHTML = items.map((x, i) => (x.head ? '<li class="fl-head">' + esc(x.head) + '</li>' : x.note ? '<li class="fl-note">' + x.note + '</li>'
    : '<li class="fl-item' + (i === sel ? ' is-sel' : '') + '" data-i="' + i + '" role="option" aria-selected="' + (i === sel) + '">' + (x.icon || '') + '<span class="fl-main">' + x.html + '</span>' + (x.sub ? '<span class="fl-sub">' + x.sub + '</span>' : '') + (x.key ? '<kbd>' + x.key + '</kbd>' : '') + '</li>')).join('');
  const s = el.querySelector('.is-sel'); if (s) s.scrollIntoView({ block: 'nearest' });
}
export function openPalette() {
  closeAddProject();
  $('palette').hidden = false; $('pal-q').value = ''; renderPalette(); $('pal-q').focus();
}
export const closePalette = () => { $('palette').hidden = true; };
function renderPalette() {
  const q = $('pal-q').value.trim();
  const actions = [
    { label: 'Add project…', run: () => openAddProject() },
    { label: 'Add a machine…', run: () => hooks.addMachine() },
    { label: 'Add a task…', run: () => hooks.addTask() },
    { label: 'Overview', run: () => hooks.showOverview('brief') },
    { label: 'Tasks', run: () => hooks.showOverview('tasks') },
    { label: 'Settings', run: () => hooks.openSettings() },
  ];
  const scored = (arr, text) => arr.map((x) => ({ x, m: fuzzy(q, text(x)) })).filter((r) => r.m).sort((a, b) => b.m.score - a.m.score);
  const name = (s) => { const p = meta.projects.find((x) => x.id === s.project); return (p ? p.name + ' · ' : '') + (s.agent === 'terminal' ? 'terminal' : (s.summary && s.summary.title) || s.title || agentName(s.agent)); };
  const items = [];
  const projects = scored(meta.projects, (p) => p.name).slice(0, 8);
  const sessions = scored(meta.sessions, name).slice(0, 8);
  const acts = scored(actions, (a) => a.label);
  if (projects.length) { items.push({ head: 'projects' }); for (const { x: p, m } of projects) items.push({ icon: FOLDER, html: marked(p.name, m.at), sub: esc(p.machine === 'local' ? where(p.path) : p.machine + ':' + p.path), run: () => hooks.openProject(p.id) }); }
  if (sessions.length) { items.push({ head: 'sessions' }); for (const { x: s, m } of sessions) items.push({ icon: agentIcon(s.agent), html: marked(name(s), m.at), sub: s.live ? (s.state === 'wait' ? 'needs you' : 'running') : 'ended', run: () => hooks.openSession(s.id) }); }
  if (acts.length) { items.push({ head: 'actions' }); for (const { x: a, m } of acts) items.push({ icon: BOLT, html: marked(a.label, m.at), run: a.run }); }
  if (!items.length) items.push({ note: 'Nothing matches “' + esc(q) + '”.' });
  pal.items = items; pal.sel = pickable(items)[0] ?? -1;
  drawList($('pal-list'), items, pal.sel);
}
function choosePalette(i) { const x = pal.items[i]; if (!x || !x.run) return; closePalette(); x.run(); }

/* ---------------- Add project ---------------- */
let ap = { machine: 'local', dir: '~', items: [], sel: 0, req: 0, cache: new Map(), listing: null };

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

export function openAddProject(machine) {
  closePalette();
  ap = Object.assign(ap, { machine: machine || ap.machine || 'local', sel: 0 });
  if (!machineList().some((m) => m.alias === ap.machine)) ap.machine = 'local';
  showMachine();
  $('addproj').hidden = false; $('ap-q').value = '~/'; renderAddProject(); $('ap-q').focus();
}
export const closeAddProject = () => { $('addproj').hidden = true; };
const machineList = () => [{ alias: 'local', name: 'This computer' }, ...meta.machines];
const CHEVRON = '<svg class="sg-icon pick__chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
function showMachine() { const m = machineList().find((x) => x.alias === ap.machine); $('ap-machine').innerHTML = '<span>' + esc(m ? m.name : ap.machine) + '</span>' + CHEVRON; }
function pickMachine(alias) { ap.machine = alias; ap.listing = null; showMachine(); $('ap-q').value = '~/'; renderAddProject(); $('ap-q').focus(); }
function machineMenu() {
  openMenu($('ap-machine'), [
    ...machineList().map((m) => ({ label: m.name + (m.status === 'offline' ? ' · offline' : ''), icon: m.alias === ap.machine ? MENU_ICON.read : MENU_ICON.none, run: () => pickMachine(m.alias) })),
    '-',
    { label: 'Add a machine…', icon: MENU_ICON.agent, run: () => { closeAddProject(); hooks.addMachine(); } },
  ]);
}

async function renderAddProject() {
  const [dir, q] = splitPath($('ap-q').value), req = ++ap.req;
  const list = $('ap-list'), add = $('ap-add');
  // the crumbs say where you are; each one is a way back up
  // the root is its own crumb ("/"), so no separator follows it: "/ DATA / AppData", not "/ / DATA / AppData"
  const crumbs = (path) => {
    const text = shown(path), root = text.startsWith('/') ? '/' : '', names = text.split('/').filter(Boolean);
    const steps = names.map((name, i) => ({ name, path: root + names.slice(0, i + 1).join('/') }));
    const crumb = (c) => '<button type="button" class="crumb" data-jump="' + esc(c.path) + '">' + esc(c.name) + '</button>';
    return (root ? crumb({ name: '/', path: '/' }) : '') + steps.map(crumb).join('<span class="crumb__sep">/</span>');
  };
  if (!ap.listing || ap.listing.dir !== dir) {
    list.innerHTML = '<li class="dirlist__state">' + SPIN + '<span>Reading ' + esc(dir) + '…</span></li>';
    add.disabled = true;
  }
  const l = await listing(dir);
  if (req !== ap.req || $('addproj').hidden) return;   // something newer was typed
  if (l.error) {
    ap.listing = null; ap.items = []; add.disabled = true;
    $('ap-crumbs').innerHTML = '';
    list.innerHTML = '<li class="dirlist__state dirlist__state--err"><b>' + esc(/no such folder/i.test(l.error) ? 'No folder at ' + dir : 'Could not read it') + '</b><span>' + esc(/no such folder/i.test(l.error) ? 'Check the path, or go back with Backspace.' : l.error) + '</span></li>';
    return;
  }
  ap.listing = { dir, path: l.path };
  $('ap-crumbs').innerHTML = crumbs(l.path);
  const known = meta.projects.find((p) => p.machine === ap.machine && p.path === l.path);
  add.disabled = false; add.innerHTML = (known ? 'Open project' : 'Add project') + ' <kbd>Ctrl ↵</kbd>';
  add.title = (known ? 'Open ' : 'Add ') + shown(l.path) + ' and open a terminal there';
  const fs = l.dirs.map((d) => ({ d, m: fuzzy(q, d) })).filter((x) => x.m).sort((a, b) => (q ? b.m.score - a.m.score : 0));
  const full = (d) => l.path.replace(/\/$/, '') + '/' + d;
  ap.items = (l.path !== '/' && !q ? [{ up: true }] : []).concat(fs.map(({ d, m }) => ({ d, m, path: full(d), project: meta.projects.some((p) => p.machine === ap.machine && p.path === full(d)) })));
  ap.sel = Math.min(ap.sel, Math.max(0, ap.items.length - 1));
  list.innerHTML = ap.items.length ? ap.items.map((x, i) => '<li class="dir' + (i === ap.sel ? ' is-sel' : '') + '" data-i="' + i + '" role="option" aria-selected="' + (i === ap.sel) + '">' +
    (x.up ? UP + '<span class="dir__name">..</span><span class="dir__sub">up one folder</span>' : FOLDER + '<span class="dir__name">' + marked(x.d, x.m.at) + '</span>' + (x.project ? '<span class="dir__sub">project</span>' : '')) + '</li>').join('')
    : '<li class="dirlist__state"><b>' + (q ? 'No folder matches “' + esc(q) + '”' : 'No folders in here') + '</b><span>' + (q ? 'Keep typing, or press Backspace.' : 'Add this folder, or go back up.') + '</span></li>';
  const s = list.querySelector('.is-sel'); if (s) s.scrollIntoView({ block: 'nearest' });
}
function into(i) {
  const x = ap.items[i]; if (!x) return;
  const target = x.up ? ap.listing.path.replace(/\/[^/]+\/?$/, '') || '/' : x.path;
  $('ap-q').value = shown(target).replace(/\/?$/, '/'); ap.sel = 0; renderAddProject();
}
async function addHere() {
  if (!ap.listing) return;
  const path = ap.listing.path, add = $('ap-add');
  add.disabled = true; add.innerHTML = SPIN + ' adding…';
  const r = live ? await act('project_add', null, { machine: ap.machine, path }) : { ok: true, value: { id: 'demo', name: path.split('/').pop(), machine: ap.machine, path } };
  if (!r.ok) { hooks.toast(r.error); renderAddProject(); return; }
  closeAddProject();
  // a new project opens on a terminal; one that already had a running session just opens
  const running = meta.sessions.some((s) => s.project === r.value.id && s.live);
  if (running) hooks.openProject(r.value.id); else await hooks.start(r.value.id, 'terminal');
}

/* ---------------- wiring ---------------- */
export function initFinder(h) {
  hooks = Object.assign(hooks, h);
  $('pal-q').addEventListener('input', renderPalette);
  $('pal-q').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const ok = pickable(pal.items), k = ok.indexOf(pal.sel); pal.sel = ok[(k + (e.key === 'ArrowDown' ? 1 : -1) + ok.length) % ok.length] ?? -1; drawList($('pal-list'), pal.items, pal.sel); }
    else if (e.key === 'Enter') { e.preventDefault(); choosePalette(pal.sel); }
    else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
  });
  $('pal-list').addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) choosePalette(+b.dataset.i); });
  $('palette').addEventListener('mousedown', (e) => { if (e.target === $('palette')) closePalette(); });

  $('ap-q').addEventListener('input', () => { ap.sel = 0; renderAddProject(); });
  $('ap-q').addEventListener('keydown', (e) => {
    const n = ap.items.length;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n) { e.preventDefault(); ap.sel = (ap.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; renderAddProject(); return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addHere(); return; }
    if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); into(ap.sel); return; }
    if (e.key === 'Escape') { e.preventDefault(); closeAddProject(); }
  });
  $('ap-list').addEventListener('click', (e) => { const d = e.target.closest('[data-i]'); if (d) into(+d.dataset.i); });
  $('ap-crumbs').addEventListener('click', (e) => { const c = e.target.closest('[data-jump]'); if (c) { $('ap-q').value = c.dataset.jump.replace(/\/?$/, '/'); ap.sel = 0; renderAddProject(); $('ap-q').focus(); } });
  $('ap-machine').addEventListener('click', machineMenu);
  $('ap-form').addEventListener('submit', (e) => { e.preventDefault(); addHere(); });
  $('addproj').addEventListener('click', (e) => { if (e.target.closest('[data-apclose]')) closeAddProject(); });
  $('addproj').addEventListener('mousedown', (e) => { if (e.target === $('addproj')) closeAddProject(); });
}
