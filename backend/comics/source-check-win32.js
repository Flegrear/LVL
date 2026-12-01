// Explicit, user-operated verification session candidate. The same native
// WebView host runs the controlled diagnostic. No CDP, page bridge or normal
// browser session is used. This module does not launch anything on import.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { checkUrl } from "./remote-fetch.js";
import { createBrowserEgressGateway } from "./source-browser-egress.js";

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..");
const unavailable=message=>Object.assign(new Error(message),{status:503,code:"source-check-unavailable"});
const FILES=["LVL-SourceSandbox.exe","LVL-SourceWebView.exe","Microsoft.Web.WebView2.Core.dll",
  "Microsoft.Web.WebView2.WinForms.dll","WebView2Loader.dll"];
const MAX_BODY=4*1024*1024,MAX_REQUEST=64*1024;
const REQUEST_HEADERS=new Set(["accept","content-type","x-requested-with","x-integrity-token"]);
const RESPONSE_HEADERS=new Set(["content-type","server","cf-mitigated","retry-after"]);
const headerValue=value=>typeof value==="string"&&value.length<=2048&&!/[\r\n\0]/.test(value);
const refused=()=>Object.assign(new Error("The isolated source request failed or was refused"),{status:502,code:"blocked"});

export function windowsCheckBundle(root=ROOT,platform=process.platform) {
  if(platform!=="win32")return null;
  for(const relative of ["runtime/source-browser","build/source-browser"]) {
    const dir=path.join(root,relative);
    if(FILES.every(name=>{try{return fs.lstatSync(path.join(dir,name)).isFile();}catch{return false;}}))
      return path.join(dir,FILES[0]);
  }
  return null;
}

// The trusted caller supplies the already-authorized favorite's origin;
// this is validation, not a grant of source/repository authority.
export function sourceCheckOrigin(value) {
  const url=checkUrl(value);
  if(url.protocol!=="https:"||url.port||url.pathname!=="/"||url.search||url.hash||
      url.hostname.endsWith(".")||net.isIP(url.hostname.replace(/^\[|\]$/g,""))||
      !url.hostname.includes("."))throw unavailable("A source check requires its exact public HTTPS origin");
  return url.origin+"/";
}

// Only the exact admitted origin, ordinary GET/POST and the small set of
// source-engine headers. No cookies, auth headers, arbitrary scripts or
// cross-origin redirect credentials can enter this protocol.
export function sourceCheckRequest(origin,input,options={}) {
  const url=checkUrl(input);
  if(url.origin!==new URL(origin).origin||url.hash||url.href.length>2048||options.cookies||options.migration)
    throw refused();
  const method=options.method||(options.form||options.json!==undefined?"POST":"GET");
  const body=options.form?new URLSearchParams(options.form).toString():
    options.json!==undefined?JSON.stringify(options.json):options.body??"";
  if(!["GET","POST"].includes(method)||typeof body!=="string"||Buffer.byteLength(body)>MAX_REQUEST||
      (method==="GET"&&body.length))throw refused();
  const headers={accept:options.accept||"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"};
  if(method==="POST")headers["content-type"]=options.form?"application/x-www-form-urlencoded; charset=UTF-8":
    options.json!==undefined?"application/json":options.contentType||"text/plain;charset=UTF-8";
  for(const [name,value] of Object.entries(options.headers||{})) {
    const key=name.toLowerCase();
    // Browser generates its own same-origin Origin/Referer. Never forward
    // arbitrary caller credentials or spoof a third-party origin.
    if(key==="origin"&&value===url.origin)continue;
    if(!REQUEST_HEADERS.has(key)||!headerValue(value))throw refused();
    headers[key]=value;
  }
  if(!Object.values(headers).every(headerValue))throw refused();
  const maxBytes=Math.max(1,Math.min(MAX_BODY,Number(options.maxBytes)||MAX_BODY,Number(options.maxDecodedBytes)||MAX_BODY));
  return {url:url.href,method,body,headers,maxBytes:Math.floor(maxBytes)};
}

function responseOf(message,request) {
  if(message.error!==undefined)throw refused();
  if(!Number.isInteger(message.status)||message.status<100||message.status>599||
      message.url!==request.url||typeof message.body!=="string"||
      message.body.length>Math.ceil(request.maxBytes/3)*4||!message.headers||
      typeof message.headers!=="object"||Array.isArray(message.headers))throw refused();
  const buffer=Buffer.from(message.body,"base64");
  if(buffer.length>request.maxBytes||buffer.toString("base64")!==message.body)throw refused();
  const headers={};
  for(const [key,value] of Object.entries(message.headers)) {
    if(!RESPONSE_HEADERS.has(key)||!headerValue(value))throw refused();
    headers[key]=value;
  }
  return {status:message.status,ok:message.status>=200&&message.status<300,url:message.url,headers,buffer,
    text:()=>buffer.toString("utf8"),json:()=>JSON.parse(buffer.toString("utf8"))};
}

export async function startWindowsSourceCheck({
  origin,helper=windowsCheckBundle(),probe=false,transport=false,probeCanaryPort=0,signal,
  gatewayFactory=createBrowserEgressGateway,spawnImpl=spawn,
  startupMs=25_000,lifetimeMs=300_000,retireMs=8_000,
}={}) {
  origin=sourceCheckOrigin(origin);
  if(probe&&origin!=="https://example.com/")throw unavailable("Invalid controlled source check origin");
  if(probeCanaryPort&&(!probe||!Number.isInteger(probeCanaryPort)||probeCanaryPort<49152||probeCanaryPort>65535))
    throw unavailable("Invalid controlled canary port");
  if(!helper)throw unavailable("The isolated source check is not installed");
  signal?.throwIfAborted();
  const gateway=gatewayFactory({sessionMs:lifetimeMs});
  let info,child;
  try {
    info=await gateway.start();
    signal?.throwIfAborted();
    child=spawnImpl(helper,["--owner"],{windowsHide:true,stdio:["pipe","pipe","pipe"]});
  } catch(error) {await gateway.stop();throw error;}

  let readySeen=false,sessionSeen=false,result=null,receipt=null,exited=false,stopping=false,
    problem=null,frame="",startTimer,lifetimeTimer,killTimer,gateClosing=null,gateFailed=false;
  let readyResolve,readyReject,sessionResolve,sessionReject,closedResolve,sequence=0,current=null;
  const decoder=new StringDecoder("utf8"),queue=[];
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});
  ready.catch(()=>{}); // the caller may cancel before it awaits readiness
  const sessionReady=new Promise((resolve,reject)=>{sessionResolve=resolve;sessionReject=reject;});
  sessionReady.catch(()=>{});
  const closed=new Promise(resolve=>{closedResolve=resolve;});
  function closeGate() {
    return gateClosing??=Promise.resolve().then(()=>gateway.stop()).catch(()=>{gateFailed=true;problem??="Gateway retirement failed";});
  }
  function settle(entry,error,value) {
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort",entry.abort);
    if(current===entry)current=null;
    const at=queue.indexOf(entry);if(at>=0)queue.splice(at,1);
    if(error)entry.reject(error);else entry.resolve(value);
  }
  function rejectRequests(error) {
    if(current)settle(current,error);
    for(const entry of [...queue])settle(entry,error);
  }
  function sendNext() {
    if(stopping||exited||!sessionSeen||current||!queue.length)return;
    current=queue.shift();
    const entry=current;
    try{
      const payload=Buffer.from(JSON.stringify({...entry.request,id:entry.id})).toString("base64");
      if(payload.length+8>131072)throw refused();
      child.stdin.write("REQUEST "+payload+"\n",error=>{if(error&&!exited&&!stopping)fail("Source request control failed");});
    }catch{fail("Source request control failed");}
  }
  function request(input,options={}) {
    try {
      if(!transport||!sessionSeen||stopping||exited||result!==null||receipt||queue.length>=8||sequence>=1000000)throw refused();
      options.signal?.throwIfAborted();
      const body=sourceCheckRequest(origin,input,options);
      return new Promise((resolve,reject)=>{
        const entry={id:++sequence,request:body,resolve,reject,signal:options.signal};
        entry.abort=()=>{
          if(current===entry){fail("Active source request was cancelled");return;}
          settle(entry,entry.signal?.reason||refused());
        };
        entry.timer=setTimeout(()=>{
          if(current===entry)fail("Source request timed out");
          else settle(entry,refused());
        },Math.max(1,Math.min(30_000,Number(options.timeoutMs)||30_000)));
        queue.push(entry);
        entry.signal?.addEventListener("abort",entry.abort,{once:true});
        if(entry.signal?.aborted)entry.abort();else sendNext();
      });
    }catch(error){return Promise.reject(error);}
  }
  function stop(reason="Source check cancelled") {
    if(!stopping&&!exited) {
      stopping=true;problem??=reason;
      readyReject(unavailable(problem));
      sessionReject(unavailable(problem));
      rejectRequests(unavailable(problem));
      void closeGate();
      try{child.stdin.end("STOP\n");}catch{}
      killTimer=setTimeout(()=>{
        if(!exited)try{child.kill();}catch{}
      },retireMs);
    }
    return closed;
  }
  function fail(reason) {problem??=reason;void stop(problem);}
  function receive(line) {
    if(exited)return;
    let message;
    try{message=JSON.parse(line);}catch{fail("Malformed native source check receipt");return;}
    if(!message||typeof message!=="object"){fail("Invalid native source check receipt");return;}
    if(stopping&&message.native!=="closed")return;
    if(message.native==="check-ready"&&!readySeen&&result===null&&!receipt) {
      readySeen=true;clearTimeout(startTimer);readyResolve();return;
    }
    if(message.native==="session-ready"&&transport&&readySeen&&!sessionSeen&&result===null&&!receipt) {
      sessionSeen=true;sessionResolve();return;
    }
    if(message.native==="response"&&transport&&sessionSeen&&current&&message.id===current.id&&!receipt) {
      const entry=current;
      if(typeof message.error==="string"&&message.error.length<=200)settle(entry,refused());
      else {
        try{settle(entry,null,responseOf(message,entry.request));}
        catch{fail("Invalid native source response");return;}
      }
      sendNext();return;
    }
    if(message.native==="check-result"&&readySeen&&result===null&&!receipt&&Number.isSafeInteger(message.exitCode)) {
      result=message.exitCode;return;
    }
    if(message.native==="closed"&&!receipt&&typeof message.jobDrained==="boolean"&&
       typeof message.profileRemoved==="boolean"&&Number.isSafeInteger(message.profileResult)) {
      receipt={jobDrained:message.jobDrained,profileRemoved:message.profileRemoved,profileResult:message.profileResult};
      return;
    }
    fail("Unexpected native source check receipt");
  }
  child.stdout.on("data",chunk=>{
    if(exited)return;
    frame+=decoder.write(chunk);
    const limit=transport?6*1024*1024:2048;
    let at;
    while((at=frame.indexOf("\n"))!==-1) {
      const line=frame.slice(0,at).replace(/\r$/,"");frame=frame.slice(at+1);
      if(line.length>limit){fail("Native source check receipt exceeded its limit");return;}
      if(line)receive(line);
    }
    if(frame.length>limit){fail("Native source check receipt exceeded its limit");frame="";}
  });
  child.stdout.on("error",()=>fail("Native source check output failed"));
  child.stderr.on("data",()=>{}); // no provider/page data in application logs
  child.stderr.on("error",()=>{});
  child.stdin.on("error",()=>{if(!exited&&!stopping&&result===null)fail("Native source check control failed");});
  const abort=()=>void stop("Source check cancelled");
  async function finish(code) {
    if(exited)return;
    exited=true;
    clearTimeout(startTimer);clearTimeout(lifetimeTimer);clearTimeout(killTimer);
    signal?.removeEventListener("abort",abort);
    await closeGate();
    frame+=decoder.end();
    const clean=!gateFailed&&receipt?.jobDrained===true&&receipt.profileRemoved===true&&receipt.profileResult===0;
    const completed=!problem&&!stopping&&readySeen&&result===0&&code===0&&clean&&!frame;
    if(!readySeen)readyReject(unavailable(problem||"The isolated source window could not start"));
    sessionReject(unavailable(problem||"The isolated source session closed"));
    rejectRequests(unavailable(problem||"The isolated source session closed"));
    closedResolve({manualCompleted:completed,clean:Boolean(clean),cancelled:stopping,
      error:completed?"":problem||(!clean?"Native source check cleanup was not proven":"Source check closed without completion")});
  }
  child.once("error",()=>{problem??="The isolated source window could not start";void finish(null);});
  child.once("close",code=>void finish(code));
  signal?.addEventListener("abort",abort,{once:true});
  startTimer=setTimeout(()=>fail("Native source check readiness timed out"),startupMs);
  lifetimeTimer=setTimeout(()=>fail("Native source check expired"),lifetimeMs);
  if(signal?.aborted)abort();
  else {
    try {
      const mode=transport?(probe?"webview-session-probe":"webview-session"):(probe?"webview-check-probe":"webview-check");
      child.stdin.write([info.port,info.password,probe?String(probeCanaryPort):"",mode,
        Buffer.from(origin).toString("base64")].join("\n")+"\n",error=>{
        if(error&&!exited&&!stopping)fail("Native source check control failed");
      });
    }catch{fail("Native source check control failed");}
  }
  return Object.freeze({origin,ready,sessionReady,closed,stop,request});
}
