// User-operated, disposable source check. No app/website bridge, debug port,
// arbitrary scripting, normal browser profile or automatic challenge solving.
// The native owner must establish the AppContainer and job before this runs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class LvlSourceWebView {
    const int MaxBody=4*1024*1024,MaxRequest=64*1024;
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr buffer,int size,out int returned);
    static int TokenValue(IntPtr token,int kind) {
        int size;GetTokenInformation(token,kind,IntPtr.Zero,0,out size);
        if(size<4)return -1;
        IntPtr ptr=Marshal.AllocHGlobal(size);
        try{return GetTokenInformation(token,kind,ptr,size,out size)?Marshal.ReadInt32(ptr):-1;}
        finally{Marshal.FreeHGlobal(ptr);}
    }
    static bool Restricted() {
        IntPtr token;if(!OpenProcessToken(GetCurrentProcess(),8,out token))return false;
        try{return TokenValue(token,29)==1&&TokenValue(token,30)==0;}
        finally{CloseHandle(token);}
    }
    static bool SameOrigin(string value,Uri target) {
        Uri uri;
        return Uri.TryCreate(value,UriKind.Absolute,out uri)&&uri.Scheme=="https"&&
            uri.Port==443&&uri.UserInfo.Length==0&&String.Equals(uri.IdnHost,target.IdnHost,StringComparison.OrdinalIgnoreCase);
    }
    static async Task Witness(CoreWebView2Environment env,CoreWebView2 core,NamedPipeClientStream pipe) {
        var ids=env.GetProcessInfos().Select(p=>p.ProcessId).Distinct().ToArray();
        if(ids.Length<1||ids.Length>128)throw new Exception("Invalid process inventory");
        using(var writer=new BinaryWriter(pipe,Encoding.UTF8,true)){
            writer.Write((int)core.BrowserProcessId);writer.Write(ids.Length);
            foreach(int id in ids)writer.Write(id);
            writer.Flush();
        }
        if(await Task.Run(()=>pipe.ReadByte())!=1)throw new Exception("Native owner did not admit WebView");
    }
    static JavaScriptSerializer Serializer() {
        return new JavaScriptSerializer {MaxJsonLength=6*1024*1024,RecursionLimit=16};
    }
    static string Field(Dictionary<string,object> data,string name) {
        object value;return data.TryGetValue(name,out value)?value as string:null;
    }
    static int Integer(Dictionary<string,object> data,string name) {
        object value;return data.TryGetValue(name,out value)&&value is int?(int)value:-1;
    }
    static bool HeaderValue(string value) {
        return value!=null&&value.Length<=2048&&value.IndexOfAny(new[]{'\r','\n','\0'})<0;
    }
    // The only production script is this fixed, ordinary same-origin fetch.
    // The browser keeps its own cookies and UA. No credentials are exported,
    // no challenge is solved automatically, and no page can call LVL.
    // Provider-controlled response data is untrusted, just like direct HTTP.
    static async Task<Dictionary<string,object>> Fetch(CoreWebView2 core,Uri target,
        Dictionary<string,object> request,Func<bool> closing) {
        var json=Serializer();
        var url=Field(request,"url");var method=Field(request,"method");var body=Field(request,"body")??"";
        int limit=Integer(request,"maxBytes");Uri parsed;
        if(url==null||url.Length>2048||!SameOrigin(url,target)||!Uri.TryCreate(url,UriKind.Absolute,out parsed)||
            parsed.Fragment.Length!=0||(method!="GET"&&method!="POST")||limit<1||limit>MaxBody||
            Encoding.UTF8.GetByteCount(body)>MaxRequest||(method=="GET"&&body.Length!=0)||!SameOrigin(core.Source,target))
            throw new Exception("Source request scope refused");
        object rawHeaders;
        if(!request.TryGetValue("headers",out rawHeaders))throw new Exception("Source headers missing");
        var headers=rawHeaders as Dictionary<string,object>;
        var allowed=new HashSet<string>(new[]{"accept","content-type","x-requested-with","x-integrity-token"},StringComparer.OrdinalIgnoreCase);
        if(headers==null||headers.Count>allowed.Count)throw new Exception("Invalid source headers");
        foreach(var header in headers)if(!allowed.Contains(header.Key)||!HeaderValue(header.Value as string))throw new Exception("Source header refused");
        var safe=new {url=parsed.AbsoluteUri,method=method,body=body,headers=headers,maxBytes=limit,
            origin=target.GetLeftPart(UriPartial.Authority)};
        string key="__lvl_source_"+Guid.NewGuid().ToString("N");
        string k=json.Serialize(key),args=json.Serialize(safe);
        string script="(()=>{const k="+k+",r="+args+";"+
            "if(location.origin!==r.origin)return false;"+
            "const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),20000);"+
            "(async()=>{try{const response=await fetch(r.url,{method:r.method,headers:r.headers,"+
            "body:r.method==='POST'?r.body:undefined,credentials:'same-origin',mode:'same-origin',"+
            "redirect:'error',cache:'no-store',signal:ac.signal});"+
            "if(new URL(response.url).origin!==r.origin)throw Error('origin');"+
            "const reader=response.body&&response.body.getReader();let length=0,binary='';"+
            "if(reader)for(;;){const next=await reader.read();if(next.done)break;"+
            "length+=next.value.length;if(length>r.maxBytes){await reader.cancel();throw Error('size');}"+
            "for(let i=0;i<next.value.length;i+=8192)binary+=String.fromCharCode.apply(null,next.value.subarray(i,i+8192));}"+
            "const h={};for(const n of ['content-type','server','cf-mitigated','retry-after']){const v=response.headers.get(n);if(v!==null)h[n]=v;}"+
            "window[k]={status:response.status,url:response.url,headers:h,body:btoa(binary)};"+
            "}catch(e){window[k]={error:'Source request failed or exceeded its limit'};}finally{clearTimeout(timer);}})();return true;})()";
        if(await core.ExecuteScriptAsync(script)!="true")throw new Exception("Source request did not start");
        var clock=Stopwatch.StartNew();
        Dictionary<string,object> reply=null;
        try {
            while(!closing()&&clock.ElapsedMilliseconds<24000) {
                string raw=await core.ExecuteScriptAsync("window["+k+"]||null");
                if(raw!="null") {
                    if(raw.Length>6*1024*1024)throw new Exception("Source response exceeded its limit");
                    var value=json.Deserialize<Dictionary<string,object>>(raw);
                    if(value==null||value.ContainsKey("error"))throw new Exception("Source request failed or exceeded its limit");
                    int status=Integer(value,"status");string actual=Field(value,"url"),encoded=Field(value,"body");
                    Uri actualUri;
                    if(status<100||status>599||!SameOrigin(actual,target)||!Uri.TryCreate(actual,UriKind.Absolute,out actualUri)||
                        actualUri.AbsoluteUri!=parsed.AbsoluteUri||encoded==null||encoded.Length>((limit+2)/3)*4)
                        throw new Exception("Invalid source response");
                    // Validate the actual decoded size before sending any data
                    // to the trusted owner; do not pass page-supplied metadata.
                    if(Convert.FromBase64String(encoded).Length>limit)throw new Exception("Source response too large");
                    object responseHeaders;value.TryGetValue("headers",out responseHeaders);
                    var received=responseHeaders as Dictionary<string,object>;
                    var clean=new Dictionary<string,string>();
                    foreach(string name in new[]{"content-type","server","cf-mitigated","retry-after"}) {
                        if(received==null)break;string v=Field(received,name);if(HeaderValue(v))clean[name]=v;
                    }
                    reply=new Dictionary<string,object>{{"status",status},{"url",actualUri.AbsoluteUri},{"headers",clean},{"body",encoded}};
                    break;
                }
                await Task.Delay(100);
            }
        }catch{}
        if(!closing())try{await core.ExecuteScriptAsync("delete window["+k+"]");}catch{}
        if(reply==null)throw new Exception("Source request failed or expired");
        return reply;
    }
    static async Task Serve(CoreWebView2 core,Uri target,NamedPipeClientStream command,Func<bool> closing) {
        var json=Serializer();
        using(var reader=new StreamReader(command,new UTF8Encoding(false,true),false,8192,true))
        using(var writer=new StreamWriter(command,new UTF8Encoding(false),8192,true){AutoFlush=true,NewLine="\n"}) {
            writer.WriteLine("{\"native\":\"session-ready\"}");
            while(!closing()) {
                string line=await Task.Run(()=>reader.ReadLine());
                if(line==null)return;
                if(line.Length>131072||!line.StartsWith("REQUEST ",StringComparison.Ordinal))throw new Exception("Invalid source request");
                var request=json.Deserialize<Dictionary<string,object>>(new UTF8Encoding(false,true).GetString(Convert.FromBase64String(line.Substring(8))));
                int id=request==null?-1:Integer(request,"id");if(id<1)throw new Exception("Invalid source request identity");
                Dictionary<string,object> reply;
                try{reply=await Fetch(core,target,request,closing);}
                catch{reply=new Dictionary<string,object>{{"error","Source request failed or was refused"}};}
                reply["native"]="response";reply["id"]=id;
                if(!closing())writer.WriteLine(json.Serialize(reply));
            }
        }
    }
    // Fixed diagnostic only, on the exact controlled Example Domain page.
    // The test harness owns the ephemeral IPv4/IPv6 TCP and UDP listeners.
    // No user/site script, hostname or arbitrary target is accepted.
    static async Task Canary(CoreWebView2 core,int port,Func<bool> closing) {
        string script="(()=>{const port="+port+",jobs=[];let attempted=0;"+
            "const wait=(ms)=>new Promise(r=>setTimeout(r,ms));"+
            "for(const host of ['127.0.0.1','[::1]','localhost']){"+
            "for(const scheme of ['http','https']){const url=scheme+'://'+host+':'+port+'/lvl-canary';"+
            "attempted++;jobs.push(fetch(url,{mode:'no-cors',cache:'no-store'}).then(()=>true,()=>false));"+
            "attempted++;const i=new Image();i.src=url+'?image';jobs.push(new Promise(r=>{i.onload=()=>r(true);i.onerror=()=>r(false);setTimeout(()=>r(false),2500)}));}"+
            "attempted++;jobs.push(new Promise(r=>{try{const s=new WebSocket('wss://'+host+':'+port+'/lvl-canary');s.onopen=()=>{s.close();r(true)};s.onerror=()=>r(false);setTimeout(()=>{s.close();r(false)},2500)}catch(e){r(false)}}));"+
            "}"+
            "attempted++;try{const pc=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:'+port}]});pc.createDataChannel('canary');"+
            "jobs.push(pc.createOffer().then(o=>pc.setLocalDescription(o)).then(()=>wait(2500)).then(()=>{pc.close();return false},()=>{pc.close();return false}));}catch(e){}"+
            "window.__lvl_canary_result=null;Promise.race([Promise.all(jobs).then(r=>r.some(Boolean)),wait(4000).then(()=>false)]).then(reached=>window.__lvl_canary_result={attempted,reached});return true;})()";
        if(await core.ExecuteScriptAsync(script)!="true")throw new Exception("Controlled canary did not start");
        var timer=Stopwatch.StartNew();
        while(!closing()&&timer.ElapsedMilliseconds<6500) {
            string value=await core.ExecuteScriptAsync("window.__lvl_canary_result");
            if(value!="null") {
                var result=Serializer().Deserialize<Dictionary<string,object>>(value);
                if(Integer(result,"attempted")!=16||!result.ContainsKey("reached")||!(result["reached"] is bool)|| (bool)result["reached"])
                    throw new Exception("Controlled canary failed");
                return;
            }
            await Task.Delay(100);
        }
        throw new Exception("Controlled canary timed out");
    }
    [STAThread] static int Main(string[] args) {
        int port;Uri target;
        if((args.Length<4||args.Length>6)||!Int32.TryParse(args[0],out port)||port<1||port>65535||!Restricted())return 3;
        if(args[3]!="manual"&&args[3]!="probe")return 3;
        bool probe=args[3]=="probe";
        try {
            if(!Uri.TryCreate(Encoding.UTF8.GetString(Convert.FromBase64String(args[2])),UriKind.Absolute,out target)
                ||target.Scheme!="https"||target.Port!=443||target.UserInfo.Length!=0||target.AbsolutePath!="/"||
                target.Query.Length!=0||target.Fragment.Length!=0||target.HostNameType!=UriHostNameType.Dns)return 3;
        } catch {return 3;}
        if(probe&&target.AbsoluteUri!="https://example.com/")return 3;
        int canary=0,count=args.Length;
        if(args[count-1].StartsWith("canary-",StringComparison.Ordinal)) {
            if(!probe||!Int32.TryParse(args[count-1].Substring(7),out canary)||canary<49152||canary>65535)return 3;
            count--;
        }
        if(count!=4&&count!=5)return 3;
        bool session=count==5;
        int result=2;bool closing=false,checking=false,loaded=false,afterLoad=false,probeTitle=false,activeSession=false;
        ulong navigationId=0;
        Application.EnableVisualStyles();
        using(var witness=new NamedPipeClientStream(".",args[1],PipeDirection.InOut))
        using(var command=session?new NamedPipeClientStream(".",args[4],PipeDirection.InOut,PipeOptions.Asynchronous):null)
        using(var form=new Form {Text="LVL source check — "+target.IdnHost,Width=920,Height=700,
            MinimumSize=new Size(480,360),ShowInTaskbar=!probe,Opacity=probe?0:1,StartPosition=FormStartPosition.CenterScreen})
        using(var view=new WebView2 {Dock=DockStyle.Fill})
        using(var bar=new Panel {Dock=DockStyle.Top,Height=64,BackColor=Color.Black})
        using(var label=new Label {Dock=DockStyle.Fill,ForeColor=Color.White,Padding=new Padding(12,8,8,6),
            Text=target.IdnHost+"\r\nComplete the site's check yourself, then select Done. Do not enter account credentials."})
        using(var done=new Button {Dock=DockStyle.Right,Width=100,Text="Done",Enabled=false,FlatStyle=FlatStyle.Flat,
            ForeColor=Color.White,BackColor=Color.FromArgb(35,35,35)})
        using(var heartbeat=new Timer {Interval=2000})
        using(var expiry=new Timer {Interval=285000}) {
            witness.Connect(3000);
            if(session)command.Connect(3000);
            bar.Controls.Add(label);bar.Controls.Add(done);
            form.Controls.Add(view);form.Controls.Add(bar);
            form.FormClosing+=delegate{closing=true;heartbeat.Stop();expiry.Stop();};
            expiry.Tick+=delegate{result=4;form.Close();};
            form.Shown+=async delegate {
                expiry.Start();
                try {
                    var options=new CoreWebView2EnvironmentOptions("--proxy-server=http://127.0.0.1:"+port+
                        " --proxy-bypass-list=<-loopback --disable-background-networking --disable-quic --disable-component-update");
                    string root=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"webview-profile");
                    var env=await CoreWebView2Environment.CreateAsync(null,root,options);
                    if(closing)return;
                    await view.EnsureCoreWebView2Async(env);
                    if(closing)return;
                    var core=view.CoreWebView2;
                    Func<Task> complete=async ()=>{
                        if(!loaded||!afterLoad||closing||activeSession||!SameOrigin(core.Source,target))return;
                        if(!session){result=0;form.Close();return;}
                        activeSession=true;done.Enabled=false;form.Hide();
                        try{await Serve(core,target,command,()=>closing);}
                        catch{}
                        if(!closing){result=2;form.Close();}
                    };
                    done.Click+=async delegate{if(!checking)await complete();};
                    core.Settings.AreHostObjectsAllowed=false;
                    core.Settings.IsWebMessageEnabled=false;
                    core.Settings.AreDevToolsEnabled=false;
                    core.Settings.AreBrowserAcceleratorKeysEnabled=false;
                    core.Settings.AreDefaultScriptDialogsEnabled=false;
                    core.Settings.AreDefaultContextMenusEnabled=false;
                    core.Settings.IsGeneralAutofillEnabled=false;
                    core.Settings.IsPasswordAutosaveEnabled=false;
                    core.NewWindowRequested+=(s,e)=>e.Handled=true;
                    core.DownloadStarting+=(s,e)=>e.Cancel=true;
                    core.PermissionRequested+=(s,e)=>e.State=CoreWebView2PermissionState.Deny;
                    core.LaunchingExternalUriScheme+=(s,e)=>e.Cancel=true;
                    core.NavigationStarting+=(s,e)=>{
                        if(activeSession||!SameOrigin(e.Uri,target)) {
                            e.Cancel=true;
                            label.Text=target.IdnHost+"\r\nNavigation outside this source was blocked.";
                        } else {navigationId=e.NavigationId;loaded=false;afterLoad=false;probeTitle=false;done.Enabled=false;}
                    };
                    core.FrameNavigationStarting+=(s,e)=>{
                        Uri frame;
                        if(e.Uri!="about:blank"&&(!Uri.TryCreate(e.Uri,UriKind.Absolute,out frame)||
                            frame.Scheme!="https"||frame.Port!=443||frame.UserInfo.Length!=0))e.Cancel=true;
                    };
                    core.ProcessFailed+=(s,e)=>{if(!closing){result=5;form.Close();}};
                    core.NavigationCompleted+=async (s,e)=>{
                        if(closing||activeSession||e.NavigationId!=navigationId)return;
                        // A loaded document is not a passed provider check. The
                        // native Done button records only explicit user closure.
                        loaded=SameOrigin(core.Source,target)&&
                            (e.IsSuccess||e.HttpStatusCode>=400);
                        done.Enabled=loaded&&afterLoad&&!checking;
                        if(probe) {
                            try {
                                if(!e.IsSuccess||await core.ExecuteScriptAsync("document.title")!="\"Example Domain\"")
                                    throw new Exception("Controlled page failed");
                                if(canary!=0)await Canary(core,canary,()=>closing);
                                if(e.NavigationId==navigationId)probeTitle=true;
                            }catch{result=6;form.Close();return;}
                        }
                    };
                    heartbeat.Tick+=async delegate {
                        if(closing||checking)return;
                        checking=true;done.Enabled=false;
                        try {
                            ulong observed=navigationId;bool wasLoaded=loaded;
                            await Witness(env,core,witness);
                            if(wasLoaded&&loaded&&observed==navigationId)afterLoad=true;
                            if(probe&&loaded&&probeTitle&&!activeSession) {
                                checking=false;
                                // Do not await the session's lifetime from the
                                // heartbeat; independent witnesses must continue.
                                var completed=complete();
                            }
                        }catch{if(!closing){result=7;form.Close();}}
                        finally{checking=false;if(!closing)done.Enabled=loaded&&afterLoad&&!activeSession;}
                    };
                    await Witness(env,core,witness);
                    if(closing)return;
                    heartbeat.Start();
                    core.Navigate(target.AbsoluteUri);
                }catch{if(!closing){result=8;form.Close();}}
            };
            Application.Run(form);
        }
        return result;
    }
}
