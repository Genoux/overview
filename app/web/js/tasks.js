// One way to show and change tasks, used by the project's panel and by the Overview's task list. Tasks are the
// owner's own notes: added, closed, reopened, reprioritized and deleted by hand. Older ones the model added say so.
import { live, meta, act, refreshNow } from './source.js';
import { agentName, stateIcon } from './agents.js';

const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ago = (ms) => { const m = Math.max(0, Math.round((Date.now() - ms) / 60000)); return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd'; };
export const PRIORITIES = ['low', 'normal', 'high', 'critical'];
const RANK = { critical: 0, high: 1, normal: 2, low: 3 };
const CHECK = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.4 4.8 9 9.8 3" fill="none" stroke="var(--sg-text-on-accent)" stroke-width="1.8"/></svg>';
const RM = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 3.5l5 5M8.5 3.5l-5 5" stroke="currentColor" stroke-width="1.3"/></svg>';

export const openTasks = (pid) => meta.tasks.filter((t) => !t.done_at && (pid === undefined || t.project === pid)).sort((a, b) => RANK[a.priority] - RANK[b.priority] || b.at - a.at);
export const doneTasks = (pid) => meta.tasks.filter((t) => t.done_at && (pid === undefined || t.project === pid)).sort((a, b) => b.done_at - a.done_at);
const sessionName = (id) => { if (!id) return ''; if (id.startsWith('project:')) return 'the project analysis'; const s = meta.sessions.find((x) => x.id === id); return s ? agentName(s.agent) + ((s.summary && s.summary.title) ? ': ' + s.summary.title : '') : 'an ended session'; };

// the running agent a task goes to: the session it came from when that one still runs, else the project's latest agent
const liveAgents = (pid) => meta.sessions.filter((x) => x.project === pid && x.live && x.agent !== 'terminal').sort((a, b) => b.started - a.started);
export function sendTarget(t) {
  const own = meta.sessions.find((x) => x.id === t.session && x.live && x.agent !== 'terminal');
  return own || liveAgents(t.project)[0] || null;
}
const SEND = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h7.5M6.5 3 9.5 6l-3 3" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** One task as Signal's TaskRow: its checkbox, its title, its age, then a line with where it came from, its priority
 * and the agent it was sent to; send it to a running agent from its actions. Once done, the age gives way to remove on
 * hover; an open task's remove lives in its right-click menu, so send sits alone at its edge. */
export function taskRow(t) {
  const done = !!t.done_at, sent = !done && t.sent_to && meta.sessions.find((x) => x.id === t.sent_to);
  const target = !done && !sent ? sendTarget(t) : null;
  const from = t.by_ai ? '<span title="Added by the model from ' + esc(sessionName(t.session)) + '">✦ suggested</span>' : '';
  const prio = done ? '' : '<button class="sg-link sg-link--subtle" type="button" data-tprio="' + t.id + '" title="Click to change" aria-label="Priority ' + t.priority + ', change">' + t.priority + '</button>';
  const status = sent ? '<button class="sg-link sg-link--subtle" type="button" data-topen="' + sent.id + '" title="Open ' + esc(agentName(sent.agent)) + '">' + (sent.live && sent.state === 'run' ? stateIcon('run', { label: false }) : '') + 'with ' + esc(agentName(sent.agent)) + ' · ' + ago(t.sent_at) + '</button>' : '';
  const meta = [from, prio, status].filter(Boolean).join('<span aria-hidden="true">·</span>');
  const send = target ? '<div class="sg-row__actions"><button class="sg-btn" type="button" data-tsend="' + t.id + '" data-tto="' + target.id + '" title="Send to ' + esc(agentName(target.agent)) + ': it types the task in" aria-label="Send to ' + esc(agentName(target.agent)) + '">' + SEND + 'send</button></div>' : '';
  const remove = done ? '<button class="sg-icon-btn sg-row__reveal" type="button" data-tdel="' + t.id + '" title="Remove" aria-label="Remove: ' + esc(t.title) + '">' + RM + '</button>' : '';
  return '<div class="sg-row sg-row--task' + (done ? ' is-done' : '') + '" data-task="' + t.id + '">' +
    '<button class="sg-checkbox" type="button" role="checkbox" data-tcheck="' + t.id + '" aria-checked="' + done + '" aria-label="' + (done ? 'Reopen: ' : 'Done: ') + esc(t.title) + '">' + CHECK + '</button>' +
    '<span class="sg-row__title">' + esc(t.title) + '</span>' +
    '<span class="sg-row__age"><span class="sg-row__age-value">' + (done ? 'done · ' + ago(t.done_at) : ago(t.at)) + '</span>' + remove + '</span>' +
    (meta ? '<span class="sg-row__meta">' + meta + '</span>' : '') + send + '</div>';
}

/** The add field: Enter adds; "!" at the start makes it high, "!!" critical. */
export function addField(pid, placeholder) {
  return '<form class="tk-add" data-tadd="' + esc(pid || '') + '"><input class="sg-input" name="t" placeholder="' + esc(placeholder || 'Add a task · ! high · !! critical') + '" autocomplete="off" aria-label="New task"></form>';
}

/** Handles a click on any task control; true when it was one. `open(sessionId)` shows a session. */
export async function taskClick(e, toast, open) {
  const go = e.target.closest('[data-topen]'); if (go) { open(go.dataset.topen); return true; }
  const snd = e.target.closest('[data-tsend]'); if (snd) {
    snd.disabled = true;
    const r = await act('task_send', null, { id: snd.dataset.tsend, session: snd.dataset.tto });
    if (!r.ok) { toast(r.error); snd.disabled = false; return true; }
    await refreshNow(); open(snd.dataset.tto);
    return true;
  }
  const c = e.target.closest('[data-tcheck]'), d = e.target.closest('[data-tdel]'), p = e.target.closest('[data-tprio]'), hit = c || d || p;
  if (!hit) return false;
  const id = hit.dataset.tcheck || hit.dataset.tdel || hit.dataset.tprio;
  const t = meta.tasks.find((x) => x.id === id); if (!t) return true;
  let r;
  if (c) r = await act('task_done', null, { id, done: !t.done_at });
  if (d) r = await act('task_remove', null, { id });
  if (p) r = await act('task_priority', null, { id, priority: PRIORITIES[(PRIORITIES.indexOf(t.priority) + 1) % PRIORITIES.length] });
  if (!r.ok) toast(r.error); else if (c && !t.done_at) toast('Done: ' + t.title);
  await refreshNow();
  return true;
}

/** Removes a task: from a done card's ×, or any card's right-click menu. */
export async function removeTask(id, toast) {
  const r = await act('task_remove', null, { id });
  if (!r.ok) toast(r.error);
  await refreshNow();
}

/** Handles the add field's submit; true when it was one. */
export async function taskSubmit(e, toast) {
  const f = e.target.closest('[data-tadd]'); if (!f) return false;
  e.preventDefault();
  const i = f.querySelector('input'); let title = i.value.trim(); if (!title) return true;
  const priority = title.startsWith('!!') ? 'critical' : title.startsWith('!') ? 'high' : 'normal';
  title = title.replace(/^!+\s*/, '');
  const r = await act('task_add', null, { title, project: f.dataset.tadd || null, session: null, priority });
  if (!r.ok) { toast(r.error); return true; }
  i.value = ''; await refreshNow();
  return true;
}

export const hasModel = () => !live || !!(meta.llm && meta.llm.has_key);
const AUTO_KEY = 'overview.autoAnalyze';
/** Whether a finished turn updates the project's summary and journey by itself: on unless the owner turned it off. */
export const autoAnalyze = () => { try { return localStorage.getItem(AUTO_KEY) !== 'off'; } catch (e) { return true; } };
export const setAutoAnalyze = (on) => { try { localStorage.setItem(AUTO_KEY, on ? 'on' : 'off'); } catch (e) { /* this run only */ } };
