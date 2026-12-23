import { Text, wrapTextWithAnsi } from '@earendil-works/pi-tui';

export const fileModeLabel = gate => gate.profile === 'workspace-write' ? 'file write' : 'file read';
const key = 'sandbox-permissions', placement = { placement: 'belowEditor' };
const longest = 'file write · net whitelist · approval manual';
function line(gate, theme) {
  if (!gate) return 'security unavailable';
  const color = (token, text) => theme ? theme.fg(token, text) : text;
  const file = fileModeLabel(gate), approval = 'approval ' + gate.approval;
  return [gate.profile === 'read-only' ? color('warning', file) : file, 'net ' + gate.networkMode,
    gate.approval === 'deny' ? color('error', approval) : gate.approval === 'manual' ? color('warning', approval) : approval].join(' · ');
}

// setWidget replaces the component and can reorder it among other widgets.
// Bind once per session; subsequent changes belong to the mounted component.
export function mountStatus(ctx, gate) {
  if (!ctx.hasUI) return () => {};
  let previous = line(gate), repaint;
  if (ctx.mode === 'tui') {
    ctx.ui.setWidget(key, (tui, theme) => {
      const text = new Text(line(gate, theme), 0, 0);
      const update = () => text.setText(line(gate, theme));
      const draw = () => { update(); tui.requestRender(); };
      repaint = draw;
      let measuredWidth, height;
      return {
        render(width) {
          // Keep all three labels readable without a height jump on Alt+S.
          if (width !== measuredWidth) {
            measuredWidth = width;
            height = gate && width < longest.length ? wrapTextWithAnsi(longest, Math.max(1, width)).length : 1;
          }
          const rows = text.render(width);
          return rows.length < height ? rows.concat(Array(height - rows.length).fill('')) : rows;
        },
        invalidate() { update(); text.invalidate(); },
        dispose() { if (repaint === draw) repaint = undefined; },
      };
    }, placement);
  } else {
    repaint = () => ctx.ui.setWidget(key, [previous], placement);
    repaint();
  }
  return () => {
    const next = line(gate);
    if (previous === next) return;
    previous = next; repaint?.();
  };
}
