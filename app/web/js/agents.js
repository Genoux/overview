// What Overview can start in a project: the owner's shell, or a coding agent. Each has one monochrome glyph
// (colour stays for status), drawn on the same 12-unit grid as Signal's icons.
const svg = (body, cls = '') => '<svg class="sg-icon agent-icon ' + cls + '" viewBox="0 0 12 12" aria-hidden="true">' + body + '</svg>';

export const AGENTS = {
  terminal: { name: 'terminal', what: 'your shell, in the folder', glyph: '<path d="M2 3.5 4.5 6 2 8.5M6 9h4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' },
  claude: { name: 'Claude Code', what: 'Anthropic’s coding agent', glyph: '<g stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M6 1.5v9M1.5 6h9M2.8 2.8l6.4 6.4M9.2 2.8 2.8 9.2"/></g>' },
  codex: { name: 'Codex', what: 'OpenAI’s coding agent', glyph: '<path d="M6 1.3 10.1 3.7v4.6L6 10.7 1.9 8.3V3.7Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/><path d="M4.4 5 5.6 6 4.4 7M6.6 7.3h1.4" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>' },
  gemini: { name: 'Gemini CLI', what: 'Google’s coding agent', glyph: '<path d="M6 1c.5 2.6 2.4 4.5 5 5-2.6.5-4.5 2.4-5 5-.5-2.6-2.4-4.5-5-5 2.6-.5 4.5-2.4 5-5Z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/>' },
  opencode: { name: 'opencode', what: 'open-source coding agent', glyph: '<path d="M4 2H2.5v8H4M8 2h1.5v8H8" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' },
};

export function agentIcon(agent, cls) { return svg((AGENTS[agent] || AGENTS.terminal).glyph, cls); }
export function agentName(agent) { return (AGENTS[agent] || { name: agent }).name; }

// Signal's five status glyphs (signal/docs/reference/README.md, Iconography); the run dots light in their nth-child order
const GLYPH = {
  run: '<g fill="currentColor"><circle cx="4" cy="2.5" r="1"/><circle cx="8" cy="2.5" r="1"/><circle cx="4" cy="6" r="1"/><circle cx="8" cy="6" r="1"/><circle cx="4" cy="9.5" r="1"/><circle cx="8" cy="9.5" r="1"/></g>',
  wait: '<path d="M6 1 11 6 6 11 1 6Z" fill="currentColor"/>',
  done: '<path d="M2.2 6.4 4.8 9 9.8 3" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  err: '<path d="M3 3l6 6M9 3 3 9" stroke="currentColor" stroke-width="1.5"/>',
  idle: '<circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" stroke-width="1.2"/>',
};
const WORD = { run: 'running', wait: 'needs you', done: 'done', err: 'failed', idle: 'ended' };
const PULSE_SECONDS = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sg-duration-pulse')) / 1000 || 1.2;

/** A state as Signal's status glyph: running dots, ◆ needs you, ✓ done, ✗ failed, ○ ended. With `label`, the glyph
 *  carries its word for screen readers; without, the word must be beside it. `still` keeps the running dots still. */
export function stateIcon(state, { label = true, still = false } = {}) {
  const tone = state === 'new' ? 'run' : GLYPH[state] ? state : 'idle';
  // the phase follows the page clock, so a row drawn again carries on turning instead of starting over
  const turning = tone === 'run' && !still;
  const phase = turning ? ' style="--sg-run-phase:' + -(performance.now() / 1000 % PULSE_SECONDS).toFixed(3) + 's"' : '';
  const name = label ? ' role="img" aria-label="' + WORD[tone] + '"' : ' aria-hidden="true"';
  // Signal's tone class animates the run dots, so still ones take the run colour without it
  const tint = tone === 'run' && still ? '" style="color:var(--sg-status-run-fg)' : ' sg-tone-' + tone;
  return '<svg class="sg-icon' + tint + '" viewBox="0 0 12 12"' + name + phase + '>' + GLYPH[tone] + '</svg>';
}
