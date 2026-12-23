"""Offline integration check for the managed WSL Pi CLI. No account required."""
import base64, json, os, pathlib, queue, shutil, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parents[1]
PI = shutil.which("pi")
assert PI, "pi not found"

# The temporary profile contains only a dummy credential. Route the Codex
# stream to localhost, force a WS error, and reject every other fetch.
FIXTURE = """
export default function(pi) {
  let attempts = 0
  const saved = Symbol.for("pi-connection.test.originalFetch")
  const original = globalThis[saved] ??= globalThis.fetch
  
  pi.on('session_start', () => {
    globalThis.WebSocket = class extends EventTarget {
      constructor() {
        super()
        attempts++
        queueMicrotask(() => this.dispatchEvent(new Event('error')))
      }
      close() {}
    }
  })
  globalThis.fetch = (url, init) => {
    if (url !== 'https://chatgpt.com/backend-api/codex/responses')
      throw new Error('offline')
    return original(process.env.TEST_URL, {
      method: 'POST', body: 'test', signal: init.signal,
      dispatcher: init.dispatcher,
      headers: {'x-test-ws': String(attempts), 'x-test-pool': String(!!init.dispatcher)}
    })
  }
  pi.registerCommand('test-reload', {handler: async (_,ctx) => {await ctx.reload()}})

}
"""

requests = []
closed_ports = {}
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def finish(self):
        closed_ports[self.client_address[1]]=time.monotonic()
        super().finish()
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        requests.append((self.client_address[1], self.headers["x-test-ws"], self.headers["x-test-pool"]))
        data = {"type":"response.completed","response":{"id":"resp_test","status":"completed",
            "output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}
        raw = ("data: " + json.dumps(data) + "\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

def run(tmp, port):
    env = dict(PATH=os.environ["PATH"], HOME=str(tmp), LANG="C.UTF-8", PI_OFFLINE="1", PI_CONNECTION_SHARED="0",
               PI_CODING_AGENT_DIR=str(tmp/"agent"), TEST_URL=f"http://127.0.0.1:{port}/test",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="127.0.0.1,localhost")
    def cli(*args):
        return subprocess.check_output([PI,*args],cwd=tmp,env=env,text=True,timeout=20)
    agent = tmp/"agent"
    (agent/"extensions").mkdir(parents=True)
    (agent/"extensions"/"test-fixture.js").write_text(FIXTURE)
    key = base64.b64encode(b'{"https://api.openai.com/auth":{"chatgpt_account_id":"offline"}}').decode()
    # Keep the dummy token outside Pi's proactive refresh window during the full 5-minute run.
    (agent/"auth.json").write_text(json.dumps({"openai-codex":{"type":"oauth","access":"test."+key+".test","expires":int(time.time()*1000)+3_600_000,"refresh":"offline","accountId":"offline"}}))
    settings = {"defaultProvider":"openai-codex", "defaultModel":"gpt-6.3-astra",
                "retry":{"enabled":False},"httpIdleTimeoutMs":30000}
    (agent/"settings.json").write_text(json.dumps(settings))
    cli("install",str(ROOT))
    assert "pi-connection" in cli("list")
    print("PASS pi install / pi list (isolated profile)",flush=True)
    proc = subprocess.Popen([PI,"--mode","rpc","--no-mcp","--no-session","--no-tools","-ns","-np"],
        cwd=tmp,env=env,text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
    q = queue.Queue()
    def read():
        for line in proc.stdout:
            if line.startswith("{"): q.put(json.loads(line))
    threading.Thread(target=read,daemon=True).start()
    def ask(msg):
        proc.stdin.write(json.dumps({"type":"prompt","message":msg})+"\n")
        proc.stdin.flush()
        notices=[]
        while True:
            e = q.get(timeout=18)
            if e["type"]=="extension_ui_request":
                notices.append(e.get("message",""))
            if e["type"]=="response":
                assert e.get("success"),e.get("error")
                if msg.startswith("/"): return " ".join(notices)
            if e["type"]=="agent_end":
                m = e["messages"][-1]
                assert m.get("stopReason")=="stop",str(m.get("errorMessage",""))[:250]
                return
    try:
        assert "enabled" in ask("/connection")
        ask("offline A")
        status = ask("/connection")
        print(status, requests, flush=True)
        assert "using SSE fallback" in status and "idle limit 60s" in status
        time.sleep(5.5)
        ask("offline B")
        print("SSE server (client port, WS attempts, explicit dispatcher)", requests, flush=True)
        assert len(requests)==2 and requests[0]==requests[1] and requests[0][1:]==("1","false")
        assert "cooldown resets 1" in ask("/connection retry")
        ask("offline C")
        assert len(requests)==3 and requests[2][1:]==("2","false")
        print("PASS WebSocket failure, SSE reuse after 5.5s, explicit retry, single POST per turn",flush=True)
        if "--full" in sys.argv:
            print("Checking real 300s cooldown + HTTP expiry...",flush=True)
            started=time.monotonic()
            time.sleep(63)
            delay=closed_ports.get(requests[-1][0],0)-started
            print("HTTP idle close after",round(delay,2),"seconds",flush=True)
            assert 57 < delay < 63, delay
            ask("offline after HTTP expiry")
            assert len(requests)==4 and requests[-1][1:]==("2","false"), requests
            assert requests[-1][0] != requests[-2][0], "idle socket did not expire"
            print("PASS HTTP expired while WebSocket still on cooldown",flush=True)
            time.sleep(max(0, started+302-time.monotonic()))
            ask("offline after cooldown")
            assert len(requests)==5 and requests[-1][1:]==("3","false"), requests
            assert requests[-1][0] != requests[-2][0], "idle socket did not expire"
            assert "cooldown resets 2" in ask("/connection")
            print("PASS real 300s cooldown",flush=True)
        before=len(requests)
        ask("/test-reload")
        assert "idle limit 60s" in ask("/connection")
        ask("offline D")
        assert len(requests)==before+1 and requests[-1][2]=="false"
        assert "idle limit 60s" in ask("/connection")
        print("PASS real ctx.reload() / stream after reload",flush=True)
    finally:
        proc.stdin.close()
        try: proc.wait(timeout=5)
        except subprocess.TimeoutExpired: proc.terminate(); proc.wait(timeout=5)
    cli("remove",str(ROOT))
    assert "pi-connection" not in cli("list")
    restored=json.loads((agent/"settings.json").read_text())
    assert all(restored.get(k)==v for k,v in settings.items())
    print("PASS pi remove, unrelated settings preserved")

if __name__=="__main__":
    with tempfile.TemporaryDirectory(dir=ROOT/"test") as tmp, ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try: run(pathlib.Path(tmp), server.server_port)
        finally: server.shutdown()
