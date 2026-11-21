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

/** A session's state as Signal's status glyph: a spinner while it works, ◆ when it needs you, ✓ done, ✗ failed, ○ ended. */
export function stateIcon(st) {
  const g = {
    run: '<g class="spin6" fill="currentColor"><circle cx="4" cy="2.5" r="1"/><circle cx="8" cy="2.5" r="1"/><circle cx="8" cy="6" r="1"/><circle cx="8" cy="9.5" r="1"/><circle cx="4" cy="9.5" r="1"/><circle cx="4" cy="6" r="1"/></g>',
    wait: '<path d="M6 1 11 6 6 11 1 6Z" fill="currentColor"/>',
    done: '<path d="M2.2 6.4 4.8 9 9.8 3" fill="none" stroke="currentColor" stroke-width="1.5"/>',
    err: '<path d="M3 3l6 6M9 3 3 9" stroke="currentColor" stroke-width="1.5"/>',
    ended: '<circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" stroke-width="1.2"/>',
  };
  const k = st === 'new' ? 'run' : st === 'idle' ? 'ended' : g[st] ? st : 'ended';
  const label = { run: 'working', wait: 'needs you', done: 'done', err: 'failed', ended: 'ended' }[k];
  return '<svg class="sg-icon state-icon state-icon--' + k + '" viewBox="0 0 12 12" role="img" aria-label="' + label + '"><title>' + label + '</title>' + g[k] + '</svg>';
}
