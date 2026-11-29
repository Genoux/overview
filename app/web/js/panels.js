// The sidebar and the today/tasks rail are dragged wider or narrower by their right edge, within limits; a double-click
// puts one back to its default. The widths are kept between runs.
const PANELS = {
  side: { panel: '#side', property: '--side-width', min: 180, max: 420 },
  rail: { panel: '.rail', property: '--rail-width', min: 380, max: 720 },
};
const KEY = 'overview.widths', STEP = 16;
const app = document.querySelector('.app');
let widths = {};
try { widths = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { widths = {}; }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(widths)); } catch (e) { /* this run only */ } };
const apply = (name) => (widths[name] ? app.style.setProperty(PANELS[name].property, widths[name] + 'px') : app.style.removeProperty(PANELS[name].property));
const setWidth = (name, px) => { const { min, max } = PANELS[name]; widths[name] = Math.round(Math.min(max, Math.max(min, px))); apply(name); };
const widthOf = (name) => document.querySelector(PANELS[name].panel).getBoundingClientRect().width;
// a width saved under older limits is brought inside the current ones
Object.keys(PANELS).forEach((name) => (widths[name] ? setWidth(name, widths[name]) : apply(name)));

for (const handle of document.querySelectorAll('[data-resize]')) {
  const name = handle.dataset.resize;
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX, startWidth = widthOf(name);
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('is-resizing');
    const move = (ev) => setWidth(name, startWidth + ev.clientX - startX);
    const end = () => { handle.removeEventListener('pointermove', move); document.body.classList.remove('is-resizing'); save(); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end, { once: true });
    handle.addEventListener('pointercancel', end, { once: true });
  });
  handle.addEventListener('dblclick', () => { delete widths[name]; apply(name); save(); });
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setWidth(name, widthOf(name) + (e.key === 'ArrowRight' ? STEP : -STEP)); save();
  });
}
