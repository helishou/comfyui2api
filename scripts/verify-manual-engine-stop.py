import subprocess, tempfile, pathlib, os, socket, time, urllib.request, json, sqlite3, re
from playwright.sync_api import sync_playwright
from contextlib import ExitStack
def port():
 with socket.socket() as s:s.bind(("127.0.0.1",0));return s.getsockname()[1]
def get(url):return json.load(urllib.request.urlopen(url,timeout=1))
def wait(f):
 for _ in range(170):
  try:
   v=f()
   if v:return v
  except Exception:pass
  time.sleep(.1)
 raise RuntimeError("fixture timed out")
# Linux-only interactive regression. Requirements: production build, gcc, Python
# Playwright and its Chromium installation (or MANUAL_TEST_CHROMIUM). Everything
# below uses temporary fixtures, including a real listener for each driver.
root=pathlib.Path(__file__).resolve().parents[1]
if not (root/"dist/web/index.html").is_file():raise RuntimeError("Build comfyui2api before running this test")
with tempfile.TemporaryDirectory(prefix="manual-ui-") as r, ExitStack() as stack:
 p=pathlib.Path(r);t,c,g=port(),port(),port(); print("temporary ports",t,c,g,flush=True)
 (p/"comfy").mkdir(); (p/"comfy/model_management.py").write_text("# fixture");(p/"folder_paths.py").write_text("# fixture")
 (p/"main.py").write_text("import sys,json\nfrom http.server import HTTPServer,BaseHTTPRequestHandler\nclass H(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200);self.end_headers();self.wfile.write(json.dumps({'system':{},'devices':[]} if self.path=='/system_stats' else {'queue_running':[[1]],'queue_pending':[[2]]}).encode())\nHTTPServer(('127.0.0.1',int(sys.argv[-1])),H).serve_forever()")
 (p/"tela.c").write_text("""#include <arpa/inet.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>
int main(int argc,char**argv){if(argc!=4||strcmp(argv[1],"serve"))return 1;int port=atoi(strrchr(argv[3],':')+1),s=socket(AF_INET,SOCK_STREAM,0);struct sockaddr_in a={.sin_family=AF_INET,.sin_port=htons(port),.sin_addr.s_addr=htonl(INADDR_LOOPBACK)};int flag=1;setsockopt(s,SOL_SOCKET,SO_REUSEADDR,&flag,sizeof(flag));if(bind(s,(void*)&a,sizeof(a))||listen(s,20))return 2;const char*d="HTTP/1.0 200 OK\\r\\nContent-Type: application/json\\r\\nConnection: close\\r\\n\\r\\n{\\"ok\\":true,\\"ready\\":true,\\"jobs_queued\\":2,\\"jobs_in_progress\\":1}";for(;;){int fd=accept(s,NULL,NULL);if(fd<0)continue;char b[8192];read(fd,b,sizeof(b));send(fd,d,strlen(d),MSG_NOSIGNAL);close(fd);}}""")
 subprocess.run(["gcc",str(p/"tela.c"),"-o",str(p/"tela")],check=True)
 def child(args,env=None,cwd=None):
  out=stack.enter_context(open(p/("cmd-%s.log"%len(list(p.glob("cmd-*.log")))),"w"))
  proc=subprocess.Popen(args,env=env,cwd=cwd,stdout=out,stderr=out)
  def finish():
   if proc.poll() is None:
    proc.terminate()
    try:proc.wait(timeout=3)
    except subprocess.TimeoutExpired:proc.kill();proc.wait()
   out.close()
  stack.callback(finish);return proc
 tela=child([str(p/"tela"),"serve","--listen","127.0.0.1:"+str(t)])
 comfy=child(["/usr/bin/python3",str(p/"main.py"),"--port",str(c)])
 env={**{k:v for k,v in os.environ.items() if not k.startswith(("COMFYUI2API_", "MEDIA_ENGINE_"))},"COMFYUI2API_LAUNCH_TELA_EXE":str(p/"tela"),"COMFYUI2API_LAUNCH_COMFYUI_EXE":"/usr/bin/python3","COMFYUI2API_LAUNCH_COMFYUI_ROOT":str(p),"COMFYUI2API_TELA_URL":"http://127.0.0.1:"+str(t)}
 gateway=child(["node","dist/cli/serve.js","serve","--port",str(g),"--comfy","http://127.0.0.1:"+str(c),"--data-dir",str(p/"data")],env,str(root))
 url="http://127.0.0.1:"+str(g)
 wait(lambda:get(url+"/health")); print("both running and gateway alive",flush=True)
 for a in get(url+"/api/local-engines")["data"]: assert a["phase"]=="online" and a["manualStopAvailable"] and not a["managed"],a
 # The two engine processes have live jobs; add three gateway receipts per endpoint.
 env.update(TEST_T=str(t),TEST_C=str(c),TEST_D=str(p/"data"))
 subprocess.run(["node","--input-type=module","-e","""
import {createEngine} from './dist/server/engine.js';import {pinLocalTask} from './dist/runtime/manual-stop-fence.js';
const e=createEngine({dirs:{dataDir:process.env.TEST_D}});
for(const [driver,port] of [['tela',process.env.TEST_T],['comfyui',process.env.TEST_C]])for(const phase of ['prepare','queue','execute']){
 const id=driver+'-'+phase;e.tasks.create(id,driver==='tela'?'tela:video':'workflow',{},{});if(phase==='execute')e.tasks.update(id,{status:'running'});pinLocalTask(e.tasks,id,driver,'http://127.0.0.1:'+port);
}e.close();"""],cwd=str(root),env=env,check=True)
 def receipts(driver):
  with sqlite3.connect(str(p/"data"/"comfyui2api.sqlite")) as db:return [r[0] for r in db.execute("SELECT status FROM tasks WHERE id LIKE ?",(driver+"-%",))]
 with sync_playwright() as pw:
  b=pw.chromium.launch(executable_path=os.getenv("MANUAL_TEST_CHROMIUM"),headless=True,args=["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"])
  page=b.new_page(viewport={"width":1280,"height":850}); notes=[]
  page.on("response",lambda res:notes.append((res.request.method,res.url.split(url)[-1],res.status)) if "/manual-stop" in res.url else None)
  page.on("pageerror",lambda err:print("PAGE ERROR",str(err),flush=True))
  page.goto(url,wait_until="domcontentloaded")
  for name,proc,peer in [("Tela",tela,comfy),("ComfyUI",comfy,None)]:
   page.get_by_role("button",name=name+" · 在线",exact=True).click(timeout=15000)
   page.get_by_role("button",name=re.compile(r"^关\s*闭$")).click(timeout=7500)
   dialog=page.get_by_role("dialog")
   dialog.get_by_text("这是单独启动的本机引擎。",exact=False).wait_for()
   assert proc.poll() is None;dialog.get_by_role("button",name=re.compile(r"^返\s*回$")).click()
   dialog.wait_for(state="hidden", timeout=5000)
   assert proc.poll() is None and sorted(receipts(name.lower()))==['queued','queued','running']
   if not(page.get_by_role("button",name=re.compile(r"^关\s*闭$")).is_visible()):page.get_by_role("button",name=name+" · 在线",exact=True).click()
   page.get_by_role("button",name=re.compile(r"^关\s*闭$")).click(timeout=7500)
   dialog=page.get_by_role("dialog");dialog.get_by_role("button",name=re.compile(r"^关\s*闭$")).click()
   page.get_by_role("button",name=name+" · 离线",exact=True).wait_for(timeout=15000)
   assert proc.poll() is not None
   assert receipts(name.lower())==['cancelled']*3
   if peer is not None: assert peer.poll() is None and 'running' in receipts("comfyui")
   print(name,"browser confirmed stopped, peer unaffected",flush=True)
   if page.get_by_role("button",name=name+" · 离线",exact=True).get_attribute("aria-expanded")=="true":page.get_by_role("button",name=name+" · 离线",exact=True).click()
  for name in ["comfyui","tela"]:
   assert notes.count(("POST","/api/local-engines/"+name+"/manual-stop-preview",200))==2
   assert notes.count(("POST","/api/local-engines/"+name+"/manual-stop",200))==1
  print("browser HTTP",notes,flush=True);b.close()
