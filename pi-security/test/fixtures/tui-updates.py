"""Exercise a real Pi PTY; only fixture widgets and the permission menus are opened."""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import sys
import tempfile
import termios
import time

node, cli, mode = sys.argv[1:]
repo = Path(__file__).resolve().parents[2]
control = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)')
with tempfile.TemporaryDirectory(prefix='pi-tui-update-') as temp:
    root = Path(temp)
    home, agent, work, pkg = (root / name for name in ('home', 'agent', 'work', 'plugin'))
    for d in (home, agent, work, pkg):
        d.mkdir(mode=0o700)
    shutil.copytree(repo / 'src', pkg / 'src')
    shutil.copy(repo / 'package.json', pkg / 'package.json')
    (agent / 'settings.json').write_text(json.dumps({'quietStartup': True, 'radiusIntroShown': True, 'theme': 'dark', 'terminal': {'clearOnShrink': True}}))
    # Keep the footer percentage steady while testing widget-only redraws: changing
    # runtime permissions now legitimately adds a few tokens to the transcript.
    (agent / 'models.json').write_text(json.dumps({'providers': {'fixture': {'api': 'openai-completions',
        'baseUrl': 'http://127.0.0.1:9/v1', 'models': [{'id': 'unused', 'contextWindow': 1000000, 'maxTokens': 128}]}}}))
    (agent / 'auth.json').write_text('{"fixture":{"type":"api_key","key":"fake"}}')
    (agent / 'bin').mkdir()
    (agent / 'bin/fd').symlink_to('/bin/true')  # No tools are used; skip the offline fd installer notification.
    events = root / 'events'
    events.touch()
    probe = root / 'probe.js'
    probe.write_text("""import { appendFileSync } from 'node:fs';
import { pickApproval } from './plugin/src/panel.js';
import { commandRule } from './plugin/src/matching.js';
export default function (pi) {
  pi.registerCommand('test-approval', { handler: async (_, ctx) => {
    const rule = commandRule({ tool: 'exec', cwd: ctx.cwd, executable: { path: '/usr/bin/git', stamp: 'fixture' },
      args: { program: 'git', argv: ['commit', '-m', 'fix docs'] } }, ['file:/example']);
    const result = await pickApproval(ctx, 'Local fixture', 'Request', rule, true, new AbortController().signal);
    if (result) appendFileSync(process.env.TEST_EVENTS, JSON.stringify([result.scope, result.rule.match.command]) + '\\n');
  }});
  for (const event of ['ui_prompt_start', 'ui_prompt_end']) pi.on(event, () => { appendFileSync(process.env.TEST_EVENTS, event + '\\n'); });
  pi.on('session_start', (_, ctx) => ctx.ui.setWidget('sibling', ['SIBLING WIDGET'], { placement: 'belowEditor' }));
}""")
    env = {'PATH': str(Path(node).parent) + ':/usr/bin:/bin', 'HOME': str(home), 'LANG': 'C.UTF-8', 'TERM': 'xterm-256color',
           'PI_CODING_AGENT_DIR': str(agent), 'PI_OFFLINE': '1', 'TEST_EVENTS': str(events)}
    pid, fd = pty.fork()
    if pid == 0:
        # 42 columns is exactly where changing Alt+S modes used to gain/lose a line.
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 26, 42, 0, 0))
        os.chdir(work)
        os.execve(node, [node, cli, '--offline', '--no-session', '--no-mcp', '--no-tools', '--no-approve', '--no-context-files',
                  '--no-extensions', '--no-skills', '--no-themes', '--no-prompt-templates', '--model', 'fixture/unused',
                  '--tui-mode', mode, '-e', str(pkg / 'src/extension.js'), '-e', str(probe)], env)

    def exchange(keys=b'', expected=''):
        if keys:
            os.write(fd, keys)
        buf = bytearray()
        text = ''
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if select.select([fd], [], [], .08)[0]:
                buf.extend(os.read(fd, 131072))
                continue
            # Alt-screen updates position individual rows; preserve word boundaries.
            text = control.sub(b'', re.sub(rb'\x1b\[\d+;\d+H', b' ', buf)).decode(errors='replace')
            if expected in ' '.join(text.split()):
                return buf
        raise AssertionError(f'{mode}: expected {expected!r} after {keys!r}; got {text[-2000:]}')

    def update(keys, expected):
        data = exchange(keys, expected)
        assert b'\x1b[2J' not in data and b'\x1b[3J' not in data, f'{mode}: terminal clear on {expected}'
        return data

    try:
        exchange(expected='SIBLING WIDGET')
        assert b'SIBLING WIDGET' not in update(b'\x1bs', 'approval manual')
        update(b'\x1bs', 'approval auto')
        exchange(b'/permissions')
        exchange(b'\r', 'Reviewer')
        for value in ('manual', 'deny', 'auto'):
            assert ('approval ' + value).encode() not in update(b'\r', value)
        exchange(b'\x1b[B')
        for value in ('Jev', 'Self'):
            update(b'\r', value)
            assert 'pi-sandbox-permissions' not in json.loads((agent / 'settings.json').read_text())
        assert events.read_text().splitlines() == ['ui_prompt_start']
        exchange(b'\x1b')
        # Pi closes the dialog before the async settings import and commit.
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            saved = (agent / 'settings.json').read_text()
            if 'pi-sandbox-permissions' in saved:
                break
            time.sleep(.02)
        assert json.loads(saved)['pi-sandbox-permissions']['permission'] == {'reviewer': 'self'}
        exchange(b'/sandbox')
        exchange(b'\r', 'Network')
        update(b' ', 'file read')
        update(b' ', 'file write')
        # Native editors and the grant page nest inside the same waiting span.
        exchange(b'\x1b[B\x1b[B')
        exchange(b'\r', 'Add resource grant')
        exchange(b'\r', 'ordinary tools')
        exchange(b'net:ui.test')
        exchange(b'\r', 'net:ui.test:443')
        update(b'\x1b[3~', 'Add resource grant')
        exchange(b'\x1b', 'Extension 0')
        assert events.read_text().splitlines() == ['ui_prompt_start', 'ui_prompt_end', 'ui_prompt_start']
        exchange(b'\x1b')
        assert events.read_text().splitlines() == ['ui_prompt_start', 'ui_prompt_end'] * 2
        exchange(b'/permissions grants')
        exchange(b'\r', 'Add command grant')
        start = events.read_text()
        update(b'\t', 'Exact command or /regex/')
        update(b'/cat [/', 'Invalid regex')
        update(b'\x15', 'Enter a command or /regex/')
        update(b'/cat .*/', 'Valid regex')
        assert events.read_text() == start
        exchange(b'\r', 'Command access')
        exchange(b'net:ui.test')
        exchange(b'\r', '/cat .*/')
        update(b'\t', 'Valid regex')
        exchange(b'\x1b', 'Tab command')
        assert events.read_text() == start
        exchange(b'\x1b')
        exchange(b'/test-approval')
        exchange(b'\r', 'Remember command')
        exchange(b'\x1b[B\x1b[B')
        exchange(b' ', 'Project')
        exchange(b'\t', 'Matches current request')
        exchange(b'\r', '/git commit -m "[^"]*"/')
        assert 'Project' not in events.read_text()
        exchange(b'\r')
        assert json.dumps(['Project', '/git commit -m "[^"]*"/'], separators=(',', ':')) in events.read_text()
    finally:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        os.close(fd)
