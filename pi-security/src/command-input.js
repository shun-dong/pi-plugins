import { Input, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import { isPattern, parseCommand, quotedPattern, singleLine } from './notation.js';

// Keep the containing page mounted. A successful submit only hands its owner
// a parsed draft; authorization and persistence belong to the caller.
export function commandInput(keys, theme, { initial, parse, summary, hint, approving }, done) {
  const input = new Input();
  let error = '', alternate, rejectedPaste = false;
  const set = text => { input.setValue(text); input.handleInput('\x1b[F'); };
  const check = submit => {
    const text = input.getValue();
    error = '';
    try {
      if (!text) throw new Error('Enter a command or /regex/');
      const result = parse(text, submit);
      if (submit) done(result);
    } catch (e) { error = singleLine(e.message); }
  };
  function suggest() {
    const old = input.getValue();
    if (alternate) { set(alternate); alternate = undefined; return; }
    try {
      const { program, argv } = parseCommand(old);
      const next = argv && quotedPattern(program, argv);
      if (next) { parse(next, false); alternate = old; set(next); }
    } catch { /* Do not replace a malformed command or generalize shell code. */ }
  }
  set(initial);
  if (approving) suggest();
  if (initial) check(false);
  return {
    set focused(v) { input.focused = v; },
    cancel() { done(); },
    handleInput(data) {
      if (keys.matches(data, 'tui.select.cancel')) return done();
      if (keys.matches(data, 'tui.input.submit') || data === '\n') return rejectedPaste ? undefined : check(true);
      rejectedPaste = false;
      if (matchesKey(data, 'tab')) suggest();
      else {
        // Pi's single-line Input normally strips newlines from a paste. Never
        // silently splice two lines into an executable name or a regex.
        const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
        if (paste && singleLine(paste[1]) !== paste[1]) {
          error = 'Paste one line without control characters'; rejectedPaste = true; return;
        }
        const before = input.getValue();
        input.handleInput(data);
        const safe = singleLine(input.getValue());
        if (safe !== input.getValue()) set(safe);
        if (input.getValue() !== before) alternate = undefined;
      }
      check(false);
    },
    render(width, rows = 4) {
      const text = input.getValue();
      const regex = isPattern(text);
      const status = error || (!text ? 'Exact command or /regex/' : approving ? '✓ Matches current request' : regex ? '✓ Valid regex' : '✓ Exact command');
      const color = error ? (error.includes('does not match') ? 'warning' : 'error') : text ? 'success' : 'muted';
      const clip = s => truncateToWidth(s, width, '…');
      const label = width > 24 ? theme.fg('accent', 'Match  ') : '';
      const lines = [label + input.render(width - (label ? 7 : 0))[0]];
      if (rows >= 2) lines.push(theme.fg(color, clip(status)));
      if (rows >= 3 && summary) lines.unshift(theme.fg('muted', clip(summary)));
      if (hint) for (const line of hint.split('\n')) {
        if (lines.length >= rows) break;
        lines.push(theme.fg('dim', clip(line)));
      }
      return lines;
    },
    hint() { return (approving ? 'Enter keep' : 'Enter submit') + ' · Esc cancel · Tab ' + (alternate ? 'exact' : 'quote regex'); },
  };
}
