"""Offline Pi CLI regression test. No real user session or network endpoint."""
import base64, json, os, pathlib, queue, shutil, subprocess, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cli import FIXTURE, ROOT, PI

events = []
mode = "normal"
high = False
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        summary = self.headers.get("x-summary") == "true"
        events.append(("summary" if summary else "chat",int(self.headers["x-test-ws"])))
        if summary and mode=="fail":
            self.send_response(503);self.send_header("Content-Length","0")
            self.end_headers()
            return
        text="TEST SUMMARY" if summary else "TEST REPLY"
        token_count=260000 if high and not summary else 1000
        item={"id":"msg_test","type":"message","role":"assistant","status":"completed",
              "content":[{"type":"output_text","text":text,"annotations":[]}]}
        records=[
            {"type":"response.output_item.added","item":dict(item,content=[]),"output_index":0},
            {"type":"response.content_part.added","part":{"type":"output_text","text":"","annotations":[]},"output_index":0,"content_index":0},
            {"type":"response.output_text.delta","delta":text,"output_index":0,"content_index":0},
            {"type":"response.output_item.done","item":item,"output_index":0},
            {"type":"response.completed","response":{"id":"resp_test","status":"completed",
                "output":[item],"usage":{"input_tokens":token_count,"output_tokens":2,"total_tokens":token_count+2}}}]
        raw="".join("data: "+json.dumps(rec)+"\n\n" for rec in records).encode()
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream")
        self.send_header("Content-Length",str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

def run(tmp,port):
    global mode,high
    agent=tmp/"agent"
    env=dict(PATH=os.environ["PATH"],HOME=str(tmp),LANG="C.UTF-8",PI_OFFLINE="1", PI_CONNECTION_SHARED="0",
             PI_CODING_AGENT_DIR=str(agent),TEST_URL=f"http://127.0.0.1:{port}/test",
             HTTP_PROXY="http://127.0.0.1:1",HTTPS_PROXY="http://127.0.0.1:1",NO_PROXY="127.0.0.1,localhost")
    (agent/"extensions").mkdir(parents=True)
    fixture=FIXTURE.replace("'x-test-ws':", """'x-summary':String(!init.headers.get("session-id")), 'x-test-ws':""")
    (agent/"extensions"/"test-fixture.js").write_text(fixture)
    key=base64.b64encode(b'{"https://api.openai.com/auth":{"chatgpt_account_id":"offline"}}').decode()
    (agent/"auth.json").write_text(json.dumps({"openai-codex":{"type":"oauth","access":"test."+key+".test","refresh":"offline","expires":int(time.time()*1000)+600000,"accountId":"offline"}}))
    settings={"defaultProvider":"openai-codex","defaultModel":"gpt-6.3-astra","packages":[str(ROOT)],
        "compaction":{"enabled":True,"keepRecentTokens":30},"retry":{"enabled":True,"maxRetries":1,"baseDelayMs":30}}
    (agent/"settings.json").write_text(json.dumps(settings))
    proc=subprocess.Popen([PI,"--mode","rpc","--no-mcp","--no-tools","-ns","-np"],cwd=tmp,env=env,
         text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
    q=queue.Queue()
    def read():
        for line in proc.stdout:
            if line.startswith("{"):q.put(json.loads(line))
    threading.Thread(target=read,daemon=True).start()
    def send(kind="prompt",msg=""):
        command={"type":kind}
        if msg: command["message"]=msg
        proc.stdin.write(json.dumps(command)+"\n");proc.stdin.flush()
        while True:
            e=q.get(timeout=15)
            if e["type"]=="extension_ui_request" and e.get("method")=="notify":print(e.get("message","")[:200])
            if e["type"]=="response":
                if not e.get("success") and kind=="prompt": raise AssertionError(str(e.get("error",""))[:200])
                if kind!="prompt" or msg.startswith("/") or not e["success"]:return e
            if e["type"]=="agent_settled":return e
    def entries():
        return [m for f in (agent/"sessions").rglob("*.jsonl") for m in map(json.loads,f.read_text().splitlines()) if m["type"]=="compaction"]
    try:
        for i in range(3): send(msg="local sample "*110+str(i))
        print("chat",events)
        res=send("compact")
        print("manual",events,[(e["summary"][:30],e.get("fromExtension")) for e in entries()])
        send(msg="/connection")
        assert res["success"] and "TEST SUMMARY" in entries()[-1]["summary"]
        assert events[-1]==("summary",1),events
        send(msg="more data "*180)
        send(msg="more again "*160)
        mode="fail"
        n=len(entries())
        res=send("compact")
        print("failed manual",events)
        assert not res["success"] and len(entries())==n
        mode="normal"
        assert send("compact")["success"]
        assert len(entries())==n+1
        print("PASS manual, preserved previous checkpoint on failure, successful retry")
        send(msg="seed "*330)
        send(msg="history "*210)
        n=len(entries())
        high=True
        send(msg="high usage "*220)
        high=False
        send("get_state")
        assert len(entries())==n+1 and events[-1]==("summary",1)
        send(msg="continued "*200)
        send("get_state")
        assert events[-1]==("chat",1)
        assert len(entries())>n
        send(msg="new topic "*200)
        send(msg="more history "*200)
        mode="fail"
        high=True
        n=len(entries())
        send(msg="high next "*220)
        high=False
        send("get_state")
        assert len(entries())==n and events[-2:]==[("summary",1)]*2
        start=len(events)
        run=send(msg="next")
        send("get_state")
        assert run.get("aborted") and events[start:]==[("summary",1)]*2, (run,events[start:])
        assert len(entries())==n
        print("PASS exhausted native retries, no chat request sent")
        mode="normal"
        send(msg="recovered")
        send("get_state")
        assert len(entries())==n+1 and events[-2:]==[("summary",1),("chat",1)]
        print("PASS auto-compaction recovery before chat")
        send(msg="/test-reload")
        send(msg="normal "*190)
        send(msg="more "*200)
        first=len(events)
        assert send("compact")["success"]
        assert len(events)==first+1 and events[-1][0]=="summary"
        print("PASS reloaded compaction")
    finally:
        proc.stdin.close()
        try:proc.wait(timeout=4)
        except subprocess.TimeoutExpired:proc.terminate();proc.wait(timeout=4)
if __name__=="__main__":
    with tempfile.TemporaryDirectory(dir=ROOT/"test") as tmp, ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:run(pathlib.Path(tmp),server.server_port)
        finally:server.shutdown()

