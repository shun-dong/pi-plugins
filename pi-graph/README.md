# @kaelvio/pi-graph

Explore Pi session history by branch or by time, move labels with the conversation, and hide or restore branches directly in `/tree`.

## Install

From this directory, run `pi -e .` to try the extension once, or `pi install .` to keep it. After installation, restart Pi or run `/reload`. Pi loads the local directory directly. No build or runtime dependency installation is required.

## Views

By default, `/tree` opens in Pi's branch order, with the active branch first. Both views use the same graph and Pi's native search, filters, folding, copy, label editing and navigation.

| Key | In either view |
| --- | --- |
| **Tab** | Switch between tree order and time order without moving the selection. |
| **Alt+T** | Show or hide entry timestamps in both views. **Shift+T** still toggles Pi's label timestamps separately. |
| **Alt+C** | Preview hiding or restoring the selected row and its descendants. |
| **Ctrl+A** | Toggle Pi's **All** filter to see hidden rows. |

```text
  ○─╮   10:12:00 assistant: Starting point
  ○─┼─╮ 10:13:00 assistant: Plan A
  ● │ │ 10:14:00 [main] assistant: Continue A
    ● │ 10:15:00 [topic] assistant: Plan B
›   ╰─◇ 10:16:00 [branch summary]: …
```

Time order runs from oldest to newest, with ties in session file order. Circles mark ordinary nodes and diamonds mark branch summaries. **Hollow** nodes (`○`, `◇`) are on the active path; **solid** nodes (`●`, `◆`) are not. Moving the `›` cursor does not change that path. `┼` is a crossing without a connection. Lines skip hidden entries to reach the nearest visible ancestor.

Choosing **Summarize** creates a summary on the destination branch. The graph draws a second line to the source when it is available. This line shows where the summary came from, not a second parent in Pi's tree.

### Default view

To open `/tree` in time order, add `piGraph` to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json` and run `/reload`:

```json
{
  "piGraph": { "defaultView": "time" }
}
```

Use `"tree"` for branch order (the default). **Tab** changes only the open selector. Pi's `treeFilterMode` controls filtering independently.

## Moving labels

Press **Shift+L** to label the current reply, then send a message. Once the run settles, including tools, retries and queued follow-ups, the label moves to the new tip. Browsing, navigating and generating summaries do not move labels. Starting from another node leaves the original label in place.

@kaelvio/pi-graph uses Pi's own labels. It won't overwrite a label changed during a run or a label already on the new tip.

## Hide and unhide

- **Hide:** Highlight a node and press **Alt+C**. The selected row **and** its existing descendants turn red, including all child branches at a fork. Selecting a leaf hides just that row.
- **Unhide:** Press **Ctrl+A** for **All**. Hidden rows appear dimmed with a `[hidden]` prefix. Highlight one and press **Alt+C**. The selected row **and** its hidden descendants turn green. Earlier nodes and sibling branches stay hidden.
- **Review:** Use the arrow keys, page through the graph, search, fold branches, change filters or switch views with **Tab**. The preview stays pinned to the original node. The shortcut bar updates the counts of visible rows and filtered records.
- **Enter** applies the preview in place. **Esc** cancels it. Neither action navigates away from the current conversation.

Both actions follow only `parentId`, never timestamps or a summary's `fromId`. Search, folds and filters affect the preview counts, not the scope. All filters except **All** omit hidden rows, even labeled ones. Pi's own filtering rules still apply in **All**.

**This only changes `/tree`.** Pi saves each change as a custom entry containing the affected IDs. No history is deleted or rewritten, no backup is created, and labels are preserved. Hidden messages can still be in model context and exports. New messages stay visible, even when you continue from a hidden tip. To change which conversation you continue, navigate normally outside the preview.

## Development

Tested with Pi 1.10.0 in regular and fullscreen modes. Pi has no public tree sorting or visibility hook, so `src/tree.ts` adapts the focused selector instance without modifying global prototypes. `src/hide.ts` reconstructs visibility from the whole session, independent of the active branch. Check compatibility after Pi upgrades.

```sh
npm ci --ignore-scripts
npm run check
npm test
```

For the optional terminal tests, install `pyte` and run `python3 test/terminal.py` on POSIX with Python 3.11+ and `pi` on `PATH`. The tests drive both Pi terminal modes through a PTY and check the rendered UI, session history and persistent visibility changes. Only the model responses are simulated. All sessions use temporary directories.
