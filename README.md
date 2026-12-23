# Pi Plugins

Four independent extensions for the [Pi coding agent](https://pi.dev/). Follow a plugin link for setup instructions, examples, and compatibility notes.

| Plugin | What it does | Where to start |
| --- | --- | --- |
| [pi-connection](pi-connection/README.md) | Shares HTTPS connections, retries interrupted chat and compaction requests, and reconnects MCP servers in the background. | `/connection` for status, `/continue` to resume an interrupted turn |
| [pi-graph](pi-graph/README.md) | Adds a chronological view to the session tree, moves labels with a conversation, and hides or restores branches without deleting history. | Open `/tree` and press **Tab** to switch views. |
| [pi-security](pi-security/README.md) | Runs Pi tools in a Linux Bubblewrap sandbox and lets commands request scoped file or network access. | `/sandbox` and `/permissions` |
| [pi-tern](pi-tern/README.md) | Renders math, diagrams, and images in completed replies in Tern on WSL without changing the saved conversation. | `/rich demo` in regular TUI mode |

## Use a local checkout

Install individual plugins rather than the repository root. To try `pi-graph` (package name `@kaelvio/pi-graph`) for one session, run this from the repository root:

```sh
pi -e ./pi-graph
```

To keep it enabled, run `pi install ./pi-graph`. Substitute `./pi-connection` or `./pi-security` to install either of those packages. Pi loads local packages in place, so keep the checkout at the registered path. Run `/reload` in open sessions after installation.

`pi-tern` is a standalone extension. Launch Pi directly in Tern with native program surfaces enabled:

```sh
pi --tui-mode regular -e ./pi-tern/index.ts
```
