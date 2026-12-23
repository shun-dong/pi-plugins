"""Optional POSIX integration test. Requires pi on PATH and Python's pyte package."""
import json
import os
import pty
import re
import select
import signal
import sys
import tempfile
import termios
import time
from pathlib import Path

import pyte

ROOT = Path(__file__).resolve().parents[1]
ESC, TAB, ENTER, DOWN = "\x1b", "\t", "\r", "\x1b[B"
ALT_T, ALT_C, ALL = "\x1bt", "\x1bc", "\x01"
CLOCK = re.compile(r"\d{2}-\d{2} \d{2}:\d{2}:\d{2}")


def verify(mode, directory):
    session = directory / "test.jsonl"
    (directory / "note.txt").write_text("fixture contents")
    screen = pyte.Screen(112, 46)
    stream = pyte.ByteStream(screen)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(directory)
        termios.tcsetwinsize(0, (screen.lines, screen.columns))
        os.environ.update(TERM="xterm-256color", PI_OFFLINE="1", PI_CODING_AGENT_DIR=str(directory))
        os.execvp("pi", ["pi", "--offline", "-na", "-ne", "-ns", "-np", "-nc", "--no-themes",
                         "-e", str(ROOT), "-e", str(ROOT / "test/fixtures/local.js"),
                         "--model", "tree-test/local", "--session", str(session), "--tui-mode", mode])

    def read(seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end and select.select([fd], [], [], max(0, end - time.monotonic()))[0]:
            data = os.read(fd, 32768)
            if not data:
                raise EOFError("pi exited")
            if b"\x1b[c" in data:
                os.write(fd, b"\x1b[?1;2c")
            # Ignore APC and OSC markers unsupported by pyte.
            stream.feed(re.sub(rb"\x1b[_\]][^\x07\x1b]*(?:\x1b\\|\x07)", b"", data))

    def expect(*texts):
        until = time.monotonic() + 8
        while time.monotonic() < until:
            read(0.08)
            view = "\n".join(line.rstrip() for line in screen.display)
            if all(text in view for text in texts):
                return view
        raise AssertionError(f"Missing {texts}:\n{view}")

    def send(keys):
        os.write(fd, keys.encode())
        read(0.12)

    def submit(text):
        send(text)
        send(ENTER)

    def graph():
        submit("/tree")
        if not time_first:
            expect("Session Tree", "cycle ctrl+o/shift+ctrl+o · tab time view · alt+t time · alt+c hide", "○")
            send(TAB)
        view = expect("cycle ctrl+o/shift+ctrl+o · tab tree view · alt+t time · alt+c hide", "○")
        assert "• " not in view.split("Type to search:")[-1]
        return view

    def color(text):
        for y, line in enumerate(screen.display):
            if text in line:
                return screen.buffer[y][line.index(text)].fg
        raise AssertionError(f"Missing {text!r}")

    def jump(where, summarize=False):
        send("reply " + where)
        expect("(1/1)")
        send(ENTER)
        expect("Summarize branch?", "No summary", "Summarize with custom prompt")
        if summarize:
            send(DOWN)
        send(ENTER)
        expect("Navigated to selected point")

    time_first = False
    try:
        expect("[Extensions]", "local")
        submit("alpha")
        expect("reply alpha")
        graph()
        send("L")
        expect("Label (empty to remove)")
        submit("main")
        expect("[main]")
        send(ESC)
        for prompt in ["beta", "gamma"]:
            submit(prompt)
            expect("reply " + prompt)
        graph()
        expect("[main] assistant: reply gamma")
        send("\x0c")  # Ctrl+L: only one labelled node should remain.
        expect("(1/1)", "[labeled]", "[main]")
        send("\x0c")
        jump("alpha")
        for prompt in ["delta", "epsilon"]:
            submit(prompt)
            expect("reply " + prompt)
        view = graph()
        assert view.index("user: beta") < view.index("user: delta")
        assert CLOCK.search(view)
        send(ALT_T)
        assert not CLOCK.search(expect("tab tree view", "○─╮"))
        send(TAB)
        view = expect("tab time view", "○─╮")
        assert not CLOCK.search(view)
        assert view.index("user: beta") > view.index("user: delta")
        send("T")  # Pi's label timestamps are independent of our row timestamps.
        assert not CLOCK.search(expect("[+label time]"))
        send("T")
        send(ALT_T)
        assert CLOCK.search(expect("tab time view", "○─╮"))
        send(TAB)
        assert CLOCK.search(expect("tab tree view"))
        jump("beta", summarize=True)
        graph()
        expect("○─┼─╮", "╰─◇", "[branch summary]")
        send(TAB)
        expect("tab time view", "○─┼─╮", "◇", "[branch summary]")
        # Interleave the two branches in the log: epsilon, summary + survivor, inspect.
        # The summary points at epsilon via fromId, but belongs to the beta branch.
        send(ESC)
        submit("survivor")
        expect("reply survivor")
        graph()
        jump("epsilon")
        submit("inspect")
        expect("reply inspect")
        view = graph()
        assert view.index("user: epsilon") < view.index("user: survivor") < view.index("user: inspect")
        send("reply delta")
        expect("(1/1)", "tab tree view")
        before = session.read_bytes()
        log = [json.loads(line) for line in before.splitlines()]
        anchor, *tail = log[-10:]
        assert anchor["message"]["content"][0]["text"] == "reply delta"
        assert tail[2]["type"] == "branch_summary" and tail[2]["fromId"] == tail[1]["id"]
        assert tail[6]["message"]["stopReason"] == "toolUse"
        assert tail[7]["message"]["role"] == "toolResult" and not tail[7]["message"]["isError"]
        title = f'Hide assistant #{anchor["id"]} and descendants?'
        send(ALT_C)
        actions = "↑/↓ browse · enter confirm · escape cancel"
        view = expect(title, actions, "1 visible row + 6 filtered records (2 prompts, 1 tool result)", "(1/1)")
        assert "tab tree view" not in view
        assert view.index("Session Tree") < view.index(title) < view.index("Type to search: reply delta")
        send(ESC)
        expect("tab tree view", "Type to search: reply delta", "(1/1)")
        assert session.read_bytes() == before
        send(ESC)  # Clear the search without changing the selection.
        send(ALT_C)
        counts = "6 visible rows + 1 filtered record (2 prompts, 1 tool result)"
        expect(title, actions, counts)
        red = color(title)
        assert red != "default" and color("assistant: reply delta") == red
        assert color("user: delta") != red
        assert color("user: epsilon") == color("assistant: reply inspect") == red
        assert color("[branch summary]") != red and color("user: survivor") != red
        send(DOWN)
        view = expect(title, counts)
        assert re.search(r"› .*user: epsilon", view) and color("user: epsilon") == red
        send(TAB)
        view = expect(title, counts)
        assert view.index("user: inspect") < view.index("user: survivor")
        send("\x15")  # Ctrl+U: recompute counts, but keep the original preview.
        expect(title, "2 visible rows + 5 filtered records", "[user]")
        send("\x15")
        expect(title, counts)
        send(ESC)
        expect("tab time view", "user: epsilon")
        assert color("user: epsilon") != red and session.read_bytes() == before
        send("reply delta")
        expect("(1/1)")
        send(ESC)
        send(ALT_C)
        expect(title, actions, counts)
        send(DOWN)  # Enter must still hide the delta reply itself, not just epsilon.
        send(ENTER)
        view = expect("alt+c hide", "user: survivor", "[branch summary]").split("Type to search:")[-1]
        assert "user: delta" in view and "assistant: reply delta" not in view
        assert "epsilon" not in view and "inspect" not in view
        assert "[main]" in view and "Summarize branch?" not in view
        saved = session.read_bytes()
        assert saved.startswith(before) and not list(directory.glob("*.bak"))
        marker = json.loads(saved[len(before):])
        assert marker["type"] == "custom" and marker["customType"] == "@kaelvio/pi-graph/visibility"
        assert marker["parentId"] == tail[-1]["id"]
        assert marker["data"] == {"action": "hide", "ids": [e["id"] for e in [anchor] + tail[:2] + tail[5:]]}
        send(ESC)
        submit("again")  # New messages under the hidden tip must remain visible.
        expect("reply again")
        settings = directory / "settings.json"
        config = json.loads(settings.read_text()) if settings.exists() else {}
        config["piGraph"] = {"defaultView": "time"}
        settings.write_text(json.dumps(config))
        submit("/reload")
        read(1)
        time_first = True
        view = graph().split("Type to search:")[-1]
        assert "reply again" in view and "[main]" in view and "◆" in view
        assert "assistant: reply delta" not in view and "user: epsilon" not in view and "user: inspect" not in view
        send(TAB)
        expect("tab time view")
        send(ESC)
        graph()  # Tab did not overwrite the configured order.

        # Recover only the inspect subtree from All. Its hidden ancestors stay
        # hidden, as do entries on any separately hidden branches.
        send("user inspect")
        expect("No entries found")
        send(ALL)
        expect("[all]", "[hidden] user: inspect", "alt+c unhide")
        send(ESC)
        view = expect("[hidden] assistant: reply delta", "[hidden] user: epsilon", "[hidden] assistant: reply inspect")
        assert "pi-graph/visibility" not in view
        prior = session.read_bytes()
        unhide = f'Unhide user #{tail[5]["id"]} and descendants?'
        send(ALT_C)
        expect(unhide, actions, "3 visible rows + 1 filtered record (1 prompt, 1 tool result)")
        green = color(unhide)
        assert green not in (red, "default")
        assert color("[hidden] user: inspect") == color("[hidden] assistant: reply inspect") == green
        assert color("[hidden] user: epsilon") != green
        send(ESC)
        expect("alt+c unhide", "[all]")
        assert session.read_bytes() == prior
        send(ALT_C)
        expect(unhide, actions)
        send(DOWN)
        send(ENTER)
        view = expect("alt+c hide", "[hidden] user: epsilon", "user: inspect", "[all]")
        assert "[hidden] user: inspect" not in view and "[hidden] assistant: reply inspect" not in view
        result = session.read_bytes()
        assert result.startswith(prior) and not list(directory.glob("*.bak"))
        restore = json.loads(result[len(prior):])
        assert restore["data"] == {"action": "unhide", "ids": [e["id"] for e in tail[5:]]}
        send(ALL)
        view = expect("user: inspect", "reply inspect", "reply again").split("Type to search:")[-1]
        assert "epsilon" not in view and "reply survivor" in view
        send(ESC)
        view = graph().split("Type to search:")[-1]
        assert "epsilon" not in view and "user: inspect" in view and "reply again" in view
        # A leaf is a one-row subtree, even if the search becomes empty after hiding it.
        send("reply again")
        expect("(1/1)", "assistant: reply again")
        send(ALT_C)
        expect("Hide assistant #", actions, "1 visible row (0 prompts)")
        assert color("assistant: reply again") == red
        send(ENTER)
        expect("No entries found", "Type to search: reply again")
        send(ALL)
        expect("[hidden] assistant: reply again", "alt+c unhide")
        send(ALT_C)
        expect("Unhide assistant #", actions, "1 visible row (0 prompts)")
        send(ENTER)
        send(ALL)
        view = expect("(1/1)", "assistant: reply again", "alt+c hide")
        assert "[hidden]" not in view.split("Type to search:")[-1]
        print(f"PASS: pi --tui-mode {mode} (PTY)")
    finally:
        os.kill(pid, signal.SIGTERM)
        os.close(fd)
        os.waitpid(pid, 0)


if __name__ == "__main__":
    for mode in sys.argv[1:] or ["regular", "fullscreen"]:
        with tempfile.TemporaryDirectory() as folder:
            verify(mode, Path(folder))
