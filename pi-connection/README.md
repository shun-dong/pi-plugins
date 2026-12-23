# pi-connection

A Pi extension for WSL that keeps chat and compaction running through temporary network outages across model providers. It shares idle HTTPS connections across Pi processes, retries interrupted chat and compaction requests independently, restores dropped MCP connections in the background, and adds `/continue` for idle sessions.

Tested with the managed Pi 1.10.0 CLI on WSL and Node.js 22.21.1. The extension uses Pi's bundled session class and Undici installation. Codex-specific WebSocket features use Pi's own Codex module when available. The shared service requires `/usr/bin/flock`.

## Install

Run these commands in WSL.

```bash
pi install ~/pi-plugins/pi-connection
pi list
```

Pi loads the local directory directly. You can skip `npm install`. If the package is already listed, run `/reload` in each open Pi session when it is idle. New sessions load the extension automatically.

## Commands

| Command | Behavior |
| --- | --- |
| `/connection` | Show the Pi version, WebSocket fallback countdown, compaction status, shared service status, retry counts, and HTTP pool settings. |
| `/connection retry` | Clear the current session's WebSocket cooldown while Pi is idle. The next eligible request can try WebSocket. The command itself makes no network request. |
| `/continue` | Resume the last interrupted request on the current branch when Pi is idle. |

### Continuing a request

Run `/continue` without arguments after an interrupted response, or when the branch ends with an unanswered user message or a tool result. Pi sends the pending context back to the model. No visible or hidden user prompt is added. If the last reply finished normally, the command leaves it alone. Send new instructions as a regular message.

For a failed or aborted response, the extension uses Pi's recovery mechanism to omit that attempt from future model input. The original entry stays in raw session history. Pi can generate a different response and charge for new tokens. It cannot resume an interrupted stream at a specific token. The command does not rerun tools that already returned results.

This adapter relies on Pi 1.10.0 internals. It briefly observes the synchronous idle check to identify the active session, then restores the original getter immediately. It consumes a local run trigger before Pi records messages or builds the model request. Unsupported versions report an error instead of sending a substitute prompt.

## Network recovery

The extension handles foreground chat requests and context compaction through Pi's `streamSimple` runtime. Each unfinished model request has its own retry schedule. After a connection reset, timeout, unreachable proxy, or interrupted stream, Pi waits 5, 10, 20, 40, then 60 seconds. It keeps retrying every 60 seconds until the request succeeds, you cancel it, or a different error ends the request. Another session's successful connection can wake waiters early.

The terminal shows a countdown in Pi's working indicator during chat. Compaction and RPC mode use a separate status line. Press Esc in the terminal to cancel. Closing the process ends the wait.

Intermediate network failures stay inside the current model call. They do not add assistant errors to the transcript or `/tree`. Tool previews wait for a successful response so interrupted streams do not leave unfinished tool rows. Final errors and cancellations remain visible. The extension leaves existing history and pi-graph visibility records untouched.

Pi retains its own handling of HTTP errors, authentication failures, quota limits, and certificate errors. Provider retries may run before the extension sees a failure. Background cache warming skips persistent retries.

**A retry can incur additional usage.** The server may already have received the interrupted request. The model can regenerate part of the response. The extension does not replay the entire user turn or rerun previously completed tools.

### Context compaction

Manual, threshold, and overflow compaction use SSE for `openai-codex`. Chat keeps Pi's selected transport. Pi disables prompt caching for compaction, so summary requests do not inherit the chat session's WebSocket state.

Only the unfinished summary request is retried. Pi still handles authentication, summary prompts, usage accounting, and checkpoint storage. If automatic compaction fails with an error that recovery cannot handle, the current turn pauses. Run `/compact` after addressing the error, then check the last reply before continuing. A manual compaction failure or cancellation leaves unrelated work alone. Other providers retain their own transport during compaction. Branch summaries keep Pi's normal behavior.

### Background MCP recovery

Pi runs its normal connection attempts first. After a temporary setup failure, or when Pi marks an established connection as disconnected, the extension calls Pi's connection manager in the background. Each server waits 5, 10, 20, 40, then 60 seconds between rounds. The 60-second interval repeats until the server connects, fails permanently, is disabled, or the session ends. Each round includes Pi's own request timeouts and retries. Manual reconnects and tool requests can use Pi's normal connection path while a timer is pending.

Transient failures include network errors, timeouts, HTTP 408, 429 and 5xx except 501. Authentication requirements, recognized certificate failures and invalid configuration still need attention. Pi can show its initial startup warning once. The extension does not post retry messages or create conversation entries. Use `/connection` for recovery counts and `/mcp` for individual server states.

A successful chat or compaction response or HTTP MCP handshake can wake HTTP MCP waiters in another Pi process with the same installation, proxy and certificate environment, and HTTP timeout. An early wake is rate-limited per server. The signal uses a separate local socket with the shared service's wait and online operations. It carries no server URL, credentials or tool arguments. It cannot wake an unrelated model request. Without sharing, retries use timers. Local stdio servers use timers only.

Pi registers the tools again after a successful connection. This extension never resubmits a tool call. A single tool error or an idle HTTP socket closing does not by itself mean Pi has marked the MCP session disconnected.

## Provider support

The request's purpose determines its retry policy. The model's API and the request's actual destination determine whether it can share an HTTPS connection.

| Request | On network failure | Connection handling |
| --- | --- | --- |
| Foreground chat | Retry the unfinished model call until canceled or resolved | Use a compatible shared HTTPS pool or the provider's own transport |
| Context compaction | Retry the unfinished summary independently | Codex uses SSE. Other providers retain their selected transport |
| Classifier, including TypeSafe Jev | Keep the caller's retry limit, deadline, and cancellation signal | Use a separate classifier pool when eligible |
| Independent chat reviewers, cache warming, branch summaries | Keep the caller's behavior | Use the caller's transport |
| MCP connections | Recover temporary setup failures and disconnected servers in the background | Pi owns the transport and tool registration |
| MCP tool calls and other extensions | Keep the caller's behavior | The process default HTTP idle policy applies when used |

### GPT chat with Jev reviews

Pi Security can use `typesafe/jev-latest` to review actions while GPT handles the conversation. In the tested configuration Jev uses a 30-second deadline and zero network retries. A review response does not wake a waiting GPT request. A failed review stays a failure. The extension never decides whether a tool is authorized and never changes reviewer selection.

For example, if a chat response is interrupted while a classifier returns a denial, the denial is returned to the reviewer as usual. Only the chat request retries. Two Pi processes using the same TypeSafe credentials and endpoint can reuse classifier connections independently of the chat pool.

### Shared HTTPS service

An eligible HTTPS POST starts a local Node.js service on demand. Each service is bound to one provider ID, API, endpoint, operation group (chat and compaction, or classification), Pi installation, proxy and certificate environment, and HTTP timeout. The launcher supplies the exact destination through a private pipe. Clients cannot redirect the service to another URL. The service does not follow redirects.

The socket lives in `/tmp/pi-connection-<uid>` with directory mode `0700` and socket mode `0600`. The service does not listen on a TCP port. It exits after about three idle minutes. An empty lock file can remain. Request bodies and authentication headers pass through memory without being logged. Credential, account, organization, and project headers separate connection pools by hash. Programs running as the same Linux user share a trust boundary.

- Eligible adapters include OpenAI Responses, OpenAI-compatible Chat Completions, Codex, Anthropic Messages, and TypeSafe System One. See `routes.js` for the adapter list and request checks.
- A request must use HTTPS, match the configured model origin, have a recognized authentication header, and carry a buffered body. The extension skips requests with custom fetch implementations, explicit dispatchers, cookies, unsupported queries, or other incompatible options.
- Adapters such as Amazon Bedrock keep their own transport. Foreground retry can still work when the adapter reports a recognizable network error through Pi's streaming interface. Provider-specific errors may fall through to Pi.
- Sequential requests can reuse an idle connection. Concurrent streams can open separate connections. WebSockets and conversation state remain session-specific.
- After a network failure one request probes the route while concurrent requests wait for the outcome. A successful response can wake other waiters on that route. A successful default Codex WebSocket request can also wake Codex SSE waiters. Each caller checks its own result.
- If service startup or a health check fails before submission, Pi uses its regular transport for that attempt. The service status shows the most recent check per provider and operation.

### HTTP idle timeout

Pi's default Undici pool and the shared service retain idle connections for up to 60 seconds. Servers and proxies may close them sooner. The idle limit does not interrupt an active response. Pi's `httpIdleTimeoutMs` controls header and body timeouts. MCP tools retain their own request timeouts.

The process-wide default applies to ordinary fetch requests, Streamable HTTP MCP, and extensions that use the default dispatcher. Separate clients, stdio subprocesses, and upgraded WebSockets manage their own connections. The extension respects HTTP_PROXY, HTTPS_PROXY, and NO_PROXY. It restores the previous default dispatcher on shutdown or reload if it still owns the active dispatcher.

### Codex WebSocket cooldown

With Pi's default `auto` transport, the extension waits five minutes after observing a fallback to SSE. It clears the fallback flag before the next eligible Codex request. If that attempt fails again, a new five-minute cooldown starts. Clearing the flag resets WebSocket statistics. Eligibility alone does not mean a socket is connected.

The extension respects an explicit `sse` setting and Pi's handshake timeout. There is no periodic WebSocket probe.

## Disable or remove

Set any of these environment variables before launching Pi. Restart the affected processes after changing environment or proxy settings.

| Command | Effect |
| --- | --- |
| `PI_CONNECTION_SHARED=0 pi -c` | Disable the cross-process service. |
| `PI_CONNECTION_RETRY=0 pi -c` | Disable the extension's persistent network retries. |
| `PI_CONNECTION_DISABLE=1 pi -c` | Skip connection management for this process. |
| `pi remove ~/pi-plugins/pi-connection` | Unregister the package and keep the source directory. Reload open sessions afterward. |

## Compatibility and tests

The extension relies on Pi 1.10.0 internals, including the bundled `McpServerConnection` class, `AgentSession`, `modelRegistry.runtime.streamSimple`, and `modelRegistry.runtime.classify`. Check `/connection` and rerun the tests after updating Pi.

```bash
cd ~/pi-plugins/pi-connection
node --test test/*.test.js
python3 -B test/cli.py --full
python3 -B test/mcp_cli.py
python3 -B test/compact_cli.py
python3 -B test/relay_cli.py
python3 -B test/tui.py
```

The tests use mock credentials and local servers. They do not need a paid model request. The CLI tests use temporary profiles. The relay test requires OpenSSL and a temporary certificate trusted only by test processes.

| Test | Coverage |
| --- | --- |
| Node tests | Retry timing, cancellation, session isolation, dispatcher cleanup, MCP reuse, and compaction hooks. |
| `cli.py` | Local installation, removal, commands, and reload. Omit `--full` to skip the real five-minute cooldown and HTTP expiry check. |
| `mcp_cli.py` | Temporary startup failures, idle disconnects, cross-process wake-ups, tool registration and cleanup on reload. |
| `compact_cli.py` | Manual and automatic compaction, failure protection, recovery, and reload. |
| `relay_cli.py` | Cross-process HTTPS reuse, account isolation, early wake-up, interrupted streams, compaction, and continuation. |
| `tui.py` | Terminal countdown, `/continue`, and `/tree` without intermediate errors. |

The relay and terminal tests also load pi-graph if the sibling directory `../pi-graph` exists. The relay test switches to a custom OpenAI-compatible model. If `../pi-security/src/guardian/jev.js` exists, it exercises the installed Jev classifier against a mock TypeSafe endpoint with synthetic data.

## Source guide

- `extension.ts` receives the session class from Pi's extension loader. `index.js` loads the host modules and registers commands and lifecycle hooks.
- `mcp.js` observes Pi connection changes and schedules independent background reconnects.
- `connection.js` manages the default HTTP pool and per-session WebSocket cooldown.
- `routes.js` checks adapter and endpoint compatibility.
- `shared.js`, `daemon.js`, and `relay.js` launch the service, constrain the upstream endpoint, and coordinate connection reuse.
- `resume.js` resumes unfinished requests using the current Pi session.
- `network.js` and `recovery.js` classify errors, schedule retries, and forward stream events.
- `compaction.js` selects SSE for active compaction and protects the current turn on failure.

See the [Pi package guide](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/packages.md), [Codex transport implementation](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/api/openai-codex-responses.ts), [fallback issue #8125](https://github.com/earendil-works/pi/issues/8125), and [compaction issue #11202](https://github.com/earendil-works/pi/issues/11202).
