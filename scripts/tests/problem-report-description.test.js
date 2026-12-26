import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {checkReportDescription} from "../../shared/support/report-description.js";
import {sanitizeReport,sanitizeDetailedReport,withReportDescription,reportText,commentReportContract} from "../../frontend/support/problem-report.js";
import {sendReviewedReport} from "../../frontend/support/report-send.js";

test("optional note keeps v1/v2 when empty, uses v3 with explicit detail level when present",()=>{
 const base=sanitizeReport({surface:"playback",code:"decoder-error",codec:"hevc"});
 const detail=sanitizeDetailedReport({...base,hardwareSource:"browser-estimate",cpuThreads:"5-8"});
 assert.deepEqual(withReportDescription(base,"  "),base);assert.deepEqual(withReportDescription(detail,""),detail);
 const note="I clicked Play; then used Retry.\nNo video started.";
 const a=withReportDescription(base,"  "+note+"  "),b=withReportDescription(detail,note);
 assert.equal(a.schema,"lvl.problem.v3");assert.equal(a.detailLevel,"minimal");assert.equal(a.cpuThreads,undefined);assert.equal(a.description,note);
 assert.equal(b.detailLevel,"detailed");assert.equal(b.cpuThreads,"5-8");
 for(const r of [a,b])assert.deepEqual(JSON.parse(reportText(r)),r);
 assert.deepEqual(JSON.parse(fs.readFileSync(new URL("../../support/problem-report-v3.schema.json",import.meta.url))),commentReportContract);
});
test("reject likely sensitive data and log paste; accept ordinary reproduction text in both languages",()=>{
 for(const text of [
   "mail: demo@example.invalid","http://example.invalid/a","www.example.invalid","magnet:?xt=demo",
   "C:\\Users\\sample\\stuff","/home/sample/stuff","\\\\server\\share","file:///secret",
   "api_key: TEST_SECRET","Bearer syntheticsecretbearer","password=synthetic",
   ("ghp_" + "0".repeat(33)),"192.0.2.1","2001:db8:1234:5678::1",
   "clip.mkv","User-Agent: private","INFO: pid=123", "at handler (app.js:1:2)", "a\u0000b",
   "https：／／example.invalid","test@example．invalid","x".repeat(501),"😀".repeat(201),"a\n".repeat(11)+"b"
 ]) assert.equal(checkReportDescription(text).ok,false,text.slice(0,80));
 for(const text of ["After I opened the finder, the page stopped responding.","Se cerró la ventana al elegir una opción. (2 veces)","The message was \"failed\": then Retry worked."])
   assert.deepEqual(checkReportDescription(text),{ok:true,text});
});
test("send rejects noncanonical/unapproved note or forbidden detailed fields; exact valid preview once",async()=>{
 const min=withReportDescription(sanitizeReport({surface:"playback",code:"decoder-error"}),"Retry did not work.");
 const preview=reportText(min);let calls=0;
 const fetcher=async(_url,opts)=>{calls++;assert.equal(opts.body,preview);return Response.json({ok:true,reportId:"12345678-1234-4567-8abc-123456789abc"},{status:201});};
 for(const bad of [{...min,description:"contact demo@example.invalid"},{...min,description:" "+min.description},{...min,runtimeArch:"x64"},{...min,description:""}])assert.deepEqual(await sendReviewedReport(JSON.stringify(bad,null,2),{enabled:true,fetcher}),{kind:"invalid"});
 assert.equal(calls,0);
 assert.equal((await sendReviewedReport(preview,{enabled:true,fetcher})).kind,"sent");assert.equal(calls,1);
});
