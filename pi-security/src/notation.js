// Editor text is never executable shell syntax. JSON strings escape exact
// values that would be ambiguous or trimmed by Pi's Editor.
const controls = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const escape = c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
const allControls = new RegExp(controls, 'gu');
const safe = s => s.replace(allControls, escape);
export const isPattern = s => s.length >= 2 && s.startsWith('/') && s.endsWith('/');
export const singleLine = safe;
export const printable = s => s.split('\n').map(safe).join('\n');
export function literalText(s) {
  return !s || s.trim() !== s || controls.test(s) || s.startsWith('"') || isPattern(s) ? safe(JSON.stringify(s)) : s;
}
export function literalValue(line) {
  if (!line || controls.test(line)) throw new Error('Use a JSON-quoted string for an empty argument or control character');
  const value = line.startsWith('"') ? JSON.parse(line) : line;
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) throw new Error('Expected a UTF-8 string without NUL');
  return value;
}

// A reversible display, not a shell. Quotes only occur at word boundaries, so
// "[^"]*" covers one quoted word even if the value itself contains a quote.
const quotedWord = s => '"' + safe(JSON.stringify(s).slice(1, -1)).replaceAll('\\"', '\\u0022') + '"';
export const commandWord = s => !s || /[\s"\\]/u.test(s) || controls.test(s) || s.endsWith('/') ? quotedWord(s) : s;
export const commandLine = (program, argv) => [program, ...argv].map(commandWord).join(' ');
export const commandHint = 'One command: cat -n /data/note.txt\nWhole-line regex: /git commit -m "[^"]*"/';
export const MAX_COMMAND = 16384;
const MAX_PATTERN = 1024;
export const validPattern = s => typeof s === 'string' && s.length > 0 && s.length <= MAX_PATTERN && !controls.test(s) && s.isWellFormed();
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Without a concrete request we need an unambiguous name to resolve and pin.
// A period in a program name is still subject to the independent literal pin.
function patternProgram(source, fallback) {
  const name = source.replace(/^\^/, '').split(/ |\\s|\((?:\?:)?(?= )/u, 1)[0].replace(/\$$/, '');
  if (!/^(?:[^\s"\\^$*+?()[\]{}|]|\\[./^$*+?()[\]{}|])+$/u.test(name)) {
    if (fallback) return fallback; // Editing an already pinned rule, not authoring a new one.
    throw new Error('Start the regex with a literal program name or path');
  }
  return name.replace(/\\(.)/gu, '$1');
}

export function parseCommand(text, { pinned, fallback } = {}) {
  if (!text || controls.test(text) || !text.isWellFormed()) throw new Error('Enter one command or /regex/');
  if (isPattern(text)) {
    const commandRegex = text.slice(1, -1);
    if (!validPattern(commandRegex)) throw new Error(`Use 1–${MAX_PATTERN} printable characters in a regex`);
    try { new RegExp(commandRegex, 'u'); }
    catch (e) { throw new Error('Invalid regex: ' + e.message.split(': ').at(-1)); }
    return { program: pinned ?? patternProgram(commandRegex, fallback), commandRegex };
  }
  const words = [], token = /"(?:[^"\\]|\\.)*"|[^\s"\\]+/uy;
  let pos = 0;
  while (pos < text.length) {
    if (text[pos] === ' ') { pos++; continue; }
    token.lastIndex = pos;
    const word = token.exec(text)?.[0];
    if (!word || (token.lastIndex < text.length && text[token.lastIndex] !== ' ')) throw new Error('Use double quotes around a complete argument');
    words.push(literalValue(word));
    if (words.length > 257) throw new Error('Use at most 256 arguments');
    pos = token.lastIndex;
  }
  const [program, ...argv] = words;
  if (!program) throw new Error('Enter a program name or path');
  return { program, argv };
}

// Offered only on explicit edit, never substituted for an exact approval.
export function quotedPattern(program, argv) {
  const words = argv.map(commandWord);
  if (!words.some(w => w.startsWith('"'))) return;
  const source = [escapeRegex(commandWord(program)), ...words.map(w => w.startsWith('"') ? '"[^"]*"' : escapeRegex(w))].join(' ');
  if (validPattern(source)) return '/' + source + '/';
}
