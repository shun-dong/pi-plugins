"""Loopback-only: dummy credentials, two real Pi processes and a private test CA."""
import base64, json, os, pathlib, queue, ssl, subprocess, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cli import ROOT, PI

reviewer=ROOT.parent/"pi-security"/"src"/"guardian"/"jev.js"
REVIEW_FIXTURE="""
export default function(pi) {
  pi.registerCommand("test-jev",{handler:async (_,ctx)=>{
    const {classifyWithJev}=await import(process.env.TEST_JEV_MODULE)
    const real=ctx.modelRegistry
    const registry={
      findOfType(...args) {
        const m=real.findOfType(...args)
        if (!m) throw Error("TypeSafe classifier missing")
        return {...m,baseUrl:"https://review.test/v1"}
      },
      classify(m,c,o) {
        if(o.maxRetries!==0 || o.timeoutMs!==30000) throw Error("Unexpected Jev budget")
        return real.classify(m,c,o)
      }
    }
    try {
      const result=await classifyWithJev(registry,{action:"local test",evidence:[]},"test only",AbortSignal.timeout(30000))
      ctx.ui.notify("Test review "+result.outcome,"info")
    } catch (e) {ctx.ui.notify("Test review failed "+e.message,"info")}
  }})
}
"""

class Mock(BaseHTTPRequestHandler):
    protocol_version="HTTP/1.1"
    def log_message(self,*args): pass
    def do_CONNECT(self):
        assert self.path in ("chatgpt.com:443","review.test:443"),self.path
        self.send_response_only(200)
        self.end_headers()
        self.close_connection=True
        with tls.wrap_socket(self.connection,server_side=True) as sock:
            Mock(sock,self.client_address,self.server)
    def do_POST(self):
        if self.path=="/v1/chat/completions":
            assert self.headers["Host"]=="review.test"
            assert self.headers.get("Authorization")=="Bearer offline-chat"
            obj=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert obj["model"]=="mock-chat"
            chat_ports.append(self.client_address[1])
            if chat_actions and chat_actions.pop(0)=="drop":
                self.close_connection=True
                return
            chunk={"id":"chatcmpl-test","model":"mock-chat","object":"chat.completion.chunk",
                "choices":[{"index":0,"delta":{"role":"assistant","content":"finished"},"finish_reason":"stop"}]}
            raw=("data: "+json.dumps(chunk)+"\n\ndata: [DONE]\n\n").encode()
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.send_header("Content-Length",str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if self.path=="/v1/systemone":
            assert self.headers["Host"]=="review.test"
            assert self.headers.get("Authorization")=="Bearer offline-review"
            assert not self.headers.get("chatgpt-account-id")
            obj=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert obj["model"]=="jev-latest"
            reviews.append(self.client_address[1])
            if review_actions and review_actions.pop(0)=="drop":
                self.close_connection=True
                return
            choices=dict(risk="high",authorization="unknown",scope="broad",exception="deny")
            answers={k:dict(type="choice",choice=v,confidence=1,probabilities={v:1}) for k,v in choices.items()}
            raw=json.dumps({"answers":answers}).encode()
            self.send_response(200)
            self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        assert self.headers.get("Host")=="chatgpt.com" and self.headers.get("Authorization")!="Bearer offline-review"
        assert self.path=="/backend-api/codex/responses"
        self.rfile.read(int(self.headers["Content-Length"]))
        sid=self.headers.get("session-id")
        kind="chat" if sid else "compact"
        hits.append((self.client_address[1],kind,sid))
        mode=actions.pop(0) if actions else "ok"
        if mode=="drop":
            self.close_connection=True
            return
        if mode=="partial":
            raw=b'data: {"type":"response.created","response":{"id":"test"}}\n\n'
        else:
            text="summary" if not sid else "reply"
            item=dict(id="msg_1",type="message",role="assistant",status="completed",
                content=[dict(type="output_text",text=text,annotations=[])])
            records=[
                dict(type="response.output_item.added",item=dict(item,content=[]),output_index=0),
                dict(type="response.content_part.added",part=dict(type="output_text",text="",annotations=[]),output_index=0,content_index=0),
                dict(type="response.output_text.delta",delta=text,output_index=0,content_index=0),
                dict(type="response.output_item.done",item=item,output_index=0),
                dict(type="response.completed",response=dict(id="resp_1",status="completed",output=[item],
                    usage=dict(input_tokens=260000 if mode=="high" else 1000,output_tokens=2,total_tokens=260002 if mode=="high" else 1002)))]
            raw="".join("data: "+json.dumps(x)+"\n\n" for x in records).encode()
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream")
        self.send_header("Content-Length",str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

class Client:
    def __init__(self,tmp,server,account="offline"):
        self.agent=tmp/"agent"
        self.agent.mkdir(parents=True)
        proxy="http://127.0.0.1:"+str(server.server_port)
        env=dict(PATH=os.environ["PATH"],HOME=str(tmp),LANG="C.UTF-8",PI_OFFLINE="1",
            PI_CODING_AGENT_DIR=str(self.agent),HTTP_PROXY=proxy, HTTPS_PROXY=proxy,
            NODE_EXTRA_CA_CERTS=str(cert))
        if reviewer.exists():
            (self.agent/"extensions").mkdir()
            (self.agent/"extensions"/"review.js").write_text(REVIEW_FIXTURE)
            env.update(TEST_JEV_MODULE=reviewer.as_uri(),TYPESAFE_API_KEY="offline-review")
        key=base64.b64encode(json.dumps({"https://api.openai.com/auth":{"chatgpt_account_id":account}}).encode()).decode()
        (self.agent/"auth.json").write_text(json.dumps({"openai-codex":{"type":"oauth","access":"test."+key+".test",
            "refresh":"offline","expires":int(time.time()*1000)+3600000,"accountId":account}}))
        (self.agent/"models.json").write_text(json.dumps({"providers":{"local-chat":{
            "baseUrl":"https://review.test/v1","api":"openai-completions","apiKey":"offline-chat",
            "models":[{"id":"mock-chat"}]}}}))
        graph=ROOT.parent/"pi-graph"
        packages=([str(graph)] if graph.exists() else [])+[str(ROOT)]
        (self.agent/"settings.json").write_text(json.dumps(dict(defaultProvider="openai-codex",
            defaultModel="gpt-6.3-astra",packages=packages,transport="sse",
            compaction=dict(enabled=True,keepRecentTokens=30),retry=dict(enabled=False,provider=dict(maxRetries=0)))))
        self.p=subprocess.Popen([PI,"--mode","rpc","--no-mcp","--no-tools","-ns","-np"],
            cwd=tmp,env=env,text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        self.q=queue.Queue()
        self.log=[]
        def read():
            for line in self.p.stdout:
                if line.startswith("{"):self.q.put(json.loads(line))
        threading.Thread(target=read,daemon=True).start()
    def write(self,msg=None,kind="prompt"):
        self.p.stdin.write(json.dumps(dict(type=kind,message=msg))+"\n")
        self.p.stdin.flush()
    def until(self,pred):
        while True:
            try:e=self.q.get(timeout=18)
            except queue.Empty:raise AssertionError([(e["type"],e.get("method")) for e in self.log[-10:]])
            self.log.append(e)
            if e["type"]=="response" and not e.get("success"): raise AssertionError(e.get("error"))
            if e["type"]=="extension_ui_request" and e.get("method")=="notify":print(e.get("message","")[:300],flush=True)
            if pred(e):return e
    def settled(self):
        self.until(lambda e:e["type"]=="agent_settled")
        m=[e["message"] for e in self.log if e["type"]=="message_end"][-1]
        assert m.get("stopReason")=="stop",m.get("errorMessage")
    def ask(self,text):
        self.write(text)
        self.settled()
    def waiting(self,what):
        self.until(lambda e:e.get("statusKey")=="pi-connection" and what in (e.get("statusText") or ""))
    def close(self):
        self.p.stdin.close()
        try:self.p.wait(timeout=4)
        except subprocess.TimeoutExpired:self.p.terminate();self.p.wait(timeout=5)
    def records(self):
        return [json.loads(line) for f in (self.agent/"sessions").rglob("*.jsonl") for line in f.read_text().splitlines()]

def run(tmp,server):
    a=Client(tmp/"a",server)
    b=Client(tmp/"b",server)
    try:
        a.ask("sample "*180)
        a.write("/connection")
        a.until(lambda e:e["type"]=="response")
        b.ask("second")
        print("ports", [h[0] for h in hits],flush=True)
        assert hits[0][0]==hits[1][0] and hits[0][2]!=hits[1][2],hits
        print("PASS cross-process TLS reuse and session separation",flush=True)
        actions.append("drop")
        a.write("outage "*180)
        a.waiting("Chat")
        start=time.monotonic()
        if reviewer.exists():
            def review(client,expected):
                client.write("/test-jev")
                notice=client.until(lambda e:e.get("method")=="notify" and e["message"].startswith("Test review"))
                assert notice["message"].startswith("Test review "+expected),notice["message"]
                client.until(lambda e:e["type"]=="response" and e["command"]=="prompt")
            n=len(hits)
            review(b,"deny")
            review(b,"deny")
            assert len(reviews)==2 and len(set(reviews))==1 and reviews[0]!=hits[0][0]
            assert len(hits)==n, "A Jev response woke the GPT waiter"
            review_actions.append("drop")
            review(b,"failed")
            assert len(reviews)==3 and len(hits)==n
            print("PASS Jev denial and network failure isolated from waiting GPT",flush=True)
        b.ask("recover")
        a.settled()
        assert time.monotonic()-start<4.8
        print("PASS shared wake after another process recovers",flush=True)
        if reviewer.exists():
            review(a,"deny")
            review(b,"deny")
            assert reviews[-1]==reviews[-2]
            print("PASS shared TypeSafe HTTPS pool across Pi processes",flush=True)
        actions.append("partial")
        a.ask("partial "*180)
        assert not any(e.get("message",{}).get("stopReason")=="error" for e in a.records())
        assert not any(e["type"]=="auto_retry_start" for e in a.log)
        print("PASS partial SSE recovery without retry entries",flush=True)
        actions.append("drop")
        a.write(kind="compact")
        a.waiting("Compaction")
        a.until(lambda e:e["type"]=="response" and e["command"]=="compact")
        assert [h[1] for h in hits[-2:]]==["compact","compact"], hits
        assert len([e for e in a.records() if e["type"]=="compaction"])==1
        print("PASS separate compaction retry and single checkpoint",flush=True)
        a.ask("new topic "*330)
        a.ask("more data "*200)
        n=len([e for e in a.records() if e["type"]=="compaction"])
        actions.extend(["high","drop"])
        a.write("high context "*220)
        a.waiting("Compaction")
        a.settled()
        assert [h[1] for h in hits[-3:]]==["chat","compact","compact"], hits
        assert len([e for e in a.records() if e["type"]=="compaction"])==n+1
        print("PASS automatic compaction recovered without replaying chat",flush=True)
        actions.append("drop")
        a.write("cancel")
        a.waiting("Chat")
        a.write(kind="abort")
        a.until(lambda e:e["type"]=="agent_settled")
        def user_count():
            return sum(e.get("message",{}).get("role")=="user" for e in a.records())
        before=user_count()
        n=len(hits)
        a.ask("/continue")
        assert len(hits)==n+1 and user_count()==before
        assert not any("pi-connection:resume" in str(e) for e in a.records())
        n=len(hits)
        a.write("/continue")
        a.until(lambda e:"No unfinished request" in e.get("message","") if e.get("method")=="notify" else False)
        assert len(hits)==n and user_count()==before
        print("PASS native continuation after abort, no synthetic message, completed turn skipped",flush=True)
        c=Client(tmp/"c",server,"other")
        try:
            c.ask("different")
            assert hits[-1][0]!=hits[-2][0]
            print("PASS account pool isolation",flush=True)
        finally:c.close()
        for client in (a,b):
            client.p.stdin.write(json.dumps(dict(type="set_model",provider="local-chat",modelId="mock-chat"))+"\n")
            client.p.stdin.flush()
            client.until(lambda e:e["type"]=="response" and e["command"]=="set_model")
        chat_actions.append("drop")
        a.write("recover after switching")
        a.waiting("Chat")
        b.ask("alternate provider")
        a.settled()
        assert len(chat_ports)==3 and chat_ports[-1]==chat_ports[-2]
        assert set(chat_ports).isdisjoint(reviews)
        print("PASS non-Codex provider after model switch, isolated from classifier on same host",flush=True)
    finally:a.close();b.close()

if __name__=="__main__":
    hits,actions,reviews,review_actions=[],[],[],[]
    chat_ports,chat_actions=[],[]
    with tempfile.TemporaryDirectory(dir=ROOT/"test") as d, ThreadingHTTPServer(("127.0.0.1",0),Mock) as server:
        tmp=pathlib.Path(d)
        cert,key=tmp/"test.pem",tmp/"test.key"
        subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",cert,
            "-days","1","-subj","/CN=chatgpt.com","-addext","subjectAltName=DNS:chatgpt.com,DNS:review.test"],check=True,stderr=subprocess.DEVNULL)
        tls=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert,key)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:run(tmp,server)
        finally:server.shutdown()
