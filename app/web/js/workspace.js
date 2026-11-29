// The workspace, laid out like Orca: the sidebar lists the projects, each with its sessions under it; the main area
// shows either the Overview (today, tasks and the map, across every project) or one project, with tabs: its overview
// first, then its terminals and agents, then "+". Sessions keep running in the background when the app closes.
import { Terminal } from '../vendor/xterm/xterm.mjs';
import { FitAddon } from '../vendor/xterm/addon-fit.mjs';
import { WebLinksAddon } from '../vendor/xterm/addon-web-links.mjs';
import { live, meta, act, refreshNow, where } from './source.js';
import { fmtAgo, plural, renderParts } from './core.js';
import { AGENTS, agentIcon, agentName, stateIcon } from './agents.js';
import { taskRow, addField, taskClick, taskSubmit, openTasks, doneTasks, hasModel, autoAnalyze, removeTask } from './tasks.js';
import { openMenu, menuAt, MENU_ICON } from './menu.js';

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
const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (e) { return fallback; } };
const keep = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* this run only */ } };
const folded = stored('overview.folded', {});
const saveFolded = () => keep('overview.folded', folded);
const pinned = new Set(stored('overview.pinned', []));
const savePinned = () => keep('overview.pinned', [...pinned]);
// the last update of each session the owner has seen; UNREAD marks one they asked to keep unread until they open it
const UNREAD = -1;
const seen = stored('overview.seen', {});
// the journey's newest line the owner has seen, per project (Unix ms); a project met for the first time counts as
// seen up to now, so lines written before this existed do not all show as new
const journeySeen = stored('overview.journeySeen', {});
const latestStep = (pid) => meta.journey.reduce((at, j) => (j.project === pid && j.at > at ? j.at : at), 0);
const newSteps = (pid) => { if (journeySeen[pid] === undefined) { journeySeen[pid] = latestStep(pid); keep('overview.journeySeen', journeySeen); } return meta.journey.filter((j) => j.project === pid && j.at > journeySeen[pid]).length; };
const journeyRead = (pid) => { const at = latestStep(pid); if (at > (journeySeen[pid] || 0)) { journeySeen[pid] = at; keep('overview.journeySeen', journeySeen); } };
const saveSeen = () => keep('overview.seen', Object.fromEntries(Object.entries(seen).filter(([id]) => session(id))));

export const session = (id) => meta.sessions.find((s) => s.id === id);
export const project = (id) => meta.projects.find((p) => p.id === id);
export const currentProject = () => view.project;
const sessionsOf = (pid) => meta.sessions.filter((s) => s.project === pid).sort((a, b) => a.started - b.started);
/** A project's sessions as its tabs and the sidebar show them: pinned ones first. */
const ordered = (pid) => { const mine = sessionsOf(pid); return [...mine.filter((s) => pinned.has(s.id)), ...mine.filter((s) => !pinned.has(s.id))]; };
export const needs = (s) => (s.agent === 'terminal' ? '' : s.state === 'wait' ? plain(s.waiting_on || (s.summary && s.summary.needs) || 'an answer') : s.state === 'done' && s.summary && s.summary.needs ? plain(s.summary.needs) : '');
const stateOf = (s) => (!s.live ? 'ended' : needs(s) ? 'wait' : s.state);
/** An agent that stopped on something for the owner (a question, a finished or failed turn) they have not looked at. */
const unread = (s) => s.agent !== 'terminal' && s.live && (seen[s.id] === UNREAD || (['wait', 'done', 'err'].includes(stateOf(s)) && s.updated > (seen[s.id] || 0)));
const markRead = (id) => { const s = session(id); if (s && seen[id] !== s.updated) { seen[id] = s.updated; saveSeen(); } };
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
  // a link opens in the browser on Ctrl+click (Cmd on macOS), as in other terminals: a plain click stays the
  // program's (a TUI reads mouse clicks) and the start of a selection
  const openLink = (e, uri) => { if (e.ctrlKey || e.metaKey) act('open_url', null, { url: uri }); };
  const tip = (on) => { el.title = on ? 'Ctrl+click to open' : ''; };
  term.loadAddon(new WebLinksAddon(openLink, { hover: () => tip(true), leave: () => tip(false) }));
  term.options.linkHandler = { activate: openLink, hover: () => tip(true), leave: () => tip(false) };
  const t = { term, fit, el, attached: false, connecting: false };
  const type = (data) => tauri.invoke('input', { id, data }).catch(() => {});
  // the app's own shortcuts pass through the terminal; everything else is the agent's. xterm.js sends Shift+Enter as
  // a plain Enter, so it would submit: it goes as ESC Enter instead, what Claude Code's /terminal-setup makes a
  // terminal send for a new line
  term.attachCustomKeyEventHandler((e) => {
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.type === 'keydown') type('\x1b\r');
      return false;
    }
    return !(e.ctrlKey && e.shiftKey && /^[ktwp\d]$/i.test(e.key)) && !(e.ctrlKey && /^Page(Up|Down)$/.test(e.key));
  });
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
  view.project = pid; if (tab) { view.tab[pid] = tab; markRead(tab); }
  folded[pid] = false; saveFolded();
  render();
  if (changed) focusTab();
}
export function openSession(id) { const s = session(id); if (s) openProject(s.project, id); }
export function showOverview() { view.project = null; render(); hooks.showOverview(); }
function showTab(tab) { if (!view.project) return; view.tab[view.project] = tab; markRead(tab); render(); focusTab(); }
function focusTab() { requestAnimationFrame(() => { fitNow(); if (activeTab() === OVER) { const f = document.querySelector('.pstart__agent'); if (f) f.focus({ preventScroll: true }); return; } const t = terms.get(activeTab()); if (t && !t.el.hidden) t.term.focus(); }); }
const tabsOf = (pid) => { const ids = ordered(pid).map((s) => s.id); return ids.length ? ids : [OVER]; };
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
export async function agentMenu(at, pid) {
  const p = project(pid); if (!p) return;
  const m = $('amenu'), r = at instanceof Element ? at.getBoundingClientRect() : { left: at.x, bottom: at.y - 4 };
  m.style.left = Math.min(r.left, innerWidth - 260) + 'px'; m.style.top = Math.min(r.bottom + 4, innerHeight - 320) + 'px';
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
  const S = meta.sessions, waiting = S.filter((s) => needs(s) && unread(s)).length, open = openTasks().length;
  const nav = (key, label, count, cls = '') => '<button type="button" class="side__nav' + (!view.project && hooks.overviewTab() === key ? ' is-on' : '') + '" data-nav="' + key + '">' + ICON[key === 'brief' ? 'overview' : 'tasks'] + '<span>' + label + '</span>' + (count ? '<b class="' + cls + '">' + count + '</b>' : '') + '</button>';
  let h = '<nav class="side__top">' + nav('brief', 'Overview', waiting ? waiting + ' need you' : '', 'is-wait') + nav('tasks', 'Tasks', open || '') + '</nav>';
  h += '<div class="side__head"><span>Projects</span><button type="button" class="side__add" data-addproject="1" title="Add project" aria-label="Add project">+</button></div><div class="side__list">';
  if (!meta.projects.length) h += '<div class="side__empty"><p>No projects yet.</p><button class="sg-btn" type="button" data-addproject="1">Add project</button></div>';
  for (const p of meta.projects) {
    const mine = ordered(p.id), isOpen = view.project === p.id, shut = folded[p.id] && !isOpen, waits = mine.some((s) => needs(s) && unread(s));
    h += '<div class="sp' + (isOpen ? ' is-open' : '') + '"><div class="sp__row' + (isOpen && activeTab() === OVER ? ' is-on' : '') + '" data-project="' + p.id + '" role="button" tabindex="0" title="' + esc(placeOf(p)) + '">' +
      '<button type="button" class="sp__fold' + (shut ? ' is-shut' : '') + '" data-fold="' + p.id + '" aria-label="' + (shut ? 'Show' : 'Hide') + ' its sessions"' + (mine.length ? '' : ' disabled') + '>' + ICON.chev + '</button>' +
      (renaming === p.id ? '<input class="sp__rename" id="sp-rename" value="' + esc(p.name) + '" aria-label="Project name" maxlength="60">' : '<span class="sp__name">' + esc(p.name) + '</span>') + (p.machine !== 'local' ? '<span class="sp__machine">' + esc(machineName(p.machine)) + '</span>' : '') + (waits ? stateIcon('wait') : '') +
      '<button type="button" class="sp__plus sp__more" data-more="' + p.id + '" title="Project menu" aria-label="Project menu">⋯</button><button type="button" class="sp__plus" data-plus="' + p.id + '" title="New terminal or agent" aria-label="New terminal or agent">+</button></div>';
    if (!shut && mine.length) h += '<div class="sp__kids">' + mine.map((s) => {
      return '<div class="ss' + (isOpen && activeTab() === s.id ? ' is-on' : '') + (s.live ? '' : ' is-ended') + (unread(s) ? ' is-unread' : '') + '" data-session="' + s.id + '" role="button" tabindex="0">' + agentIcon(s.agent) + '<span class="ss__title">' + esc(titleOf(s)) + '</span>' + (pinned.has(s.id) ? '<span class="pin" title="Pinned">' + MENU_ICON.pin + '</span>' : '') + '<span class="ss__age">' + (s.live ? ago(s.updated) : 'ended') + '</span>' + glyphOf(s) + '</div>';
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
  const tab = activeTab(), mine = ordered(p.id), open = openTasks(p.id), urgent = open.filter((t) => t.priority === 'critical' || t.priority === 'high').length, fresh = panelOpen && panelTab === 'journey' ? 0 : newSteps(p.id);
  const h = mine.map((s) => '<button class="ptab' + (s.id === tab ? ' is-on' : '') + (s.live ? '' : ' is-ended') + (unread(s) ? ' is-unread' : '') + '" type="button" role="tab" aria-selected="' + (s.id === tab) + '" data-tab="' + s.id + '" title="' + esc(titleOf(s) + ' · ' + STATE_WORD[stateOf(s)] + (s.branch ? ' · ⎇ ' + s.branch : '')) + '">' + agentIcon(s.agent) + '<span class="ptab__name">' + esc(titleOf(s)) + '</span>' + glyphOf(s) + (pinned.has(s.id) ? '<span class="pin" title="Pinned">' + MENU_ICON.pin + '</span>' : '<span class="ptab__x" data-close="' + s.id + '" title="Close" aria-label="Close">×</span>') + '</button>').join('') +
    '<button class="ptab ptab--add" type="button" data-plus="' + p.id + '" title="New terminal or agent (Ctrl+Shift+T: terminal)" aria-label="New terminal or agent">+</button><span class="ptabs__where">' + esc(placeOf(p)) + '</span>' +
    '<button class="ptool' + (panelOpen ? ' is-on' : '') + '" type="button" data-panel="toggle" title="' + (fresh ? plural(fresh, 'new line', 'new lines') + ' in the journey · ' : '') + 'Journey and tasks (Ctrl+Shift+P)">' + ICON.tasks + '<span>tasks</span>' + (fresh ? '<i class="ptool__new" aria-label="' + plural(fresh, 'new line', 'new lines') + ' in the journey"></i>' : '') + (open.length ? '<b class="' + (urgent ? 'is-urgent' : '') + '">' + open.length + '</b>' : '') + '</button>';
  if (h !== tabsHtml) { tabsHtml = h; $('ptabs').innerHTML = h; }
}

/* ---------------- a project with no session yet: what can be started there ---------------- */
function renderStart(p) {
  const h = '<div class="pstart"><div class="quiet"><h3>' + esc(p.name) + '</h3><p>' + esc(placeOf(p)) + '</p><div class="pstart__grid">' +
    Object.keys(AGENTS).map((a, i) => '<button type="button" class="pstart__agent" data-start="' + a + '">' + agentIcon(a, 'agent-icon--lg') + '<span>' + esc(agentName(a)) + '</span><kbd>' + (i + 1) + '</kbd></button>').join('') +
    '</div><p class="quiet__next">Agents not installed on this machine say so when started. Later, + in the tab bar starts more.</p></div></div>';
  if ($('pover').dataset.pid !== p.id || !$('pover').childElementCount) { $('pover').dataset.pid = p.id; $('pover').innerHTML = h; }
}

/* ---------------- the project panel, floating over the right side: where the project stands, what its sessions did
   (the journey) and the owner's own tasks ---------------- */
let panelOpen = false, analyzing = false, panelKey = '', showDone = false, panelTab = 'journey', journeyOf = null;
const clock = (ms) => { const d = new Date(ms), today = new Date().toDateString() === d.toDateString(); return today ? d.toTimeString().slice(0, 5) : ago(ms / 1000); };
const sessionTag = (id) => { const s = meta.sessions.find((x) => x.id === id); return '<span class="jn__who">' + (s ? agentIcon(s.agent) : '') + '<span>' + esc(s ? titleOf(s) : 'ended session') + '</span></span>'; };
/** Each running agent: its state and the last thing it did, a way back into it. */
function nowBlock(pid) {
  const lastLine = (id) => { const mine = meta.journey.filter((j) => j.session === id); return mine.length ? mine[mine.length - 1].line : ''; };
  const live = sessionsOf(pid).filter((s) => s.agent !== 'terminal' && s.live);
  if (!live.length) return '';
  return '<section class="pp__sec"><h3>now</h3>' + live.map((s) => '<button type="button" class="pp__session" data-tab="' + s.id + '" title="Open this session">' + glyphOf(s) + '<span><b>' + esc(titleOf(s)) + '</b><em>' + esc(lastLine(s.id) || plain((s.summary && (s.summary.needs || s.summary.next)) || s.last_reply || STATE_WORD[stateOf(s)])) + '</em></span><i class="pp__go" aria-hidden="true">→</i></button>').join('') + '</section>';
}
/** The project's journey, newest first; a session's tag shows that session's lines only, a line opens its session. */
function journeyBlock(pid, model) {
  const all = meta.journey.filter((j) => j.project === pid), shown = (journeyOf ? all.filter((j) => j.session === journeyOf) : all).slice().reverse();
  // with two sessions or more, the header filters to one of them; the lines say who wrote them either way
  const who = [...new Set(all.map((j) => j.session))], named = journeyOf && meta.sessions.find((x) => x.id === journeyOf);
  const head = '<h3>journey' + (who.length > 1 ? '<button type="button" class="jn__filter" data-jfilter="1" aria-haspopup="menu">' + esc(journeyOf ? (named ? titleOf(named) : 'ended session') : 'all sessions') + ' ▾</button>' : '') + '</h3>';
  if (!all.length) return '<section class="pp__sec">' + head + '<p class="pp__muted">' + (model ? 'Each time an agent here finishes a turn, a line about what it did lands here.' : 'Add an OpenRouter key in Settings: then each time an agent finishes a turn, a line about what it did lands here.') + '</p></section>';
  return '<section class="pp__sec">' + head + '<ol class="jn">' + shown.slice(0, 60).map((j) => '<li class="jn__step' + (j.state === 'wait' ? ' is-wait' : '') + '"><button type="button" class="jn__line" data-tab="' + esc(j.session) + '" title="' + esc(j.line) + '">' + esc(j.line) + '</button><span class="jn__meta"><time>' + clock(j.at) + '</time>' + (journeyOf ? '' : sessionTag(j.session)) + '</span></li>').join('') + '</ol></section>';
}
/** The journey's filter: all sessions, or one of those that wrote in it. */
function journeyMenu(at) {
  const pid = view.project, ids = [...new Set(meta.journey.filter((j) => j.project === pid).map((j) => j.session))].reverse();
  const item = (id, label) => ({ label, icon: journeyOf === id ? MENU_ICON.read : MENU_ICON.none, run: () => { journeyOf = id; render(); } });
  openMenu(at, [item(null, 'All sessions'), '-', ...ids.map((id) => { const s = session(id); return item(id, s ? titleOf(s) : 'ended session'); })]);
}
function renderPanel(p) {
  const el = $('ppanel'); el.hidden = !panelOpen || !p; if (el.hidden) return;
  const agents = sessionsOf(p.id).filter((s) => s.agent !== 'terminal'), open = openTasks(p.id), done = doneTasks(p.id), brief = (meta.briefs || {})[p.id];
  const steps = meta.journey.filter((j) => j.project === p.id);
  if (journeyOf && !steps.some((j) => j.session === journeyOf)) journeyOf = null;
  const model = hasModel(), busy = analyzing || (meta.llm && meta.llm.pending > 0);
  const key = JSON.stringify([p.id, agents.map((s) => [s.id, s.state, s.live, s.summary, s.title]), open, done.length, brief, steps.length, steps.length && steps[steps.length - 1].at, analyzing, model, showDone, panelTab, journeyOf, meta.llm && meta.llm.pending]);
  if (key === panelKey) return; panelKey = key;
  const typed = el.querySelector('.tk-add input'), keep = typed && document.activeElement === typed ? typed.value : null;
  const stands = brief && brief.summary
    ? '<p class="pp__brief" title="' + esc(brief.summary) + '">' + esc(brief.summary) + '</p><span class="pp__muted">updated ' + fmtAgo(Math.round((Date.now() - brief.at) / 60000)) + '</span>'
    : '<p class="pp__muted">' + (agents.length ? (model ? 'Press ✦ update for where the whole project stands.' : 'Add an OpenRouter key in Settings for a summary of the whole project.') : 'Nothing has run here yet.') + '</p>';
  const parts = [];
  let h = '<header class="pp__head"><div><h2>' + esc(p.name) + '</h2><span class="pp__muted">' + esc(placeOf(p)) + '</span></div>' +
    (model ? '<button type="button" class="sg-btn pp__analyze" data-analyze="' + p.id + '"' + (busy ? ' disabled' : '') + ' title="Ask the model where this project stands, and add what its sessions did to the journey">' + (busy ? SPIN + (analyzing ? ' updating' : ' reading sessions') : '✦ update') + '</button>' : '') +
    '<button type="button" class="pp__close sg-icon-btn" data-panel="close" aria-label="Close">' + '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 3.5l5 5M8.5 3.5l-5 5" stroke="currentColor" stroke-width="1.3"/></svg></button></header>';
  parts.push(h, '<section class="pp__sec"><h3>summary</h3>' + stands + '</section>');
  h = '<div class="sg-tabs pp__tabs" role="tablist"><button class="sg-tab" role="tab" type="button" data-ptab="journey" aria-selected="' + (panelTab === 'journey') + '">journey</button><button class="sg-tab" role="tab" type="button" data-ptab="tasks" aria-selected="' + (panelTab === 'tasks') + '">tasks' + (open.length ? ' <span class="sg-tab__count">' + open.length + '</span>' : '') + '</button></div>';
  parts.push(h);
  if (panelTab === 'journey') { journeyRead(p.id); parts.push(nowBlock(p.id), journeyBlock(p.id, model)); }
  else {
    parts.push('<section class="pp__sec">' + addField(p.id, 'A note for later · ! high · !! critical') +
      (open.length ? '<div class="tk-list">' + open.map(taskRow).join('') + '</div>' : '<p class="pp__muted">Your own list for this project: what to pick up next, what to check tomorrow.</p>') + '</section>');
    if (done.length) parts.push('<section class="pp__sec"><button type="button" class="pp__toggle" data-showdone="1">' + (showDone ? '▾' : '▸') + ' done <span>' + done.length + '</span></button>' + (showDone ? '<div class="tk-list">' + done.slice(0, 20).map(taskRow).join('') + '</div>' : '') + '</section>');
  }
  renderParts(el, parts);
  if (keep !== null) { const i = el.querySelector('.tk-add input'); if (i) { i.value = keep; i.focus(); } }
}
/** Asks the model where a project stands and what its sessions did since their last journey line. `quiet`: started
 *  by a finished turn, so it says nothing, and keeps a failure (the model is unreachable) out of the owner's way. */
async function analyze(pid, quiet) {
  analyzing = true; render();
  const r = await act('project_analyze', null, { id: pid });
  analyzing = false;
  if (!quiet) hooks.toast(r.ok ? 'Summary updated' + (r.value.steps ? ' · ' + r.value.steps + ' new in the journey' : '') : r.error);
  await refreshNow(); render();
}
// a turn that ends (the agent finished or needs the owner) is a checkpoint for the journey; turns that end close
// together in one project make one analysis, once the transcripts are written
const AUTO_DELAY_MS = 5000, autoTimers = new Map();
function analyzeSoon(pid) {
  if (!live || !autoAnalyze() || !hasModel()) return;
  clearTimeout(autoTimers.get(pid));
  autoTimers.set(pid, setTimeout(() => { autoTimers.delete(pid); if (analyzing) analyzeSoon(pid); else analyze(pid, true); }, AUTO_DELAY_MS));
}

/* ---------------- what a right-click (or ⋯) offers ---------------- */
let renaming = null;
function projectActions(pid, at) {
  const p = project(pid); if (!p) return [];
  return [
    { label: 'New terminal', icon: MENU_ICON.terminal, run: () => start(pid, 'terminal') },
    { label: 'New agent…', icon: MENU_ICON.agent, run: () => agentMenu(at, pid) },
    '-',
    { label: 'Rename', icon: MENU_ICON.rename, run: () => { renaming = pid; renderSide(); } },
    p.machine === 'local' && { label: 'Show folder', icon: MENU_ICON.folder, run: async () => { const r = await act('project_reveal', null, { id: pid }); if (!r.ok) hooks.toast(r.error); } },
    { label: 'Tasks and summary', icon: MENU_ICON.tasks, run: () => { openProject(pid); togglePanel(true); } },
    '-',
    { label: 'Remove project', icon: MENU_ICON.remove, danger: true, confirm: 'Click again to remove', run: () => removeProject(pid) },
  ];
}
async function removeProject(pid) {
  const r = await act('project_remove', null, { id: pid });
  if (!r.ok) { hooks.toast(r.error); return; }
  if (view.project === pid) view.project = null;
  hooks.toast('Project removed. Nothing changed in its folder.'); await refreshNow(); render();
}
function sessionActions(id) {
  const s = session(id); if (!s) return [];
  const agent = s.agent !== 'terminal';
  return [
    pinned.has(id) ? { label: 'Unpin', icon: MENU_ICON.pin, run: () => { pinned.delete(id); savePinned(); render(); } }
      : { label: 'Pin', icon: MENU_ICON.pin, run: () => { pinned.add(id); savePinned(); render(); } },
    agent && s.live && (unread(s) ? { label: 'Mark as read', icon: MENU_ICON.read, run: () => { markRead(id); render(); } }
      : { label: 'Mark as unread', icon: MENU_ICON.unread, run: () => { seen[id] = UNREAD; saveSeen(); render(); } }),
    '-',
    !s.live && { label: agent ? 'Resume' : 'Reopen', icon: MENU_ICON.resume, run: () => { openSession(id); resumeSession(s); } },
    s.live && { label: agent ? 'End session' : 'Close terminal', icon: MENU_ICON.stop, danger: true, confirm: 'Click again to end', run: () => endSession(id) },
    !s.live && { label: 'Remove', icon: MENU_ICON.remove, danger: true, run: () => closeSession(id) },
  ];
}
async function endSession(id) {
  endedByYou.add(id);
  const r = await act('stop', id); if (!r.ok) hooks.toast(r.error);
  await refreshNow(); render();
}
/** A task card's own buttons, offered as a menu. */
function taskActions(card) {
  const press = (sel) => { const b = card.querySelector(sel); return b && (() => b.click()); };
  const done = card.classList.contains('is-done');
  return [
    press('[data-tcheck]') && { label: done ? 'Reopen' : 'Mark as done', icon: done ? MENU_ICON.undo : MENU_ICON.read, run: press('[data-tcheck]') },
    press('[data-tsend]') && { label: 'Send to agent', icon: MENU_ICON.send, run: press('[data-tsend]') },
    '-',
    { label: 'Remove', icon: MENU_ICON.remove, danger: true, run: () => removeTask(card.dataset.task, hooks.toast) },
  ];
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
  // what the owner is looking at is read, unless they asked to keep it unread
  if (unread(s) && seen[s.id] !== UNREAD && document.hasFocus()) { markRead(s.id); renderSide(); renderTabs(project(s.project)); }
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
    const more = e.target.closest('[data-more]'); if (more) { e.stopPropagation(); const r = more.getBoundingClientRect(), at = { x: r.left, y: r.bottom + 4 }; openMenu(at, projectActions(more.dataset.more, at)); return; }
    if (e.target.closest('#sp-rename')) return;
    const fold = e.target.closest('[data-fold]'); if (fold) { folded[fold.dataset.fold] = !folded[fold.dataset.fold]; saveFolded(); renderSide(); return; }
    const ss = e.target.closest('[data-session]'); if (ss) { openSession(ss.dataset.session); return; }
    const pr = e.target.closest('[data-project]'); if (pr) openProject(pr.dataset.project, OVER);
  });
  side.addEventListener('contextmenu', (e) => {
    const ss = e.target.closest('[data-session]'); if (ss) { menuAt(e, sessionActions(ss.dataset.session)); return; }
    const pr = e.target.closest('[data-project]'); if (pr) menuAt(e, projectActions(pr.dataset.project, { x: e.clientX, y: e.clientY }));
  });
  $('ptabs').addEventListener('contextmenu', (e) => { const t = e.target.closest('[data-tab]'); if (t && session(t.dataset.tab)) menuAt(e, sessionActions(t.dataset.tab)); });
  document.addEventListener('contextmenu', (e) => { const card = e.target.closest('[data-task]'); if (card) menuAt(e, taskActions(card)); });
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
  $('ptabs').addEventListener('auxclick', (e) => { const t = e.target.closest('[data-tab]'); if (e.button === 1 && t && t.dataset.tab !== OVER && !pinned.has(t.dataset.tab)) closeSession(t.dataset.tab); });
  $('pover').addEventListener('click', (e) => { const st = e.target.closest('[data-start]'); if (st) start(view.project, st.dataset.start); });
  $('pover').addEventListener('keydown', (e) => { const b = /^[1-9]$/.test(e.key) && $('pover').querySelectorAll('[data-start]')[+e.key - 1]; if (b) { e.preventDefault(); b.click(); } });
  $('ptabs').addEventListener('click', (e) => { if (e.target.closest('[data-panel]')) { e.stopPropagation(); togglePanel(); } }, true);
  $('ppanel').addEventListener('click', async (e) => {
    if (e.target.closest('[data-panel="close"]')) { togglePanel(false); return; }
    const an = e.target.closest('[data-analyze]'); if (an) { analyze(an.dataset.analyze); return; }
    if (e.target.closest('[data-showdone]')) { showDone = !showDone; panelKey = ''; render(); return; }
    const pt = e.target.closest('[data-ptab]'); if (pt) { panelTab = pt.dataset.ptab; render(); return; }
    const jf = e.target.closest('[data-jfilter]'); if (jf) { journeyMenu(jf); return; }
    // a session that was closed since its line was written has no tab to open
    // opening a session puts the panel away and shows the end of its terminal, where its last turn ended (the
    // terminal keeps no marks of where each turn began, so an older line cannot scroll to its own turn)
    const tb = e.target.closest('[data-tab]'); if (tb) {
      const id = tb.dataset.tab; if (!session(id)) { hooks.toast('That session was closed'); return; }
      togglePanel(false); showTab(id);
      requestAnimationFrame(() => { const t = terms.get(id); if (t) t.term.scrollToBottom(); });
      return;
    }
    await taskClick(e, hooks.toast, openSession);
  });
  $('ppanel').addEventListener('submit', (e) => taskSubmit(e, hooks.toast));
  // the panel floats: a click anywhere else, or Esc, puts it away
  document.addEventListener('mousedown', (e) => { if (panelOpen && !e.target.closest('#ppanel') && !e.target.closest('[data-panel]') && !e.target.closest('#toast') && !e.target.closest('#amenu, #cmenu')) togglePanel(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panelOpen && !e.defaultPrevented) togglePanel(false); });
  // a toast about a session opens it
  $('toast').addEventListener('click', () => { if (toastFor) openSession(toastFor); });
  $('wpane').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-wact]')?.dataset.wact; if (!a) return;
    const s = session(activeTab()); if (!s) return;
    if (a === 'resume') resumeSession(s);
  });
  $('amenu').addEventListener('click', (e) => { const b = e.target.closest('[data-start]'); if (b && !b.disabled) { const pid = $('amenu').dataset.project; closeMenu(); start(pid, b.dataset.start); } });
  $('amenu').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeMenu(); return; }
    const b = /^[1-9]$/.test(e.key) && $('amenu').querySelectorAll('[data-start]')[+e.key - 1];
    if (b && !b.disabled) { e.preventDefault(); b.click(); }
  });
  $('amenu').tabIndex = -1;
  document.addEventListener('mousedown', (e) => { if (!$('amenu').hidden && !e.target.closest('#amenu') && !e.target.closest('[data-plus]') && !e.target.closest('#cmenu')) closeMenu(); });
  new ResizeObserver(() => fitNow()).observe($('terms'));
  window.addEventListener('resize', fitNow);
  render();
}
/** Opens or closes the project's tasks panel. */
export function togglePanel(open) { panelOpen = open === undefined ? !panelOpen : open; panelKey = ''; render(); if (panelOpen) requestAnimationFrame(() => { const i = $('pp-task'); if (i) i.focus(); }); }

let lastStates = null, lastWritten = new Map(), toastFor = null;
function announce() {
  const agents = meta.sessions.filter((s) => s.agent !== 'terminal');
  const now = new Map(agents.map((s) => [s.id, s.live ? stateOf(s) : 'ended']));
  // a turn shorter than the time between two refreshes is never seen running: it shows as a finished session
  // whose transcript moved on, which is a turn that ended all the same
  if (lastStates) for (const s of agents) {
    const st = now.get(s.id), before = lastWritten.get(s.id);
    if ((st === 'wait' || st === 'done') && lastStates.get(s.id) === st && before !== undefined && s.updated > before) analyzeSoon(s.project);
  }
  lastWritten = new Map(agents.map((s) => [s.id, s.updated]));
  if (lastStates) for (const [id, st] of now) {
    const was = lastStates.get(id); if (!was || was === st) continue;
    const s = session(id), p = project(s.project);
    if ((st === 'wait' || st === 'done') && (was === 'run' || was === 'new')) analyzeSoon(s.project);
    const who = agentName(s.agent) + (p ? ' in ' + p.name : '');
    const text = st === 'wait' ? '◆ ' + who + ' needs you: ' + clip(needs(s), 80) : st === 'done' ? '✓ ' + who + ' finished' + (s.summary && s.summary.title ? ': ' + clip(s.summary.title, 60) : '') : st === 'err' ? '✗ ' + who + ' failed' : st === 'ended' ? '○ ' + who + ' ended' : '';
    if (text) { toastFor = id; hooks.toast(text + '  · open'); }
  }
  lastStates = now;
}
/** Called after every snapshot. */
export function updateWorkspace() { if (live) announce(); render(); }
