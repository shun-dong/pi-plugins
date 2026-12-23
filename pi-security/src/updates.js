import { singleLine } from './notation.js';
import { permissionLabel } from './rules.js';

export const updateType = 'pi-security:update';

// A runtime fact, not user input or a request to continue. Pi places it after
// all tool results when streaming, or directly on the branch when idle.
export function runtimeUpdates(pi, ctx, current) {
  return text => {
    if (current()) pi.sendMessage({ customType: updateType, content: 'Permission update: ' + text,
      display: !ctx.isIdle() }, { triggerTurn: false });
  };
}

// Never use a command rule's UI label: it includes editable argv. Quote
// resource names as data, and don't present a truncated name as a real grant.
function quoted(value) {
  const text = singleLine(JSON.stringify(value));
  return text.length <= 180 ? text : '(long name omitted)';
}
function sample(items, describe, separator = ', ', budget = 1200) {
  const parts = [];
  for (const item of items.slice(0, 4)) {
    const part = describe(item);
    if (parts.length && part.length > budget) break;
    parts.push(part); budget -= part.length + separator.length;
  }
  if (items.length > parts.length) parts.push(`(+${items.length - parts.length} more)`);
  return parts.join(separator);
}
function target({ rule, delta }) {
  if (delta) return quoted(permissionLabel(delta));
  if (rule.resource) return quoted(permissionLabel(rule.resource)) + (rule.directory ? ' (directory and descendants)' : '');
  return quoted(rule.match.binding.invocation ?? rule.match.program) + ' with ' + sample(rule.match.resources, quoted, ', ', 340);
}

// Each pair is [previous entry, committed entry]. One transaction produces
// one message, including multi-resource approvals and batches of scope moves.
export function grantChanges(changes) {
  const ordinary = ([before, after]) => Boolean((after ?? before).rule?.resource);
  const limits = changes.some(ordinary) ? ' File mode, network mode and deny rules still apply.' : '';
  const scope = changes[0][1]?.source;
  if (scope && changes.every(([before, after]) => !before && after.rule?.resource && after.source === scope)) {
    return `Added sandbox access [${scope}] for subsequent ordinary tools: ` + sample(changes, ([, next]) => target(next)) + '.' + limits;
  }
  return sample(changes, ([before, after]) => {
    const entry = after ?? before;
    const moved = before && after && before.source !== after.source;
    const scope = moved ? `${before.source} → ${after.source}` : entry.source;
    const verb = !before ? 'Added' : !after ? 'Removed' : moved ? 'Moved' : 'Updated';
    const kind = entry.delta ? 'configured allowance for explicit requests only' : entry.rule.resource ? 'sandbox grant for subsequent ordinary tools' :
      'command grant for matching explicit requests only';
    const prev = before && target(before), next = after && target(after);
    return `${verb} ${kind} [${scope}]: ` + (prev && next && prev !== next ? `${prev} → ${next}` : next ?? prev);
  }, '; ') + '.' + limits;
}
