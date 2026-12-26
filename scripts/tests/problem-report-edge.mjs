// Windows-only, opt-in desktop smoke. Uses temporary data/profile, a loopback
// LVL server and synthetic replies. No user library, credentials or media.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import {fileURLToPath, pathToFileURL} from "node:url";
const root=fileURLToPath(new URL("../../",import.meta.url));
const require=createRequire(path.join(root,"package.json"));
const pp=require("puppeteer-core");
const temp=fs.mkdtempSync(path.join(os.tmpdir(),"lvl-report-check-"));
const edge=process.env.LVL_SMOKE_BROWSER || path.join(process.env["ProgramFiles(x86)"],"Microsoft","Edge","Application","msedge.exe");
const wait=ms=>new Promise(r=>setTimeout(r,ms));
let child,browser;const checks=[];let mode="denied",sourceMode="empty";
const check=(name,assertion)=>{assertion();checks.push(name);};
try {
  const portPicker=net.createServer();await new Promise(r=>portPicker.listen(0,"127.0.0.1",r));
  const port=portPicker.address().port;await new Promise(r=>portPicker.close(r));const origin="http://127.0.0.1:"+port;
  const f=path.join(temp,"offline.mjs");
  fs.writeFileSync(f,`const fn=globalThis.fetch;globalThis.fetch=(u,o)=>["127.0.0.1","localhost","[::1]"].includes(new URL(u.url||u).hostname)?fn(u,o):Promise.resolve(new Response("test isolate",{status:503}));`);
  const env={...process.env,PORT:String(port),LANGUAGE_VIDEO_LEARNER_DATA_ROOT:path.join(temp,"data")};
  for(const k of ["SUBDL_API_KEY","SUBX_API_KEY","WYZIE_API_KEY","SUBSOURCE_API_KEY","LANGUAGE_VIDEO_LEARNER_UPDATE_BRIDGE"])delete env[k];
  child=spawn(process.execPath,["--import",pathToFileURL(f).href,"server.js"],{cwd:root,env,windowsHide:true,stdio:"ignore"});
  for(let i=0;i<150;i++){if(child.exitCode!==null)throw Error("fixture server exited");if(await fetch(origin+"/api/health").then(r=>r.ok).catch(()=>false))break;await wait(100);}
  browser=await pp.launch({headless:true,executablePath:edge,userDataDir:path.join(temp,"edge"),args:["--disable-background-networking","--disable-extensions","--no-first-run","--disable-sync","--mute-audio"]});
  const page=await browser.newPage();page.setDefaultTimeout(7500);
  const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
  await page.setViewport({width:1280,height:720});await page.setRequestInterception(true);
  const reply=(r,status,payload)=>r.respond({status,contentType:"application/json",body:JSON.stringify(payload)});
  const outgoing=[];let duringReport=false;
  page.on("request",r=>{
    const u=new URL(r.url());const local=u.origin===origin;
    if(duringReport)outgoing.push({method:r.method(),local,api:u.pathname});
    if(!local && !["data:","blob:","about:"].includes(u.protocol))return void r.abort().catch(()=>{});
    if(local&&u.pathname==="/api/subtitles/search"){
      if(mode==="denied")return void reply(r,502,{error:"synthetic-private-marker",providerFailures:[{provider:"Subdivx",status:401,details:"synthetic-private-marker"}]});
      if(mode==="empty")return void reply(r,200,{results:[],providers:["Subdivx"],providerFailures:[]});
      if(mode==="success")return void reply(r,200,{results:[{label:"Synthetic",provider:"Subdivx",language:"ES"}],providers:["Subdivx"]});
      if(mode==="lost")return void r.abort("connectionrefused");
    }
    if(local&&u.pathname==="/api/streams")return void (sourceMode==="error" ? reply(r,503,{error:"synthetic-private-marker"}) : reply(r,200,{streams:sourceMode==="row"?[{title:"synthetic-private-marker",provider:"Torrentio",peers:3}]:[]}));
    if(local&&u.pathname.startsWith("/api/")&&u.pathname!=="/api/health")return void reply(r,200,{});
    void r.continue().catch(()=>{});
  });
  await page.goto(origin,{waitUntil:"domcontentloaded"});
  const report=async selector=>{duringReport=true;await page.click(selector);await page.waitForFunction(()=>{const b=document.querySelector("#problem-report-panel [data-copy]");return !!b&&!b.disabled&&document.querySelector("#problem-report-json")?.value.startsWith("{")});
    const result=JSON.parse(await page.$eval("#problem-report-json",n=>n.value));duringReport=false;return result;};
  const back=()=>page.click("#problem-report-panel [data-report-back]");
  // Navigation uses LVL's installed settings, finder and source-flow entry points.
  await page.evaluate(async()=>{const m=await import("/frontend/app/navigation.js");m.switchView("settings");});
  let r=await report('[data-report-open="latest"]');
  check("healthy private Settings preview",()=>{assert.equal(r.surface,"app");assert.equal(r.backend,"responded");assert.equal(r.browser,"edge");assert.equal(r.os,"windows");assert.match(r.version,/^\d+\.\d+\.\d+$/);});
  check("detailed defaults checked and verified production Send action enabled",()=>{assert.equal(r.schema,"lvl.problem.v2");assert.equal(r.hardwareSource,"local-server");});
  const defaultDetail=await page.$eval("[data-report-detail]",el=>el.checked);assert.equal(defaultDetail,true);
  assert.equal(await page.$eval("[data-send]",el=>el.disabled),false);
  await page.click("[data-report-detail]");let minimal=JSON.parse(await page.$eval("#problem-report-json",el=>el.value));
  check("unchecking returns minimal v1 without hardware fields",()=>{assert.equal(minimal.schema,"lvl.problem.v1");for(const k of ["hardwareSource","cpuThreads","runtimeArch","osVersion","ram","decoderClass","encoderClass","encoderImplementation"])assert.equal(minimal[k],undefined);});
  await page.click("[data-report-detail]");assert.deepEqual(JSON.parse(await page.$eval("#problem-report-json",el=>el.value)),r);
  // Optional free text is previewed exactly, never sent or retained in invalid form.
  const desc="#problem-report-description";
  async function putNote(value){await page.$eval(desc,(el,v)=>{el.value=v;el.dispatchEvent(new Event("input",{bubbles:true}));},value);}
  await putNote("   Clicked Retry twice and playback stayed unavailable.  ");
  const note=JSON.parse(await page.$eval("#problem-report-json",el=>el.value));
  check("v3 optional note is canonical and detailed",()=>{assert.equal(note.schema,"lvl.problem.v3");assert.equal(note.detailLevel,"detailed");assert.equal(note.description,"Clicked Retry twice and playback stayed unavailable.");});
  await page.click("[data-report-detail]");const minimalNote=JSON.parse(await page.$eval("#problem-report-json",el=>el.value));
  check("minimal v3 keeps note but drops hardware diagnostics",()=>{assert.equal(minimalNote.detailLevel,"minimal");assert.equal(minimalNote.hardwareSource,undefined);assert.equal(minimalNote.description,note.description);});
  await putNote("email demo@example.invalid");check("sensitive note blocked before copy/send",()=>{});assert.equal(await page.$eval("#problem-report-json",el=>el.value),"");assert.equal(await page.$eval("[data-copy]",el=>el.disabled),true);
  await putNote("");await page.click("[data-report-detail]");assert.deepEqual(JSON.parse(await page.$eval("#problem-report-json",el=>el.value)),r);
  // Stub clipboard in this disposable tab so the test never overwrites the owner's clipboard.
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async s=>{window.__supportTestClipboard=s;}}}));
  await page.click("#problem-report-panel [data-copy]");
  const copied=await page.evaluate(()=>window.__supportTestClipboard);check("copy equals preview",()=>assert.equal(copied,JSON.stringify(r,null,2)));
  const downloadDir=path.join(temp,"downloads");fs.mkdirSync(downloadDir);
  const cdp=await page.createCDPSession();await cdp.send("Browser.setDownloadBehavior",{behavior:"allow",downloadPath:downloadDir});
  await page.click("#problem-report-panel [data-save]");
  const download=path.join(downloadDir,"lvl-problem-report.json");
  for(let i=0;i<60&&!fs.existsSync(download);i++)await wait(50);
  check("download equals preview",()=>assert.deepEqual(JSON.parse(fs.readFileSync(download,"utf8")),r));await back();
  await page.evaluate(async()=>{const {state}=await import("/app.js");state.currentSource={kind:"url",title:"synthetic-private-marker", catalogId:"private-id"};
    state.subxKey="synthetic-private-marker";const {openSubtitleSearch}=await import("/frontend/player/subtitle-search.js");await openSubtitleSearch();});
  await page.select("#subtitle-source-filter","subdivx");await page.waitForSelector("#subtitle-report-issue:not([hidden])");
  r=await report("#subtitle-report-issue");
  check("finder 502 distinguished from upstream 401",()=>{assert.equal(r.stage,"search");assert.equal(r.code,"authentication");assert.equal(r.provider,"subdivx");assert.equal(r.providerStatus,401);assert.equal(r.routeStatus,502);assert.equal(r.backend,"responded");assert.equal(r.hasCatalogId,true);});
  check("no raw metadata",()=>assert.doesNotMatch(JSON.stringify(r),/synthetic|private-id|http:|magnet:/i));
  assert.equal(await page.$$eval("dialog[open]",n=>n.length),1);await back();
  assert.equal(await page.$eval("#subtitle-query",n=>n.value),"synthetic-private-marker");checks.push("single dialog returns to original input");
  mode="empty";await page.click('#subtitle-web-form button[type=submit]');await page.waitForFunction(()=>document.querySelector("#subtitle-web-status").textContent==="No subtitles found");
  await page.setViewport({width:390,height:844});r=await report("#subtitle-report-issue");
  check("no matches is not transport failure",()=>{assert.equal(r.code,"no-matches");assert.equal(r.backend,"responded");});
  const dims=await page.$eval("#subtitle-web-dialog",el=>({width:el.clientWidth,scroll:el.scrollWidth}));check("390px fits",()=>assert.ok(dims.scroll<=dims.width+2,JSON.stringify(dims)));
  await page.keyboard.press("Escape");await page.waitForFunction(()=>document.querySelector("#subtitle-web-dialog").open&&!document.querySelector("#problem-report-panel").closest("dialog[open]"));
  mode="success";await page.click('#subtitle-web-form button[type=submit]');await page.waitForFunction(()=>!!document.querySelector(".subtitle-web-import"));
  const hiddenOnSuccess=await page.$eval("#subtitle-report-issue",n=>n.hidden);check("success clears finder action",()=>assert.equal(hiddenOnSuccess,true));
  await page.evaluate(()=>document.querySelector("#subtitle-web-dialog").close());
  await page.setViewport({width:1280,height:720});
  await page.evaluate(async()=>{const {openTitlePage}=await import("/frontend/title/title-page.js");openTitlePage({id:"tt0012345",type:"movie",meta:{name:"Synthetic"}});});
  await page.waitForSelector('#title-sources [data-report-open="sources"]');r=await report('#title-sources [data-report-open="sources"]');
  check("movie source lookup empty",()=>{assert.equal(r.surface,"sources");assert.equal(r.code,"no-matches");});await back();
  sourceMode="error";await page.click('#title-sources [data-title-action="movie-sources"]');await page.waitForSelector("#title-sources [role=alert]");r=await report('#title-sources [data-report-open="sources"]');
  check("movie source lookup 503",()=>{assert.equal(r.routeStatus,503);assert.equal(r.code,"request-failed");});await back();
  sourceMode="row";await page.click('#title-sources [data-title-action="movie-sources"]');await page.waitForSelector("#title-sources .catalog-stream-row .catalog-stream-rank",{visible:true});
  await page.$eval("#title-sources .catalog-stream-row",el=>el.scrollIntoView({block:"center",behavior:"instant"}));
  await page.click("#title-sources .catalog-stream-row .catalog-stream-rank",{button:"right"});
  await page.waitForSelector("#title-source-context-menu:not([hidden])");r=await report("#title-source-context-menu [role=menuitem]:last-child");
  check("suspicious row without playing: rank and provider, not title or magnet",()=>{assert.equal(r.code,"result-flagged");assert.equal(r.sourceRank,1);assert.equal(r.provider,"torrentio");assert.doesNotMatch(JSON.stringify(r),/synthetic|private-id|magnet:/i);});await back();
  await page.evaluate(async()=>{const nav=await import("/frontend/app/navigation.js");nav.switchView("watch");const m=await import("/frontend/player/player-core.js");m.showPlayerSourceRecovery(()=>{},"synthetic-private-marker",Object.assign(new Error("synthetic-private-marker"),{code:"metadata_timeout",status:504}));});
  r=await report("#player-report-issue");check("actual source recovery overlay",()=>{assert.equal(r.surface,"playback");assert.equal(r.stage,"startup");assert.equal(r.code,"timeout");assert.equal(r.routeStatus,504);assert.equal(r.codec,undefined);});await back();
  await page.evaluate(async()=>{(await import("/frontend/player/subtitle-search.js")).openSubtitleSearch();});
  mode="lost";await page.select("#subtitle-source-filter","subdivx");await page.waitForSelector("#subtitle-report-issue:not([hidden])");r=await report("#subtitle-report-issue");
  check("partial failure: request lost, health OK",()=>{assert.equal(r.code,"no-response");assert.equal(r.backend,"responded");});await back();
  // Stop only our fixture process. Loaded UI and export must remain usable.
  const ended=new Promise(res=>child.once("exit",res));child.kill();await ended;
  r=await report("#subtitle-report-issue");check("offline preview remembers version, does not blame provider",()=>{assert.equal(r.backend,"no-response");assert.equal(r.code,"no-response");assert.match(r.version,/^\d+\.\d+\.\d+$/);assert.equal(r.providerStatus,undefined);});
  check("no report POST or external report transport",()=>assert.ok(!outgoing.some(e=>!e.local||e.method==="POST")));
  check("no uncaught browser exceptions",()=>assert.deepEqual(pageErrors,[]));
  console.log(JSON.stringify({passed:checks.length,checks,pageErrors},null,2));
} finally {
  if(browser)await browser.close().catch(()=>{});if(child&&child.exitCode===null)child.kill();
  const safe=path.resolve(temp);
  if(path.dirname(safe)===path.resolve(os.tmpdir()) && /^lvl-report-check-[a-zA-Z0-9]+$/.test(path.basename(safe))) {
    try {fs.rmSync(safe,{force:true,recursive:true,maxRetries:3,retryDelay:100});} catch { /* disposable OS temp profile may still be locked */ }
  }
}
