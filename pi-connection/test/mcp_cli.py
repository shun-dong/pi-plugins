"""Test real Pi RPC sessions against local MCP endpoints, without credentials."""
import json, os, pathlib, queue, subprocess, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cli import ROOT, PI

# Capture Pi's own client to simulate an unexpected transport close.
FIXTURE = """
import {createRequire} from "node:module"
import {dirname, join} from "node:path"
import {readdirSync,realpathSync} from "node:fs"
export default function(pi) {
  const cli=realpathSync(process.argv[1]), dir=join(dirname(cli),"chunks")
  const {McpServerConnection}=createRequire(cli)(join(dir,readdirSync(dir).find(n=>/^runtime-.*[.]js$/.test(n))))
  const proto=McpServerConnection.prototype, get=proto.getClient
  let server
  proto.getClient=function(){server=this;return get.apply(this,arguments)}
  pi.on("session_shutdown",()=>{proto.getClient=get})
  pi.registerCommand("test-drop",{handler:async()=>{await server.client.close()}})
  pi.registerCommand("test-reload",{handler:async(_,ctx)=>{await ctx.reload()}})
}
"""

events = []
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        self.send_response(405)
        self.end_headers()
    def do_POST(self):
        message = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/v1/chat/completions":
            events.append((self.path, "chat", time.monotonic()))
            data = json.dumps(dict(id="local", object="chat.completion.chunk", created=1, model="local",
                              choices=[dict(index=0,delta={"role":"assistant","content":"ok"},finish_reason="stop")]))
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.end_headers()
            self.wfile.write(("data: "+data+"\n\ndata: [DONE]\n\n").encode())
            return
        method = message["method"]
        events.append((self.path, method, time.monotonic()))
        if method == "initialize":
            if self.path == "/a" and count("/a") <= 6:
                self.send_response(503)
                self.end_headers()
                return
            result = dict(protocolVersion="2025-06-18", capabilities={"tools":{}},
                          serverInfo={"name":"offline", "version":"1"})
        elif method == "tools/list":
            result = {"tools":[{"name":"demo","inputSchema":{"type":"object"}}]}
        else:
            self.send_response(202)
            self.end_headers()
            return
        data = json.dumps(dict(jsonrpc="2.0", id=message["id"], result=result)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

def count(path, method="initialize"):
    return sum(p==path and m==method for p,m,_ in events)

def wait_for(predicate, timeout=15):
    end = time.monotonic()+timeout
    while not predicate():
        assert time.monotonic()<end, events
        time.sleep(.04)

class Client:
    def __init__(self, tmp, port, name):
        agent = tmp/"agent"
        (agent/"extensions").mkdir(parents=True)
        (agent/"extensions"/"fixture.js").write_text(FIXTURE)
        (agent/"models.json").write_text(json.dumps({"providers":{"offline":{"baseUrl":f"http://127.0.0.1:{port}/v1","api":"openai-completions","apiKey":"mock","models":[{"id":"local"}]}}}))
        (agent/"settings.json").write_text(json.dumps({"packages":[str(ROOT)],"defaultProvider":"offline","defaultModel":"local"}))
        url = f"http://127.0.0.1:{port}/{name}"
        (agent/"mcp.json").write_text(json.dumps({"mcpServers":{
            "mock":{"url":url,"headers":{"Authorization":"mock"},"exposure":"direct"}}}))
        env = dict(PATH=os.environ["PATH"],HOME=str(tmp),LANG="C.UTF-8",PI_OFFLINE="1",
                   PI_CODING_AGENT_DIR=str(agent), NO_PROXY=f"localhost,127.0.0.1,{port}.test",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
        self.p = subprocess.Popen([PI,"--mode","rpc","--no-session","-ns","-np"],
                    cwd=tmp,env=env,text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        self.q = queue.Queue()
        self.log = []
        def read():
            for line in self.p.stdout:
                if line.startswith("{"): self.q.put(json.loads(line))
        threading.Thread(target=read,daemon=True).start()

    def ask(self,command):
        self.p.stdin.write(json.dumps(dict(type="prompt",message=command))+"\n")
        self.p.stdin.flush()
        messages=[]
        while True:
            e = self.q.get(timeout=10)
            self.log.append(e)
            if e.get("method")=="notify": messages.append(e.get("message",""))
            if e["type"]=="response":
                assert e.get("success"),e
                return "\n".join(messages)

    def close(self):
        self.p.stdin.close()
        try: self.p.wait(timeout=4)
        except subprocess.TimeoutExpired:
            self.p.terminate()
            self.p.wait(timeout=4)
            raise

def run(tmp,port):
    a = Client(tmp/"a",port,"a")
    b = None
    try:
        wait_for(lambda:count("/a")==6)
        time.sleep(.5)
        status = a.ask("/connection")
        assert "MCP | recovering 1, background attempts 1" in status,status
        print("PASS initial failure, native retries and delayed background retry",flush=True)
        b = Client(tmp/"b",port,"b")
        wait_for(lambda:count("/a","tools/list")==1,7)
        time.sleep(.2)
        assert count("/b","tools/list")==1 and count("/a")==7,events
        assert "MCP | recovering 0, background attempts 2" in a.ask("/connection")
        print("PASS another Pi session woke the 10s wait early and tools returned",flush=True)
        a.ask("/test-drop")
        wait_for(lambda:count("/a","tools/list")==2,8)
        time.sleep(.2)
        assert "MCP | recovering 0, background attempts 3" in a.ask("/connection")
        assert sum("MCP servers need attention" in e.get("message","") for e in a.log)<=1
        assert not any(e["type"]=="message_end" for e in a.log)
        print("PASS dropped connection recovered while idle without transcript entries",flush=True)
        a.ask("/test-drop")
        time.sleep(.5)
        b.ask("Send a local mock completion")
        wait_for(lambda:count("/a","tools/list")==3,3)
        assert count("/v1/chat/completions","chat")==1,events
        print("PASS chat response in another Pi process woke the MCP waiter",flush=True)
        time.sleep(.2)
        a.ask("/test-drop")
        a.ask("/test-reload")
        wait_for(lambda:count("/a","tools/list")==4)
        time.sleep(5.5)
        assert count("/a")==10 and not any(m=="tools/call" for _,m,_ in events),events
        assert "MCP | recovering 0, background attempts 0" in a.ask("/connection")
        print("PASS reload canceled stale work; no tool calls",flush=True)
    finally:
        a.close()
        if b: b.close()

if __name__=="__main__":
    with tempfile.TemporaryDirectory() as d, ThreadingHTTPServer(("127.0.0.1",0),Handler) as http:
        threading.Thread(target=http.serve_forever,daemon=True).start()
        try: run(pathlib.Path(d),http.server_port)
        finally: http.shutdown()

