import test from "node:test";
import assert from "node:assert/strict";
import {reportText,sanitizeReport,sanitizeDetailedReport,checkReportHealth} from "../../frontend/support/problem-report.js";
import {sendReviewedReport,REPORT_DESTINATION,REPORT_SEND_ENABLED} from "../../frontend/support/report-send.js";
import {observedEncoder,playbackReportDetails} from "../../frontend/support/report-media.js";
import {hostReportContext} from "../../backend/app/report-host-context.js";
const payload=reportText(sanitizeDetailedReport({surface:"playback",code:"decoder-error",hardwareSource:"browser-estimate",cpuThreads:"5-8"}));
const ID="12345678-1234-4567-8abc-123456789abc";
test("production is fail-closed; exact reviewed JSON only submitted explicitly when enabled",async()=>{
 let called=0;const fetcher=async(url,o)=>{called++;assert.equal(url,REPORT_DESTINATION);assert.equal(o.body,payload);assert.equal(o.credentials,"omit");assert.equal(o.referrerPolicy,"no-referrer");assert.equal(o.redirect,"error");assert.equal(o.mode,"cors");return Response.json({ok:true,reportId:ID},{status:201});};
 assert.equal(REPORT_SEND_ENABLED,true);
 assert.deepEqual(await sendReviewedReport(payload,{fetcher,enabled:false}),{kind:"unavailable"});assert.equal(called,0);
 assert.deepEqual(await sendReviewedReport(payload,{fetcher,enabled:true}),{kind:"sent",id:ID});assert.equal(called,1);
 assert.deepEqual(await sendReviewedReport(payload.replace(/}$/,',"private":"secret"}'),{fetcher,enabled:true}),{kind:"invalid"});assert.equal(called,1);
});
test("delivery uncertainty and errors don't auto retry, don't echo remote payload",async()=>{
 for(const [make,expected] of [[()=>Response.json({secret:"private"},{status:503}),"failed"],[()=>Response.json({}, {status:429}),"limited"],[()=>Response.json({ok:true,reportId:"private"},{status:201}),"unconfirmed"],[()=>{throw Error("private")},"unconfirmed"]]){
   let calls=0;const r=await sendReviewedReport(payload,{enabled:true,fetcher:async()=>{calls++;return make();}});assert.equal(calls,1);assert.deepEqual(r,{kind:expected});
 }
});
test("report context only requested with detailed flag; host values bucketed and identifiers never returned",async()=>{
 const host=hostReportContext({platform:()=>"win32",arch:()=>"x64",release:()=>"10.0.22631",availableParallelism:()=>12,totalmem:()=>17179869184,cpus:()=>{throw Error("not called");}});
 assert.deepEqual(host,{hardwareSource:"local-server",runtimeArch:"x64",osVersion:"windows-11-kernel-era",cpuThreads:"9-16",ram:"16-32GiB"});
 const ctx=await checkReportHealth(async u=>{assert.equal(u,"/api/health?report=detailed");return Response.json({app:"language-video-learner",version:"0.5.1",reportContext:{...host,model:"private",uuid:"private"}});},{detailed:true});
 assert.deepEqual(ctx.details,host);
});
test("MSE receipt describes selected encoder only; native route does not infer actual platform decoder",()=>{
 const received=new Headers({"X-Media-Video-Encoder":"h264_qsv","X-Media-Video-Output-Codec":"h264"});
 const proven=observedEncoder(received);assert.deepEqual(proven,{encoderClass:"hardware-api",encoderImplementation:"h264_qsv",outputCodec:"h264"});
 assert.equal(observedEncoder(new Headers({"X-Media-Video-Encoder":"h264_mediacodec"})).encoderClass,"unknown");
 assert.equal(observedEncoder(new Headers({"X-Media-Video-Encoder":"private"})).encoderImplementation,"unknown");
 const video={src:"blob:private",dataset:{mode:"transcode"}},session={objectUrl:"blob:private",reportEncoder:proven};
 assert.deepEqual(playbackReportDetails({video,session,acquiring:true}),{});
 assert.deepEqual(playbackReportDetails({video,session}),{mediaPath:"browser-mse",decoderClass:"unknown",...proven});
 assert.deepEqual(playbackReportDetails({video:{...video,src:"blob:different"},session}),{mediaPath:"browser-native",decoderClass:"unknown"});
 assert.equal(sanitizeReport({...proven}).encoderClass,undefined);
});
