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
import { openMenu, menuAt, menuShows, MENU_ICON } from './menu.js';
import { registerSelect, selectTrigger } from './listbox.js';

const tauri = typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.core;
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const plain = (t) => String(t || '').replace(/[#*`>_]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (t, n) => { t = plain(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const ago = (sec) => { const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60)); return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd'; };
const SPIN = stateIcon('run', { label: false });
const OVER = 'overview';
const STATE_WORD = { run: 'working', new: 'ready', wait: 'needs you', done: 'done', err: 'error', idle: 'asleep', ended: 'ended' };
const ICON = {
  overview: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1 11 3.5 6 6 1 3.5Z" fill="none" stroke="currentColor"/><path d="M1 6.5 6 9 11 6.5" fill="none" stroke="currentColor" opacity=".55"/></svg>',
  tasks: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M3.8 6.1 5.3 7.6 8.2 4.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  project: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 3.5h3l1 1h5v5h-9Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
  close: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3 3 9" stroke="currentColor" stroke-width="1.3"/></svg>',
  more: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6h.01M6 6h.01M9.5 6h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  chev: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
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
export function markAllRead() {
  for (const s of meta.sessions) if (s.agent !== 'terminal') seen[s.id] = s.updated;
  saveSeen(); render();
}
const titleOf = (s) => (s.agent === 'terminal' ? 'terminal' : clip((s.summary && s.summary.title) || s.title || agentName(s.agent), 60));
const placeOf = (p) => (p.machine === 'local' ? where(p.path) : p.machine + ':' + p.path);

/* ---------------- terminals ---------------- */
const terms = new Map();   // session id -> { term, fit, el, attached, connecting }
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
/** xterm.js draws on a canvas, so it takes Signal's colours as values: the 16 ANSI colours from --sg-terminal-*. */
function terminalTheme() {
  const css = getComputedStyle(document.documentElement), token = (name) => css.getPropertyValue('--sg-' + name).trim();
  const capital = (name) => name[0].toUpperCase() + name.slice(1);
  return Object.fromEntries([
    ['background', token('surface-sunken')], ['foreground', token('text-primary')], ['cursor', token('text-primary')],
    ['selectionBackground', token('selection-bg')], ['selectionInactiveBackground', token('selection-bg-inactive')],
    ...ANSI.flatMap((name) => [[name, token('terminal-' + name)], ['bright' + capital(name), token('terminal-bright-' + name)]]),
  ]);
}
function terminalFor(id) {
  if (terms.has(id)) return terms.get(id);
  const el = document.createElement('div'); el.className = 'term'; el.hidden = true; el.dataset.session = id; $('terms').append(el);
  const term = new Terminal({ fontFamily: '"JetBrainsMono Nerd Font", "JetBrainsMono Nerd Font Mono", "JetBrains Mono", "Symbols Nerd Font Mono", ui-monospace, monospace', fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, theme: terminalTheme() });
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
    // Ctrl+Shift+V pastes, as in other Linux terminals: xterm.js has no paste key of its own, and Ctrl+V is the
    // shell's (insert the next key literally)
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v') {
      if (e.type === 'keydown') pasteClipboard(term);
      return false;
    }
    return !(e.ctrlKey && e.shiftKey && /^[ktwpd\d]$/i.test(e.key)) && !(e.ctrlKey && /^(Page(Up|Down)|Tab)$/.test(e.key));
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
  for (const [id, t] of terms) {
    if (t.el.hidden) continue;
    try { t.fit.fit(); } catch (e) { continue; }
    if (t.attached) tauri.invoke('resize', { id, cols: t.term.cols, rows: t.term.rows }).catch(() => {});
  }
}
function dropTerminal(id) { const t = terms.get(id); if (t) { t.term.dispose(); t.el.remove(); terms.delete(id); } }

/* ---------------- navigation ---------------- */
export function openProject(pid, tab) {
  if (!project(pid)) return;
  const changed = view.project !== pid || (tab && view.tab[pid] !== tab);
  view.project = pid; if (tab) { place(pid, tab); view.tab[pid] = tab; markRead(tab); visit(tab); }
  folded[pid] = false; saveFolded();
  render();
  if (changed) focusTab();
}
export function openSession(id) { const s = session(id); if (s) openProject(s.project, id); }
export function showOverview() { view.project = null; render(); hooks.showOverview(); }
function showTab(tab) { if (!view.project) return; place(view.project, tab); view.tab[view.project] = tab; markRead(tab); visit(tab); render(); focusTab(); }

/* ---------------- images into an agent: by their path, which Claude Code attaches ---------------- */
const quotePath = (path) => (/^[\w@%+=:,./-]+$/.test(path) ? path : "'" + path.replace(/'/g, "'\\''") + "'");
function giveFiles(paths) {
  const s = session(activeTab()); if (!s || !s.live || !paths.length) return;
  if (project(s.project).machine !== 'local') { hooks.toast('Files go to sessions on this computer only'); return; }
  tauri.invoke('input', { id: s.id, data: paths.map(quotePath).join(' ') + ' ' }).catch(() => {});
  const t = terms.get(s.id); if (t) t.term.focus();
}
/** The clipboard into a terminal: text is pasted; an image alone is saved and goes in as its path. */
async function pasteClipboard(term) {
  const r = await act('clipboard_paste');
  if (!r.ok) { hooks.toast('Could not read the clipboard: ' + r.error); return; }
  if (r.value.kind === 'text') term.paste(r.value.text);
  else if (r.value.kind === 'image') giveFiles([r.value.path]);
}
const base64Of = (blob) => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = fail; r.readAsDataURL(blob); });

/* ---------------- split: two of a project's running sessions side by side ---------------- */
// a pair keeps its two places, [left, right], while the focus moves between them; showing a session that is not in
// it puts it in the focused place. A pair whose session stops running comes apart by itself.
const pairs = {};
function pairOf(pid) {
  const pair = pairs[pid];
  if (pair && !pair.every((id) => { const s = session(id); return s && s.project === pid && s.live; })) delete pairs[pid];
  return pairs[pid] || null;
}
function place(pid, tab) { const pair = pairOf(pid); if (pair && !pair.includes(tab) && session(tab) && session(tab).live) pair[Math.max(0, pair.indexOf(view.tab[pid]))] = tab; }
export function toggleSplit() {
  const pid = view.project; if (!pid) return;
  if (pairOf(pid)) { delete pairs[pid]; render(); focusTab(); return; }
  const here = activeTab(), running = (id) => { const s = session(id); return s && s.project === pid && s.live && id !== here; };
  const other = recent.find(running) || ordered(pid).map((s) => s.id).find(running);
  if (!session(here) || !session(here).live || !other) { hooks.toast('A split needs two running sessions in this project'); return; }
  pairs[pid] = [here, other]; render(); focusTab();
}

/* ---------------- Ctrl+Tab: most recently used, across projects ---------------- */
// sessions newest first, as they were last shown. While Ctrl is held each Ctrl+Tab steps one further back, like an
// app switcher, and releasing Ctrl brings the one it stopped on to the front: two quick presses flip between the
// last two sessions, wherever they are.
let recent = [], walking = null;
function visit(id) { if (walking === null && session(id)) recent = [id, ...recent.filter((x) => x !== id)]; }
export function switchRecent(step) {
  recent = recent.filter((id) => session(id));
  if (!recent.length || (recent.length === 1 && recent[0] === activeTab())) return;
  if (walking === null) walking = recent[0] === activeTab() ? 0 : -1;
  walking = (((walking + step) % recent.length) + recent.length) % recent.length;
  openSession(recent[walking]);
}
export function endSwitch() { if (walking === null) return; const id = recent[walking]; walking = null; visit(id); }
function focusTab() { requestAnimationFrame(() => { fitNow(); if (activeTab() === OVER) { const f = document.querySelector('.pstart__agent'); if (f) f.focus({ preventScroll: true }); return; } const t = terms.get(activeTab()); if (t && !t.el.hidden) t.term.focus(); }); }
const tabsOf = (pid) => { const ids = ordered(pid).map((s) => s.id); return ids.length ? ids : [OVER]; };
export function cycle(step) { if (!view.project) return; const all = tabsOf(view.project), i = all.indexOf(activeTab()); showTab(all[(i + step + all.length) % all.length]); }
export function showIndex(n) { if (!view.project) return; const all = tabsOf(view.project); if (all[n]) showTab(all[n]); }

/** Starts `agent` (or a terminal) in a project and shows its tab. */
export async function start(pid, agent, account) {
  const r = await act('start', null, { projectId: pid, agent, account: account || null });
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
  // an agent's accounts follow it, on this computer only: a remote agent runs as that machine's own login
  const accounts = (a) => (p.machine === 'local' ? (meta.accounts || []).filter((x) => x.agent === a) : []);
  const items = (list) => Object.keys(AGENTS).flatMap((a, i) => {
    const off = a !== 'terminal' && Array.isArray(list) && !list.includes(a), checking = a !== 'terminal' && !list;
    const row = { label: (a === 'terminal' ? 'open a terminal' : 'start ' + agentName(a)) + (off ? ' · not installed' : ''), icon: agentIcon(a), key: String(i + 1), disabled: off || checking, run: () => start(pid, a) };
    return [row, ...accounts(a).map((x) => ({ label: 'start ' + agentName(a) + ' · ' + x.name, icon: agentIcon(a), disabled: off || checking, run: () => start(pid, a, x.id) }))];
  });
  openMenu(at, items(null));
  const list = await agentsOn(p.machine);
  if (list && list.error) hooks.toast(list.error);
  if (menuShows(items(null))) openMenu(at, items(list));
}

/* ---------------- the sidebar ---------------- */
function renderSide() {
  const S = meta.sessions, waiting = S.filter((s) => needs(s) && unread(s)).length, open = openTasks().length;
  const current = (on) => (on ? ' aria-current="page"' : '');
  const nav = (key, label, count, tone = '') => '<button type="button" class="sg-nav__item" data-nav="' + key + '"' + current(!view.project && hooks.overviewTab() === key) + '>' + ICON[key === 'brief' ? 'overview' : 'tasks'] + '<span class="sg-nav__label">' + label + '</span>' + (count ? '<span class="sg-nav__count' + tone + '">' + count + '</span>' : '') + '</button>';
  const action = (attr, label, glyph) => '<button type="button" class="sg-icon-btn" ' + attr + ' title="' + label + '" aria-label="' + label + '">' + glyph + '</button>';
  let h = '<nav class="sg-nav" aria-label="Overview">' + nav('brief', 'Overview', waiting ? waiting + (waiting === 1 ? ' needs you' : ' need you') : '', ' sg-nav__count--wait') + nav('tasks', 'Tasks', open || '') + '</nav>';
  h += '<div class="side__head"><div class="sg-section-head"><span>projects</span><span class="sg-section-head__count">' + meta.projects.length + '</span></div>' + action('data-addproject="1"', 'Add project', MENU_ICON.agent) + '</div><nav class="sg-nav side__list" aria-label="Projects">';
  if (!meta.projects.length) h += '<div class="sg-empty"><div>No projects yet.</div><button class="sg-btn" type="button" data-addproject="1">add project</button></div>';
  for (const p of meta.projects) {
    const mine = ordered(p.id), isOpen = view.project === p.id, shut = !!folded[p.id], waits = mine.some((s) => needs(s) && unread(s));
    h += '<div class="sg-nav__group"><div class="sg-nav__item" data-project="' + p.id + '" role="link" tabindex="0" title="' + esc(placeOf(p)) + '"' + current(isOpen && activeTab() === OVER) + '>' +
      '<button type="button" class="sg-nav__fold" data-fold="' + p.id + '" aria-expanded="' + (!shut && mine.length > 0) + '" aria-label="' + (!mine.length ? 'No sessions' : shut ? 'Show its sessions' : 'Hide its sessions') + '"' + (mine.length ? '' : ' disabled') + '>' + ICON.chev + '</button>' +
      (renaming === p.id ? '<input class="sg-input sg-input--edit" id="sp-rename" value="' + esc(p.name) + '" aria-label="Project name" maxlength="60">' : '<span class="sg-nav__label">' + esc(p.name) + '</span>') +
      (p.machine !== 'local' ? '<span class="sg-nav__meta">' + esc(machineName(p.machine)) + '</span>' : '') + (waits ? stateIcon('wait') : '') +
      '<span class="sg-nav__actions">' + action('data-more="' + p.id + '"', 'Project menu', ICON.more) + action('data-plus="' + p.id + '"', 'New terminal or agent', MENU_ICON.agent) + '</span></div>';
    if (worktreeFor === p.id) h += '<div class="sg-nav__children"><div class="sg-nav__item">' + MENU_ICON.branch + '<input class="sg-input sg-input--edit" id="sp-worktree" placeholder="branch for the worktree" aria-label="Branch for the new worktree" maxlength="100" spellcheck="false"></div></div>';
    if (!shut && mine.length) h += '<div class="sg-nav__children">' + mine.map((s) => '<div class="sg-nav__item' + (s.live ? '' : ' is-ended') + (unread(s) ? ' is-unread' : '') + '" data-session="' + s.id + '" role="link" tabindex="0"' + current(isOpen && activeTab() === s.id) + '>' +
      agentIcon(s.agent) + '<span class="sg-nav__label">' + esc(titleOf(s)) + '</span>' + (pinned.has(s.id) ? '<span class="pin" title="Pinned">' + MENU_ICON.pin + '</span>' : '') +
      '<span class="sg-nav__meta">' + (s.live ? ago(s.updated) : 'ended') + '</span>' + glyphOf(s) + '</div>').join('') + '</div>';
    h += '</div>';
  }
  h += '</nav>';
  if (h !== sideHtml) { sideHtml = h; $('side').innerHTML = h; }
  const ri = $('sp-rename'); if (ri && document.activeElement !== ri) { ri.focus(); ri.select(); }
  const wi = $('sp-worktree'); if (wi && document.activeElement !== wi) wi.focus();
}
let sideHtml = '', tabsHtml = '';
/** A session's status glyph: an agent's state; a terminal shows one only once it has closed. */
const glyphOf = (s) => { const st = stateOf(s); return st === 'ended' ? stateIcon('ended') : s.agent === 'terminal' || st === 'new' ? '' : stateIcon(st); };
const machineName = (alias) => (alias === 'local' ? meta.host || 'this computer' : (meta.machines.find((m) => m.alias === alias) || { name: alias }).name);

/* ---------------- a project: tabs, its overview, a session ---------------- */
function renderTabs(p) {
  const tab = activeTab(), mine = ordered(p.id), open = openTasks(p.id), urgent = open.filter((t) => t.priority === 'critical' || t.priority === 'high').length, fresh = panelOpen && panelTab === 'journey' ? 0 : newSteps(p.id);
  const tabOf = (s) => '<div class="sg-tabstrip__tab' + (unread(s) ? ' is-unread' : '') + '">' +
    '<button type="button" class="sg-tabstrip__open" data-tab="' + s.id + '"' + (s.id === tab ? ' aria-current="page"' : '') + ' title="' + esc(titleOf(s) + ' · ' + STATE_WORD[stateOf(s)] + (s.branch ? ' · ⎇ ' + s.branch : '')) + '">' +
    agentIcon(s.agent) + '<span class="sg-tabstrip__label">' + esc(titleOf(s)) + '</span>' + glyphOf(s) + (pinned.has(s.id) ? '<span class="pin" title="Pinned">' + MENU_ICON.pin + '</span>' : '') + '</button>' +
    (pinned.has(s.id) ? '' : '<button type="button" class="sg-tabstrip__close" data-close="' + s.id + '" title="Close" aria-label="Close ' + esc(titleOf(s)) + '">' + ICON.close + '</button>') + '</div>';
  const counts = [open.length ? String(open.length) : '', fresh ? fresh + ' new' : ''].filter(Boolean).join(' · ');
  const h = mine.map(tabOf).join('') +
    '<button class="sg-icon-btn" type="button" data-plus="' + p.id + '" title="New terminal or agent (Ctrl+Shift+T: terminal)" aria-label="New terminal or agent">' + MENU_ICON.agent + '</button>' +
    '<div class="sg-tabstrip__end"><span class="sg-tabstrip__meta">' + esc(placeOf(p)) + '</span>' +
    '<button class="sg-btn sg-btn--ghost" type="button" data-panel="toggle" aria-pressed="' + panelOpen + '" title="' + (fresh ? plural(fresh, 'new line', 'new lines') + ' in the journey · ' : '') + 'Journey and tasks (Ctrl+Shift+P)">' + ICON.tasks + 'tasks' + (counts ? '<span class="sg-tabstrip__count">' + counts + '</span>' : '') + '</button></div>';
  if (h !== tabsHtml) { tabsHtml = h; $('ptabs').innerHTML = h; }
}

/* ---------------- a project with no session yet: what can be started there ---------------- */
function renderStart(p) {
  const h = '<div class="pstart"><div class="quiet"><h3>' + esc(p.name) + '</h3><p>' + esc(placeOf(p)) + '</p><div class="pstart__grid">' +
    Object.keys(AGENTS).map((a, i) => '<button type="button" class="sg-btn sg-btn--lg" data-start="' + a + '"><kbd>' + (i + 1) + '</kbd>' + agentIcon(a) + '<span>' + esc(agentName(a)) + '</span></button>').join('') +
    '</div></div></div>';
  if ($('pover').dataset.pid !== p.id || !$('pover').childElementCount) { $('pover').dataset.pid = p.id; $('pover').innerHTML = h; }
}

/* ---------------- the project panel, floating over the right side: where the project stands, what its sessions did
   (the journey) and the owner's own tasks ---------------- */
let panelOpen = false, analyzing = false, panelKey = '', showDone = false, panelTab = 'journey', journeyOf = null;
const clock = (ms) => { const d = new Date(ms), today = new Date().toDateString() === d.toDateString(); return today ? d.toTimeString().slice(0, 5) : ago(ms / 1000); };
/** Each running agent: its state and the last thing it did, a way back into it. */
function nowBlock(pid) {
  const lastLine = (id) => { const mine = meta.journey.filter((j) => j.session === id); return mine.length ? mine[mine.length - 1].line : ''; };
  const live = sessionsOf(pid).filter((s) => s.agent !== 'terminal' && s.live);
  if (!live.length) return '';
  return '<section class="sg-popover__section"><h3 class="sg-popover__title">now · ' + live.length + '</h3>' + live.map((s) => '<button type="button" class="sg-row" data-tab="' + s.id + '" title="Open this session">' + glyphOf(s) + '<span class="sg-row__title">' + esc(titleOf(s)) + '</span><span class="sg-row__age">' + ago(s.updated) + '</span><span class="sg-row__meta">' + esc(lastLine(s.id) || plain((s.summary && (s.summary.needs || s.summary.next)) || s.last_reply || STATE_WORD[stateOf(s)])) + '</span></button>').join('') + '</section>';
}
/** The project's journey, newest first; a session's tag shows that session's lines only, a line opens its session. */
function journeyBlock(pid, model) {
  const all = meta.journey.filter((j) => j.project === pid), shown = (journeyOf ? all.filter((j) => j.session === journeyOf) : all).slice().reverse();
  // with two sessions or more, the header filters to one of them; the lines say who wrote them either way
  const who = [...new Set(all.map((j) => j.session))], named = journeyOf && meta.sessions.find((x) => x.id === journeyOf);
  const head = '<div class="jn__head"><h3 class="sg-popover__title" id="jn-label">journey · ' + shown.length + '</h3>' + (who.length > 1 ? selectTrigger('journey', journeyOf ? (named ? titleOf(named) : 'ended session') : 'all sessions', { id: 'jn-filter', labelledby: 'jn-label' }) : '') + '</div>';
  if (!all.length) return '<section class="sg-popover__section">' + head + '<p class="pp__muted">' + (model ? 'Each turn an agent finishes adds a line here.' : 'Add a model key in Settings to log what each agent does.') + '</p></section>';
  const step = (j) => { const s = session(j.session);
    return '<li><button type="button" class="sg-row" data-tab="' + esc(j.session) + '" title="' + esc(j.line) + '">' + (j.state === 'wait' ? stateIcon('wait') : agentIcon(s ? s.agent : 'terminal')) +
      '<span class="sg-row__title">' + esc(j.line) + '</span><span class="sg-row__age">' + clock(j.at) + '</span>' + (journeyOf ? '' : '<span class="sg-row__meta">' + esc(s ? titleOf(s) : 'ended session') + '</span>') + '</button></li>'; };
  return '<section class="sg-popover__section">' + head + '<ol class="jn">' + shown.slice(0, 60).map(step).join('') + '</ol></section>';
}
/** The journey's filter: all sessions, or one of those that wrote in it. */
registerSelect('journey', {
  options: () => {
    const ids = [...new Set(meta.journey.filter((j) => j.project === view.project).map((j) => j.session))].reverse();
    return [null, ...ids].map((id) => { const s = id && session(id); return { value: id, label: !id ? 'all sessions' : s ? titleOf(s) : 'ended session', selected: journeyOf === id }; });
  },
  choose: (id) => { journeyOf = id; render(); },
});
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
    : '<p class="pp__muted">' + (agents.length ? (model ? 'Press ✦ update for a summary.' : 'Add a model key in Settings for a summary.') : 'Start an agent to get a summary.') + '</p>';
  const parts = [];
  let h = '<header class="sg-popover__section pp__head"><div><h2>' + esc(p.name) + '</h2><span class="pp__muted">' + esc(placeOf(p)) + '</span></div>' +
    (model ? '<button type="button" class="sg-btn" data-analyze="' + p.id + '"' + (busy ? ' disabled' : '') + ' title="Summarize the project and what its sessions did">' + (busy ? SPIN + (analyzing ? ' updating' : ' reading sessions') : '✦ update') + '</button>' : '') +
    '<button type="button" class="sg-icon-btn" data-panel="close" aria-label="Close">' + '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 3.5l5 5M8.5 3.5l-5 5" stroke="currentColor" stroke-width="1.3"/></svg></button></header>';
  parts.push(h, '<section class="sg-popover__section"><h3 class="sg-popover__title">summary</h3>' + stands + '</section>');
  h = '<div class="sg-tabs" role="tablist"><button class="sg-tab" role="tab" type="button" data-ptab="journey" aria-selected="' + (panelTab === 'journey') + '">journey</button><button class="sg-tab" role="tab" type="button" data-ptab="tasks" aria-selected="' + (panelTab === 'tasks') + '">tasks' + (open.length ? ' <span class="sg-tab__count">' + open.length + '</span>' : '') + '</button></div>';
  parts.push(h);
  if (panelTab === 'journey') { journeyRead(p.id); parts.push(nowBlock(p.id), journeyBlock(p.id, model)); }
  else {
    parts.push('<section class="sg-popover__section">' + addField(p.id, 'Add a task · ! high · !! critical') +
      (open.length ? '<div class="tk-list">' + open.map(taskRow).join('') + '</div>' : '<p class="pp__muted">No tasks.</p>') + '</section>');
    if (done.length) parts.push('<section class="sg-popover__section"><button type="button" class="sg-link sg-link--subtle" data-showdone="1" aria-expanded="' + showDone + '">' + (showDone ? 'hide' : 'show') + ' done · ' + done.length + '</button>' + (showDone ? '<div class="tk-list">' + done.slice(0, 20).map(taskRow).join('') + '</div>' : '') + '</section>');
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
let renaming = null, worktreeFor = null;
function projectActions(pid, at) {
  const p = project(pid); if (!p) return [];
  return [
    { label: 'new terminal', icon: MENU_ICON.terminal, run: () => start(pid, 'terminal') },
    { label: 'new agent…', icon: MENU_ICON.agent, run: () => agentMenu(at, pid) },
    { label: 'new worktree…', icon: MENU_ICON.branch, run: () => { worktreeFor = pid; renderSide(); } },
    '-',
    { label: 'rename', icon: MENU_ICON.rename, run: () => { renaming = pid; renderSide(); } },
    p.machine === 'local' && { label: 'show folder', icon: MENU_ICON.folder, run: async () => { const r = await act('project_reveal', null, { id: pid }); if (!r.ok) hooks.toast(r.error); } },
    { label: 'tasks and summary', icon: MENU_ICON.tasks, run: () => { openProject(pid); togglePanel(true); } },
    '-',
    { label: 'remove project', icon: MENU_ICON.remove, danger: true, confirm: removeQuestion(pid), run: () => removeProject(pid) },
  ];
}
/** The confirm for removing a project: it says how many running sessions removing it ends. */
export function removeQuestion(pid) {
  const p = project(pid), running = sessionsOf(pid).filter((s) => s.live).length;
  return {
    title: 'Remove project',
    body: 'This removes {name} from Overview' + (running ? ' and ends its ' + running + (running === 1 ? ' running session' : ' running sessions') : '') + '. Nothing changes in its folder.',
    name: p ? p.name : 'this project',
    action: running ? 'end and remove' : 'remove project',
  };
}
export async function removeProject(pid) {
  // the page resumes a session that stops while its tab shows: these stop because the owner asked, so they must not
  // come back, and the project's view goes first. Measured 2026-12-01: without this a resumed terminal outlived its
  // removed project.
  for (const s of sessionsOf(pid)) endedByYou.add(s.id);
  if (view.project === pid) { view.project = null; render(); }
  const r = await act('project_remove', null, { id: pid });
  if (!r.ok) { hooks.toast(r.error); return; }
  hooks.toast('Project removed. Nothing changed in its folder.'); await refreshNow(); render();
}
function sessionActions(id) {
  const s = session(id); if (!s) return [];
  const agent = s.agent !== 'terminal';
  return [
    pinned.has(id) ? { label: 'unpin', icon: MENU_ICON.pin, run: () => { pinned.delete(id); savePinned(); render(); } }
      : { label: 'pin', icon: MENU_ICON.pin, run: () => { pinned.add(id); savePinned(); render(); } },
    agent && s.live && (unread(s) ? { label: 'mark as read', icon: MENU_ICON.read, run: () => { markRead(id); render(); } }
      : { label: 'mark as unread', icon: MENU_ICON.unread, run: () => { seen[id] = UNREAD; saveSeen(); render(); } }),
    '-',
    !s.live && { label: agent ? 'resume' : 'reopen', icon: MENU_ICON.resume, run: () => { openSession(id); resumeSession(s); } },
    s.live && { label: agent ? 'end session' : 'close terminal', icon: MENU_ICON.stop, run: () => endSession(id) },
    { label: 'remove', icon: MENU_ICON.remove, danger: true, run: () => closeSession(id) },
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
    press('[data-tcheck]') && { label: done ? 'reopen' : 'mark as done', icon: done ? MENU_ICON.undo : MENU_ICON.read, run: press('[data-tcheck]') },
    press('[data-tsend]') && { label: 'send to agent', icon: MENU_ICON.send, run: press('[data-tsend]') },
    '-',
    { label: 'remove', icon: MENU_ICON.remove, danger: true, run: () => removeTask(card.dataset.task, hooks.toast) },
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
  const pair = s && pairOf(s.project), shown = pair || (s ? [s.id] : []);
  $('terms').classList.toggle('is-split', !!pair);
  for (const [id, x] of terms) {
    x.el.hidden = !shown.includes(id) || !session(id) || !session(id).live;
    x.el.classList.toggle('is-left', !!pair && id === pair[0]);
    x.el.classList.toggle('is-right', !!pair && id === pair[1]);
  }
  if (!s) return;
  if (pair) for (const id of pair) if (id !== s.id) { const o = terminalFor(id); o.el.hidden = !o.attached; attach(id); }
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
  // a worktree is a git branch checked out in <project>/.wt/<branch>: it becomes a project of its own, opened on a terminal
  const addWorktree = async (input, ok) => {
    const pid = worktreeFor, branch = input.value.trim(); worktreeFor = null; renderSide();
    if (!ok || !branch || !pid) return;
    const r = await act('worktree_add', null, { id: pid, branch });
    if (!r.ok) { hooks.toast(r.error); return; }
    await refreshNow(); await start(r.value.id, 'terminal');
  };
  side.addEventListener('keydown', (e) => { if (e.target.id === 'sp-worktree' && (e.key === 'Enter' || e.key === 'Escape')) { e.preventDefault(); e.stopPropagation(); addWorktree(e.target, e.key === 'Enter'); } }, true);
  side.addEventListener('focusout', (e) => { if (e.target.id === 'sp-worktree' && worktreeFor) { worktreeFor = null; renderSide(); } });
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
  document.addEventListener('mousedown', (e) => { if (panelOpen && !e.target.closest('#ppanel') && !e.target.closest('[data-panel]') && !e.target.closest('#toast') && !e.target.closest('#cmenu, #listbox')) togglePanel(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panelOpen && !e.defaultPrevented) togglePanel(false); });
  // a toast about a session opens it
  $('toast').addEventListener('click', () => { if (toastFor) openSession(toastFor); });
  $('wpane').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-wact]')?.dataset.wact; if (!a) return;
    const s = session(activeTab()); if (!s) return;
    if (a === 'resume') resumeSession(s);
  });
  new ResizeObserver(() => fitNow()).observe($('terms'));
  // a file dropped on the window goes to the focused session as its path (Tauri hands over the dropped paths)
  if (window.__TAURI__ && window.__TAURI__.event) window.__TAURI__.event.listen('tauri://drag-drop', (e) => giveFiles((e.payload && e.payload.paths) || []));
  // a pasted image has no path: it is saved first. Text, and an image that comes with text, paste as usual
  $('terms').addEventListener('paste', async (e) => {
    const data = e.clipboardData, item = data && [...data.items].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
    if (!item || data.getData('text/plain')) return;
    e.preventDefault(); e.stopPropagation();
    const r = await act('paste_image', null, { data: await base64Of(item.getAsFile()) });
    if (r.ok) giveFiles([r.value]); else hooks.toast(r.error);
  }, true);
  // in a split, clicking into a pane moves the focus there; its tab becomes the current one
  $('terms').addEventListener('mousedown', (e) => {
    const el = e.target.closest('.term'), id = el && el.dataset.session;
    if (!id || !view.project || !pairOf(view.project) || id === activeTab()) return;
    view.tab[view.project] = id; markRead(id); visit(id); renderTabs(project(view.project)); renderPane();
  });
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
    // a toast is only seen inside the window: when the owner is elsewhere, the desktop tells them instead
    const desktop = { wait: [who + ' needs you', needs(s)], done: [who + ' finished', (s.summary && s.summary.title) || ''], err: [who + ' failed', ''] }[st];
    if (desktop && !document.hasFocus()) act('notify', null, { title: desktop[0], body: clip(desktop[1], 140) });
  }
  lastStates = now;
}
/** Called after every snapshot. */
export function updateWorkspace() { if (live) announce(); render(); }
