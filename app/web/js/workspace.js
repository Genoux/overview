// The workspace, laid out like Orca: the sidebar lists the projects, each with its sessions under it; the main area
// shows either the Overview (today, tasks and the map, across every project) or one project, with tabs: its overview
// first, then its terminals and agents, then "+". Sessions keep running in the background when the app closes.
import { Terminal } from '../vendor/xterm/xterm.mjs';
import { FitAddon } from '../vendor/xterm/addon-fit.mjs';
import { live, meta, act, refreshNow, where } from './source.js';
import { AGENTS, agentIcon, agentName, stateIcon } from './agents.js';
import { taskRow, addField, taskClick, taskSubmit, openTasks, doneTasks, hasModel } from './tasks.js';

const tauri = typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.core;
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const plain = (t) => String(t || '').replace(/[#*`>_]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (t, n) => { t = plain(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const ago = (sec) => { const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60)); return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd'; };
const SPIN = '<span class="spinner" aria-hidden="true"></span>';
const OVER = 'overview';
const STATE_WORD = { run: 'working', new: 'ready', wait: 'needs you', done: 'done', err: 'error', idle: 'asleep', ended: 'ended' };
const ICON = {
  overview: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1 11 3.5 6 6 1 3.5Z" fill="none" stroke="currentColor"/><path d="M1 6.5 6 9 11 6.5" fill="none" stroke="currentColor" opacity=".55"/></svg>',
  tasks: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M3.8 6.1 5.3 7.6 8.2 4.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  project: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 3.5h3l1 1h5v5h-9Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
  chev: '<svg class="sp__chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 3 7.5 6 4.5 9" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
};

let hooks = { toast: () => {}, addTask: () => {}, addProject: () => {}, showOverview: () => {} };
let view = { project: null, tab: {} };   // the open project (null: the Overview), and each project's open tab
let folded = {};
try { folded = JSON.parse(localStorage.getItem('overview.folded') || '{}'); } catch (e) { folded = {}; }
const saveFolded = () => { try { localStorage.setItem('overview.folded', JSON.stringify(folded)); } catch (e) { /* this run only */ } };

export const session = (id) => meta.sessions.find((s) => s.id === id);
export const project = (id) => meta.projects.find((p) => p.id === id);
export const currentProject = () => view.project;
const sessionsOf = (pid) => meta.sessions.filter((s) => s.project === pid).sort((a, b) => a.started - b.started);
export const needs = (s) => (s.agent === 'terminal' ? '' : s.state === 'wait' ? plain(s.waiting_on || (s.summary && s.summary.needs) || 'an answer') : s.state === 'done' && s.summary && s.summary.needs ? plain(s.summary.needs) : '');
const stateOf = (s) => (!s.live ? 'ended' : needs(s) ? 'wait' : s.state);
const titleOf = (s) => (s.agent === 'terminal' ? 'terminal' : clip((s.summary && s.summary.title) || s.title || agentName(s.agent), 60));
const placeOf = (p) => (p.machine === 'local' ? where(p.path) : p.machine + ':' + p.path);

/* ---------------- terminals ---------------- */
const terms = new Map();   // session id -> { term, fit, el, attached, connecting }
function terminalFor(id) {
  if (terms.has(id)) return terms.get(id);
  const el = document.createElement('div'); el.className = 'term'; el.hidden = true; $('terms').append(el);
  const css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
  const term = new Terminal({ fontFamily: '"JetBrainsMono Nerd Font", "JetBrainsMono Nerd Font Mono", "JetBrains Mono", "Symbols Nerd Font Mono", ui-monospace, monospace', fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000,
    theme: { background: v('--sg-surface-sunken') || '#151517', foreground: v('--sg-text-primary') || '#e6e6e6', cursor: v('--sg-text-primary') || '#e6e6e6', selectionBackground: 'rgba(255,255,255,0.18)' } });
  const fit = new FitAddon(); term.loadAddon(fit); term.open(el);
  // the app's own shortcuts pass through the terminal; everything else is the agent's
  term.attachCustomKeyEventHandler((e) => !(e.ctrlKey && e.shiftKey && /^[ktwp\d]$/i.test(e.key)) && !(e.ctrlKey && /^Page(Up|Down)$/.test(e.key)));
  const t = { term, fit, el, attached: false, connecting: false };
  const type = (data) => tauri.invoke('input', { id, data }).catch(() => {});
  term.onData(type); term.onBinary(type);
  terms.set(id, t);
  return t;
}
async function attach(id) {
  const t = terminalFor(id);
  if (t.attached || t.connecting || !live) return;
  t.connecting = true;
  const channel = new tauri.Channel();
  channel.onmessage = (m) => {
    if (m.data) t.term.write(Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0)));
    if (m.end) { t.attached = false; refreshNow(); }
  };
  try { await tauri.invoke('attach', { id, onOutput: channel }); t.attached = true; } catch (e) { hooks.toast(String(e)); }
  t.connecting = false; renderPane(); fitNow();
}
const activeTab = () => (view.project ? view.tab[view.project] || OVER : null);
function fitNow() {
  const id = activeTab(), t = terms.get(id); if (!t || t.el.hidden) return;
  try { t.fit.fit(); } catch (e) { return; }
  if (t.attached) tauri.invoke('resize', { id, cols: t.term.cols, rows: t.term.rows }).catch(() => {});
}
function dropTerminal(id) { const t = terms.get(id); if (t) { t.term.dispose(); t.el.remove(); terms.delete(id); } }

/* ---------------- navigation ---------------- */
export function openProject(pid, tab) {
  if (!project(pid)) return;
  const changed = view.project !== pid || (tab && view.tab[pid] !== tab);
  view.project = pid; if (tab) view.tab[pid] = tab;
  folded[pid] = false; saveFolded();
  render();
  if (changed) focusTab();
}
export function openSession(id) { const s = session(id); if (s) openProject(s.project, id); }
export function showOverview() { view.project = null; render(); hooks.showOverview(); }
function showTab(tab) { if (!view.project) return; view.tab[view.project] = tab; render(); focusTab(); }
function focusTab() { requestAnimationFrame(() => { fitNow(); if (activeTab() === OVER) { const f = document.querySelector('.pstart__agent'); if (f) f.focus({ preventScroll: true }); return; } const t = terms.get(activeTab()); if (t && !t.el.hidden) t.term.focus(); }); }
const tabsOf = (pid) => { const ids = sessionsOf(pid).map((s) => s.id); return ids.length ? ids : [OVER]; };
export function cycle(step) { if (!view.project) return; const all = tabsOf(view.project), i = all.indexOf(activeTab()); showTab(all[(i + step + all.length) % all.length]); }
export function showIndex(n) { if (!view.project) return; const all = tabsOf(view.project); if (all[n]) showTab(all[n]); }

/** Starts `agent` (or a terminal) in a project and shows its tab. */
export async function start(pid, agent) {
  const r = await act('start', null, { projectId: pid, agent });
  if (!r.ok) { hooks.toast('Could not start ' + agentName(agent) + ': ' + r.error); return null; }
  await refreshNow();
  openProject(pid, r.value);
  return r.value;
}
export function newTerminal() { if (view.project) start(view.project, 'terminal'); }

/** Closes a tab: ends its session if it still runs, and forgets it. */
async function closeSession(id) {
  if (!session(id)) return;
  const r = await act('close', id); if (!r.ok) { hooks.toast(r.error); return; }
  dropTerminal(id); if (view.project && view.tab[view.project] === id) delete view.tab[view.project];
  await refreshNow(); render(); focusTab();
}
export function closeActive() { const id = activeTab(); if (id && id !== OVER) closeSession(id); }
/** The tab a project opens on: the one last shown, else its most recent running session, else its last one. */
function defaultTab(pid) {
  const mine = sessionsOf(pid), live = mine.filter((s) => s.live);
  return ((live.length ? live : mine).slice().sort((a, b) => b.updated - a.updated)[0] || {}).id || OVER;
}

/* ---------------- which agents a machine has (asked once per run) ---------------- */
const found = new Map();
function agentsOn(machine) {
  if (!found.has(machine)) found.set(machine, (live ? act('agents', null, { machine }) : Promise.resolve({ ok: true, value: ['claude', 'codex'] })).then((r) => (r.ok ? r.value : { error: r.error })));
  return found.get(machine);
}

/** The "+" menu: a terminal, then every agent, the ones not installed on the project's machine greyed out. */
export async function agentMenu(anchor, pid) {
  const p = project(pid); if (!p) return;
  const m = $('amenu'), r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 260) + 'px'; m.style.top = r.bottom + 4 + 'px';
  const draw = (list) => {
    m.innerHTML = '<div class="amenu__head">start in ' + esc(p.name) + '</div>' + Object.keys(AGENTS).map((a, i) => {
      const off = a !== 'terminal' && Array.isArray(list) && !list.includes(a), wait = a !== 'terminal' && !list;
      return '<button type="button" class="amenu__item' + (off ? ' is-off' : '') + '" data-start="' + a + '"' + (off || wait ? ' disabled' : '') + '>' + agentIcon(a, 'agent-icon--lg') + '<span class="amenu__name">' + esc(agentName(a)) + '<small>' + (wait ? 'checking…' : off ? 'not installed' : esc(AGENTS[a].what)) + '</small></span><kbd>' + (i + 1) + '</kbd></button>';
    }).join('') + (list && list.error ? '<div class="amenu__note">' + esc(list.error) + '</div>' : '');
  };
  draw(null); m.hidden = false; m.dataset.project = pid; m.focus();
  const list = await agentsOn(p.machine);
  if (!m.hidden && m.dataset.project === pid) draw(list);
}
export const closeMenu = () => { $('amenu').hidden = true; };

/* ---------------- the sidebar ---------------- */
function renderSide() {
  const S = meta.sessions, waiting = S.filter(needs).length, open = openTasks().length;
  const nav = (key, label, count, cls = '') => '<button type="button" class="side__nav' + (!view.project && hooks.overviewTab() === key ? ' is-on' : '') + '" data-nav="' + key + '">' + ICON[key === 'brief' ? 'overview' : 'tasks'] + '<span>' + label + '</span>' + (count ? '<b class="' + cls + '">' + count + '</b>' : '') + '</button>';
  let h = '<nav class="side__top">' + nav('brief', 'Overview', waiting ? waiting + ' need you' : '', 'is-wait') + nav('tasks', 'Tasks', open || '') + '</nav>';
  h += '<div class="side__head"><span>Projects</span><button type="button" class="side__add" data-addproject="1" title="Add project" aria-label="Add project">+</button></div><div class="side__list">';
  if (!meta.projects.length) h += '<div class="side__empty"><p>No projects yet.</p><button class="sg-btn" type="button" data-addproject="1">Add project</button></div>';
  for (const p of meta.projects) {
    const mine = sessionsOf(p.id), isOpen = view.project === p.id, shut = folded[p.id] && !isOpen, waits = mine.some(needs);
    h += '<div class="sp' + (isOpen ? ' is-open' : '') + '"><div class="sp__row' + (isOpen && activeTab() === OVER ? ' is-on' : '') + '" data-project="' + p.id + '" role="button" tabindex="0" title="' + esc(placeOf(p)) + '">' +
      '<button type="button" class="sp__fold' + (shut ? ' is-shut' : '') + '" data-fold="' + p.id + '" aria-label="' + (shut ? 'Show' : 'Hide') + ' its sessions"' + (mine.length ? '' : ' disabled') + '>' + ICON.chev + '</button>' +
      (renaming === p.id ? '<input class="sp__rename" id="sp-rename" value="' + esc(p.name) + '" aria-label="Project name" maxlength="60">' : '<span class="sp__name">' + esc(p.name) + '</span>') + (p.machine !== 'local' ? '<span class="sp__machine">' + esc(machineName(p.machine)) + '</span>' : '') + (waits ? stateIcon('wait') : '') +
      '<button type="button" class="sp__plus sp__more" data-more="' + p.id + '" title="Project menu" aria-label="Project menu">⋯</button><button type="button" class="sp__plus" data-plus="' + p.id + '" title="New terminal or agent" aria-label="New terminal or agent">+</button></div>';
    if (!shut && mine.length) h += '<div class="sp__kids">' + mine.map((s) => {
      const st = stateOf(s);
      return '<div class="ss' + (isOpen && activeTab() === s.id ? ' is-on' : '') + (s.live ? '' : ' is-ended') + '" data-session="' + s.id + '" role="button" tabindex="0">' + agentIcon(s.agent) + '<span class="ss__title">' + esc(titleOf(s)) + '</span><span class="ss__age">' + (s.live ? ago(s.updated) : 'ended') + '</span>' + glyphOf(s) + '</div>';
    }).join('') + '</div>';
    h += '</div>';
  }
  h += '</div>';
  if (h !== sideHtml) { sideHtml = h; $('side').innerHTML = h; }
  const ri = $('sp-rename'); if (ri && document.activeElement !== ri) { ri.focus(); ri.select(); }
}
let sideHtml = '', tabsHtml = '';
/** A session's status glyph: an agent's state; a terminal shows one only once it has closed. */
const glyphOf = (s) => { const st = stateOf(s); return st === 'ended' ? stateIcon('ended') : s.agent === 'terminal' || st === 'new' ? '' : stateIcon(st); };
const machineName = (alias) => (alias === 'local' ? meta.host || 'this computer' : (meta.machines.find((m) => m.alias === alias) || { name: alias }).name);

/* ---------------- a project: tabs, its overview, a session ---------------- */
function renderTabs(p) {
  const tab = activeTab(), mine = sessionsOf(p.id), open = openTasks(p.id), urgent = open.filter((t) => t.priority === 'critical' || t.priority === 'high').length;
  const h = mine.map((s) => '<button class="ptab' + (s.id === tab ? ' is-on' : '') + (s.live ? '' : ' is-ended') + '" type="button" role="tab" aria-selected="' + (s.id === tab) + '" data-tab="' + s.id + '" title="' + esc(titleOf(s) + ' · ' + STATE_WORD[stateOf(s)] + (s.branch ? ' · ⎇ ' + s.branch : '')) + '">' + agentIcon(s.agent) + '<span class="ptab__name">' + esc(titleOf(s)) + '</span>' + glyphOf(s) + '<span class="ptab__x" data-close="' + s.id + '" title="Close" aria-label="Close">×</span></button>').join('') +
    '<button class="ptab ptab--add" type="button" data-plus="' + p.id + '" title="New terminal or agent (Ctrl+Shift+T: terminal)" aria-label="New terminal or agent">+</button><span class="ptabs__where">' + esc(placeOf(p)) + '</span>' +
    '<button class="ptool' + (panelOpen ? ' is-on' : '') + '" type="button" data-panel="toggle" title="Tasks and summary (Ctrl+Shift+P)">' + ICON.tasks + '<span>tasks</span>' + (open.length ? '<b class="' + (urgent ? 'is-urgent' : '') + '">' + open.length + '</b>' : '') + '</button>';
  if (h !== tabsHtml) { tabsHtml = h; $('ptabs').innerHTML = h; }
}

/* ---------------- a project with no session yet: what can be started there ---------------- */
function renderStart(p) {
  const h = '<div class="pstart"><div class="quiet"><h3>' + esc(p.name) + '</h3><p>' + esc(placeOf(p)) + '</p><div class="pstart__grid">' +
    Object.keys(AGENTS).map((a, i) => '<button type="button" class="pstart__agent" data-start="' + a + '">' + agentIcon(a, 'agent-icon--lg') + '<span>' + esc(agentName(a)) + '</span><kbd>' + (i + 1) + '</kbd></button>').join('') +
    '</div><p class="quiet__next">Agents not installed on this machine say so when started. Later, + in the tab bar starts more.</p></div></div>';
  if ($('pover').dataset.pid !== p.id || !$('pover').childElementCount) { $('pover').dataset.pid = p.id; $('pover').innerHTML = h; }
}

/* ---------------- the tasks panel: where the project stands and its tasks, floating over the right side ---------------- */
let panelOpen = false, analyzing = false, panelKey = '', showDone = false;
function renderPanel(p) {
  const el = $('ppanel'); el.hidden = !panelOpen || !p; if (el.hidden) return;
  const agents = sessionsOf(p.id).filter((s) => s.agent !== 'terminal'), open = openTasks(p.id), done = doneTasks(p.id), brief = (meta.briefs || {})[p.id];
  const model = hasModel(), busy = analyzing || (meta.llm && meta.llm.pending > 0);
  const key = JSON.stringify([p.id, agents.map((s) => [s.id, s.state, s.live, s.summary]), open, done.length, brief, analyzing, model, showDone, meta.llm && meta.llm.pending]);
  if (key === panelKey) return; panelKey = key;
  const typed = el.querySelector('.tk-add input'), keep = typed && document.activeElement === typed ? typed.value : null;
  // where it stands: the model's summary of the project; without a model, what each agent did last
  const stands = brief && brief.summary
    ? '<p class="pp__brief">' + esc(brief.summary) + '</p><span class="pp__muted">updated ' + ago(brief.at / 1000) + ' ago</span>'
    : agents.length
      ? agents.slice().reverse().slice(0, 4).map((s) => '<button type="button" class="pp__session" data-tab="' + s.id + '">' + glyphOf(s) + '<span><b>' + esc(titleOf(s)) + '</b>' + esc(plain((s.summary && (s.summary.needs || s.summary.next || s.summary.done)) || s.last_reply || STATE_WORD[stateOf(s)])) + '</span></button>').join('')
      : '<p class="pp__muted">Nothing has run here yet.</p>';
  let h = '<header class="pp__head"><div><h2>' + esc(p.name) + '</h2><span class="pp__muted">' + esc(placeOf(p)) + '</span></div>' +
    (model ? '<button type="button" class="sg-btn pp__analyze" data-analyze="' + p.id + '"' + (busy ? ' disabled' : '') + ' title="Ask the model where this project stands, and update its tasks">' + (busy ? SPIN + (analyzing ? ' analyzing' : ' reading sessions') : '✦ analyze') + '</button>' : '') +
    '<button type="button" class="pp__close sg-icon-btn" data-panel="close" aria-label="Close">' + '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 3.5l5 5M8.5 3.5l-5 5" stroke="currentColor" stroke-width="1.3"/></svg></button></header>';
  h += '<section class="pp__sec"><h3>summary</h3>' + stands + '</section>';
  h += '<section class="pp__sec"><h3>to do <span>' + open.length + '</span></h3>' + addField(p.id) +
    (open.length ? '<div class="tk-list">' + open.map(taskRow).join('') + '</div>' : '<p class="pp__muted">' + (model ? 'Nothing to do. Press ✦ analyze: the model reads this project’s sessions and lists what they leave you.' : 'Nothing to do. Add an OpenRouter key in Settings, then ✦ analyze lists what your agents leave you.') + '</p>') + '</section>';
  if (done.length) h += '<section class="pp__sec"><button type="button" class="pp__toggle" data-showdone="1">' + (showDone ? '▾' : '▸') + ' done <span>' + done.length + '</span></button>' + (showDone ? '<div class="tk-list">' + done.slice(0, 20).map(taskRow).join('') + '</div>' : '') + '</section>';
  el.innerHTML = h;
  if (keep !== null) { const i = el.querySelector('.tk-add input'); i.value = keep; i.focus(); }
}
async function analyze(pid) {
  analyzing = true; render();
  const r = await act('project_analyze', null, { id: pid });
  analyzing = false;
  if (!r.ok) hooks.toast(r.error);
  else hooks.toast('Summary updated' + (r.value.added ? ' · ' + r.value.added + ' new task' + (r.value.added > 1 ? 's' : '') : '') + (r.value.closed ? ' · ' + r.value.closed + ' done' : ''));
  await refreshNow(); render();
}

/* ---------------- the project menu (⋯ in the sidebar) ---------------- */
let renaming = null;
function projectMenu(anchor, pid) {
  const p = project(pid); if (!p) return;
  const m = $('amenu'), r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 260) + 'px'; m.style.top = r.bottom + 4 + 'px';
  m.dataset.project = pid;
  m.innerHTML = '<div class="amenu__head">' + esc(p.name) + '</div>' +
    '<button type="button" class="amenu__item" data-pm="rename"><span class="amenu__name">Rename<small>the name Overview shows; the folder stays</small></span></button>' +
    '<button type="button" class="amenu__item" data-pm="tasks"><span class="amenu__name">Tasks and summary</span></button>' +
    '<button type="button" class="amenu__item amenu__item--danger" data-pm="remove"><span class="amenu__name">Remove project<small>its sessions must be ended first; the folder is untouched</small></span></button>';
  m.hidden = false; m.focus();
}

// a session that ended without the owner ending it (the app or the computer restarted) picks up where it left off
// when it is opened, once per run; one the owner ended stays ended until they resume it
const endedByYou = new Set(), autoResumed = new Set(), resuming = new Set();
async function resumeSession(s) {
  resuming.add(s.id); renderPane();
  terminalFor(s.id).term.reset();
  const r = await act('resume', s.id);
  resuming.delete(s.id); endedByYou.delete(s.id);
  if (!r.ok) hooks.toast('Could not resume: ' + r.error);
  await refreshNow(); renderPane(); focusTab();
}

function renderPane() {
  const s = session(activeTab());
  $('wpane').hidden = !s; $('pover').hidden = !!s;
  for (const [id, x] of terms) x.el.hidden = !s || id !== s.id || !s.live;
  if (!s) return;
  const t = terminalFor(s.id);
  if (!s.live && live && !endedByYou.has(s.id) && !autoResumed.has(s.id)) { autoResumed.add(s.id); resumeSession(s); return; }
  const loading = (s.live && !t.attached) || resuming.has(s.id);
  $('wpane-note').hidden = s.live && !loading;
  $('wpane-note').innerHTML = resuming.has(s.id)
    ? '<div class="quiet">' + SPIN + '<p>' + (s.agent === 'terminal' ? 'Reopening the terminal…' : 'Picking up where it left off…') + '</p></div>'
    : !s.live
    ? '<div class="quiet">' + agentIcon(s.agent, 'agent-icon--xl') + '<p>' + esc(s.agent === 'terminal' ? 'This terminal has closed.' : agentName(s.agent) + ' has ended.') + (s.summary && s.summary.next ? '<br><span class="quiet__next">next: ' + esc(plain(s.summary.next)) + '</span>' : '') + '</p><div class="quiet__actions"><button class="sg-btn sg-btn--primary" type="button" data-wact="resume">' + (s.agent === 'terminal' ? 'reopen the terminal' : 'resume where it left off') + '</button></div></div>'
    : '<div class="quiet">' + SPIN + '<p>Connecting…</p></div>';
  if (s.live) { t.el.hidden = !t.attached; attach(s.id); }
}

function render() {
  renderSide();
  const p = view.project && project(view.project);
  if (view.project && !p) view.project = null;
  document.body.classList.toggle('view-project', !!p);
  $('pview').hidden = !p;
  if (!p) return;
  if (!tabsOf(p.id).includes(activeTab())) view.tab[p.id] = defaultTab(p.id);
  renderTabs(p);
  if (activeTab() === OVER) renderStart(p); else $('pover').dataset.pid = '';
  renderPane();
  renderPanel(p);
}

/* ---------------- wiring ---------------- */
export function initWorkspace(h) {
  hooks = Object.assign(hooks, h);
  // the states at start are the baseline: only what changes after this is announced
  if (live) announce();
  const side = $('side');
  side.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-nav]'); if (nav) { view.project = null; hooks.showOverview(nav.dataset.nav); render(); return; }
    if (e.target.closest('[data-addproject]')) { hooks.addProject(); return; }
    const plus = e.target.closest('[data-plus]'); if (plus) { e.stopPropagation(); agentMenu(plus, plus.dataset.plus); return; }
    const more = e.target.closest('[data-more]'); if (more) { e.stopPropagation(); projectMenu(more, more.dataset.more); return; }
    if (e.target.closest('#sp-rename')) return;
    const fold = e.target.closest('[data-fold]'); if (fold) { folded[fold.dataset.fold] = !folded[fold.dataset.fold]; saveFolded(); renderSide(); return; }
    const ss = e.target.closest('[data-session]'); if (ss) { openSession(ss.dataset.session); return; }
    const pr = e.target.closest('[data-project]'); if (pr) openProject(pr.dataset.project, OVER);
  });
  const saveName = async (input, ok) => {
    const pid = renaming; renaming = null;
    if (ok && input.value.trim() && pid) { const r = await act('project_rename', null, { id: pid, name: input.value.trim() }); if (!r.ok) hooks.toast(r.error); await refreshNow(); }
    render();
  };
  side.addEventListener('keydown', (e) => { if (e.target.id === 'sp-rename' && (e.key === 'Enter' || e.key === 'Escape')) { e.preventDefault(); e.stopPropagation(); saveName(e.target, e.key === 'Enter'); } }, true);
  side.addEventListener('focusout', (e) => { if (e.target.id === 'sp-rename' && renaming) saveName(e.target, true); });
  side.addEventListener('keydown', (e) => { if (e.key !== 'Enter' && e.key !== ' ') return; const el = e.target.closest('[data-session], [data-project]'); if (!el || e.target.closest('button')) return; e.preventDefault(); el.click(); });
  $('ptabs').addEventListener('click', (e) => {
    const x = e.target.closest('[data-close]'); if (x) { e.stopPropagation(); closeSession(x.dataset.close); return; }
    const plus = e.target.closest('[data-plus]'); if (plus) { e.stopPropagation(); agentMenu(plus, plus.dataset.plus); return; }
    const t = e.target.closest('[data-tab]'); if (t) showTab(t.dataset.tab);
  });
  $('ptabs').addEventListener('auxclick', (e) => { const t = e.target.closest('[data-tab]'); if (e.button === 1 && t && t.dataset.tab !== OVER) closeSession(t.dataset.tab); });
  $('pover').addEventListener('click', (e) => { const st = e.target.closest('[data-start]'); if (st) start(view.project, st.dataset.start); });
  $('pover').addEventListener('keydown', (e) => { const b = /^[1-9]$/.test(e.key) && $('pover').querySelectorAll('[data-start]')[+e.key - 1]; if (b) { e.preventDefault(); b.click(); } });
  $('ptabs').addEventListener('click', (e) => { if (e.target.closest('[data-panel]')) { e.stopPropagation(); togglePanel(); } }, true);
  $('ppanel').addEventListener('click', async (e) => {
    if (e.target.closest('[data-panel="close"]')) { togglePanel(false); return; }
    const an = e.target.closest('[data-analyze]'); if (an) { analyze(an.dataset.analyze); return; }
    if (e.target.closest('[data-showdone]')) { showDone = !showDone; panelKey = ''; render(); return; }
    const tb = e.target.closest('[data-tab]'); if (tb) { showTab(tb.dataset.tab); return; }
    await taskClick(e, hooks.toast, openSession);
  });
  $('ppanel').addEventListener('submit', (e) => taskSubmit(e, hooks.toast));
  // the panel floats: a click anywhere else, or Esc, puts it away
  document.addEventListener('mousedown', (e) => { if (panelOpen && !e.target.closest('#ppanel') && !e.target.closest('[data-panel]') && !e.target.closest('#toast') && !e.target.closest('#amenu')) togglePanel(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panelOpen && !e.defaultPrevented) togglePanel(false); });
  // a toast about a session opens it
  $('toast').addEventListener('click', () => { if (toastFor) openSession(toastFor); });
  $('wpane').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-wact]')?.dataset.wact; if (!a) return;
    const s = session(activeTab()); if (!s) return;
    if (a === 'resume') resumeSession(s);
  });
  $('amenu').addEventListener('click', async (e) => {
    const pm = e.target.closest('[data-pm]'); if (pm) {
      const pid = $('amenu').dataset.project;
      if (pm.dataset.pm === 'rename') { closeMenu(); renaming = pid; renderSide(); return; }
      if (pm.dataset.pm === 'tasks') { closeMenu(); openProject(pid); togglePanel(true); return; }
      if (pm.dataset.pm === 'remove') {
        if (pm.dataset.armed !== '1') { pm.dataset.armed = '1'; pm.querySelector('.amenu__name').firstChild.textContent = 'Click again to remove'; return; }
        closeMenu(); const r = await act('project_remove', null, { id: pid });
        if (!r.ok) { hooks.toast(r.error); return; }
        if (view.project === pid) view.project = null;
        hooks.toast('Project removed. Nothing changed in its folder.'); await refreshNow(); render(); return;
      }
    }
  });
  $('amenu').addEventListener('click', (e) => { const b = e.target.closest('[data-start]'); if (b && !b.disabled) { const pid = $('amenu').dataset.project; closeMenu(); start(pid, b.dataset.start); } });
  $('amenu').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeMenu(); return; }
    const b = /^[1-9]$/.test(e.key) && $('amenu').querySelectorAll('[data-start]')[+e.key - 1];
    if (b && !b.disabled) { e.preventDefault(); b.click(); }
  });
  $('amenu').tabIndex = -1;
  document.addEventListener('mousedown', (e) => { if (!$('amenu').hidden && !e.target.closest('#amenu') && !e.target.closest('[data-plus]') && !e.target.closest('[data-more]')) closeMenu(); });
  new ResizeObserver(() => fitNow()).observe($('terms'));
  window.addEventListener('resize', fitNow);
  render();
}
/** Opens or closes the project's tasks panel. */
export function togglePanel(open) { panelOpen = open === undefined ? !panelOpen : open; panelKey = ''; render(); if (panelOpen) requestAnimationFrame(() => { const i = $('pp-task'); if (i) i.focus(); }); }

let lastStates = null, toastFor = null;
function announce() {
  const now = new Map(meta.sessions.filter((s) => s.agent !== 'terminal').map((s) => [s.id, s.live ? stateOf(s) : 'ended']));
  if (lastStates) for (const [id, st] of now) {
    const was = lastStates.get(id); if (!was || was === st) continue;
    const s = session(id), p = project(s.project), who = agentName(s.agent) + (p ? ' in ' + p.name : '');
    const text = st === 'wait' ? '◆ ' + who + ' needs you: ' + clip(needs(s), 80) : st === 'done' ? '✓ ' + who + ' finished' + (s.summary && s.summary.title ? ': ' + clip(s.summary.title, 60) : '') : st === 'err' ? '✗ ' + who + ' failed' : st === 'ended' ? '○ ' + who + ' ended' : '';
    if (text) { toastFor = id; hooks.toast(text + '  · open'); }
  }
  lastStates = now;
}
/** Called after every snapshot. */
export function updateWorkspace() { if (live) announce(); render(); }
