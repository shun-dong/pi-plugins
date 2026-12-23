# @kaelvio/pi-security

A Linux sandbox and permission manager for Pi, inspired by [Linden](https://github.com/shun-dong/linden).

Pi runs the agent's `bash`, `read`, `write`, `edit`, `ls`, `grep`, and `find` tools inside Bubblewrap (`bwrap`). Ordinary workspace operations run without a prompt. A tool can request access to specific paths and network endpoints, or ask to run one call with your OS user's permissions. Commands you enter with `!` or `!!` use Pi's built-in shell behavior. Third-party tools and MCP servers run outside this extension's sandbox.

## Why a sandbox first, and a broker second?

“Everything is a file” and “Bash is all you need” are useful starting points, not complete permission models. Mounts and a network namespace describe what a process can do **on its own**. Giving an entire shell write access to a directory to run one command often gives too much. Instead the shell can ask a **broker** to run a program, with an ordered argument list and a specific set of extra permissions. The permission policy decides whether that request should run. There is no catalog of privileged verbs to reproduce the Unix toolchain.

```bash
permit @file:/data/tickets.txt -- grep -F -- '--ticket-42' /data/tickets.txt
permit file:/srv/reports -- mkdir -- /srv/reports/run-42
```

Only the first `--` belongs to `permit`. Pipes, expansions and redirections in the outer shell do not acquire the requested permissions. Only the broker's child gets them. A command may itself do more than its name suggests: the sandbox still sets its actual limits.

**Remember command** approves a matching *explicit request*; it does not make the resource available to ordinary tools. **Expand sandbox** deliberately changes that baseline. Alongside **Deny** and **Allow once**, these are the four terminal choices. On either persistent row, **Space** cycles **Session → Project → Global**, starting at Session independently. **Tab** on Remember command edits its command match in place (initially exact); **Enter** on the approval screen commits it. Editing or cancelling never approves the request.

## Installation

Use Linux with unprivileged user namespaces and Node.js 22.19.0 or newer. The extension has been tested with Pi 1.6.1, 1.8.0 and 1.9.0, Node.js 22.21.1, and Bubblewrap 0.9.0.

The sandbox needs Bash, `/usr/bin/bwrap`, `/usr/bin/python3`, `libseccomp.so.2`, `/usr/bin/flock`, and `/usr/bin/socat`. The `grep` and `find` tools also use `rg` and `fd` from the system or the Pi agent's `bin` directory.

Install the npm package with Pi.

```bash
pi install npm:@kaelvio/pi-security
```

To try a local checkout, run these commands from the `pi-security` directory.

```bash
npm install
pi --no-extensions -e "$PWD/src/extension.js"
```

To keep using the checkout across sessions, run `pi install "$PWD"` from the same directory.

With `readBase: "minimal"`, the runtime resolved by the extension is readable, not every Pi installation. If the checkout's development dependencies resolve a different runtime from the CLI you want to launch inside the sandbox, use the same installation or add a read-only path for the second runtime. It does not need write access to the main agent directory just to load the CLI.

Install the extension and its toolchain in a trusted location. The sandbox gives the installation directory read-only protection by default. Sandboxed processes receive a dedicated `PATH` and a minimal environment. Automatic review uses your existing Pi login.

## Configuration

Configure the extension under `pi-sandbox-permissions` in your user-level Pi agent `settings.json`. The defaults are a writable workspace, an outbound network whitelist, and automatic permission review. This example limits ordinary outbound access to the npm registry and disables requests to run outside the sandbox.

```json
{
  "pi-sandbox-permissions": {
    "sandbox": {
      "defaultMode": "workspace-write",
      "allowUnsandboxedCommands": false,
      "filesystem": { "readBase": "root", "writableTemp": true, "additionalReadPaths": [], "additionalWritePaths": [] },
      "network": {
        "mode": "whitelist",
        "allow": [{ "host": "registry.npmjs.org", "port": 443 }],
        "deny": []
      }
    },
    "permission": {
      "defaultMode": "auto",
      "reviewer": "codex",
      "allow": [],
      "deny": []
    }
  }
}
```

### Sandbox

The default read base is the host filesystem, subject to your OS user's access and explicit deny rules. The directory where you start Pi is the workspace. In `workspace-write`, the workspace, `/tmp`, and the OS temporary directory are writable. Starting in your home directory lets tools create, rename, and save ordinary files there. Starting in another project still lets tools read home files, including Pi session files.

Set `sandbox.filesystem.readBase` to `minimal` to expose the workspace, system tools, and Pi runtime plus your configured paths. Set `writableTemp` to `false` to remove the default writable host temporary roots. A temporary directory you explicitly select as your workspace still takes the workspace mode. `additionalReadPaths` and `additionalWritePaths` accept existing canonical absolute paths. The `read-only` file mode caps workspace, configured, and saved write access at read access. An approved single-call write request can write its target in either mode.

Workspace metadata (`.git`, `.agents`, `.codex`, and `.aws`), linked Git metadata, Pi settings, the grant store, and the extension and Pi installations have read-only defaults inside a writable root. A write grant naming the protected path or a file inside it can override that default. User deny rules take precedence.

All three `sandbox.network.mode` values keep the isolated network namespace. HTTP and HTTPS CONNECT go through a host proxy; direct outbound connections, direct DNS from inside the sandbox, and raw UDP remain blocked.

| Mode | What the proxy permits |
| --- | --- |
| `off` | No outbound destinations, including saved or requested endpoints. |
| `whitelist` (default) | Only exact host/port pairs in `sandbox.network.allow`, saved sandbox grants, or this call's approved request. |
| `blacklist` | Public IPv4 destinations except explicitly denied endpoints. The blacklist (`sandbox.network.deny`) starts empty. |

In either online mode, a `sandbox.network.deny` or `permission.deny` endpoint wins over any grant. The proxy checks the requested host and port before DNS, then checks the resolved IPv4 address and port before dialing that address. Private and reserved addresses, including loopback, require an explicitly allowed **literal IP and port**; a hostname resolving to one is not sufficient.

The default whitelist permits **port 443** on the following hosts.

| Purpose | Hosts |
| --- | --- |
| Development dependencies | `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `crates.io`, `index.crates.io`, `static.crates.io` |
| Academic papers and metadata | `arxiv.org`, `export.arxiv.org`, `api.crossref.org`, `api.openalex.org` |

Setting `sandbox.network.allow` replaces the entire default whitelist. In `whitelist` mode, `"allow": []` starts with no configured destinations. To use blacklist mode with no configured blocks, set `"network": { "mode": "blacklist" }`. To block an endpoint, add an entry such as `{"host":"example.org","port":443}` to `sandbox.network.deny`.

### Permissions and review

`permission.defaultMode` accepts `auto`, `manual`, or `deny` (no requests for extra access). Use `permission.allow` and `permission.deny` to manage requests for additional access. Allow rules match the full requested permission. A filesystem deny applies to its path and descendants on every sandboxed call. An approved parent directory retains its other permissions. An `fs.write` deny makes the child read-only, and an `fs.read` deny blocks reading and writing the child.

| Requested permission | Example |
| --- | --- |
| Read a file or directory | `{"kind":"fs.read","path":"/srv/docs"}` |
| Read and write a file or directory | `{"kind":"fs.write","path":"/srv/output"}` |
| Connect to one host and port through the proxy | `{"kind":"net.connect","host":"api.example.org","port":443}` |
| Run one call with the OS user's permissions | `{"kind":"unsandboxed"}` |

### Requesting an operation

The `bash` tool accepts only its native `command` and `timeout`. From the managed shell:

```text
permit [--reason TEXT] RESOURCE... -- PROGRAM [ARG...]
permit [--reason TEXT] RESOURCE... -p RULE
```

Use `@file:/canonical/path` for read, `file:/canonical/path` for read/write, and `net:host[:port]` for an exact proxy endpoint (default 443). Quote an entire argument containing spaces as in normal Bash. Paths must already exist; to create a new file, request its existing parent. Combine file and endpoint resources in any order. `host` **alone**, when enabled, requests full OS-user execution outside both filesystem and network isolation. An applicable deny or `allowUnsandboxedCommands: false` blocks it.

```bash
permit --reason 'Compare the local reference with its published copy' \
  @file:/srv/docs/reference.txt net:docs.example.org -- \
  bash -c 'diff -u /srv/docs/reference.txt <(curl -fsS https://docs.example.org/reference.txt)'
```

The request shows the resolved executable, separate arguments, working directory, outer command, reason and any stdin. The child starts in the caller's working directory **within the originating workspace**, with the sandbox environment, not the caller's aliases, shell functions or exported variables. Name a program on the managed PATH or supply its path. Builtins or compound scripts require an explicit interpreter. `permit` returns stdout, stderr and the exit status. It accepts up to 64 KiB of UTF-8 text on stdin (no NUL); it is not an interactive terminal. It works with network access off and does not provide a host-wide listener. A child launched by `permit` does not get another broker channel.

Slow output consumers apply backpressure rather than truncating the child's output. If `permit` encounters a broken stdout or stderr pipe (for example, `... | head`), it cancels that child and returns `141`. The next `permit` in the same shell can still run.

The six native file tools submit directly to the same controller with structured `additional_permissions` and a `justification`, or separately `sandbox_permissions: "require_escalated"` for host execution. For example, a `read` call can include:

```json
{
  "path": "/srv/docs/local-reference.json",
  "additional_permissions": [{ "kind": "fs.read", "path": "/srv/docs/local-reference.json" }],
  "justification": "Read the reference for this comparison."
}
```

One decision covers the **whole set**. A deny, failed review or cancellation does not execute any part of the requested child. `permission.allow` can preapprove explicitly requested resources, not ordinary calls. For shared ambient egress use `sandbox.network.allow` or an expanded `net:` grant. A scoped endpoint never enables direct networking.

Manual review starts on **Deny**. Use **PgUp/PgDn** or **Home/End** to inspect the full request, **↑/↓** to select a row and **Esc** to deny. **Allow once** saves nothing. On **Remember command** or **Expand sandbox**, **Space** changes that row's scope. On **Remember command**, press **Tab** to edit the rule above the choices. Pi shows syntax errors and whether the rule matches this request. If the command has quoted arguments, the editor suggests a pattern for them; press **Tab** again to restore the exact text. **Enter** keeps a valid draft, **Esc** discards the edit. Only **Enter on the approval row** grants access. RPC clients use native dialogs.

#### One line, one command

Plain text is exact. Put `/` around the entire line for a full-match regular expression. Compare:

```text
git commit -m "fix docs"
/git commit -m "[^"]*"/
/git commit(?: -m (?:"[^"]*"|\S+))+/
```

The first line matches exactly. The second accepts one quoted message, not `-m fix docs` (two arguments after `-m`). The third allows one or more `-m` pairs, including single-word messages. `.*` can match additional options: use it only if you intend that.

Pi displays actual arguments, not the original shell spelling. `"fix"` and `fix` both display as `fix`. Empty or space-containing arguments display as `""` or `"fix docs"`. Use JSON double quotes for special characters; an embedded quote displays as `\u0022`, a newline as `\n` and a backslash as `\\`. There is no shell expansion. Words ending in `/` are also quoted to avoid confusion with a regex. The program is pinned separately. A pattern cannot change the executable, requested resources, stdin or policy. Common shells with inline `-c` code require exact arguments. Patterns use Unicode JavaScript regex syntax. Limits are 1,024 code units for the pattern and 16,384 for the displayed command; invalid, oversized or timed-out matches do not authorize a request.

#### Ask to save a grant without running anything

```bash
permit --reason 'Look up several ticket IDs' @file:/data/tickets.txt -p '/grep -F -- T-[0-9]+ /data/tickets\.txt/'
permit @file:/data/tickets.txt -- grep -F -- T-42 /data/tickets.txt
```

The first line requests a reusable grant. Pass the exact command or `/regex/` as **one shell argument**. Start a pattern with a literal program name or path. Do not pipe input to `-p` or combine it with `-- PROGRAM`. The reviewer assesses the entire grant, even if an individual run would already be allowed. Automatic review requires a narrow scope for a reusable rule. Automatic approval saves only to **Session**; a person can select **Remember command** and press **Space** for Project or Global instead. The second line is a separate execution, from the same working subdirectory with empty stdin. Neither the original shell nor ordinary tools gain access. A normal automatic execution approval still saves nothing.

In `auto` mode, `permission.reviewer` selects the model that receives the requested action and conversation evidence. All three options use the Guardian policy from `@mzwing/pi-permission-auto-review@1.0.2`:

| Reviewer | Which model reviews the request |
| --- | --- |
| `codex` (default) | `openai-codex/codex-auto-review`. |
| `jev` | `typesafe/jev-latest`, using TypeSafe credentials configured in Pi. Jev answers four questions about one shared copy of the policy, action and evidence; the extension combines the answers into a verdict. |
| `self` | The chat model currently selected in this Pi session. No separate reviewer model or credentials are needed. |

**Self is a separate model call, not automatic consent.** It sends a tool-free review request through the selected model’s normal Pi provider and uses that model’s quota. Switching models changes the reviewer for the next request. A virtual model follows its configured routing. If there is no current chat model, or no valid verdict, the action does not run; Pi does not silently switch reviewers.

For Jev, `max_tokens_exceeded` refers to the [whole review input or the state plus one question](https://docs.typesafe.ai/models#context-length), not just the shell command or approval reason. The extension budgets history around the policy and exact action. On that specific provider error it can retry once with fewer assistant/tool records, without removing any selected user instructions or verified answers. If the input still does not fit, the tool error reports the sizes of the policy, action, evidence and questions in **bytes**, not token counts.

Long conversations retain the first and most recent user evidence and prioritize other user instructions over tool output. Completed, matched answers from `ask_user_question` and `plan_mode_question` carry user provenance. The extension distinguishes those answers from text printed by tools. It excludes private user Bash output from the review.

A denial blocks the call. The reference preset pauses automatic decisions for the rest of a Pi turn after three consecutive denials or ten denials in the last fifty reviews. The bundled policy and its source revision are documented in the [architecture notes](ARCHITECTURE.md).

If automatic review fails (for example, the request is too long, the service is unavailable, the reply is invalid, or the review times out), the tool returns an error with the reason. The requested action does not run. Pi does not open a manual prompt or change approval mode. To review a new attempt yourself, switch to `/permissions manual` before retrying.

## Session controls

The line below the editor shows, for example, `file read · net off · approval manual`. In the terminal, `file read` and `approval manual` use the warning color (yellow), and `approval deny` the error color (red); the rest uses the normal foreground. The menu updates in place; the line below the editor shows the effective settings. RPC receives plain text. Deny disables **requests** for extra access, not ordinary sandbox access. A saved write extension remains read-only in file-read mode. Switching approval changes runtime enforcement, not the model's tool descriptions, parameters, or system prompt. This avoids a tool-definition change as a cause of prompt-cache misses; cache hits themselves depend on the provider.

The **Permissions** menu previews Approval and Reviewer changes. Close it to apply the final pair together. Cycling back to the starting values makes no change. Direct slash commands and shortcuts still apply immediately.

When you change a mode or save, edit, move or remove a grant, Pi records a short **Permission update**. During a tool call it appears **after the tool results**: the next normal model call knows, for example, that a directory is now available to ordinary tools in this project. If the turn is already finished, the update does **not** start another reply. When idle, the controls update in place and the next prompt includes the notice. **Allow once**, denials and already-covered requests do not announce a permission change.

`/sandbox` manages **File**, **Network** and **Extension**. `/permissions` manages **Approval**, **Reviewer** (in auto mode), **Grants**, and **Audit**. Counts next to Extension and Grants include all scopes, not the Add row. Select with ↑/↓, press Enter to change or open, and Esc to return. **Alt+S** toggles file read/manual and file write/auto; it never reenables requests from deny.

| Command | Action |
| --- | --- |
| `/sandbox read-only`, `/sandbox workspace-write` | Switch the base filesystem mode. |
| `/sandbox off`, `/sandbox whitelist`, `/sandbox blacklist` | Switch the live proxy policy. Turning it off or narrowing blacklist to whitelist disconnects active connections. Ordinary running tools can reconnect under the new policy. Changing mode cancels calls that explicitly requested an endpoint. |
| `/sandbox extension` (also `/sandbox grants`) | Add, edit or remove ambient file, directory and endpoint access. |
| `/permissions auto`, `/permissions manual`, `/permissions deny` | Choose automatic review, manual approval, or reject all elevation requests. Entering deny cancels active elevated calls. `/sandbox elevation-off` and `elevation-on` remain aliases for disabling and restoring requests. |
| `/permissions reviewer codex`, `/permissions reviewer jev`, `/permissions reviewer self` | Switch the reviewer and save it as the default for new sessions in every workspace. |
| `/permissions grants` (also `/permissions rules`) | Add an explicit command grant or manage existing approvals. Nothing on this page gives ordinary tools new access. |
| `/permissions audit` | Show the last 100 decisions, including the decision source. |

In **Grants**, select **Add command grant**. **Enter** starts with **Command access** in a separate editor; **Tab** starts with **Command to match** on the list page. For `permit @file:/data/note.txt -- cat -n /data/note.txt` enter:

- **Command access:** `@file:/data/note.txt`. Put each requested resource on its own line. Use `host` alone only for full OS-user access outside the sandbox.
- **Command to match:** `cat -n /data/note.txt` or a whole-line pattern such as `/cat (-n )?/data/note\.txt/`.

Pi asks for both parts before saving a new grant. It does **not** run the command or change access for ordinary tools. The grant will match a future `permit` from the workspace root, with empty stdin and the current execution policy. Native Pi tool grants are created by remembering an actual call; their tool name, other fields and payload remain bound. Configured allowances are labeled separately and remain settings-wide.

In **Extension**, choose **Add resource grant**, or press **Enter** on an existing entry to edit its resource. On either page, **Space** on Add or a scoped entry cycles Session → Project → Global. To move existing grants, select their final scopes and press **Esc** to leave the list. Leaving applies the pending moves together, without opening an editor or asking for confirmation. Cycling back to the original scope undoes a pending move. **Esc inside an editor** cancels only the text edit and returns to the list; submitting an edit still saves that entry in its displayed scope. Changing the scope on **Add** alone never creates a grant. **Backspace/Delete** removes the selected saved entry. RPC clients use selection dialogs for these same operations.

The reviewer selection is saved in the user's Pi `settings.json`. Other running sessions keep their current reviewer. File, network, elevation and auto/manual mode switches apply to the current session. Editing a configured permission also updates `settings.json`. The extension stores session, project and global grants under `sandbox-permissions` in the Pi agent directory. Session scope follows the conversation when resumed, not when forked, and is memory-only with `--no-session`. Project scope follows the canonical workspace. Global scope applies across projects using this agent directory. Consider carefully what a relative argument means in **every** workspace before selecting Global.

### Remember a command or expand the sandbox?

**Remember command** allows a matching future explicit request. Matching includes the executable identity and invocation name for `permit`, ordered arguments, exact additional permissions, file/directory type, input, effective policy and working subdirectory. File tool payloads such as edits and write contents participate as digests. A command regex is an intentional authorization, not an analysis of what the program does. A command can read inputs, scripts and configuration that change between runs. Inline `-c` invocations of common shells must stay literal. An exact grant saves the displayed command line. A regex grant saves only its pattern, not the sample arguments. Avoid saving secrets in either form. For other programs the broker does not infer whether an argument is code: do not generalize it unless you intend to authorize all of its effects. Manage command rules in `/permissions grants`.

**Expand sandbox** makes **all** listed resources directly available to subsequent ordinary tools in the selected scope. Eligible resources are existing regular files or directories at canonical paths and exact network endpoints. A directory grant includes its descendants, not just the operation shown in the prompt. Explicit denies still apply inside the directory. Host access cannot expand the sandbox. Expanded writes are read-only in file-read mode; a separately approved explicit write can still run once. Endpoint grants honor net off and denies. Edit or revoke these grants in `/sandbox extension`.

| Resource | Meaning |
| --- | --- |
| `@file:/data/paper.pdf` | Read the file. |
| `file:/data/results.csv` | Read/write (subject to file mode for ambient grants). |
| `file:/var/tmp` | Read/write the directory and its contents in file-write mode; use `@file:/var/tmp` to grant read access instead. |
| `net:api.example.org` or `net:api.example.org:8443` | Reach the exact endpoint through the proxy. |

The audit includes automatic decisions and one-time approvals; these are not saved grants. Revoking a rule cancels affected managed calls in the current Pi session. Other sessions read updated shared grants on their next call.

### Upgrading

Back up `sandbox-permissions` before upgrading. Only `rules.json` snapshots are used. Command grants contain one line (`match.command`) and a separate execution binding. Old per-argument records and shell approvals are not loaded or converted automatically. Reapprove a command if its original binding cannot be verified. Switching a scoped command to full `host` access also requires a new grant.

Use `@file:` for read-only resource text; there is no old-prefix alias. File grants stay file-only: replacing a file with a directory or symlink does not expand access. Directory grants apply only while the canonical path is a directory. Bash no longer accepts the old elevation fields. No login files or user settings need to be migrated.

The earlier `allowlist` and `proxy` configuration names still map to `whitelist` (legacy `proxy` keeps its empty default allow list). Unknown proxy destinations do not prompt. Check `permission.allow`: an exact `net.connect` entry preapproves an explicit request but does not open ordinary connections.

## Testing

```bash
npm test
REQUIRE_PROXY=1 npm test
LIVE_CODEX_REVIEW=1 npm test
node scripts/compare-reviewers.mjs
```

`test/pi-cli.test.js` starts real Pi CLI processes, using a temporary extension installation and agent directories, fake keys, and a scripted model on loopback. It also drives regular and fullscreen terminals at a status-line wrap boundary and checks for unwanted clears and dialog restarts. It compares the provider-facing tool declarations and system prompt before and after live approval switches, and checks saved command rules across restarts and a nested `pi -p` call. To exercise a different installed version, set `PI_TEST_CLI` to its `dist/bundle/cli.js` and run `REQUIRE_PROXY=1 node --test test/pi-cli.test.js`.

From a checkout, the comparison script sends eight synthetic cases to the Codex and Jev reviewers using Pi credentials and reports each verdict against its expected result. The suite runs real Bubblewrap processes. The strict proxy test requires Linux to allow local TCP listeners, Unix socket listeners, and network namespaces. The opt-in live review test uses a temporary copy of your Pi login credentials. Implementation details and test coverage are documented in [the architecture notes](ARCHITECTURE.md).
