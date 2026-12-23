"""Pi 1.10 TUI smoke test. No remote fetch, terminal input or real credentials."""
import base64,fcntl,json,os,pathlib,pty,re,select,struct,subprocess,tempfile,termios,time
from cli import ROOT,PI
fixture="""
export default function (pi) {
  let first=true
  globalThis.fetch=async function() {
    if (first) {first=false;throw Error("fetch failed: read ECONNRESET")}
    const item={type:"message",id:"msg_1",role:"assistant",status:"completed",
        content:[{type:"output_text",text:"RELAY_TEST_OK",annotations:[]}]}
    const records=[
      {type:"response.output_item.added",output_index:0,item:{...item,content:[]}},
      {type:"response.content_part.added",output_index:0,content_index:0,part:{type:"output_text",text:"",annotations:[]}},
      {type:"response.output_text.delta",output_index:0,content_index:0,delta:"RELAY_TEST_OK"},
      {type:"response.output_item.done",output_index:0,item},
      {type:"response.completed",response:{id:"resp_1",status:"completed",output:[item],usage:{input_tokens:2,output_tokens:1,total_tokens:3}}}]
    return new Response(records.map(x=>"data: "+JSON.stringify(x)+"\\n\\n").join(""),{headers:{"content-type":"text/event-stream"}})
  }
}
"""
with tempfile.TemporaryDirectory(dir=ROOT/"test") as d:
    tmp=pathlib.Path(d)
    agent=tmp/"agent"
    (agent/"extensions").mkdir(parents=True)
    (agent/"extensions"/"offline.js").write_text(fixture)
    key=base64.b64encode(b'{"https://api.openai.com/auth":{"chatgpt_account_id":"offline"}}').decode()
    (agent/"auth.json").write_text(json.dumps({"openai-codex":{"type":"oauth","access":"test."+key+".test",
        "refresh":"offline","expires":int(time.time()*1000)+3600000,"accountId":"offline"}}))
    graph=ROOT.parent/"pi-graph"
    packages=([str(graph)] if graph.exists() else [])+[str(ROOT)]
    (agent/"settings.json").write_text(json.dumps(dict(defaultProvider="openai-codex",defaultModel="gpt-6.3-astra",
        packages=packages,transport="sse",quietStartup=True)))
    env=dict(PATH=os.environ["PATH"],HOME=d,TERM="xterm-256color",LANG="C.UTF-8",PI_CODING_AGENT_DIR=str(agent),
        HTTP_PROXY="http://127.0.0.1:1",HTTPS_PROXY="http://127.0.0.1:1",PI_OFFLINE="1",PI_CONNECTION_SHARED="0")
    master,slave=pty.openpty()
    fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack("HHHH",40,130,0,0))
    proc=subprocess.Popen([PI,"-na","--no-mcp","--no-tools","-nc","-ns","-np","local test"],
        cwd=d,env=env,stdin=slave,stdout=slave,stderr=slave,start_new_session=True)
    os.close(slave)
    def watch(seconds,word):
        end=time.monotonic()+seconds
        data=b""
        while time.monotonic()<end:
            if select.select([master],[],[],0.15)[0]:
                data+=os.read(master,65536)
                if word.encode() in data: break
        return re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]',"",data.decode(errors="ignore"))
    try:
        output=watch(16,"RELAY_TEST_OK")
        assert "Waiting for network" in output and "RELAY_TEST_OK" in output,repr(output[-450:])
        assert "ECONNRESET" not in output
        print("PASS real TUI transient recovery status, no ECONNRESET text",flush=True)
        time.sleep(.4)
        os.write(master,b"/continue\r")
        idle=watch(4,"No unfinished request")
        assert "No unfinished request" in idle and "RELAY_TEST_OK" not in idle,repr(idle[-500:])
        time.sleep(.4)
        os.write(master,b"/tree\r")
        tree=watch(2,"hello-no-match")
        assert "ECONNRESET" not in tree and "RELAY_TEST_OK" in tree,repr(tree[-350:])
        rows=[json.loads(x) for f in (agent/"sessions").rglob("*.jsonl") for x in f.read_text().splitlines()]
        assert [e["message"]["stopReason"] for e in rows if e.get("message",{}).get("role")=="assistant"]==["stop"]
        print("PASS /continue, /tree, one final assistant node, no failure nodes",flush=True)
    finally:
        proc.terminate()
        try:proc.wait(timeout=3)
        except subprocess.TimeoutExpired:proc.kill();proc.wait()
        os.close(master)
