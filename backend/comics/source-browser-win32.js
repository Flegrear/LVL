// Native AppContainer owner + private DevTools pipe. The browser is launched
// only by an explicit verification request; ordinary source fetches stay Node.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrowserEgressGateway } from "./source-browser-egress.js";

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..");
const failure=(message,code="source-browser-unavailable")=>Object.assign(new Error(message),{status:503,code});
export function sourceSandboxExecutable(root=ROOT,platform=process.platform) {
  if(platform!=="win32")return null;
  for(const relative of ["source-browser/LVL-SourceSandbox.exe","build/source-browser/LVL-SourceSandbox.exe"]) {
    const file=path.join(root,relative);
    try{if(fs.statSync(file).isFile())return file;}catch{}
  }
  return null;
}

export function installedSourceBrowser(env=process.env,platform=process.platform) {
  if(platform!=="win32")return null;
  for(const root of [env["ProgramFiles(x86)"],env.ProgramW6432,env.ProgramFiles].filter(Boolean))
    for(const relative of ["Microsoft/Edge/Application/msedge.exe","Google/Chrome/Application/chrome.exe","BraveSoftware/Brave-Browser/Application/brave.exe"]) {
      const file=path.join(root,relative);
      try{if(fs.statSync(file).isFile())return file;}catch{}
    }
  return null;
}

export async function startNativeSourceSession({
  helper=sourceSandboxExecutable(),executable=installedSourceBrowser(),mode="visible",
  gatewayFactory=createBrowserEgressGateway,spawnImpl=spawn,
}={}) {
  if(!helper||!executable)throw failure("The isolated source browser is not installed");
  if(mode!=="visible"&&mode!=="headless")throw failure("Invalid source browser mode");
  const gateway=gatewayFactory();
  const info=await gateway.start();
  let child;
  try{child=spawnImpl(helper,["--owner"],{windowsHide:true,stdio:["pipe","pipe","pipe"]});}
  catch(error){await gateway.stop();throw error;}
  let sequence=0,closed=false,closing=null,readyValue=null,cleanupValue=null;
  const pending=new Map();
  const errors=[];
  let readyResolve,readyReject,exitResolve;
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});
  const exited=new Promise(resolve=>{exitResolve=resolve;});
  const rejectAll=error=>{
    for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(error);}
    pending.clear();
  };
  const die=error=>{
    readyReject(error);
    rejectAll(error);
  };
  child.once("error",error=>{die(error);exitResolve({code:null,error:error.message});});
  child.once("exit",()=>{
    closed=true;
    die(failure("The isolated source browser closed"));
    void gateway.stop();
  });
  child.once("close",(code,signal)=>exitResolve({code,signal}));
  child.stdin.on("error",error=>die(error));
  child.stderr.on("data",chunk=>{
    // Native diagnostics only. Do not persist site cookies or CDP payloads.
    if(errors.length<8)errors.push(String(chunk).slice(0,500));
  });
  const reader=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
  reader.on("line",line=>{
    let message;
    try{message=JSON.parse(line);}catch{die(failure("Malformed source browser message"));return;}
    if(message.native==="ready"){
      if(readyValue){die(failure("Repeated source browser readiness"));return;}
      readyValue=message;readyResolve(message);return;
    }
    if(message.native==="closed"){cleanupValue=message;return;}
    const entry=pending.get(message.id);
    if(!entry)return; // Browser events are not commands to LVL.
    pending.delete(message.id);clearTimeout(entry.timer);
    if(message.error)entry.reject(failure(String(message.error.message||"Browser request failed").slice(0,300)));
    else entry.resolve(message.result||{});
  });
  reader.on("error",error=>die(error));
  const stop=()=>{
    if(closing)return closing;
    closing=(async()=>{
      await gateway.stop();
      rejectAll(failure("The isolated source browser stopped"));
      if(!closed){
        try{child.stdin.end("STOP\n");}catch{}
        const timer=setTimeout(()=>{if(!closed)try{child.kill();}catch{}},4000);
        timer.unref?.();
        try{await exited;}finally{clearTimeout(timer);}
      }else await exited;
      reader.close();
      return {closed:true,profileRemoved:cleanupValue?.profileRemoved===true};
    })();
    return closing;
  };
  const call=(method,params={},sessionId=undefined,{timeoutMs=15000}={})=>{
    if(closed||closing||!readyValue)return Promise.reject(failure("The isolated source browser is not ready"));
    if(pending.size>=16)return Promise.reject(failure("The isolated source browser is busy","source-browser-busy"));
    const id=++sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        pending.delete(id);reject(failure("The isolated source browser timed out","source-browser-timeout"));
        void stop();
      },Math.max(1000,Math.min(timeoutMs,120000)));
      pending.set(id,{resolve,reject,timer});
      try{
        child.stdin.write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+"\n",error=>{
          if(!error)return;
          const entry=pending.get(id);if(!entry)return;
          pending.delete(id);clearTimeout(timer);reject(error);void stop();
        });
      }catch(error){pending.delete(id);clearTimeout(timer);reject(error);void stop();}
    });
  };
  const timeout=setTimeout(()=>readyReject(failure("The isolated source browser did not start")),15000);
  try{
    child.stdin.write([String(info.port),info.password,Buffer.from(executable).toString("base64"),mode].join("\n")+"\n");
    await ready;
    const version=await call("Browser.getVersion");
    if(!version.product||!version.protocolVersion)throw failure("Source browser DevTools pipe did not initialize");
    return Object.freeze({call,stop,exited,version,native:readyValue,running:()=>!closed&&!closing,diagnostics:()=>errors.slice()});
  }catch(error){
    await stop();
    if(errors.length)error.message+=" ("+errors.join(" ").trim().slice(0,300)+")";
    throw error;
  }finally{clearTimeout(timeout);}
}
