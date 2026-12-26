import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fetchJson} from "../../frontend/app/http.js";
import {reportContract,detailedReportContract,sanitizeReport,sanitizeDetailedReport,reportText,reportAt,noteProblem,checkReportHealth,reviewReport,reviewDetailedReport,requestCode,durationBucket}
  from "../../frontend/support/problem-report.js";

test("ingest contract is closed and matches all sender field rules",()=>{
  assert.deepEqual(JSON.parse(readFileSync(new URL("../../support/problem-report-v1.schema.json",import.meta.url))),reportContract);
  assert.deepEqual(JSON.parse(readFileSync(new URL("../../support/problem-report-v2.schema.json",import.meta.url))),detailedReportContract);
  assert.equal(reportContract.additionalProperties,false);
  assert.deepEqual(reportContract.required,["schema","surface","code"]);
});
test("detailed opt-in is a separate version and still has a closed field projection",()=>{
 const sample={surface:"playback",code:"decoder-error",codec:"hevc"};
 noteProblem(sample,{mediaPath:"browser-mse",decoderClass:"unknown",encoderClass:"hardware-api",encoderImplementation:"h264_qsv",outputCodec:"h264",gpuModel:"synthetic-private-marker",powerEfficient:true});
 const event=reportAt("latest"),base=reviewReport(event,"Windows Chrome/159",{backend:"responded",version:"0.5.1"});
 const detail=reviewDetailedReport(base,event,{details:{hardwareSource:"local-server",runtimeArch:"x64",cpuThreads:"9-16",ram:"8-16GiB",osVersion:"windows-11-kernel-era",serial:"private",model:"private",decoderClass:"software"}},{});
 assert.equal(detail.schema,"lvl.problem.v2");assert.equal(detail.hardwareSource,"local-server");assert.equal(detail.encoderImplementation,"h264_qsv");assert.equal(detail.decoderClass,"unknown");
 assert.equal(base.schema,"lvl.problem.v1");assert.equal(base.hardwareSource,undefined);assert.equal(base.encoderImplementation,undefined);
 assert.deepEqual(JSON.parse(reportText(detail)),detail);assert.doesNotMatch(reportText(detail),/private|powerEfficient|gpuModel/);
 const fallback=reviewDetailedReport(base,event,{backend:"no-response"},{hardwareConcurrency:8,deviceMemory:16});
 assert.equal(fallback.hardwareSource,"browser-estimate");assert.equal(fallback.cpuThreads,"5-8");assert.equal(fallback.ram,"16-32GiB");assert.equal(fallback.runtimeArch,undefined);
 assert.equal(sanitizeDetailedReport({...detail,encoderClass:"secret",decoderClass:"software"}).decoderClass,undefined);
});
test("construct and export from a closed list, even when given an entire simulated source/error", () => {
  const leak = "synthetic-private-marker";
  const event = {surface:"subtitles",stage:"search",code:"authentication",provider:"subdivx",providerStatus:401,routeStatus:502,hasCatalogId:false,
    title:leak, id:leak, key:leak, magnet:leak, path:leak, url:leak, ip:leak, query:leak, account:leak, cause:new Error(leak),
    data:{message:leak},relativeTime:leak,UA:leak,codec:leak,os:leak,elapsed:leak,version:"0.5.1-"+leak};
  noteProblem(event); event.title += "changed"; event.stage=leak;
  const saved=reportAt("subtitles");
  assert.deepEqual(saved,{schema:"lvl.problem.v1",surface:"subtitles",code:"authentication",stage:"search",provider:"subdivx",routeStatus:502,providerStatus:401,hasCatalogId:false});
  assert.equal(reportAt("latest"),saved);
  assert.equal(reportText({...saved,payload:leak,os:leak}),JSON.stringify(saved,null,2));
  assert.equal(Object.isFrozen(saved),true);
});
test("reject invalid types, unbounded numbers, unknown keys and option values", () => {
  for (const bad of [null,"private text",42, [],new Error("private")])
    assert.deepEqual(sanitizeReport(bad),{schema:"lvl.problem.v1",surface:"app",code:"user-request"});
  const r=sanitizeReport({schema:"evil",surface:"http://secret",providerStatus:"401",routeStatus:93057,retries:2e5,hasCatalogId:1,
    schemaVersion:1,browserMajor:NaN,mediaError:0,stage:"home/secret",code:"constructor",version:"0.5.1\nsecret"});
  assert.deepEqual(Object.keys(r),["schema","surface","code"]);
  const inherited=Object.create({provider:"subdivx",version:"0.5.1"});
  Object.defineProperty(inherited,"codec",{get(){throw Error("never execute accessors");}});
  assert.deepEqual(sanitizeReport(inherited),{schema:"lvl.problem.v1",surface:"app",code:"user-request"});
});
test("report health is a timeout-bounded local-only probe; payload and headers are not exported",async()=>{
  const health=await checkReportHealth(async(u,o)=>{
    assert.equal(u,"/api/health");assert.equal(o.credentials,"omit");assert.equal(o.redirect,"error");assert.ok(o.signal);
    return Response.json({app:"language-video-learner",version:"0.5.1",pid:88929,untrusted:"private"});
  });
  const r=reviewReport({surface:"sources",stage:"lookup",code:"no-response"},"Mozilla/5.0 (Windows NT 10.0) Chrome/159.0 FooPrivate/12 Edg/159.0",health);
  assert.equal(r.os,"windows"); assert.equal(r.browserMajor,159);assert.equal(r.browser,"edge"); assert.equal(r.backend,"responded");
  assert.equal(r.code,"no-response");assert.equal(r.version,"0.5.1");
  assert.ok(!/private|88929|Mozilla/i.test(reportText(r)));
  assert.deepEqual(await checkReportHealth(async()=>Response.json({app:"other",version:"0.5.1"})),{backend:"unexpected-response"});
  assert.deepEqual(await checkReportHealth(async()=>{throw TypeError("private");}),{backend:"no-response"});
  assert.deepEqual(await checkReportHealth(async(u,{signal})=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(new Error("ignored"))))),{backend:"timeout"});
});
test("do not infer provider death or server crash from a local transport error",async t=>{
  t.mock.method(globalThis,"fetch",async()=>{throw new TypeError("private")});
  await assert.rejects(()=>fetchJson("/api/health"),err=>requestCode(err)==="no-response");
  assert.equal(requestCode(new TypeError("unrelated rendering failure")),"request-failed");assert.equal(requestCode({status:502},401),"authentication");
  assert.equal(requestCode({status:429}),"rate-limited");assert.equal(requestCode(new Error("private")),"request-failed");
  assert.deepEqual([0,1000,4999,5000,30000,-1].map(durationBucket),["under-1s","1-5s","1-5s","5-30s","30s-plus",undefined]);
});
