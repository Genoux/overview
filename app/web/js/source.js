// Real data: inside the app, the projects, sessions, machines and tasks come from the Rust side (the `sessions`
// command): Overview's own sessions, which it started and keeps running. In a plain browser (no Tauri) the map keeps
// its sample data. This module turns the app's snapshot into the shapes the map and the panels use (core.js INITIAL,
// HOSTS, PROJECTS), keeps them fresh, and carries the owner's actions back to the app.
import { HOSTS, PROJECTS, INITIAL } from './core.js';

const tauri = typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.core;
export const live = !!tauri;
const plain = (t) => String(t || '').replace(/[#*`>_]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (t, n) => { t = plain(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
let HOME = '';
export const where = (cwd) => (HOME && cwd && cwd.startsWith(HOME) ? '~' + cwd.slice(HOME.length) : cwd || '');
/** The latest snapshot as the app sent it: projects, sessions (terminals included), machines, tasks, llm. */
export const meta = { version: '', channel: '', commit: '', host: '', machines: [], projects: [], sessions: [], tasks: [], journey: [], briefs: {}, llm: null };

/** The map's name for a project: its folder name, with the machine when two projects share a name. */
function plotNames(projects) {
  const count = new Map();
  for (const p of projects) count.set(p.name, (count.get(p.name) || 0) + 1);
  return new Map(projects.map((p) => [p.id, count.get(p.name) > 1 && p.machine !== 'local' ? p.name + '@' + p.machine : p.name]));
}
export function plotOf(projectId) { return plotNames(meta.projects).get(projectId) || projectId; }
export function projectByPlot(plot) { const names = plotNames(meta.projects); return meta.projects.find((p) => names.get(p.id) === plot); }

// an agent session -> a worker on the map; terminals are not workers
function toMap(s, i, names, projects) {
  const p = projects.find((x) => x.id === s.project) || { machine: 'local', path: '' };
  // an agent that has ended is done, or asleep after a day; one that has not written yet waits for its first prompt,
  // so it is free, not working
  const state = !s.live ? (s.state === 'idle' || Date.now() / 1000 - s.updated > 86400 ? 'idle' : s.state === 'err' ? 'err' : s.state === 'wait' ? 'wait' : 'done') : s.state === 'new' ? 'done' : s.state;
  const out = { id: s.id, plot: names.get(s.project) || '?', project: s.project, machine: p.machine, agent: s.agent, state,
    since: Math.max(0, Math.round((Date.now() / 1000 - s.updated) / 60)), prio: i + 1, title: clip(s.title || s.agent + ' session', 90),
    summary: clip(s.last_reply || s.last_prompt || '', 160), branch: s.branch || null, cwd: p.path, live: s.live,
    run: s.live ? { app: 'overview', open: '' } : null };
  const m = s.summary;
  if (m) { out.sum = { done: plain(m.done), left: plain(m.left), needs: plain(m.needs), next: plain(m.next), priority: m.priority }; out.title = clip(m.title, 90); out.summary = clip(m.next || m.left || m.done, 160); }
  if (out.state === 'wait' && s.waiting_on) {
    const w = s.waiting_on.match(/^([A-Za-z_][\w.-]*):\s*(.+)$/);   // "Bash: cmd" is a command; anything else is a question
    if (w) { out.kind = 'command'; out.cmd = w[2]; out.bubble = clip('run ' + w[2] + '?', 30); }
    else { out.kind = 'question'; out.q = s.waiting_on; out.bubble = clip(s.waiting_on, 30); }
  }
  if (out.state === 'err') out.bubble = clip((m && m.needs) || 'API error', 30);
  // a finished turn that still needs the owner (pick, approve, review…) is "needs you": the files cannot tell, the summary can
  if (out.state === 'done' && m && m.needs) { out.state = 'wait'; out.kind = 'question'; out.q = plain(m.needs); out.bubble = clip(m.needs, 30); out.asks = true; }
  if (m && m.priority === 'high') out.prio = 0;
  return out;
}

function mapAll(snap) {
  const names = plotNames(snap.projects || []);
  // a worker needs a desk: its project must still exist, on this computer or a machine still added
  const placed = (s) => { const p = (snap.projects || []).find((x) => x.id === s.project); return p && (p.machine === 'local' || (snap.machines || []).some((m) => m.alias === p.machine)); };
  return (snap.sessions || []).filter((s) => s.agent !== 'terminal' && placed(s)).sort((a, b) => b.updated - a.updated).map((s, i) => toMap(s, i, names, snap.projects || []));
}

function setMeta(snap) {
  HOME = snap.home || '';
  Object.assign(meta, { version: snap.version || '', channel: snap.channel || '', commit: snap.commit || '', host: snap.host || '', machines: snap.machines || [], projects: snap.projects || [], sessions: snap.sessions || [], tasks: snap.tasks || [], journey: snap.journey || [], briefs: snap.briefs || {}, llm: snap.llm || null, accounts: snap.accounts || [] });
}

// replaces the sample data in place (the map's modules read these arrays)
function fill(snap) {
  setMeta(snap);
  const list = mapAll(snap), names = plotNames(meta.projects);
  HOSTS.length = 0; HOSTS.push({ id: 'local', name: snap.host || 'this computer', sub: 'local', lat: '' });
  for (const m of meta.machines) HOSTS.push({ id: m.alias, name: m.name, sub: 'ssh', lat: m.latency_ms ? m.latency_ms + ' ms' : '' });
  PROJECTS.length = 0;
  for (const p of meta.projects) if (HOSTS.some((h) => h.id === p.machine)) PROJECTS.push({ id: names.get(p.id), host: p.machine, pid: p.id });
  INITIAL.length = 0; INITIAL.push(...list);
  return list;
}

export async function loadReal() {
  if (!live) return false;
  fill(await tauri.invoke('sessions'));
  return true;
}

const listeners = [];
/** Calls `f(meta)` after every refresh (the workspace and the finder follow the same snapshot). */
export function onSnapshot(f) { listeners.push(f); }

// every two seconds: update states in place; if workers, projects or machines come or go, ask for a rebuild
let G0 = null, onChange0 = null, onRebuild0 = null;
const shape = (snap, list) => list.map((s) => s.id + '@' + s.plot).sort().join('|') + '#' + (snap.projects || []).map((p) => p.id + p.machine).join('|') + '#' + (snap.machines || []).filter((m) => (snap.projects || []).some((p) => p.machine === m.alias)).map((m) => m.alias + m.name).join('|');
let lastShape = '';
async function tick() {
  let snap; try { snap = await tauri.invoke('sessions'); } catch (e) { return; }
  const next = mapAll(snap), key = shape(snap, next);
  if (key !== lastShape) { lastShape = key; fill(snap); listeners.forEach((f) => f(meta)); onRebuild0(); return; }
  const before = JSON.stringify([meta.machines, meta.tasks, meta.briefs, meta.llm, meta.sessions.map((s) => [s.id, s.live, s.state, s.summary && s.summary.title])]);
  setMeta(snap);
  let changed = before !== JSON.stringify([meta.machines, meta.tasks, meta.briefs, meta.llm, meta.sessions.map((s) => [s.id, s.live, s.state, s.summary && s.summary.title])]);
  for (const n of next) {
    const s = G0.S.find((x) => x.id === n.id); if (!s) continue;
    const sig = (x) => JSON.stringify(x.sum || null) + x.title + JSON.stringify(x.run);
    const prev = s.state, was = sig(s); Object.assign(s, n);
    if (prev !== s.state) onChange0(s, prev); else if (was !== sig(s)) changed = true;
  }
  listeners.forEach((f) => f(meta));
  if (changed) onChange0(null, null);
}
export function watch(G, onChange, onRebuild, every = 2000) {
  if (!live) return;
  G0 = G; onChange0 = onChange; onRebuild0 = onRebuild;
  lastShape = shape({ projects: meta.projects, machines: meta.machines }, INITIAL);
  listeners.forEach((f) => f(meta));
  setInterval(tick, every);
}
/** Refreshes now (after an action), instead of waiting for the next tick. */
export async function refreshNow() { if (live && G0) await tick(); }

// the owner's actions, carried to the app
export async function act(name, id, args) {
  if (!live) return { ok: false, error: 'only in the app' };
  try { const value = await tauri.invoke(name, Object.assign(id ? { id } : {}, args || {})); return { ok: true, value }; } catch (e) { return { ok: false, error: String(e).replace(/^Error:\s*/, '') }; }
}
