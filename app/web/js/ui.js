// UI and boot: input, camera follow, the info panel (machine, project), rail (today / projects / tasks), the workspace
// tabs (map and sessions), the finder (Ctrl+K, new session), settings (machines, summaries), status bar, toast, demo.
import './panels.js';
import { G, C, reduce, readSignal, clone, INITIAL, EVENTS, HOSTS, PROJECTS, PSUM, byId, hostOf, fmt, fmtAgo, plural, renderParts, esc, wantsDesk, waiting, hourNow, nightFactor } from './core.js';
import { gene } from './creatures.js';
import { buildWorld } from './world.js';
import { body, simulate, settle, onStateChange, activity, resetLife } from './life.js';
import { live, loadReal, watch, act, where, meta, refreshNow, onSnapshot, plotOf, projectByPlot } from './source.js';
import { initWorkspace, updateWorkspace, openProject, openSession, showOverview, cycle, showIndex, closeActive, newTerminal, togglePanel, markAllRead, switchRecent, endSwitch, toggleSplit, removeQuestion, removeProject, start as startSession } from './workspace.js';
import { initFinder, openPalette, openAddProject } from './finder.js';
import { agentIcon, agentName, stateIcon } from './agents.js';
import { confirmAction } from './confirm.js';
import { taskRow, addField, taskClick, taskSubmit, openTasks, doneTasks, autoAnalyze, setAutoAnalyze } from './tasks.js';
import { cv, stage, resize, fit, frameTo, stepZoom, glide, toW, draw, edgeMarkers, placeTip, minimap, mmJump, hitAgent, hitArea, DIAM } from './render.js';

/* ---------------- boot ---------------- */
readSignal();
const q = new URLSearchParams(location.search); if (q.has('hour')) G.hourOverride = parseFloat(q.get('hour'));
// inside the app: the real sessions of this machine replace the sample data before the world is built
await loadReal();
G.S = clone(INITIAL); G.world = buildWorld(); G.S.forEach(body);
resize();
// a canvas cleared by a new size is drawn again before the screen shows it, so a resize never flashes an empty map
const resizeNow = () => { resize(); if (!document.body.classList.contains('view-project')) draw(G.t || 0); };
if (window.ResizeObserver) new ResizeObserver(resizeNow).observe(stage); else window.addEventListener('resize', resizeNow);
// how much of the map's left side the rail covers; only the ruler, the framing and the overlays move with it
const railEl = document.querySelector('.rail');
const coverMap = () => { const rail = railEl.getBoundingClientRect(), map = stage.getBoundingClientRect(); G.inset = rail.width && rail.top < map.bottom && rail.bottom > map.top ? Math.max(0, Math.round(rail.right - map.left)) : 0; stage.style.setProperty('--map-inset', G.inset + 'px'); };
coverMap();
if (window.ResizeObserver) new ResizeObserver(coverMap).observe(railEl);
fit(true);
function crumb() { const el = document.getElementById('crumb-n'); if (el) el.textContent = ' · ' + plural(G.S.length, 'agent', 'agents') + ' on ' + plural(HOSTS.length, 'machine', 'machines'); }
crumb();

/* ---------------- frame loop ---------------- */
let last = 0, drag = null;
function frame(now) {
  // a project's view hides the map, so the world stops there; the clock above both keeps time
  if (document.hidden || document.body.classList.contains('view-project')) { last = 0; if (!document.hidden) clock(); requestAnimationFrame(frame); return; }
  const t = now / 1000, dt = Math.min(0.1, last ? t - last : 0); last = t; G.t = t;
  G.night = nightFactor(hourNow());
  const e = reduce ? 1 : Math.min(1, dt * 10);
  G.cam.u += (G.tgt.u - G.cam.u) * e; G.cam.v += (G.tgt.v - G.cam.v) * e; G.cam.z += (G.tgt.z - G.cam.z) * e; if (Math.abs(G.tgt.z - G.cam.z) < 0.002) G.cam.z = G.tgt.z;
  if (reduce) settle(); else simulate(dt, t);
  if (G.follow && G.bodies[G.follow]) { const fb = G.bodies[G.follow]; if (fb.path.length) { G.tgt.u = fb.u; G.tgt.v = fb.v; } else if (t > G.followUntil) G.follow = null; }
  draw(t);
  edgeMarkers(locate); placeTip(icon, drag && drag.moved); minimap(); clock(); if (t > infoAt) { infoAt = t + 0.5; renderInfo(); }
  if (reduce) setTimeout(() => requestAnimationFrame(frame), 400); else requestAnimationFrame(frame);
}
let clockTxt = '';
function clock() { const h = hourNow(), hh = Math.floor(h), mm = Math.floor((h - hh) * 60), part = G.night >= 0.45 ? 'night' : G.night > 0 ? (h < 12 ? 'dawn' : 'dusk') : 'day'; const s = (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm + ' · ' + part; if (s !== clockTxt) { clockTxt = s; document.getElementById('clock').textContent = s; } }

/* ---------------- input ---------------- */
function local(e) { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * G.dpr, (e.clientY - r.top) * G.dpr]; }
const pointers = {}; let pinch = null, wheelAcc = 0;
stage.addEventListener('pointerdown', (e) => {
  if (e.target !== cv && e.target !== stage) return;
  stage.focus({ preventScroll: true }); closePop();
  pointers[e.pointerId] = [e.clientX, e.clientY];
  const ids = Object.keys(pointers);
  if (ids.length === 2) { const a = pointers[ids[0]], b = pointers[ids[1]]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: G.tgt.z }; drag = null; return; }
  const L = local(e); stage.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, u: G.tgt.u, v: G.tgt.v, moved: false, agent: hitAgent(L[0], L[1]), area: hitArea(L[0], L[1]) };
});
stage.addEventListener('pointermove', (e) => {
  const L = local(e);
  if (pointers[e.pointerId]) pointers[e.pointerId] = [e.clientX, e.clientY];
  if (pinch) { const ids = Object.keys(pointers); if (ids.length < 2) return; const a = pointers[ids[0]], b = pointers[ids[1]]; G.tgt.z = G.cam.z = Math.max(G.levels[0], Math.min(G.levels[G.levels.length - 1], pinch.z * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d)); zval(); return; }
  if (drag) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 3) drag.moved = true;
    if (drag.moved) { G.follow = null; stage.classList.add('panning'); const p = G.cam.z * G.dpr, da = (e.clientX - drag.x) * G.dpr / (16 * p), db = (e.clientY - drag.y) * G.dpr / (8 * p); G.tgt.u = drag.u - (da + db) / 2; G.tgt.v = drag.v - (db - da) / 2; G.cam.u = G.tgt.u; G.cam.v = G.tgt.v; }
    return;
  }
  if (e.pointerType === 'mouse') { G.hover.agent = hitAgent(L[0], L[1]); G.hover.area = G.hover.agent ? null : hitArea(L[0], L[1]); stage.classList.toggle('over-agent', !!(G.hover.agent || G.hover.area)); }
});
function endPointer(e) {
  delete pointers[e.pointerId];
  if (pinch) { if (Object.keys(pointers).length < 2) { let best = G.levels[0]; for (const l of G.levels) if (Math.abs(l - G.tgt.z) < Math.abs(best - G.tgt.z)) best = l; G.tgt.z = best; zval(); pinch = null; } drag = null; return; }
  if (!drag) return;
  if (!drag.moved) { if (drag.agent) { openInfo(null); revealSession(drag.agent); } else if (drag.area && drag.area.kind === 'add') openAddProject(drag.area.id); else if (drag.area) openInfo(drag.area); else clearReveal(); }
  drag = null; stage.classList.remove('panning');
}
stage.addEventListener('pointerup', endPointer); stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('pointerleave', () => { G.hover = { agent: null, area: null }; });
stage.addEventListener('wheel', (e) => {
  e.preventDefault(); const L = local(e);
  if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) { wheelAcc += e.deltaY; if (Math.abs(wheelAcc) > 60) { stepZoom(wheelAcc > 0 ? -1 : 1, L[0], L[1]); zval(); wheelAcc = 0; } }
  else { const p = G.cam.z * G.dpr, da = -e.deltaX * G.dpr / (16 * p); G.tgt.u -= da / 2; G.tgt.v += da / 2; if (reduce) Object.assign(G.cam, G.tgt); }
}, { passive: false });
function locate(id) { const s = byId(id); if (!s) return; select(id, true); const b = body(s); glide(b.u, b.v); zval(); G.follow = id; G.followUntil = performance.now() / 1000 + 4; }
function nextWaiting() { const w = waiting(); if (!w.length) { toast('Nothing is waiting on you'); return; } const i = G.selId ? w.findIndex((s) => s.id === G.selId) : -1; locate(w[(i + 1) % w.length].id); }
stage.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') { const w = waiting(); if (!w.length) return; const i = G.selId ? w.findIndex((s) => s.id === G.selId) : -1, n = e.shiftKey ? i - 1 : i + 1; if (n < 0 || n >= w.length) return; e.preventDefault(); locate(w[n].id); return; }
  const map = { ArrowUp: [-1, -1], ArrowDown: [1, 1], ArrowLeft: [-1, 1], ArrowRight: [1, -1] };
  if (map[e.key]) { e.preventDefault(); G.tgt.u += map[e.key][0]; G.tgt.v += map[e.key][1]; if (reduce) Object.assign(G.cam, G.tgt); return; }
  if (e.key === '+' || e.key === '=') { stepZoom(1); zval(); } else if (e.key === '-') { stepZoom(-1); zval(); } else if (e.key === 'f' || e.key === 'F') { fit(); zval(); } else if (e.key === 'Enter' && G.selId) go(G.selId); else if (e.key === 'Escape') { if (G.sel.area) openInfo(null); else select(null); closePop(); }
});
function zval() { document.getElementById('zval').textContent = (Math.round(G.tgt.z * 100) / 100) + '×'; }
document.getElementById('zin').addEventListener('click', () => { stepZoom(1); zval(); });
document.getElementById('zout').addEventListener('click', () => { stepZoom(-1); zval(); });
document.getElementById('zfit').addEventListener('click', () => { fit(); zval(); });
const mm = document.getElementById('mm'); let mmDown = false;
mm.addEventListener('pointerdown', (e) => { mmDown = true; mm.setPointerCapture(e.pointerId); mmJump(e); e.stopPropagation(); });
mm.addEventListener('pointermove', (e) => { if (mmDown) mmJump(e); });
mm.addEventListener('pointerup', () => { mmDown = false; });

/* ---------------- the info panel: click a machine or a project ---------------- */
const infoEl = document.getElementById('info'); let infoAt = 0, infoKey = '', infoFolded = false;
const WORDS = { run: 'running', wait: 'needs you', done: 'done', err: 'failed', idle: 'asleep' }, ORDER = ['wait', 'err', 'run', 'done', 'idle'];
function openInfo(area) { G.sel.area = area; infoKey = ''; infoFolded = false; infoEl.scrollTop = 0; renderInfo(); }
function counts(list) { return ORDER.filter((st) => list.some((s) => s.state === st)).map((st) => '<span class="info-count">' + icon(st) + list.filter((s) => s.state === st).length + ' ' + WORDS[st] + '</span>').join(''); }
function sessionRow(s) {
  const what = wantsDesk(s) || s.state === 'idle' ? s.summary : activity(s);
  return '<button class="sg-row" type="button" data-loc="' + s.id + '">' + icon(s.state) + '<span class="sg-row__title">' + esc(s.title) + '</span><span class="sg-row__age">' + fmt(s.since) + '</span><span class="sg-row__meta">' + esc(gene(s.id).name) + ' · ' + s.agent + ' · ' + esc(what) + '</span></button>';
}
// a free blob is away when it is visiting another plot
const awayFrom = (s) => { const b = G.bodies[s.id], here = b && G.world.roomAt[Math.floor(b.u) + ',' + Math.floor(b.v)]; return b && !wantsDesk(s) && s.state !== 'idle' && here && here.project !== s.plot ? here.project : null; };
function renderInfo() {
  const a = G.sel.area; if (!a) { if (!infoEl.hidden) { infoEl.hidden = true; infoKey = ''; } return; }
  let head = '', sub = '', parts;
  if (a.kind === 'plot') {
    const room = G.world.offices[a.id], h = room.hood.h, list = G.S.filter((s) => s.plot === a.id), guests = G.S.filter((s) => s.plot !== a.id && awayFrom(s) === a.id);
    head = a.id; sub = h.name + ' · ' + list.length + (list.length > 1 ? ' agents' : ' agent');
    const home = list.find((x) => x.cwd);
    if (home) sub += ' · ' + where(home.root);
    parts = ['<div class="info-counts">' + counts(list) + '</div>', '<div class="info-list">' + list.map(sessionRow).join('') + '</div>',
      live && home ? '<div class="info-foot"><button class="sg-btn" type="button" data-reveal="' + home.id + '">show folder</button></div>' : '',
      '<div class="info-foot">' + (guests.length ? 'visiting now: ' + guests.map((s) => esc(gene(s.id).name) + ' from ' + s.plot).join(', ') : 'a finished agent naps or plays by its slab; the slab shows its session') + '</div>'];
  } else {
    const isl = G.world.hoods.find((x) => x.h.id === a.id), h = isl.h, list = G.S.filter((s) => hostOf(s).id === h.id), out = list.filter(awayFrom);
    head = h.name; sub = (h.sub === 'local' ? 'this computer' : 'ssh' + (h.lat ? ' · ' + h.lat : '')) + ' · ' + plural(isl.rooms.length, 'project', 'projects') + ' · ' + plural(list.length, 'agent', 'agents');
    parts = ['<div class="info-counts">' + counts(list) + '</div>', '<div class="info-list">' + isl.rooms.map((r) => { const ps = G.S.filter((s) => s.plot === r.project); return '<button class="sg-row info-project" type="button" data-plot="' + r.project + '"><span class="sg-row__title">' + esc(r.project) + '</span><span class="sg-row__age">' + ps.map((s) => icon(s.state)).join('') + '</span><span class="sg-row__meta">' + ps.length + (ps.length > 1 ? ' agents' : ' agent') + ' · ' + ps.map((s) => esc(gene(s.id).name)).join(', ') + '</span></button>'; }).join('') + '</div>',
      isl.empty ? '<div class="info-foot"><button class="sg-btn sg-btn--primary" type="button" data-maddproject="' + esc(h.id) + '">add project</button></div>' : '',
      out.length ? '<div class="info-foot">out visiting: ' + out.map((s) => esc(gene(s.id).name) + ' at ' + awayFrom(s)).join(', ') + '</div>' : ''];
  }
  const all = ['<div class="info-head"><div><div class="info-title">' + esc(head) + '</div><div class="info-sub">' + esc(sub) + '</div></div><button class="sg-icon-btn" type="button" aria-expanded="' + !infoFolded + '" aria-label="' + (infoFolded ? 'Expand' : 'Collapse') + '">' + '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="' + (infoFolded ? 'M3 4.5 6 7.5 9 4.5' : 'M3 7.5 6 4.5 9 7.5') + '" fill="none" stroke="currentColor" stroke-width="1.3"/></svg></button></div>', ...(infoFolded ? [] : parts)];
  const key = all.join(''); if (key === infoKey) return; infoKey = key;
  const scrolled = infoEl.scrollTop;   // the list redraws as ages tick: the owner's place in it must not jump back to the top
  renderParts(infoEl, all);
  infoEl.hidden = false; infoEl.scrollTop = scrolled;
}
infoEl.addEventListener('click', (e) => {
  if (e.target.closest('.sg-icon-btn')) { infoFolded = !infoFolded; infoKey = ''; renderInfo(); return; }
  const rv = e.target.closest('[data-reveal]'); if (rv) { revealFolder(rv.getAttribute('data-reveal')); return; }
  const ap = e.target.closest('[data-maddproject]'); if (ap) { openAddProject(ap.dataset.maddproject); return; }
  // a session here works like clicking its blob: the map flies to it and the side panel opens its row; this panel stays open
  const loc = e.target.closest('[data-loc]'); if (loc) { const id = loc.getAttribute('data-loc'); revealSession(id); locate(id); return; }
  const pl = e.target.closest('[data-plot]'); if (pl) { const r = G.world.offices[pl.getAttribute('data-plot')]; openInfo({ kind: 'plot', id: r.project }); frameTo([{ u0: r.u0, v0: r.v0, u1: r.u0 + r.w, v1: r.v0 + r.d }]); zval(); }
});
infoEl.addEventListener('pointerdown', (e) => e.stopPropagation());
// the panel sits on the map: its own scrolling and pointer must not zoom the map or hover what lies underneath
infoEl.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
infoEl.addEventListener('pointermove', (e) => { e.stopPropagation(); G.hover = { agent: null, area: null }; stage.classList.remove('over-agent'); });

/* ---------------- popovers ---------------- */
let popEl = null, popFor = null;
function closePop() { if (popEl) { popEl.remove(); popEl = null; } if (popFor) { popFor.setAttribute('aria-expanded', 'false'); popFor = null; } }
function openPop(anchor, html, where) {
  const same = popFor === anchor; closePop(); if (same) return;
  popEl = document.createElement('div'); popEl.className = 'sg-popover popover-floating'; popEl.setAttribute('role', 'dialog'); popEl.innerHTML = html; document.body.appendChild(popEl);
  const r = anchor.getBoundingClientRect(), pw = popEl.offsetWidth, ph = popEl.offsetHeight;
  popEl.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, where === 'below' ? r.right - pw : r.left)) + 'px';
  popEl.style.top = Math.max(8, (where === 'below' ? r.bottom + 6 : r.top - ph - 6) + window.scrollY) + 'px';
  anchor.setAttribute('aria-expanded', 'true'); popFor = anchor;
  popEl.addEventListener('click', (e) => { const el = e.target.closest('[data-loc]'); if (el) { const id = el.getAttribute('data-loc'); closePop(); revealSession(id); locate(id); } });
}
document.addEventListener('pointerdown', (e) => { if (popEl && !popEl.contains(e.target) && !(popFor && popFor.contains(e.target))) closePop(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (!setEl.hidden) { if (addOpen) { addOpen = false; renderSettings(); } else closeSettings(); } else if (popEl) closePop(); else clearReveal(); }
  if ((e.key === 'l' || e.key === 'L') && G.selId && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !(e.target.closest && e.target.closest('input, textarea'))) { e.preventDefault(); locate(G.selId); }
});
document.getElementById('help').addEventListener('click', (e) => {
  const legend = (text, glyph = '') => '<div class="sg-popover__legend">' + glyph + text + '</div>', rule = '<div class="sg-popover__rule"></div>', title = (text) => '<h4 class="sg-popover__title">' + text + '</h4>';
  openPop(e.currentTarget, title('on the map') +
    legend('typing at its slab: running', icon('run')) + legend('hopping under a diamond: needs you', icon('wait')) + legend('melted by a cracked slab: failed', icon('err')) + legend('free: lives by its needs', icon('done')) + legend('asleep: quiet a day or more', icon('idle')) +
    rule + title('the world') + legend('each machine is an island of project plots; each desk has its slab') + legend('click an agent to open it in the side panel; click a project or a machine for its details') + legend('finished agents nap or play by their slab, and visit friends; work always calls them back') + legend('zoom in to read speech') +
    rule + title('keys') + '<div class="sg-popover__keys"><kbd>Tab</kbd><span>next agent that needs you</span><kbd>Enter</kbd><span>open or close the focused row</span><kbd>f</kbd><span>fit every neighborhood</span><kbd>+ −</kbd><span>zoom</span><kbd>Esc</kbd><span>clear selection</span></div>', 'below');
});
function flyTo(hid) { const h = G.world.hoods.find((x) => x.h.id === hid); if (h) { frameTo([h]); zval(); } }
function listPop(anchor, state, title) {
  const arr = G.S.filter((s) => s.state === state);
  let h = '<h4 class="sg-popover__title">' + title + ' · ' + arr.length + '</h4>' + (arr.length ? '' : '<div class="sg-popover__legend">none right now</div>');
  for (const s of arr) h += '<button class="sg-row sg-row--menu" type="button" data-loc="' + s.id + '">' + icon(s.state) + '<span class="sg-row__title">' + esc(s.title) + '</span><span class="sg-row__age">' + fmt(s.since) + '</span><span class="sg-row__meta">' + s.plot + ' · ' + esc(gene(s.id).name) + ' · ' + esc(activity(s) || s.summary) + '</span></button>';
  openPop(anchor, h, 'above');
}

/* ---------------- rail ---------------- */
/** The status glyph beside a word that already names the state. */
export const icon = (st, still) => stateIcon(st, { label: false, still });
const TRACKED = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.4 4.8 9 9.8 3" fill="none" stroke="var(--sg-text-secondary)" stroke-width="1.5"/></svg>';
const SECTION_TONE = { wait: ' sg-section-head--wait', err: ' sg-section-head--err', done: ' sg-section-head--done' };
const GROUPS = [['wait', 'needs you'], ['err', 'failed'], ['run', 'running'], ['done', 'done'], ['idle', 'asleep']];
let filter = null, tab = 'brief';
const pNow = document.getElementById('p-now'), pTasks = document.getElementById('p-tasks'), pBrief = document.getElementById('p-brief'), chips = document.getElementById('chips');
function renderChips() { chips.innerHTML = GROUPS.map((g) => { const n = G.S.filter((s) => s.state === g[0]).length; return '<button class="sg-chip' + (n ? '' : ' is-zero') + '" type="button" data-f="' + g[0] + '" aria-pressed="' + (filter === g[0]) + '">' + icon(g[0], !n) + '<b>' + n + '</b>' + g[1] + '</button>'; }).join(''); }
chips.addEventListener('click', (e) => { const c = e.target.closest('[data-f]'); if (!c) return; const f = c.getAttribute('data-f'); filter = filter === f ? null : f; renderNow(); });
// the summary as a few labelled lines: what it needs from you first, then the next step (and done / left when asked)
function sumBlock(m, short) {
  const line = (k, v, cls) => (v ? '<div class="sg-summary__line' + (cls ? ' ' + cls : '') + '"><b>' + k + '</b>' + esc(v) + '</div>' : '');
  return '<div class="sg-summary">' + line('needs you', m.needs, 'is-need') + line('next', m.next) + (short ? '' : line('done', m.done) + line('left', m.left)) + '</div>';
}
function renderNow() {
  renderChips(); let h = '';
  for (const g of GROUPS) {
    if (filter && filter !== g[0]) continue;
    const arr = G.S.filter((s) => s.state === g[0]); if (g[0] === 'wait') arr.sort((a, b) => a.prio - b.prio || b.since - a.since);
    if (!arr.length && g[0] !== 'wait' && !filter) continue;
    h += '<div class="sg-section-head' + (SECTION_TONE[g[0]] || '') + '">' + icon(g[0]) + '<span>' + g[1] + '</span><span class="sg-section-head__count">' + arr.length + '</span></div>';
    if (!arr.length) { h += '<div class="sg-empty">' + (g[0] === 'wait' ? 'Nothing is waiting on you.' : 'None right now.') + '</div>'; continue; }
    for (const s of arr) {
      if (s.state === 'wait' || s.state === 'err') {
        const tracked = taskForSession(s.id);
        h += '<div class="sg-attn' + (s.state === 'err' ? ' sg-attn--err' : '') + (G.selId === s.id ? ' is-selected' : '') + '" data-id="' + s.id + '" tabindex="0"><div class="sg-attn__title">' + esc(s.title) + '</div><div class="sg-attn__meta">' + esc(gene(s.id).name) + ' · ' + s.agent + ' · ' + hostOf(s).name + ':' + s.plot + '</div>' + (s.cwd ? '<div class="sg-attn__where">' + esc(where(s.cwd)) + (s.branch ? ' · ⎇ ' + esc(s.branch) : '') + '</div>' : '') +
          '<div class="sg-attn__status">' + icon(s.state) + '<span>' + (s.state === 'err' ? 'failed and stopped' : s.kind === 'command' ? 'wants to run a command' : 'is asking a question') + '</span><em class="sg-attn__age">' + (s.state === 'err' ? '' : 'waiting ') + fmt(s.since) + '</em></div>' +
          (s.cmd ? '<div class="sg-attn__cmd"><i class="sg-prompt">$</i> ' + esc(s.cmd) + '</div>' : s.q ? '<div class="sg-attn__question">' + esc(s.q) + '</div>' : '') +
          (s.sum ? sumBlock(s.sum, true) : s.cmd || s.q ? '' : '<div class="sg-attn__cmd">' + esc(s.summary) + '</div>') +
          '<div class="sg-attn__actions"><button class="sg-btn sg-btn--primary" type="button" data-open="' + s.id + '"><kbd>Enter</kbd>resume</button>' + (live ? '<button class="sg-btn" type="button" data-reveal="' + s.id + '">folder</button>' : '') + '<button class="sg-btn" type="button" data-locate="' + s.id + '"><kbd>l</kbd>locate</button>' + (tracked ? '<button class="sg-btn" type="button" data-gotask="1">' + TRACKED + 'tracked</button>' : '<button class="sg-btn" type="button" data-track="' + s.id + '">track</button>') + '</div></div>';
      } else {
        const sel = G.selId === s.id;
        h += '<div class="sg-row' + (sel ? ' is-selected' : '') + '" data-id="' + s.id + '" tabindex="0">' + icon(s.state) + '<span class="sg-row__title">' + esc(s.title) + '</span><span class="sg-row__age">' + fmt(s.since) + '</span><span class="sg-row__meta">' + s.plot + ' · ' + esc(gene(s.id).name) + ' · ' + esc(s.summary) + '</span>' +
          // the selected row opens up: where it lives, and what you can do with it
          (sel && s.sum ? sumBlock(s.sum, false) : '') +
          (sel ? (s.cwd ? '<span class="sg-row__where">' + esc(where(s.root) + (s.cwd !== s.root ? ' → ' + where(s.cwd) : '')) + (s.branch ? ' · ⎇ ' + esc(s.branch) : '') + '</span>' : '') + '<span class="sg-row__actions"><button class="sg-btn sg-btn--primary" type="button" data-open="' + s.id + '"><kbd>Enter</kbd>resume</button>' + (live ? '<button class="sg-btn" type="button" data-reveal="' + s.id + '">folder</button>' + ((s.state === 'done' || s.state === 'idle') ? '<button class="sg-btn" type="button" data-archive="' + s.id + '">archive</button>' : '') : '') + '</span>' : '') + '</div>';
      }
    }
  }
  if (live && meta.archived) h += '<div class="arch">' + meta.archived + ' archived · <button type="button" data-restore="1">restore all</button></div>';
  pNow.innerHTML = h;
}

/* tracker */
// Tasks across every project, grouped by project, the most urgent first. The model adds and closes most of them as
// sessions run (see tasks.js); in a plain browser the sample tasks stand in.
const SAMPLE = [
  { id: 's1', title: 'Write the gramly release notes', project: 'gramly', priority: 'high', by_ai: true, at: Date.now() - 47 * 60000 },
  { id: 's2', title: 'Reply to Max about the app shell', project: 'notes-app', priority: 'normal', at: Date.now() - 94 * 60000 },
  { id: 's3', title: 'Renew the home-server TLS certificate', project: null, priority: 'critical', at: Date.now() - 141 * 60000 },
];
if (!live) meta.tasks = SAMPLE;
/** The open task that came from a session, if any. */
function taskForSession(id) { return meta.tasks.find((t) => t.session === id && !t.done_at) || null; }
/** "add a task" on a session: the Tasks tab, its field filled with what the session says to do next, for its project. */
function taskFrom(s) {
  if (!s) return;
  showTab('tasks'); renderTasks();
  const i = pTasks.querySelector('.tk-add input'); if (!i) return;
  const p = meta.projects.find((x) => x.id === s.project) || projectByPlot(s.plot);
  i.value = (p ? '#' + p.name + ' ' : '') + ((s.sum && (s.sum.needs || s.sum.next)) || s.title || ''); i.focus();
}
let showDoneTasks = false;
function renderTasks() {
  const open = openTasks(), done = doneTasks();
  document.getElementById('tcount').textContent = open.length || '';
  const name = (pid) => { const p = meta.projects.find((x) => x.id === pid); return p ? p.name : pid || ''; };
  const groups = [...new Set(open.map((t) => t.project || ''))];
  let h = '<div class="tasks-head"><h2>' + (open.length ? plural(open.length, 'task', 'tasks') + ' to do' : 'Nothing to do') + '</h2>' + addField('', 'Add a task · #project · ! high · !! critical') + '</div>';
  for (const g of groups) {
    const mine = open.filter((t) => (t.project || '') === g), p = meta.projects.find((x) => x.id === g);
    const label = esc(g ? name(g) : 'no project') + (p && p.machine !== 'local' ? ' · ' + esc(p.machine) : '');
    h += '<section class="tk-group"><h3 class="sg-section-head">' + (p ? '<button class="sg-link" type="button" data-tproject="' + p.id + '" title="Open ' + esc(p.name) + '">' + label + '</button>' : '<span>' + label + '</span>') + '<span class="sg-section-head__count">' + mine.length + '</span></h3><div class="tk-list">' + mine.map(taskRow).join('') + '</div></section>';
  }
  if (done.length) h += '<section class="tk-group"><button type="button" class="sg-link sg-link--subtle" data-showdone="1" aria-expanded="' + showDoneTasks + '">' + (showDoneTasks ? 'hide' : 'show') + ' done · ' + done.length + '</button>' + (showDoneTasks ? '<div class="tk-list">' + done.slice(0, 30).map(taskRow).join('') + '</div>' : '') + '</section>';
  const typed = pTasks.querySelector('.tk-add input'), keep = typed && document.activeElement === typed ? typed.value : null;
  pTasks.innerHTML = h;
  if (keep !== null) { const i = pTasks.querySelector('.tk-add input'); i.value = keep; i.focus(); }
}
pTasks.addEventListener('submit', async (e) => {
  // "#name" anywhere links the task to that project
  const f = e.target.closest('[data-tadd]'); if (!f) return;
  const i = f.querySelector('input'), m = i.value.match(/#([^\s#]+)/), p = m && meta.projects.find((x) => x.name.toLowerCase() === m[1].toLowerCase());
  if (m && p) { f.dataset.tadd = p.id; i.value = i.value.replace(m[0], '').replace(/\s+/g, ' ').trim(); } else f.dataset.tadd = '';
  if (!live) { e.preventDefault(); toast('Prototype: would add “' + i.value + '”'); return; }
  await taskSubmit(e, toast); renderTasks();
});
pTasks.addEventListener('click', async (e) => {
  if (e.target.closest('[data-showdone]')) { showDoneTasks = !showDoneTasks; renderTasks(); return; }
  const gp = e.target.closest('[data-tproject]'); if (gp) { openProject(gp.dataset.tproject); return; }
  if (await taskClick(e, toast, openSession)) renderTasks();
});
// Today: what needs you, where each project stands, what is running, what finished, and what is stale
let openId = (location.hash.match(/open=(\w+)/) || [])[1] || null; const CLOSED = [];   // #open=<id> opens one item (for screenshots)
const inApp = (s) => (s.run ? 'running' : 'ended');
// a quarter unit left of centre, as the head carries the arrow's weight, and a unit above it: centred, it read as
// sitting low in its button in the app's web view (the owner's eye, 2026-11-24)
const ARROW = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3.25 7.75 8.25 2.75M4.25 2.75h4v4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// the one way to get to a session, the same everywhere: bring its window to the front, or resume it when no app has it open
function goBtn(s) { const tip = s.run ? 'Open its terminal' : 'Open it (ended: resume it from its tab)'; return '<button class="sg-icon-btn sg-icon-btn--bordered sg-row__reveal" type="button" data-go="' + s.id + '" title="' + tip + '" aria-label="' + tip + '">' + ARROW + '</button>'; }
async function go(id) {
  const s = byId(id); if (!s) return;
  if (!live) { toast('Prototype: would open ' + s.plot + ' in a tab'); return; }
  openSession(id);
}
// the opened session: where it runs, where its files are (a link), what is done and left; closing is a quiet link
function detail(s) {
  const r = s.run;
  return '<div class="sg-row__details"><div class="sg-detail"><span class="sg-detail__label">runs</span><span>' + esc(s.agent || 'agent') + ' · ' + (r ? 'running in the background' : 'ended · last active ' + fmtAgo(s.since)) + '</span></div>' +
    '<div class="sg-detail"><span class="sg-detail__label">where</span><span>' + whereLine(s) + '</span></div>' +
    (s.sum ? '<div class="sg-detail"><span class="sg-detail__label">done</span><span>' + esc(s.sum.done) + '</span></div>' + (s.sum.left ? '<div class="sg-detail"><span class="sg-detail__label">left</span><span>' + esc(s.sum.left) + '</span></div>' : '') : '') +
    '<div class="sg-detail"><span class="sg-detail__label"></span><span class="detail-actions"><button class="sg-link" type="button" data-go="' + s.id + '">open</button><button class="sg-link" type="button" data-taskfrom="' + s.id + '">add a task</button>' + (s.state === 'run' && r ? '' : '<button class="sg-link sg-link--subtle" type="button" data-close="' + s.id + '">' + (r ? 'end session' : 'remove from Overview') + '</button>') + '</span></div></div>';
}
function whereLine(s) {
  const folder = live ? (s.machine === 'local' ? where(s.cwd) : s.cwd) : '~/code/' + s.plot, branch = live ? s.branch : 'main';
  const place = esc(hostOf(s).name) + ' · ' + esc(folder);
  return place + (branch ? ' · ⎇ ' + esc(branch) : '');
}
// a session row: status · title · age · ↗, then a meta line and one summary line; a click opens it in place and shows it on the map
function srow(s, title, line, lineKey) {
  const meta = (s.state === 'err' ? '<span class="sg-tone-err">failed</span> · ' : '') + esc(s.plot) + ' · ' + esc(hostOf(s).name) + ' · <span class="inapp">' + esc(inApp(s)) + '</span>';
  return '<div class="sg-row' + (openId === s.id ? ' is-open' : '') + '" data-x="' + s.id + '" tabindex="0" aria-expanded="' + (openId === s.id) + '">' + icon(s.state) + '<span class="sg-row__title">' + esc(title) + '</span><span class="sg-row__age"><span class="sg-row__age-value">' + fmt(s.since) + '</span>' + goBtn(s) + '</span>' +
    '<span class="sg-row__meta">' + meta + '</span>' + (line ? '<span class="sg-row__summary">' + (lineKey ? '<b>' + lineKey + '</b>' : '') + esc(line) + '</span>' : '') + (openId === s.id ? detail(s) : '') + '</div>';
}
const PROJ = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 6 6 3.5 10.5 6 6 8.5Z" fill="none" stroke="var(--sg-text-subtle)" stroke-width="1.2"/></svg>';
const CHEV = '<svg class="sg-group__chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
// fold or unfold one group in place: no re-render, so nothing else on the panel redraws or replays its fade
function toggleGroup(btn, k) {
  SHUT[k] = !SHUT[k]; saveShut();
  const sec = btn.closest('.sg-group'); if (sec) sec.classList.toggle('is-collapsed', !!SHUT[k]);
  btn.setAttribute('aria-expanded', String(!SHUT[k]));
}
function saveShut() { try { localStorage.setItem('overview.today.shut', JSON.stringify(SHUT)); } catch (e) { /* session only */ } }
let SHUT = { stale: true }; try { SHUT = JSON.parse(localStorage.getItem('overview.today.shut')) || SHUT; } catch (e) { /* storage blocked: defaults */ }
function group(key, cls, ico, label, n, action, body) {
  const shut = !!SHUT[key];
  return '<section class="sg-group ' + cls + (shut ? ' is-collapsed' : '') + '" id="g-' + key + '"><div class="sg-group__head"><button class="sg-group__toggle" type="button" data-shut="' + key + '" aria-expanded="' + !shut + '">' + CHEV + (ico || '') + '<span>' + label + '</span><span class="sg-group__count">' + n + '</span></button>' + (action || '') + '</div><div class="sg-group__body">' + body + '</div></section>';
}
function llmLine() {
  const l = live && meta.llm; if (!l) return '';
  return l.error ? ' · <span class="sg-tone-err" title="' + esc(l.error) + '">summaries paused</span>' : l.pending ? ' · summarizing ' + l.pending : '';
}
function renderToday() {
  const S = G.S;
  const need = S.filter((s) => s.state === 'wait' || s.state === 'err').sort((a, b) => (a.prio ?? 9) - (b.prio ?? 9));
  const run = S.filter((s) => s.state === 'run'), done = S.filter((s) => s.state === 'done'), stale = S.filter((s) => s.state === 'idle');
  const openN = S.filter((s) => s.run).length;
  let h = '<div class="head"><h2>' + (need.length === 1 ? '1 thing needs you' : need.length ? need.length + ' things need you' : 'Nothing needs you') + '</h2><p class="by">' + (live ? '' : 'since yesterday 18:40 · ') + done.length + ' finished · ' + openN + ' running · ' + HOSTS.length + (HOSTS.length > 1 ? ' machines' : ' machine') + llmLine() + '</p></div>';
  const jumps = [['need', 'needs you', need.length, ' sg-stat--wait'], ['run', 'running', run.length], ['done', 'finished', done.length], ['stale', 'stale', stale.length]];
  h += '<nav class="jump" aria-label="Jump to a group"><div class="sg-stats">' + jumps.map((j) => '<button type="button" data-jump="' + j[0] + '" class="sg-stat' + (j[2] ? j[3] || '' : ' is-zero') + '"><b class="sg-stat__value">' + j[2] + '</b><span class="sg-stat__label">' + j[1] + '</span></button>').join('') + '</div></nav>';
  if (live && !S.length) { const last = meta.projects[meta.projects.length - 1]; pBrief.innerHTML = '<div class="sg-empty"><p>No agents running. ' + (last ? 'Open a project to start one.' : 'Add a project to start your first one.') + '</p><div class="quiet__actions"><button class="sg-btn sg-btn--primary" type="button" data-wizard="' + (last ? esc(last.id) : '') + '">' + (last ? 'open ' + esc(last.name) : 'add project') + '</button></div><p class="quiet__next"><kbd>Ctrl K</kbd> search</p></div>'; return; }
  h += group('need', 'sg-group--wait', icon('wait'), 'needs you', need.length, '', need.length ? need.map((s) => srow(s, s.sum ? s.sum.needs : s.title, s.sum && s.sum.next, 'then')).join('') : '<div class="sg-row"><span></span><span class="sg-row__summary">Nothing is waiting on you.</span></div>');
  if (run.length) h += group('run', '', icon('run'), 'running', run.length, '', run.map((s) => srow(s, s.title, s.sum && s.sum.done)).join(''));
  if (done.length) h += group('done', '', icon('done'), 'finished', done.length, '<button class="sg-group__action" type="button" data-closeall="done">close all</button>', done.map((s) => srow(s, s.title, s.sum && s.sum.next, 'next')).join(''));
  if (stale.length) h += group('stale', '', icon('idle'), 'stale', stale.length, '<button class="sg-group__action" type="button" data-closeall="idle">clear all</button>', stale.map((s) => srow(s, s.title, s.sum && s.sum.done)).join(''));
  const hidden = live ? 0 : CLOSED.length;
  if (hidden) h += '<div class="arch">' + hidden + ' closed · transcripts kept · <button type="button" data-restore-m="1">bring back</button></div>';
  const top = pBrief.scrollTop; pBrief.innerHTML = h; pBrief.scrollTop = top;
}
// Projects: where each project stands, grouped by machine; opening one lists its sessions
const pProj = document.getElementById('p-proj'); let openProj = null;
// a project's line: what was done most recently, and the most urgent next step (what it needs from you first)
function projSum(pid, ss) {
  if (!live) return PSUM[pid] || {};
  const withSum = ss.filter((s) => s.sum), recent = withSum.slice().sort((a, b) => a.since - b.since)[0];
  const ask = ss.find((s) => (s.state === 'wait' || s.state === 'err') && s.sum && s.sum.needs);
  const nxt = ask ? ask.sum.needs : (withSum.find((s) => s.state === 'run' && s.sum.next) || recent || {}).sum;
  return { at: recent ? recent.sum.done : '', next: typeof nxt === 'string' ? nxt : nxt ? nxt.next : '' };
}
function renderProjects() {
  const S = G.S, ORD = ['wait', 'err', 'run', 'done', 'idle'], rank = (s) => ORD.indexOf(s.state);
  const projs = PROJECTS.map((p) => ({ p, ss: S.filter((s) => s.plot === p.id).sort((a, b) => rank(a) - rank(b)) })).filter((x) => live || x.ss.length);
  const blockedN = projs.filter((x) => x.ss.length && rank(x.ss[0]) < 2).length;
  let h = '<div class="head"><h2>' + plural(projs.length, 'project', 'projects') + '</h2><p class="by">' + (blockedN ? blockedN + ' waiting on you · ' : '') + plural(S.length, 'agent', 'agents') + ' on ' + plural(HOSTS.length, 'machine', 'machines') + '</p></div>';
  if (!projs.length) h += '<div class="sg-empty"><div>No projects. A project is a folder here or on one of your machines.</div><div class="quiet__actions"><button class="sg-btn sg-btn--primary" type="button" data-wizard="folder">add project</button></div></div>';
  for (const host of HOSTS) {
    const lead = (x) => (x.ss[0] ? rank(x.ss[0]) : 9);
    const mine = projs.filter((x) => x.p.host === host.id).sort((a, b) => lead(a) - lead(b));
    if (!mine.length) continue;
    h += group('m-' + host.id, '', PROJ, host.name + (host.sub === 'ssh' ? ' · ssh' : ''), mine.length, '', mine.map(({ p, ss }) => {
      const ps = projSum(p.id, ss), lead = ss[0] || { state: 'idle' }, blocked = rank(lead) < 2, isOpen = openProj === p.id;
      const terms = live ? meta.sessions.filter((x) => x.project === p.pid && x.agent === 'terminal' && x.live).length : 0;
      const acts = live ? '<div class="sg-row__actions"><button class="sg-btn sg-btn--primary" type="button" data-pnew="' + esc(p.pid) + '">+ session</button><button class="sg-btn" type="button" data-pterm="' + esc(p.pid) + '">terminal' + (terms ? ' (' + terms + ' open)' : '') + '</button><button class="sg-btn sg-btn--ghost" type="button" data-premove="' + esc(p.pid) + '">remove project</button></div>' : '';
      return '<div class="sg-row' + (blocked ? ' sg-row--blocked' : '') + (isOpen ? ' is-open' : '') + '" data-proj="' + p.id + '">' + icon(lead.state, true) + '<span class="sg-row__title sg-row__title--mono">' + esc(p.id) + '</span><span class="sg-row__age"><span class="seg">' + ss.map((s) => '<i class="' + s.state + '"></i>').join('') + '</span>' + (ss.length ? ss.length + (ss.length > 1 ? ' agents' : ' agent') : 'no agent yet') + '</span>' +
        (ps.at ? '<span class="sg-row__summary">' + esc(ps.at) + '</span>' : '') + (ps.next ? '<span class="sg-row__summary"><b>next</b>' + esc(ps.next) + '</span>' : '') +
        (isOpen ? (ss.length ? '<div class="sg-row__children">' + ss.map((s) => srow(s, s.title)).join('') + '</div>' : '') + acts : '') + '</div>';
    }).join(''));
  }
  const top = pProj.scrollTop; pProj.innerHTML = h; pProj.scrollTop = top;
}
pProj.addEventListener('click', async (e) => {
  if (e.target.closest('[data-wizard]')) { openAddProject(); return; }
  const pn = e.target.closest('[data-pnew]'); if (pn) { openProject(pn.dataset.pnew); return; }
  const pt = e.target.closest('[data-pterm]'); if (pt) { const t = meta.sessions.find((x) => x.project === pt.dataset.pterm && x.agent === 'terminal' && x.live); if (t) openSession(t.id); else startSession(pt.dataset.pterm, 'terminal'); return; }
  const pr0 = e.target.closest('[data-premove]'); if (pr0) {
    if (!(await confirmAction(removeQuestion(pr0.dataset.premove)))) return;
    openProj = null; await removeProject(pr0.dataset.premove); return;
  }
  if (sessionClick(e, renderProjects)) return;
  const sh = e.target.closest('[data-shut]'); if (sh) { const k = sh.getAttribute('data-shut'); toggleGroup(sh, k); return; }
  const pr = e.target.closest('[data-proj]'); if (!pr) return;
  const id = pr.getAttribute('data-proj'); openProj = openProj === id ? null : id; openId = null; renderProjects();
});
// what every session row does, wherever it is: ↗ goes to it, the folder link opens the folder, close closes, a click opens it in place
function sessionClick(e, rerender) {
  const g = e.target.closest('[data-go]'); if (g) { go(g.getAttribute('data-go')); return true; }
  const tf = e.target.closest('[data-taskfrom]'); if (tf) { taskFrom(byId(tf.getAttribute('data-taskfrom'))); return true; }
  const d = e.target.closest('[data-dir]'); if (d) { const id = d.getAttribute('data-dir'); if (live) revealFolder(id); else toast('Prototype: would open ~/code/' + byId(id).plot + ' in Finder'); return true; }
  const c = e.target.closest('[data-close]'); if (c) { const id = c.getAttribute('data-close'); confirmEnd([id]).then((yes) => yes && closeIds([id])); return true; }
  if (e.target.closest('button')) return false;
  const x = e.target.closest('[data-x]'); if (!x) return false;
  const id = x.getAttribute('data-x'); openId = openId === id ? null : id; rerender(); if (openId) locate(id); else select(null);
  return true;
}
function keyOpen(e, rerender) { if (e.key !== 'Enter' || e.target.closest('button')) return; const x = e.target.closest('[data-x]'); if (!x) return; e.preventDefault(); const id = x.getAttribute('data-x'); openId = openId === id ? null : id; rerender(); if (openId) locate(id); const again = document.querySelector('[data-x="' + id + '"]'); if (again) again.focus(); }

// map -> panel: one rule. A click on the map opens the same thing in the side panel, in place, scrolled into view
const GROUP_OF = { wait: 'need', err: 'need', run: 'run', done: 'done', idle: 'stale' };
function flash(el) { if (!el || reduce) return; el.classList.remove('sg-flash'); void el.offsetWidth; el.classList.add('sg-flash'); }
// scroll only when the item is not fully in view, instantly, landing just under the sticky jump bar (opened part included)
function show(el) {
  if (!el) return; const c = el.closest('.rbody'); if (!c) return;
  const r = el.getBoundingClientRect(), cr = c.getBoundingClientRect(), bar = c.querySelector('.jump'), top = cr.top + (bar ? bar.offsetHeight : 0) + 8;
  if (r.top < top || r.bottom > cr.bottom - 8) glideScroll(c, c.scrollTop + r.top - top);
  flash(el);
}
// the map camera's easing, applied to the panel: each frame covers dt*10 of the remaining distance (exponential ease-out),
// so the panel and the map arrive together. Instant under reduced motion; a wheel or touch by the user takes over at once.
const glides = new Map();
function glideScroll(c, to) {
  to = Math.max(0, Math.min(to, c.scrollHeight - c.clientHeight));
  if (reduce) { c.scrollTop = to; return; }
  const run = { to, last: 0 }; glides.set(c, run);
  const stop = () => { if (glides.get(c) === run) glides.delete(c); c.removeEventListener('wheel', stop); c.removeEventListener('touchstart', stop); };
  c.addEventListener('wheel', stop, { passive: true }); c.addEventListener('touchstart', stop, { passive: true });
  const step = (now) => {
    if (glides.get(c) !== run) return;
    const dt = run.last ? Math.min(0.1, (now - run.last) / 1000) : 1 / 60; run.last = now;
    const d = run.to - c.scrollTop;
    if (Math.abs(d) < 0.5) { c.scrollTop = run.to; stop(); return; }
    c.scrollTop += d * Math.min(1, dt * 10);
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function revealSession(id) {
  const s = byId(id); if (!s) return;
  select(id); openId = id;
  if (tab === 'proj') { SHUT['m-' + hostOf(s).id] = false; openProj = s.plot; renderProjects(); show(pProj.querySelector('[data-x="' + id + '"]')); return; }
  showTab('brief'); const g = GROUP_OF[s.state]; if (SHUT[g]) SHUT[g] = false;
  renderToday(); show(pBrief.querySelector('[data-x="' + id + '"]'));
}
function revealProject(pid) {
  if (live) { const p = projectByPlot(pid); if (p) { openProject(p.id); return; } }
  const first = G.S.find((s) => s.plot === pid); if (!first) return;
  showTab('proj'); SHUT['m-' + hostOf(first).id] = false; openProj = pid; renderProjects(); show(pProj.querySelector('[data-proj="' + pid + '"]'));
}
function revealMachine(hid) {
  showTab('proj'); SHUT['m-' + hid] = false; openProj = null; renderProjects(); show(document.getElementById('g-m-' + hid));
}
function clearReveal() { select(null); openInfo(null); if (openId || openProj) { openId = null; openProj = null; renderToday(); renderProjects(); } }

// close: an open session's agent process ends (only when it is not working), and it leaves Overview; the transcript stays, so resume still works
// ending a running agent asks first, in the confirm dialog; one that is not running just leaves
function confirmEnd(ids) {
  const n = ids.filter((id) => { const x = byId(id); return x && x.run; }).length;
  if (!n) return Promise.resolve(true);
  return confirmAction({
    title: n > 1 ? 'End ' + n + ' agents' : 'End the agent',
    body: (n > 1 ? 'They stop now.' : 'It stops now.') + ' The transcript stays, so you can resume later.',
    action: n > 1 ? 'end ' + n + ' agents' : 'end the agent',
  });
}
async function closeIds(ids) {
  const list = ids.map((id) => byId(id)).filter(Boolean); if (!list.length) return;
  const procs = list.filter((x) => x.run).length;
  if (live) {
    const errs = [];
    for (const x of list) { const r = await act(x.run ? 'stop' : 'forget', x.id); if (!r.ok) errs.push(x.title + ': ' + r.error); }
    openId = null; await refreshNow();
    toast(errs.length ? 'Could not close ' + errs.join('; ') : (list.length === 1 ? 'Closed ' + list[0].title : 'Closed ' + list.length + ' sessions') + (procs ? ' · ' + procs + (procs > 1 ? ' agents' : ' agent') + ' ended' : '') + ' · transcripts kept');
    return;
  }
  for (const x of list) { const i = INITIAL.findIndex((y) => y.id === x.id); if (i >= 0) CLOSED.push(INITIAL.splice(i, 1)[0]); }
  openId = null; rebuild();
  toast((list.length === 1 ? 'Closed ' + list[0].title : 'Closed ' + list.length + ' sessions') + (procs ? ' · ' + procs + (procs > 1 ? ' agents' : ' agent') + ' ended' : '') + ' · transcripts kept');
}
pBrief.addEventListener('click', (e) => {
  const stop = () => e.stopImmediatePropagation();
  const wz = e.target.closest('[data-wizard]'); if (wz) { if (wz.dataset.wizard) openProject(wz.dataset.wizard); else openAddProject(); stop(); return; }
  const ca = e.target.closest('[data-closeall]'); if (ca) { const ids = G.S.filter((s) => s.state === ca.getAttribute('data-closeall')).map((s) => s.id); confirmEnd(ids).then((yes) => yes && closeIds(ids)); stop(); return; }
  const rs = e.target.closest('[data-restore-m]'); if (rs) { restoreClosed(); stop(); return; }
  const sh = e.target.closest('[data-shut]'); if (sh) { const k = sh.getAttribute('data-shut'); toggleGroup(sh, k); stop(); return; }
  const jp = e.target.closest('[data-jump]'); if (jp) { const k = jp.getAttribute('data-jump'); if (SHUT[k]) { SHUT[k] = false; renderToday(); } show(document.getElementById('g-' + k)); stop(); return; }
  if (sessionClick(e, renderToday)) stop();
}, true);
async function restoreClosed() {
  if (live) { const r = await act('restore_all'); if (r.ok) { await refreshNow(G, null, rebuild); toast('Closed sessions are back'); } else toast('Could not bring them back: ' + r.error); return; }
  INITIAL.push(...CLOSED.splice(0)); rebuild(); toast('Closed sessions are back');
}
pBrief.addEventListener('keydown', (e) => keyOpen(e, renderToday));
pProj.addEventListener('keydown', (e) => keyOpen(e, renderProjects));
function renderBrief() { renderToday(); renderProjects(); }
function renderStatus() {
  crumb();
  const n = (st) => G.S.filter((s) => s.state === st).length;
  document.getElementById('status').innerHTML = '<button class="sg-status-item sg-status-item--brand" type="button" id="sb-fit" title="Fit every neighborhood">overview</button>' +
    '<button class="sg-status-item sg-status-item--wait" type="button" id="sb-wait" title="Jump to the next agent that needs you">' + icon('wait') + n('wait') + ' needs you</button>' +
    (n('err') ? '<button class="sg-status-item sg-status-item--err" type="button" data-sl="err" aria-expanded="false">' + icon('err') + n('err') + ' failed</button>' : '') +
    '<button class="sg-status-item" type="button" data-sl="run" aria-expanded="false">' + icon('run', !n('run')) + n('run') + ' running</button>' +
    '<button class="sg-status-item sg-status-item--done" type="button" data-sl="done" aria-expanded="false">' + icon('done') + n('done') + ' done</button>' +
    '<button class="sg-status-item" type="button" data-sl="idle" aria-expanded="false">' + icon('idle') + n('idle') + ' asleep</button>' +
    '<span class="sg-statusbar__spacer"></span>' + HOSTS.map((h) => '<button class="sg-status-item sg-status-host" type="button" data-fly="' + h.id + '" title="Fly to ' + h.name + '">' + h.name + (h.lat ? ' ' + h.lat : '') + '</button>').join('');
}
document.getElementById('status').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'sb-fit') { closePop(); fit(); zval(); return; }
  if (b.id === 'sb-wait') { closePop(); nextWaiting(); return; }
  if (b.hasAttribute('data-fly')) { closePop(); flyTo(b.getAttribute('data-fly')); return; }
  const st = b.getAttribute('data-sl'); if (st) listPop(b, st, { run: 'running', done: 'done', err: 'failed', idle: 'asleep' }[st]);
});
// one panel that fails must not leave the rest of the window blank
function safely(...parts) { for (const f of parts) { try { f(); } catch (e) { console.error(e); } } }
function renderAll() { safely(renderNow, renderTasks, renderBrief, renderStatus, renderMapEmpty, renderEmpty); }
// no project at all: one clean screen that says what Overview is and how to start
function renderEmpty() {
  const empty = live && !meta.projects.length;
  document.body.classList.toggle('view-empty', empty);
  document.getElementById('first').hidden = !empty;
}
document.getElementById('first').addEventListener('click', (e) => { if (e.target.closest('[data-first="project"]')) openAddProject(); if (e.target.closest('[data-first="machine"]')) openAddMachine(); });
// the map with no worker: say what it will show and how to get there
function renderMapEmpty() {
  const el = document.getElementById('map-empty'); const empty = live && !G.S.length;
  el.hidden = !empty; document.getElementById('stage').classList.toggle('is-empty', empty); if (!empty) return;
  el.innerHTML = '<div class="quiet"><svg class="agent-icon--xl" viewBox="-2 -2 24 24" aria-hidden="true"><use href="#mark" width="20" height="20"/></svg><h3>' + (meta.projects.length ? 'No worker yet' : 'Welcome to Overview') + '</h3><p>' + (meta.projects.length ? 'Every agent you start shows up here as a worker at its project’s desk: working, waiting on you, or done.' : 'Add a project (a folder on this computer or one of your machines), start an agent in it, and watch it work here.') + '</p><div class="quiet__actions"><button class="sg-btn sg-btn--primary" type="button" data-mapnew="1">' + (meta.projects.length ? 'open ' + esc(meta.projects[meta.projects.length - 1].name) : 'add project') + '</button>' + (meta.machines.length ? '' : '<button class="sg-btn" type="button" data-mapmachine="1">add a machine</button>') + '</div></div>';
}
document.getElementById('map-empty').addEventListener('click', (e) => { if (e.target.closest('[data-mapnew]')) { const last = meta.projects[meta.projects.length - 1]; if (last) openProject(last.id); else openAddProject(); } if (e.target.closest('[data-mapmachine]')) openAddMachine(); });
function select(id, fromMap) {
  G.selId = id || null; renderNow();
  if (id && fromMap && tab === 'now') { const el = pNow.querySelector('[data-id="' + id + '"]'); if (el && window.matchMedia('(min-width: 861px)').matches) el.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' }); }
}
async function revealFolder(id) { const s = byId(id); const r = await act('project_reveal', null, { id: s.project }); toast(r.ok ? 'Showing ' + where(s.cwd) : 'Could not open the folder: ' + r.error); }
async function archiveSession(id) {
  const s = byId(id); const r = await act('close', id);
  if (!r.ok) { toast('Could not archive: ' + r.error); return; }
  toast('Archived ' + s.title.slice(0, 40) + '. Its files are untouched.'); select(null); await refreshNow(G, null, rebuild);
}
async function restoreAll() { const r = await act('restore_all'); if (r.ok) { toast('Archived sessions are back'); await refreshNow(G, null, rebuild); } }
pNow.addEventListener('click', (e) => {
  const o = e.target.closest('[data-open]'); if (o) { go(o.getAttribute('data-open')); return; }
  const rv = e.target.closest('[data-reveal]'); if (rv) { revealFolder(rv.getAttribute('data-reveal')); return; }
  const ar = e.target.closest('[data-archive]'); if (ar) { archiveSession(ar.getAttribute('data-archive')); return; }
  if (e.target.closest('[data-restore]')) { restoreAll(); return; }
  const tr = e.target.closest('[data-track]'); if (tr) { taskFrom(byId(tr.getAttribute('data-track'))); return; }
  if (e.target.closest('[data-gotask]')) { showTab('tasks'); return; }
  const l = e.target.closest('[data-locate]') || e.target.closest('[data-id]'); if (!l) return;
  locate(l.getAttribute('data-locate') || l.getAttribute('data-id'));
});
pNow.addEventListener('keydown', (e) => { const el = e.target.closest('[data-id]'); if (!el || e.target.closest('button')) return; if (e.key === 'Enter') { e.preventDefault(); go(el.getAttribute('data-id')); } else if (e.key === ' ') { e.preventDefault(); locate(el.getAttribute('data-id')); } });
const TABS = { proj: [document.getElementById('t-proj'), document.getElementById('p-proj')], tasks: [document.getElementById('t-tasks'), pTasks], brief: [document.getElementById('t-brief'), pBrief] };
function showTab(w) { tab = w; for (const k in TABS) { TABS[k][0].setAttribute('aria-selected', k === w); TABS[k][1].hidden = k !== w; } }
for (const k in TABS) TABS[k][0].addEventListener('click', () => showTab(k));

/* ---------------- settings: machines (over the owner's ssh), summaries, about ---------------- */
const setEl = document.getElementById('settings'); let addOpen = false, renaming = null, sshHosts = null, keyEdit = false;
const SERVER = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="2" width="9" height="3.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/><rect x="1.5" y="6.5" width="9" height="3.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>';
function machines() {
  if (live) return meta.machines.map((m) => Object.assign({ sessions: meta.projects.filter((p) => p.machine === m.alias).length }, m));
  return HOSTS.filter((h) => h.sub === 'ssh').map((h) => ({ alias: h.id, name: h.name, status: 'connected', latency_ms: parseInt(h.lat, 10) || 0, sessions: G.S.filter((x) => hostOf(x).id === h.id).length, error: null }));
}
const CONNECTION_DOT = { connected: ' sg-dot--done', offline: ' sg-dot--err', connecting: ' sg-dot--pulse' };
const STATUS_WORD = { connected: 'connected', connecting: 'connecting…', offline: 'offline' };
const SET_ICON = {
  machines: SERVER,
  accounts: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="4.2" r="2.2" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M1.8 10.6c.6-2 2.2-3 4.2-3s3.6 1 4.2 3" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
  ai: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.5 7.1 4.9 10.5 6 7.1 7.1 6 10.5 4.9 7.1 1.5 6 4.9 4.9Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
  about: '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M6 5.5v3M6 3.6v.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
};
const SET_SECTIONS = { machines: 'Machines', accounts: 'Accounts', ai: 'AI', about: 'About' };
const SET_GROUPS = [['workspace', ['machines', 'accounts']], ['summaries', ['ai']], ['app', ['about']]];
const SET_LEAD = {
  machines: 'Reached over ssh. Nothing is installed on them.',
  accounts: 'Run Claude Code or Codex as another login. Each account keeps its own login, which the agent asks for the first time it starts as it; removing an account keeps that login on disk.',
  ai: 'Summarizes projects and writes their journey.',
  about: '',
};
const BACK = '<svg class="sg-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M10 6H2.5M5.5 3 2.5 6l3 3" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
let setSection = 'machines';
/** A status word beside its glyph, in its colour: run, wait, done or err. */
const said = (tone, word) => '<span class="said sg-tone-' + tone + '">' + stateIcon(tone, { label: false }) + word + '</span>';
/** One settings row: what it is and why on the left, its control on the right. */
const setRow = (label, hint, control) => '<div class="set-row"><div class="set-row__text"><span class="set-row__label">' + label + '</span>' + (hint ? '<span class="set-row__hint">' + hint + '</span>' : '') + '</div><div class="set-row__control">' + control + '</div></div>';
const setCard = (title, hint, body, tag = 'section', attrs = '') => '<' + tag + ' class="sg-group set-card"' + attrs + '>' + (title ? '<header class="set-card__head"><h3>' + title + '</h3>' + (hint ? '<p>' + hint + '</p>' : '') + '</header>' : '') + body + '</' + tag + '>';
function machinesSection() {
  const local = G.S.filter((x) => hostOf(x).id === (HOSTS[0] && HOSTS[0].id)).length;
  let rows = '<div class="sg-row"><i class="sg-dot sg-dot--done" aria-hidden="true"></i><span class="sg-row__title">This computer</span><span class="sg-row__meta">' + esc((HOSTS[0] && HOSTS[0].name) || 'this computer') + ' · ' + plural(live ? meta.projects.filter((p) => p.machine === 'local').length : local, 'project', 'projects') + '</span></div>';
  for (const m of machines()) {
    const sub = [m.alias !== m.name ? esc(m.alias) : '', STATUS_WORD[m.status] || esc(m.status), m.status === 'connected' && m.latency_ms ? m.latency_ms + ' ms' : '', m.status === 'connected' ? m.sessions + (m.sessions === 1 ? ' project' : ' projects') : ''].filter(Boolean).join(' · ');
    const failed = m.error && m.status !== 'connected';
    rows += '<div class="sg-row' + (failed ? ' sg-row--err' : '') + (m.alias === justAdded ? ' sg-flash' : '') + '"><i class="sg-dot' + (CONNECTION_DOT[m.status] || '') + '" aria-hidden="true"></i>' +
      (renaming === m.alias ? '<form class="sg-row__title" data-mrenameform="' + esc(m.alias) + '"><input class="sg-input sg-input--edit" value="' + esc(m.name) + '" aria-label="Name for ' + esc(m.alias) + '" maxlength="40"></form>' : '<span class="sg-row__title">' + esc(m.name) + '</span>') +
      '<span class="sg-row__meta">' + sub + (failed ? ' · ' + esc(m.error) : '') + '</span>' +
      '<div class="sg-row__actions">' + (m.status === 'connected' && !m.sessions ? '<button class="sg-btn sg-btn--primary" type="button" data-maddproject="' + esc(m.alias) + '">add project</button>' : '') + '<button class="sg-btn" type="button" data-mrename="' + esc(m.alias) + '">' + (renaming === m.alias ? 'save' : 'rename') + '</button><button class="sg-btn" type="button" data-mremove="' + esc(m.alias) + '">remove</button></div></div>';
  }
  return setCard('', '',
    '<div class="mlist">' + rows + '</div><footer class="set-card__foot"><button class="sg-btn" type="button" data-madd="1">Add a machine</button></footer>');
}
function accountsSection() {
  const list = meta.accounts || [];
  const rows = list.map((a) => '<div class="sg-row">' + agentIcon(a.agent) + '<span class="sg-row__title">' + esc(a.name) + '</span><span class="sg-row__meta">' + esc(agentName(a.agent)) + '</span>' +
    '<div class="sg-row__actions"><button class="sg-btn" type="button" data-accremove="' + esc(a.id) + '">remove</button></div></div>').join('');
  return setCard('', '',
    '<div class="mlist">' + (rows || '<div class="sg-empty">No accounts: agents run as your usual login.</div>') + '</div>' +
    '<form class="set-card__foot" data-accform="1"><input class="sg-input" name="name" placeholder="work" aria-label="Account name" maxlength="30" required>' +
    '<button class="sg-btn" type="submit" name="agent" value="claude">add for Claude Code</button><button class="sg-btn" type="submit" name="agent" value="codex">add for Codex</button></form>');
}
function aiSection() {
  const l = meta.llm || {}, model = esc(l.model || 'openai/gpt-oss-120b'), base = esc(l.base_url || 'https://openrouter.ai/api/v1');
  const state = !live ? 'sample data' : !l.has_key ? said('wait', 'no key yet') : l.error ? said('err', esc(l.error)) : l.pending ? said('run', 'summarizing ' + l.pending) : said('done', 'connected');
  const withKey = !live || (l.has_key && !keyEdit);
  const connection = withKey
    ? setRow('Status', '', state) +
      setRow('API key', '', '<span class="set-value">in your keychain</span><button class="sg-btn" type="button" data-llmkey="1">replace</button>') +
      setRow('Model', '', '<input class="sg-input sg-input--mono" name="model" value="' + model + '" spellcheck="false" placeholder="openai/gpt-oss-120b" aria-label="Model">') +
      setRow('Endpoint', '', '<input class="sg-input sg-input--mono" name="base_url" value="' + base + '" spellcheck="false" aria-label="Endpoint">') +
      '<footer class="set-card__foot"><span class="llm-note" id="llm-note"></span><button class="sg-btn" type="button" data-llmtest="1">test</button><button class="sg-btn sg-btn--primary" type="submit">save</button></footer>'
    : '<input type="hidden" name="model" value="' + model + '"><input type="hidden" name="base_url" value="' + base + '">' +
      setRow('Status', '', state) +
      setRow('OpenRouter API key', 'Stored in your keychain.', '<input class="sg-input" name="key" type="password" autocomplete="off" placeholder="sk-or-…" required aria-label="OpenRouter API key">') +
      '<footer class="set-card__foot"><span class="llm-note" id="llm-note"></span>' + (l.has_key ? '<button class="sg-btn" type="button" data-llmkey="0">cancel</button>' : '') + '<button class="sg-btn sg-btn--primary" type="submit">connect</button></footer>';
  const on = autoAnalyze();
  return setCard('Model', '', connection, 'form', ' data-llm="1"') +
    setCard('Journey', '', setRow('Update automatically', 'When an agent finishes or needs you.',
      '<button type="button" role="switch" aria-checked="' + on + '" aria-label="Update the journey automatically" data-autoanalyze="1"><span class="sg-switch" aria-hidden="true"></span></button>'));
}
/** "v0.0.2" for a stable build; a dev build adds its channel and commit, so the two are never mistaken. */
function buildLabel() {
  if (!meta.version) return 'unknown';
  return 'v' + meta.version + (meta.channel === 'stable' ? '' : ' · ' + [meta.channel || 'dev', meta.commit].filter(Boolean).join(' '));
}
function aboutSection() {
  return setCard('', '', setRow('Version', '', '<span class="set-value">Overview ' + esc(buildLabel()) + '</span>') +
    setRow('Agents', '', '<span class="set-value">Claude Code, Codex, Gemini CLI, opencode</span>'));
}
function renderSettings() {
  const body = { machines: machinesSection, accounts: accountsSection, ai: aiSection, about: aboutSection }[setSection]();
  const item = (key) => '<button type="button" class="sg-nav__item" data-setnav="' + key + '"' + (key === setSection ? ' aria-current="page"' : '') + '>' + SET_ICON[key] + '<span class="sg-nav__label">' + SET_SECTIONS[key] + '</span></button>';
  let h = '<div class="set-page"><aside class="set-aside"><button class="sg-btn sg-btn--ghost set-back" type="button" data-sclose="1" aria-label="Back to the app (Esc)">' + BACK + '<span>back</span><kbd>Esc</kbd></button>' +
    '<nav class="sg-nav sg-nav__group set-nav" aria-label="Settings">' + SET_GROUPS.map(([group, keys]) => '<h2 class="sg-section-head">' + group + '</h2>' + keys.map(item).join('')).join('') + '</nav></aside>' +
    '<div class="set-main"><header class="set-h"><h2>' + SET_SECTIONS[setSection] + '</h2>' + (SET_LEAD[setSection] ? '<p class="sg-lead">' + SET_LEAD[setSection] + '</p>' : '') + '</header>' + body + '</div></div>';
  if (addOpen) {
    const hosts = sshHosts || [];
    h += '<div class="sg-backdrop" data-dclose="1"></div><div class="sg-dialog sg-dialog--center" role="dialog" aria-label="Add a machine"><header class="set-h"><h3>Add a machine</h3><button class="sg-tag sg-tag--button" type="button" data-dclose="1" aria-label="Close">Esc</button></header>' +
      '<p class="sg-lead">Connects over ssh. Nothing is installed there.</p>' +
      '<h4 class="sg-dialog__title">from your ssh config</h4><div class="hlist">' + (sshHosts === null ? '<p class="hnote">reading ~/.ssh/config…</p>' : hosts.length ? hosts.map(hostRow).join('') : '<div class="sg-empty">No hosts in ~/.ssh/config.</div>') + '</div>' +
      '<h4 class="sg-dialog__title">or enter user@host</h4><form class="add" data-maddform="1"><input class="sg-input sg-input--mono" id="maddi" type="text" placeholder="user@host" aria-label="ssh destination" autocomplete="off" spellcheck="false" value="' + esc(typedHost) + '"' + (adding.get(typedHost) === 'busy' ? ' disabled' : '') + (addError(typedHost) ? ' aria-invalid="true" aria-describedby="maddi-error"' : '') + '>' +
      (adding.get(typedHost) === 'busy' ? said('run', 'connecting…') : '<button class="sg-btn sg-btn--lg" type="submit">add</button>') + '</form>' +
      (adding.get(typedHost) === 'added' ? '<p class="hnote">' + said('done', esc(typedHost) + ' added') + '</p>' : addError(typedHost)) + '</div>';
  }
  setEl.innerHTML = h;
  const ri = setEl.querySelector('.sg-input--edit'); if (ri) { ri.focus(); ri.select(); }
}
async function openSettings() { setEl.hidden = false; renderSettings(); setEl.querySelector('[data-sclose]').focus(); }
function closeSettings() { setEl.hidden = true; addOpen = false; adding.clear(); typedHost = ''; renaming = null; keyEdit = false; document.getElementById('settings-btn').focus(); }
async function loadHosts() { sshHosts = null; renderSettings(); if (!live) { sshHosts = [['workstation', 'john@192.168.86.23', true], ['192.168.86.34', 'ubuntu@192.168.86.34', false]]; renderSettings(); return; } const r = await act('ssh_hosts'); sshHosts = r.ok ? r.value : []; renderSettings(); }
// what adding each machine is doing, shown on its own row: 'busy' while ssh is tried, 'added', or the error it ended on
const adding = new Map(); let typedHost = '', justAdded = null;
const addControl = (alias, added) => added || adding.get(alias) === 'added' ? said('done', 'added')
  : adding.get(alias) === 'busy' ? said('run', 'connecting…')
  : '<button class="sg-btn" type="button" data-hadd="' + esc(alias) + '">' + (adding.has(alias) ? 'retry' : 'add') + '</button>';
// the row already names the machine, so the reason drops the app's "could not reach <alias>:" and keeps ssh's
const failure = (alias) => { const state = alias && adding.get(alias); return !state || state === 'busy' || state === 'added' ? '' : 'Couldn’t connect · ' + String(state).replace(/^could not reach [^:]+:\s*/i, ''); };
const addError = (alias) => (failure(alias) ? '<p class="sg-field__error herr" role="alert" id="maddi-error">' + stateIcon('err', { label: false }) + '<span>' + esc(failure(alias)) + '</span></p>' : '');
/** A host from the owner's ssh config: its name, then its address, or why it could not be reached. */
const hostRow = ([alias, address, added]) => '<div class="sg-row' + (failure(alias) ? ' sg-row--err' : '') + '">' + SERVER + '<span class="sg-row__title sg-row__title--mono">' + esc(alias) + '</span>' +
  '<span class="sg-row__age">' + addControl(alias, added) + '</span><span class="sg-row__meta"' + (failure(alias) ? ' role="alert"' : '') + '>' + esc(failure(alias) || address) + '</span></div>';
async function addMachine(alias) {
  if (!live) { toast('Prototype: would add ' + alias); return; }
  adding.set(alias, 'busy'); renderSettings();
  const r = await act('machine_add', null, { alias });
  if (!r.ok) { adding.set(alias, r.error); renderSettings(); return; }
  // done: the dialog goes away and the new machine lights up where it landed in the list
  addOpen = false; adding.clear(); typedHost = ''; justAdded = r.value.alias || alias; setTimeout(() => { justAdded = null; }, 2400);
  await refreshNow(G, null, rebuild); if (!setEl.hidden) renderSettings();
  toast('Added ' + (r.value.name || alias) + (r.value.latency_ms ? ' · ' + r.value.latency_ms + ' ms' : ''));
}
/** Settings opened on "add a machine" (from the finder or the add-project dialog). */
function openAddMachine() { setSection = 'machines'; openSettings(); addOpen = true; loadHosts(); }
document.getElementById('settings-btn').addEventListener('click', () => (setEl.hidden ? openSettings() : closeSettings()));
setEl.addEventListener('click', async (e) => {
  if (e.target.closest('[data-sclose]')) { closeSettings(); return; }
  const nav = e.target.closest('[data-setnav]'); if (nav) { setSection = nav.dataset.setnav; renaming = null; keyEdit = false; renderSettings(); return; }
  const sw = e.target.closest('[data-autoanalyze]'); if (sw) { setAutoAnalyze(sw.getAttribute('aria-checked') !== 'true'); renderSettings(); return; }
  if (e.target.closest('[data-dclose]')) { addOpen = false; adding.clear(); typedHost = ''; renderSettings(); return; }
  if (e.target.closest('[data-madd]')) { addOpen = true; loadHosts(); return; }
  const ap = e.target.closest('[data-maddproject]'); if (ap) { closeSettings(); openAddProject(ap.dataset.maddproject); return; }
  const lk = e.target.closest('[data-llmkey]'); if (lk) { keyEdit = lk.dataset.llmkey === '1'; renderSettings(); if (keyEdit) setEl.querySelector('[name="key"]').focus(); return; }
  if (e.target.closest('[data-llmtest]')) { const note = document.getElementById('llm-note'); note.innerHTML = stateIcon('run', { label: false }) + ' testing…'; const r = await act('llm_test'); note.innerHTML = r.ok ? said('done', 'it answers') : said('err', esc(r.error)); return; }
  const ha = e.target.closest('[data-hadd]'); if (ha) { addMachine(ha.getAttribute('data-hadd')); return; }
  const rn = e.target.closest('[data-mrename]'); if (rn) { const a = rn.getAttribute('data-mrename'); if (renaming === a) setEl.querySelector('[data-mrenameform]').requestSubmit(); else { renaming = a; renderSettings(); } return; }
  const ar = e.target.closest('[data-accremove]'); if (ar) {
    const acc = (meta.accounts || []).find((a) => a.id === ar.dataset.accremove);
    if (!(await confirmAction({ title: 'Remove account', body: 'This removes {name} from Overview. Its login stays on disk, so nobody is logged out.', name: acc ? acc.name : 'this account', action: 'remove account' }))) return;
    const r = await act('account_remove', null, { id: ar.dataset.accremove }); if (!r.ok) toast(r.error); await refreshNow(); renderSettings(); return;
  }
  const rm = e.target.closest('[data-mremove]'); if (rm) {
    const a = rm.getAttribute('data-mremove');
    if (!(await confirmAction({ title: 'Remove machine', body: 'Overview stops reaching {name}. Nothing changes on it.', name: a, action: 'remove machine' }))) return;
    if (!live) { toast('Prototype: would remove ' + a); return; }
    const r = await act('machine_remove', null, { alias: a }); toast(r.ok ? 'Removed ' + a + '. Nothing changed on it.' : r.error); if (r.ok) await refreshNow(G, null, rebuild); renderSettings();
  }
});
setEl.addEventListener('input', (e) => { if (e.target.id === 'maddi') { typedHost = e.target.value.trim(); } });
setEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const rf = e.target.closest('[data-mrenameform]'); if (rf) { const a = rf.getAttribute('data-mrenameform'), v = rf.querySelector('input').value.trim(); renaming = null; if (live && v) { const r = await act('machine_rename', null, { alias: a, name: v }); if (!r.ok) toast(r.error); await refreshNow(G, null, rebuild); } renderSettings(); return; }
  const af = e.target.closest('[data-accform]'); if (af) {
    const name = new FormData(af).get('name'), agent = e.submitter && e.submitter.value;
    const r = await act('account_add', null, { agent, name }); if (!r.ok) { toast(r.error); return; }
    await refreshNow(); renderSettings(); toast('Added ' + r.value.name + ' for ' + agentName(agent) + ' · start it from + to log in'); return;
  }
  if (e.target.closest('[data-maddform]')) { const v = document.getElementById('maddi').value.trim(); if (v) { typedHost = v; addMachine(v); } }
  const lf = e.target.closest('[data-llm]'); if (lf) {
    const f = new FormData(lf), note = document.getElementById('llm-note'), withKey = !!f.get('key');
    note.innerHTML = stateIcon('run', { label: false }) + ' ' + (withKey ? 'checking the key…' : 'saving…');
    const r = await act('llm_save', null, { baseUrl: f.get('base_url'), model: f.get('model'), keyText: f.get('key') || null });
    if (!r.ok) { note.innerHTML = said('err', esc(r.error)); return; }
    keyEdit = false; await refreshNow(); renderSettings();
    const n2 = document.getElementById('llm-note'); if (n2) n2.innerHTML = said('done', (withKey ? 'connected · pick a model and test it' : 'saved'));
    if (withKey) setEl.querySelector('[name="model"]')?.select();
  }
});
setEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return; e.stopPropagation();
  if (renaming) { renaming = null; renderSettings(); } else if (addOpen) { addOpen = false; renderSettings(); } else closeSettings();
});

/* ---------------- toast + demo ---------------- */
const toastEl = document.getElementById('toast'); let tt;
function toast(m) { toastEl.textContent = m; toastEl.classList.remove('is-hidden'); clearTimeout(tt); tt = setTimeout(() => toastEl.classList.add('is-hidden'), 3200); }
let ev = 0, demoT = null; const demoBtn = document.getElementById('demo');
function demoStep() {
  if (ev >= EVENTS.length) {
    const before = G.S.map((s) => s.state); G.S = clone(INITIAL); ev = 0;
    G.S.forEach((s, i) => { if (before[i] !== s.state) onStateChange(s, before[i]); });
    renderAll(); toast('Demo reset to the morning state'); return;
  }
  const e = EVENTS[ev++], s = byId(e.id), prev = s.state; Object.assign(s, e.set);
  if (s.state !== 'wait') { delete s.cmd; if (e.set.state) delete s.q; if (s.state !== 'err') delete s.bubble; }
  onStateChange(s, prev); renderAll(); toast(e.msg);
}
function setDemo(on) { demoBtn.setAttribute('aria-pressed', on); clearInterval(demoT); if (on) demoT = setInterval(demoStep, 12000); }
demoBtn.addEventListener('click', () => setDemo(demoBtn.getAttribute('aria-pressed') !== 'true'));

// sessions came or went: rebuild the world from the fresh list
function rebuild() { resetLife(); G.S = clone(INITIAL); G.world = buildWorld(); G.S.forEach(body); renderAll(); }
zval(); renderAll();
if (live) {
  // real data: no demo; the tag says live; states update in place, and the world is rebuilt when sessions come or go
  demoBtn.style.display = 'none'; const tag = document.querySelector('.tright .sg-tag'); if (tag) tag.textContent = buildLabel();
  const settingsIdle = () => !setEl.hidden && !(document.activeElement && setEl.contains(document.activeElement) && document.activeElement.matches('input'));
  watch(G, (s, prev) => { if (s) onStateChange(s, prev); renderAll(); if (settingsIdle()) renderSettings(); }, () => { rebuild(); if (settingsIdle()) renderSettings(); });
} else setDemo(false);
// the Overview (today, tasks, the map) is what shows when no project is open
const overview = (t) => { if (t) showTab(t); requestAnimationFrame(() => { resize(); updateWorkspace(); }); };
initWorkspace({ toast, overviewTab: () => tab, showOverview: overview, addProject: () => openAddProject(), addTask: (s) => { showOverview(); taskFrom(byId(s.id) || { id: s.id, title: (s.summary && s.summary.title) || s.agent, plot: plotOf(s.project), sum: s.summary }); } });
initFinder({ toast, openProject, openSession, start: startSession, showOverview: (t) => { showOverview(); overview(t); }, openSettings, addMachine: openAddMachine, markAllRead, toggleSplit, addTask: () => { showOverview(); overview('tasks'); const i = pTasks.querySelector('.tk-add input'); if (i) i.focus(); } });
onSnapshot(() => updateWorkspace());
document.getElementById('search-btn').addEventListener('click', openPalette);
document.addEventListener('keyup', (e) => { if (e.key === 'Control') endSwitch(); });
window.addEventListener('blur', endSwitch);
// the app's shortcuts. Ctrl+K is also a shell's kill-line, so inside a terminal it is Ctrl+Shift+K
document.addEventListener('keydown', (e) => {
  const inTerm = e.target.closest && e.target.closest('.term'), k = e.key.toLowerCase();
  if (e.ctrlKey && k === 'k' && (e.shiftKey || !inTerm)) { e.preventDefault(); openPalette(); return; }
  if (e.ctrlKey && e.shiftKey && k === 't') { e.preventDefault(); newTerminal(); return; }
  if (e.ctrlKey && e.shiftKey && k === 'n') { e.preventDefault(); openAddProject(); return; }
  if (e.ctrlKey && e.shiftKey && k === 'p') { e.preventDefault(); togglePanel(); return; }
  if (e.ctrlKey && e.shiftKey && k === 'w') { e.preventDefault(); closeActive(); return; }
  if (e.ctrlKey && e.shiftKey && k === 'd') { e.preventDefault(); toggleSplit(); return; }
  if (e.ctrlKey && (e.key === 'PageDown' || e.key === 'PageUp')) { e.preventDefault(); cycle(e.key === 'PageDown' ? 1 : -1); return; }
  if (e.ctrlKey && e.key === 'Tab') { e.preventDefault(); switchRecent(e.shiftKey ? -1 : 1); return; }
  if (e.ctrlKey && e.shiftKey && /^Digit[1-9]$/.test(e.code)) { e.preventDefault(); showIndex(+e.code.slice(5) - 1); }
}, true);
requestAnimationFrame(frame);
{ const j = (location.hash.match(/jump=(\w+)/) || [])[1]; if (j) setTimeout(() => { const b = pBrief.querySelector('[data-jump="' + j + '"]'); if (b) b.click(); const g = document.getElementById('g-' + j); if (g) g.scrollIntoView({ block: 'start' }); }, 300); }   // #jump=<group> (for screenshots)
{ const t = (location.hash.match(/tab=(\w+)/) || [])[1]; if (t && TABS[t]) showTab(t); const p = (location.hash.match(/proj=([\w-]+)/) || [])[1]; if (p) { openProj = p; renderProjects(); } }   // #tab=<tab>&proj=<id> (for screenshots)
{ const k = (location.hash.match(/pick=([\w:-]+)/) || [])[1]; if (k) setTimeout(() => { if (k.startsWith('proj:')) revealProject(k.slice(5)); else if (k.startsWith('host:')) revealMachine(k.slice(5)); else revealSession(k); }, 400); }   // #pick=... simulates a map click (for screenshots)
{ const k = (location.hash.match(/info=(plot|island):([\w-]+)/) || []); if (k[1]) setTimeout(() => openInfo({ kind: k[1], id: k[2] }), 400); }   // #info=plot:<id> (for screenshots)
{ const k = (location.hash.match(/hover=(\w+)/) || [])[1]; if (k) setTimeout(() => { document.querySelectorAll('[data-x="' + k + '"]').forEach((r) => r.classList.add('is-hovered')); const g = document.querySelector('#g-done .sg-group__head'); if (g) g.classList.add('is-hovered'); }, 500); }   // #hover=<id> shows the hover state (for screenshots)
