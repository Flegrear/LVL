// Actual Wrangler loopback execution. Temporary state only; never --remote.
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import {fileURLToPath} from "node:url";
import {spawn,execFileSync} from "node:child_process";
import {createRequire} from "node:module";
const root=fileURLToPath(new URL("../",import.meta.url));
const require=createRequire(import.meta.url);
const cli=path.join(path.dirname(require.resolve("wrangler/package.json")),"bin","wrangler.js");
const state=fs.mkdtempSync(path.join(os.tmpdir(),"lvl-ingest-local-"));
const env={...process.env,CI:"true",WRANGLER_SEND_METRICS:"false"};
delete env.WRANGLER_LOG;
for(const k of Object.keys(env)) if(/^(?:CLOUDFLARE|CF)_(?:API_TOKEN|API_KEY|ACCOUNT_ID|EMAIL)$/i.test(k)) delete env[k];
const options={cwd:root,env,encoding:"utf8",windowsHide:true,timeout:60_000};
const run=(...args)=>execFileSync(process.execPath,[cli,...args],options);
const sql=command=>JSON.parse(run("d1","execute","REPORTS","--local","--persist-to",state,"--json","--command",command));
const rows=q=>sql(q)[0].results;
const report={schema:"lvl.problem.v1",surface:"subtitles",code:"authentication",provider:"subdivx",routeStatus:502,providerStatus:401,hasCatalogId:false,version:"0.5.1"};
let child;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function stopWorker() {
  if (!child || child.exitCode!==null) return;
  const processId=child.pid;
  const stopped=new Promise(r=>child.once("exit",r));
  if(process.platform==="win32")execFileSync("taskkill",["/PID",String(processId),"/T","/F"],{windowsHide:true,stdio:"ignore"});
  else child.kill();
  await stopped; child=null; await wait(200);
}
async function startWorker(port) {
  const origin="http://127.0.0.1:"+port;
  child=spawn(process.execPath,[cli,"dev","--local","--ip","127.0.0.1","--port",String(port),"--persist-to",state],{...options,env:{...env,WRANGLER_LOG:"error"},stdio:"pipe"});
  let logs=""; child.stdout.on("data",v=>logs+=v);child.stderr.on("data",v=>logs+=v);
  for(let i=0;i<200;i++){
    if(child.exitCode!==null)throw Error("isolated dev exited: "+logs);
    if(await fetch(origin+"/",{signal:AbortSignal.timeout(300)}).then(r=>r.status===404).catch(()=>false)) return;
    await wait(100);
  }
  throw Error("local worker did not respond: "+logs);
}
try {
  // Apply legacy v1 with the actual migration runner, seed a synthetic row,
  // then upgrade the same disposable database and compare every field.
  const legacyDir=path.join(state,"legacy-migrations");fs.mkdirSync(legacyDir);
  fs.copyFileSync(path.join(root,"migrations","0001_reports.sql"),path.join(legacyDir,"0001_reports.sql"));
  const config=JSON.parse(fs.readFileSync(path.join(root,"wrangler.jsonc"),"utf8"));
  config.main=path.join(root,"src","ingest.js");config.d1_databases[0].migrations_dir=legacyDir;
  const legacy=path.join(state,"legacy.jsonc");fs.writeFileSync(legacy,JSON.stringify(config));
  run("d1","migrations","apply","REPORTS","--local","--persist-to",state,"--config",legacy);
  const old=JSON.stringify(report);
  sql("INSERT INTO reports(report_id,received_at,fingerprint,surface,code,diagnostic_json,triage_status) VALUES('12345678-1234-4567-8abc-123456789abc','2001-01-01T00:00:00.000Z','"+"a".repeat(64)+"','subtitles','authentication','"+old+"','reviewed')");
  fs.copyFileSync(path.join(root,"migrations","0002_detailed_report.sql"),path.join(legacyDir,"0002_detailed_report.sql"));
  run("d1","migrations","apply","REPORTS","--local","--persist-to",state,"--config",legacy);
  const oldDetailed=JSON.stringify({...report,schema:"lvl.problem.v2",hardwareSource:"browser-estimate",cpuThreads:"5-8"});
  sql("INSERT INTO reports(report_id,received_at,fingerprint,surface,code,diagnostic_json,triage_status) VALUES('22345678-1234-4567-8abc-123456789abc','2001-01-01T00:00:00.000Z','"+"a".repeat(64)+"','subtitles','authentication','"+oldDetailed+"','resolved')");
  const before=rows("SELECT * FROM reports ORDER BY report_id"),budgetBefore=rows("SELECT * FROM ingest_budget");
  run("d1","migrations","apply","REPORTS","--local","--persist-to",state);
  assert.deepEqual(rows("SELECT * FROM reports ORDER BY report_id"),before);
  assert.deepEqual(rows("SELECT * FROM ingest_budget"),budgetBefore);
  // Cleanup only the synthetic historic fixture, not any actual report.
  const retainFile=path.join(root,"retention-30d.sql");
  run("d1","execute","REPORTS","--local","--persist-to",state,"--json","--file",retainFile);
  const portPicker=net.createServer();
  await new Promise(r=>portPicker.listen(0,"127.0.0.1",r));
  const port=portPicker.address().port;await new Promise(r=>portPicker.close(r));
  const origin="http://127.0.0.1:"+port;
  await startWorker(port);
  const post=async x=>fetch(origin+"/v1/reports",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer fake-synthetic-header","CF-Connecting-IP":"192.0.2.1","User-Agent":"synthetic-agent"},body:typeof x==="string"?x:JSON.stringify(x)});
  const browserOrigin="http://127.0.0.1:45678";
  const cors=await fetch(origin+"/v1/reports",{method:"OPTIONS",headers:{Origin:browserOrigin,"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"content-type"}});
  assert.equal(cors.status,204);assert.equal(cors.headers.get("access-control-allow-origin"),browserOrigin);
  const a=await post(report);
  const b=await fetch(origin+"/v1/reports",{method:"POST",headers:{"Content-Type":"application/json",Origin:browserOrigin},body:JSON.stringify({...report,schema:"lvl.problem.v2",version:"0.5.2",hardwareSource:"browser-estimate",cpuThreads:"5-8"})});
  assert.equal(b.headers.get("access-control-allow-origin"),browserOrigin);
  assert.equal(a.status,201,await a.clone().text());assert.equal(b.status,201,await b.clone().text());
  const withNote={...report,schema:"lvl.problem.v3",detailLevel:"minimal",description:"Clicked Retry; message \"unavailable\": no video."};
  const c=await post(withNote);assert.equal(c.status,201,await c.clone().text());const z=await c.json();
  assert.equal((await post({...withNote,description:"demo@example.invalid"})).status,400);
  const x=await a.json(),y=await b.json();assert.notEqual(x.reportId,y.reportId);
  assert.equal((await post({...report,title:"synthetic-private-text"})).status,400);
  assert.equal((await post(" ".repeat(2100))).status,413);
  assert.equal((await fetch(origin+"/v1/reports")).status,405);
  assert.equal((await fetch(origin+"/v1/reports/"+x.reportId)).status,404);
  // Use Wrangler SQL only in the isolated copy (no external account).
  await stopWorker();
  let saved=rows("SELECT * FROM reports ORDER BY report_id");
  assert.equal(saved.length,3);assert.deepEqual(JSON.parse(saved.find(v=>v.report_id===z.reportId).diagnostic_json),withNote);assert.equal(new Set(saved.map(v=>v.fingerprint)).size,1);
  assert.ok(saved.some(v=>v.report_id===x.reportId));assert.ok(saved.every(v=>v.triage_status==="new"));
  assert.ok(saved.every(v=>v.received_at.endsWith(":00.000Z")));
  assert.doesNotMatch(JSON.stringify(saved),/fake-synthetic-header|192\.0\.2\.1|synthetic-agent|synthetic-private-text/);
  assert.deepEqual(JSON.parse(saved.find(v=>v.report_id===x.reportId).diagnostic_json),report);
  assert.equal(rows("SELECT accepted FROM ingest_budget")[0].accepted,3);
  // Force two concurrent valid local reports at the last available slot.
  sql("UPDATE ingest_budget SET accepted=999");
  await startWorker(port);
  const pair=await Promise.all([post(report),post(report)]);
  assert.deepEqual(pair.map(v=>v.status).sort(),[201,429]);
  assert.equal((await pair.find(v=>v.status===429).json()).error,"daily-capacity");
  let edgeThrottled=false;
  for(let i=0;i<30;i++) {const result=await post("{}");if(result.status===429){assert.equal((await result.json()).error,"rate-limited");edgeThrottled=true;break;}assert.equal(result.status,400);}
  assert.ok(edgeThrottled,"local managed limiter reaches its anonymous route cap");
  await stopWorker();
  assert.equal(rows("SELECT accepted FROM ingest_budget")[0].accepted,1000);
  assert.equal(rows("SELECT COUNT(*) AS n FROM reports")[0].n,4);
  // Triage is account-side SQL, not a Worker route.
  sql("UPDATE reports SET triage_status='reviewed' WHERE triage_status='new'");
  assert.equal(rows("SELECT COUNT(*) AS n FROM reports WHERE triage_status='reviewed'")[0].n,4);
  // Test the proposed retention manually on one aged synthetic report only.
  sql("UPDATE reports SET received_at='2000-01-01T00:00:00.000Z' WHERE report_id=(SELECT MIN(report_id) FROM reports)");
  const sqlFile=name=>JSON.parse(run("d1","execute","REPORTS","--local","--persist-to",state,"--json","--file",path.join(root,name)));
  const preview=sqlFile("retention-preview.sql");
  assert.equal(preview[0].results[0].reports_older_than_30_days,1);
  sqlFile("retention-30d.sql");
  assert.equal(rows("SELECT COUNT(*) AS n FROM reports")[0].n,3);
  console.log("PASS: real local Cloudflare D1 migrations, safe writes/grouping, isolated rejection and managed limiter, private triage, global cap with concurrent final-slot writes, 30-day synthetic-only retention.");
} finally{
  // Wrangler may spawn a child workerd process on Windows; kill only our
  // verified test process tree, never an existing user's service.
  try{await stopWorker();}catch{}
  if(path.dirname(path.resolve(state))===path.resolve(os.tmpdir()) && /^lvl-ingest-local-[a-zA-Z0-9]+$/.test(path.basename(state)))try{fs.rmSync(state,{recursive:true,force:true,maxRetries:5,retryDelay:100});}catch{}
}
