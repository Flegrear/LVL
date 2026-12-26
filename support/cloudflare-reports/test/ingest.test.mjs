import assert from "node:assert/strict";
import test from "node:test";
import worker,{validate,errorFingerprint} from "../src/ingest.js";
import contract from "../../problem-report-v1.schema.json" with {type:"json"};
import detailed from "../../problem-report-v2.schema.json" with {type:"json"};
import comment from "../../problem-report-v3.schema.json" with {type:"json"};
import {sanitizeReport,reportText} from "../../../frontend/support/problem-report.js";

const baseline={schema:"lvl.problem.v1",surface:"sources",code:"result-flagged",stage:"lookup",provider:"torrentio",sourceRank:3};
const url="http://localhost/v1/reports";
const request=(body,opts={})=>new Request(url,{method:"POST",body:typeof body==="string"?body:JSON.stringify(body),headers:{"Content-Type":"application/json"},...opts});
function envWith({limited=false,missing=false,rows=1,throwRate=false,throwDb=false}={}) {
 const inserted=[];
 return {inserted,env:{
   LIMITER:missing ? undefined : {limit:async ({key})=>{assert.equal(key,"lvl.problem.v1");if(throwRate)throw Error("private");return {success:!limited};}},
   REPORTS:{prepare(sql){if(throwDb)throw Error("private");assert.equal(sql.match(/\?/g).length,6);
     return {bind(...args){inserted.push(args);return {first:async()=>rows?{report_id:args[0]}:null}}}}}
 }};
}

test("every current allowed field round-trips independently through Worker validator",()=>{
 const full={};
 for(const [key,rule] of Object.entries(contract.properties)) full[key]=rule.const??rule.enum?.[0]??(rule.type==="boolean"?true:rule.minimum??"0.5.1");
 assert.deepEqual(validate(full),full);
 const sender=JSON.parse(reportText(sanitizeReport({...baseline,hasCatalogId:false})));
 assert.deepEqual(validate(sender),sender);
});
test("v2 accepts only detailed enum fields and v1 remains unchanged",async()=>{
 const v2={...baseline,schema:"lvl.problem.v2",runtimeArch:"x64",hardwareSource:"local-server",cpuThreads:"5-8",ram:"8-16GiB"};
 assert.deepEqual(validate(v2),v2);
 assert.equal(validate({...v2,schema:"lvl.problem.v1"}),null);
 for(const extra of [{gpuModel:"private"},{serial:"private"},{preciseRam:1234},{cpuThreads:"8"},{decoderClass:"hardware"},{encoderClass:"private"},{outputCodec:"private"}])assert.equal(validate({...v2,...extra}),null);
 assert.equal(detailed.additionalProperties,false);
 assert.equal(await errorFingerprint(v2),await errorFingerprint(baseline));
});
test("v3 user note accepts only canonical safe bounded text and minimal excludes hardware fields",async()=>{
 const report={...baseline,schema:"lvl.problem.v3",detailLevel:"minimal",description:"Clicked Retry, then saw \"failed\": no video."};
 assert.equal(comment.additionalProperties,false);assert.deepEqual(validate(report),report);
 assert.equal(validate({...report,cpuThreads:"5-8"}),null);
 assert.equal(validate({...report,schema:"lvl.problem.v2"}),null);
 assert.equal(validate({...report,detailLevel:"detailed",cpuThreads:"5-8"}).cpuThreads,"5-8");
 for(const d of [""," "+report.description,"demo@example.invalid","https://example.invalid","C:\\Users\\test","password=synthetic","Bearer sampleprivatekey","a".repeat(501),"ðŸ˜€".repeat(201),"192.0.2.1"])assert.equal(validate({...report,description:d}),null);
 const {env,inserted}=envWith();assert.equal((await worker.fetch(request(report),env)).status,201);
 assert.equal((await worker.fetch(request({...report,description:"https://example.invalid"}),env)).status,400);
 assert.equal(inserted.length,1);assert.deepEqual(JSON.parse(inserted[0][5]),report);
 assert.equal(await errorFingerprint(report),await errorFingerprint(baseline));
});
test("loopback preflight is explicit and cross-site browser origin is denied without writes",async()=>{
 const {env,inserted}=envWith(),origin="http://127.0.0.1:12345";
 const preflight=await worker.fetch(new Request(url,{method:"OPTIONS",headers:{Origin:origin,"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"content-type"}}),env);
 assert.equal(preflight.status,204);assert.equal(preflight.headers.get("access-control-allow-origin"),origin);
 assert.equal(preflight.headers.get("access-control-allow-credentials"),null);
 assert.equal(preflight.headers.get("access-control-allow-methods"),"POST");
 for(const bad of ["https://evil.invalid","http://127.0.0.1.evil.invalid","null","http://localhost.evil/"]){
   assert.equal((await worker.fetch(request(baseline,{headers:{Origin:bad,"Content-Type":"application/json"}}),env)).status,403);
 }
 assert.equal(inserted.length,0);
 const submitted=await worker.fetch(request(baseline,{headers:{Origin:origin,"Content-Type":"application/json"}}),env);
 assert.equal(submitted.status,201);assert.equal(submitted.headers.get("access-control-allow-origin"),origin);
 assert.equal(inserted.length,1);assert.doesNotMatch(JSON.stringify(inserted),/127\.0\.0\.1|12345/);
});
test("reject extras, inherited-looking keys, nulls, invalid bounds, injection, identifiers and version suffixes",()=>{
 for(const text of ["null","[]","1","true","\"x\"","{}",
   ...["title","url","filename","ip","accountId","deviceId","timestamp","query","magnet","token","library","message","stack","__proto__","constructor"].map(k=>
      JSON.stringify({...baseline,[k]:"synthetic-private-marker"})),
   ...[{version:"1.2.3\n"},{version:"1.2.3-pre"},{schema:"lvl.problem.v4"},{retries:"4"},{routeStatus:99},
      {hasCatalogId:0},{provider:"unlisted"},{stage:null},{sourceRank:1000},{sourceRank:1.2},{code:"text'; DELETE FROM reports;--"}].map(x=>JSON.stringify({...baseline,...x}))])
    assert.equal(validate(JSON.parse(text)),null,text);
});
test("flat valid JSON creates minimal receipt with safe columns; client headers never reach storage",async()=>{
 const {env,inserted}=envWith(); const data={...baseline,version:"0.5.1",backend:"responded"};
 const result=await worker.fetch(request(JSON.stringify(data),{headers:{"Content-Type":"application/json","CF-Connecting-IP":"192.0.2.1","Authorization":"Bearer synthetic-secret","User-Agent":"synthetic-private"}}),env);
 assert.equal(result.status,201); const body=await result.json();
 assert.deepEqual(Object.keys(body).sort(),["ok","reportId"]);assert.match(body.reportId,/^[0-9a-f-]{36}$/);
 assert.deepEqual(inserted[0].slice(3,5),[data.surface,data.code]);assert.deepEqual(JSON.parse(inserted[0][5]),data);
 assert.equal(inserted[0][0],body.reportId);assert.match(inserted[0][1],/T\d\d:\d\d:00\.000Z$/);
 assert.doesNotMatch(JSON.stringify(inserted),/192\.0\.2\.1|Bearer|private/);
 assert.equal(result.headers.get("cache-control"),"no-store");assert.equal(result.headers.get("access-control-allow-origin"),null);
});
test("fingerprint groups identical error symptoms across distinct clients and flag rank without identifying them",async()=>{
 const a=await errorFingerprint({...baseline,sourceRank:1,version:"0.5.1",browserMajor:100});
 const b=await errorFingerprint({...baseline,sourceRank:2,version:"0.5.2",browserMajor:101,os:"windows"});
 assert.equal(a,b);assert.notEqual(a,await errorFingerprint({...baseline,code:"no-matches"}));
});
test("invalid JSON, duplicate keys including Unicode escapes, oversized streamed body, and content types rejected with no write",async()=>{
 const {env,inserted}=envWith();const encoded=JSON.stringify(baseline);
 for(const [body,status] of [[encoded.slice(0,-1),400],[encoded.replace(/}$/,',"\u0063ode":"result-flagged"}'),400],
   [encoded.replace(/}$/,',"code":"synthetic-private"}'),400],[encoded.replace(/}$/,',"c\\u006fde":"result-flagged"}'),400],[" ".repeat(2070)+encoded,413]]) {
   const r=await worker.fetch(request(body),env);assert.equal(r.status,status,body.slice(0,300));assert.doesNotMatch(await r.text(),/synthetic/);
 }
 const streamed=new ReadableStream({start(c){c.enqueue(new Uint8Array(2049));c.close();}});
 assert.equal((await worker.fetch(request("",{body:streamed,duplex:"half"}),env)).status,413);
 assert.equal((await worker.fetch(request("",{body:Uint8Array.of(0xff)}),env)).status,400);
 assert.equal((await worker.fetch(request(encoded,{headers:{"Content-Type":"text/plain"}}),env)).status,415);
 assert.equal((await worker.fetch(request(encoded,{headers:{"Content-Type":"application/json","Content-Encoding":"gzip"}}),env)).status,415);
 assert.equal((await worker.fetch(request(encoded,{headers:{"Content-Type":"application/json","Content-Length":"9999"}}),env)).status,413);
 assert.equal(inserted.length,0);
});
test("fail closed on rate binding failure, cap, D1 failure; no public retrieval path",async()=>{
 for(const [opts,status] of [[{limited:true},429],[{missing:true},503],[{throwRate:true},503],[{throwDb:true},503],[{rows:0},429]]) {
   const {env}=envWith(opts);const r=await worker.fetch(request(baseline),env);
   assert.equal(r.status,status);assert.doesNotMatch(await r.text(),/private/);
 }
 const {env,inserted}=envWith();
 for(const [path,method,status] of [["/v1/reports","GET",405],["/v1/reports","OPTIONS",405],["/v1/reports/id","GET",404],["/admin","GET",404],["/v1/reports?query=private","POST",404]])
   assert.equal((await worker.fetch(new Request("http://localhost"+path,{method}),env)).status,status);
 assert.equal(inserted.length,0);
});
