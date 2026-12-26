// Public contract for a user-requested diagnostic. Never serialize an Error, response,
// source, URL, library record, platform object, or playback trace directly.
import {threadBucket,ramBucket} from "../../shared/support/report-hardware.js";
import {checkReportDescription,DESCRIPTION_MAX} from "../../shared/support/report-description.js";
export const REPORT_SCHEMA = "lvl.problem.v1";
export const DETAILED_REPORT_SCHEMA = "lvl.problem.v2";
export const COMMENT_REPORT_SCHEMA = "lvl.problem.v3";
const SURFACES = ["playback", "subtitles", "sources", "app", "launcher"];
const CODES = ["user-request", "request-failed", "no-response", "timeout", "authentication", "rate-limited",
  "provider-failed", "provider-not-configured", "no-matches", "result-flagged", "recovery-exhausted", "decoder-error",
  "no-peers", "slow-source", "missing-piece", "waiting-for-piece", "storage-limited", "playback-error"];
const FIELDS = Object.freeze({
  stage: ["startup", "playback", "seek", "search", "import", "lookup", "health"],
  provider: ["all", "opensubtitles", "subdivx", "wyzie", "subdl", "subsource", "torrentio"],
  codec: ["h264", "hevc", "av1", "vp8", "vp9", "mpeg2video", "mpeg4", "vc1", "theora"],
  plan: ["direct", "remux", "transcode"], os: ["windows", "macos", "linux", "android", "ios"],
  browser: ["edge", "chrome", "firefox", "safari"], backend: ["responded", "no-response", "timeout", "unexpected-response", "unchecked"],
  process: ["running", "stopped", "unknown"], elapsed: ["under-1s", "1-5s", "5-30s", "30s-plus"],
});
const INT = { routeStatus: [100,599], providerStatus: [100,599], mediaError: [1,4],
  browserMajor: [1,999], retries: [0,20], sourcesTried: [0,20], switches: [0,20], sourceRank: [1,999] };
// The receive-side contract is stricter than the sender projection: unknown
// fields and schema versions must be rejected at a future ingestion boundary.
export const reportContract = {
  type: "object", additionalProperties: false, required: ["schema","surface","code"],
  properties: {schema:{const:REPORT_SCHEMA},surface:{enum:SURFACES},code:{enum:CODES},
    version:{type:"string", pattern:"^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$"},hasCatalogId:{type:"boolean"},
    ...Object.fromEntries(Object.entries(FIELDS).map(([k,v])=>[k,{enum:v}])),
    ...Object.fromEntries(Object.entries(INT).map(([k,[min,max]])=>[k,{type:"integer",minimum:min,maximum:max}]))},
};
const DETAIL_FIELDS=Object.freeze({hardwareSource:["local-server","browser-estimate"],runtimeArch:["x64","ia32","arm64","arm"],
  cpuThreads:["1-2","3-4","5-8","9-16","17+"],ram:["under-4GiB","4-8GiB","8-16GiB","16-32GiB","32GiB-plus"],
  osVersion:["windows-10-kernel-era","windows-11-kernel-era"],mediaPath:["browser-native","browser-mse"],
  decoderClass:["unknown"],encoderClass:["copy","software","hardware-api","unknown"],encoderImplementation:["copy","libx264","h264_amf","h264_qsv","h264_nvenc","h264_mediacodec","unknown"],
  outputCodec:FIELDS.codec});
export const detailedReportContract={...reportContract,properties:{...reportContract.properties,schema:{const:DETAILED_REPORT_SCHEMA},
  ...Object.fromEntries(Object.entries(DETAIL_FIELDS).map(([key,values])=>[key,{enum:values}]))}};
export const commentReportContract={...detailedReportContract,required:[...reportContract.required,"detailLevel","description"],
  properties:{...detailedReportContract.properties,schema:{const:COMMENT_REPORT_SCHEMA},detailLevel:{enum:["minimal","detailed"]},description:{type:"string",minLength:1,maxLength:DESCRIPTION_MAX}},
  allOf:[{if:{properties:{detailLevel:{const:"minimal"}},required:["detailLevel"]},then:{not:{anyOf:Object.keys(DETAIL_FIELDS).map(key=>({required:[key]}))}}}]};
const pick = (x, list) => typeof x === "string" && list.includes(x) ? x : undefined;
export function sanitizeReportDetails(value) {
  const out={};if(!value || typeof value!=="object")return out;
  for(const [key,allowed] of Object.entries(DETAIL_FIELDS)){
    const val=pick(Object.getOwnPropertyDescriptor(value,key)?.value,allowed);if(val)out[key]=val;
  }
  return out;
}
export function sanitizeDetailedReport(value) {
  return Object.freeze({...sanitizeReport(value),schema:DETAILED_REPORT_SCHEMA,...sanitizeReportDetails(value)});
}
export const reportVersion = (x) => typeof x === "string" && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(x) ? x : undefined;
export function sanitizeReport(value) {
  const x = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  // Read only literal own data fields. Never execute a getter or copy a value
  // from a prototype while building the preview or exported file.
  const field = key => Object.getOwnPropertyDescriptor(x,key)?.value;
  const out = {schema: REPORT_SCHEMA, surface: pick(field("surface"), SURFACES) || "app", code: pick(field("code"), CODES) || "user-request"};
  const version = reportVersion(field("version")); if (version) out.version = version;
  for (const [key, allowed] of Object.entries(FIELDS)) { const v = pick(field(key),allowed); if (v) out[key] = v; }
  for (const [key, [min,max]] of Object.entries(INT)) { const v=field(key); if (Number.isSafeInteger(v) && v>=min && v<=max) out[key]=v; }
  const id = field("hasCatalogId"); if (typeof id === "boolean") out.hasCatalogId = id;
  return Object.freeze(out);
}
export function requestCode(error, providerStatus) {
  const status = providerStatus ?? error?.status;
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate-limited";
  if (error?.name === "TimeoutError" || status === 408 || status === 504) return "timeout";
  if (providerStatus != null) return "provider-failed";
  if (error?.lvlTransportNoResponse === true && !Number.isInteger(status)) return "no-response";
  return "request-failed";
}
export function durationBucket(ms) {
  return Number.isFinite(ms) && ms >= 0 ? ms < 1000 ? "under-1s" : ms < 5000 ? "1-5s" : ms < 30000 ? "5-30s" : "30s-plus" : undefined;
}
export function browserContext(ua = "") {
  const match = /(?:Edg(?:A|iOS)?|Firefox|FxiOS)\/(\d{1,3})(?:\.|\b)/i.exec(ua)
    || /(?:Chrome|CriOS)\/(\d{1,3})(?:\.|\b)/i.exec(ua) || /Version\/(\d{1,3})(?:\.|\b).*Safari\//i.exec(ua);
  return {os:/Android/i.test(ua) ? "android" : /iPhone|iPad/i.test(ua) ? "ios" : /Windows/i.test(ua) ? "windows" : /Macintosh/i.test(ua) ? "macos" : /Linux/i.test(ua) ? "linux" : undefined,
    browser: !match ? undefined : /^(?:Firefox|FxiOS)/i.test(match[0]) ? "firefox" : /^Edg/i.test(match[0]) ? "edge" : /^Version/i.test(match[0]) ? "safari" : "chrome",
    browserMajor: match ? Number(match[1]) : undefined};
}
// At most one allowlisted incident per surface, only in memory for this page.
const incidents = new Map(), incidentDetails = new WeakMap();
let latest = null, knownVersion;
export function noteProblem(input, detail={}) {
  const event = sanitizeReport(input);
  incidentDetails.set(event,Object.freeze(sanitizeReportDetails(detail)));
  incidents.set(event.surface, event); latest = event;
}
export function rememberReportVersion(version) { if (reportVersion(version)) knownVersion = version; }
export function reportAt(surface) { return (surface === "latest" ? latest : incidents.get(surface)) || sanitizeReport({}); }
export function reviewReport(event, context, health) {
  return sanitizeReport({...sanitizeReport(event), ...browserContext(context), backend:health.backend, version: reportVersion(health.version) || knownVersion});
}
// Explicit local probe, only upon opening a preview. Do not include its body, PID, port, or any headers.
export async function checkReportHealth(fetcher=globalThis.fetch,{detailed=false}={}) {
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); },1500);
  try {
    const response=await fetcher(detailed?"/api/health?report=detailed":"/api/health",{signal:controller.signal, cache:"no-store", redirect:"error", credentials:"omit", referrerPolicy:"no-referrer"});
    if (!response.ok) return {backend:"unexpected-response"};
    const data = await response.json();
    if (data?.app !== "language-video-learner" || !reportVersion(data.version)) return {backend:"unexpected-response"};
    rememberReportVersion(data.version);
    return {backend:"responded", version: data.version,...(detailed?{details:sanitizeReportDetails(data.reportContext)}:{})};
  } catch { return {backend:timedOut ? "timeout" : "no-response"}; }
  finally { clearTimeout(timer); }
}
export function reviewDetailedReport(base,event,health,nav={}) {
  const server=sanitizeReportDetails(health?.details);
  const gotHost=server.hardwareSource==="local-server";
  const hardware=gotHost ? {hardwareSource:server.hardwareSource,runtimeArch:server.runtimeArch,cpuThreads:server.cpuThreads,ram:server.ram,osVersion:server.osVersion} :
    {hardwareSource:"browser-estimate",cpuThreads:threadBucket(nav.hardwareConcurrency),ram:ramBucket(nav.deviceMemory)};
  if(!gotHost&&!hardware.cpuThreads&&!hardware.ram)delete hardware.hardwareSource;
  return sanitizeDetailedReport({...base,...hardware,...(incidentDetails.get(event)||{})});
}
export function withReportDescription(value,description) {
  const note=checkReportDescription(description);
  if(!note.ok)return null;
  const detail=Object.getOwnPropertyDescriptor(value||{},"schema")?.value===DETAILED_REPORT_SCHEMA;
  const safe=detail?sanitizeDetailedReport(value):sanitizeReport(value);
  if(!note.text)return safe;
  return Object.freeze({...safe,schema:COMMENT_REPORT_SCHEMA,detailLevel:detail?"detailed":"minimal",description:note.text});
}
export function reportText(value) {
  const schema=Object.getOwnPropertyDescriptor(value||{},"schema")?.value;
  let report;
  if(schema===COMMENT_REPORT_SCHEMA){
    const detail=Object.getOwnPropertyDescriptor(value,"detailLevel")?.value==="detailed";
    const saved=Object.getOwnPropertyDescriptor(value,"description")?.value;
    report=withReportDescription(detail?sanitizeDetailedReport(value):sanitizeReport(value),saved);
  }else report=schema===DETAILED_REPORT_SCHEMA?sanitizeDetailedReport(value):sanitizeReport(value);
  return JSON.stringify(report??sanitizeReport(value),null,2);
}
