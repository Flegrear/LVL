import minimal from "../../problem-report-v1.schema.json" with { type:"json" };
import detailed from "../../problem-report-v2.schema.json" with { type:"json" };
import comment from "../../problem-report-v3.schema.json" with {type:"json"};
import {checkReportDescription} from "../../../shared/support/report-description.js";

const MAX_BYTES = 2048;
const jsonHeaders = { "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const reply = (status, payload, headers={}) =>
  Response.json(payload, {status, headers:{...jsonHeaders,...headers}});
const fail = (status, code, headers) => reply(status, {ok:false,error:code}, headers);
const rateLimited = () => fail(429,"rate-limited",{"Retry-After":"60"});
class InvalidBody extends Error {
  constructor(status, code) { super(code); this.status=status; this.code=code; }
}

// Strict independent server validation. No shared client sanitizer or fallback
// defaults. Construct an entirely fresh object, ordered by the contract.
export function validate(value) {
  const contract=value?.schema===minimal.properties.schema.const?minimal:value?.schema===detailed.properties.schema.const?detailed:value?.schema===comment.properties.schema.const?comment:null;
  if (!contract || !value || typeof value!=="object" || Array.isArray(value)
      || Object.keys(value).some(key=>!Object.hasOwn(contract.properties,key))
      || contract.required.some(key=>!Object.hasOwn(value,key))) return null;
  if(contract===comment && value.detailLevel==="minimal" && Object.keys(detailed.properties).some(key=>!Object.hasOwn(minimal.properties,key)&&Object.hasOwn(value,key)))return null;
  const clean={};
  for(const [key,rule] of Object.entries(contract.properties)) {
    if(!Object.hasOwn(value,key)) continue;
    const v=value[key];
    const valid=Object.hasOwn(rule,"const") ? v===rule.const
      : rule.enum ? rule.enum.includes(v)
      : key==="description" ? (()=>{const note=checkReportDescription(v);return note.ok&&Boolean(note.text)&&note.text===v;})()
      : rule.type==="string" ? typeof v==="string" && new RegExp(rule.pattern).test(v)
      : rule.type==="boolean" ? typeof v==="boolean"
      : rule.type==="integer" ? Number.isSafeInteger(v) && v>=rule.minimum && v<=rule.maximum : false;
    if(!valid) return null;
    clean[key]=v;
  }
  return clean;
}

// JSON field duplication is ambiguous (and can hide unreviewed data).
// Check key tokens as well as the parsed flat object. The validator forbids
// nested structures, and JSON.parse has already rejected malformed syntax.
function hasUniqueKeys(text, value) {
  const keys=[];
  for(let i=0;i<text.length;i++){
    if(text[i]!=='"')continue;
    const start=i;for(i++;i<text.length;i++){if(text[i]==="\\"){i++;continue;}if(text[i]==='"')break;}
    let next=i+1;while(/\s/.test(text[next]||""))next++;
    if(text[next]===":")keys.push(JSON.parse(text.slice(start,i+1)));
  }
  return keys.length===Object.keys(value).length&&new Set(keys).size===keys.length;
}

async function readBody(request) {
  const type=request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if(type!=="application/json" || (request.headers.get("Content-Encoding") || "identity").toLowerCase()!=="identity")
    throw new InvalidBody(415,"unsupported-type");
  const declared=request.headers.get("Content-Length");
  if(declared!==null && (!/^\d+$/.test(declared) || Number(declared)>MAX_BYTES)) throw new InvalidBody(413,"report-too-large");
  if(!request.body) throw new InvalidBody(400,"invalid-report");
  const reader=request.body.getReader();
  const data=new Uint8Array(MAX_BYTES); let size=0;
  try {
    while(true){
      const {done,value}=await reader.read();
      if(done) break;
      if(!value || size+value.byteLength>MAX_BYTES) {
        void reader.cancel().catch(()=>{}); throw new InvalidBody(413,"report-too-large");
      }
      data.set(value,size); size+=value.byteLength;
    }
    try {
      const text=new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(0,size));
      const parsed=JSON.parse(text), report=validate(parsed);
      if(!report || !hasUniqueKeys(text,parsed)) throw Error();
      return report;
    } catch { throw new InvalidBody(400,"invalid-report"); }
  } finally { reader.releaseLock(); }
}

// This groups the same symptom across reporters; it is not a client or device
// fingerprint. It includes no title, browser/user-agent/IP, version, or ID.
export async function errorFingerprint(report) {
  const selected=["schema","surface","code","stage","provider","routeStatus","providerStatus","mediaError","codec","plan","backend"];
  const normal=JSON.stringify(selected.map(k=>k==="schema"?minimal.properties.schema.const:report[k]??null));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(normal))),x=>x.toString(16).padStart(2,"0")).join("");
}

async function ingest(request, env) {
    const url=new URL(request.url);
    if(url.pathname!=="/v1/reports" || url.search || url.hash) return fail(404,"not-found");
    if(request.method!=="POST") return fail(405,"method-not-allowed",{"Allow":"POST"});
    // Constant key: shared anonymous route capacity per Cloudflare location.
    // Fail closed if the managed admission control cannot run.
    try {
      const limit=await env.LIMITER.limit({key:"lvl.problem.v1"});
      if(limit?.success!==true) return (limit?.success===false ? rateLimited() : fail(503,"unavailable"));
    } catch { return fail(503,"unavailable"); }
    let report;
    try { report=await readBody(request); }
    catch(error) { return error instanceof InvalidBody ? fail(error.status,error.code) : fail(400,"invalid-report"); }
    try {
      const id=crypto.randomUUID();
      const now=new Date(); now.setUTCSeconds(0,0);
      const received=now.toISOString(), fingerprint=await errorFingerprint(report);
      const result=await env.REPORTS.prepare(
        "INSERT INTO reports(report_id,received_at,fingerprint,surface,code,diagnostic_json) VALUES(?,?,?,?,?,?) RETURNING report_id"
      ).bind(id,received,fingerprint,report.surface,report.code,JSON.stringify(report)).first();
      if(result===null) return fail(429,"daily-capacity");
      if(result?.report_id!==id) return fail(503,"unavailable");
      return reply(201,{ok:true,reportId:id});
    } catch {
      // Do not print exceptions, input, request metadata or DB internals.
      return fail(503,"unavailable");
    }
}

// Browser CORS for the installed loopback LVL origin only. Non-browser
// clients may submit without an Origin; no headers are stored or logged.
function loopbackOrigin(origin) {
  if(typeof origin!=="string")return false;
  try{const u=new URL(origin);return u.origin===origin&&["http:","https:"].includes(u.protocol)&&["127.0.0.1","localhost","[::1]"].includes(u.hostname);}catch{return false;}
}
function cors(response,origin) {
  if(origin){response.headers.set("Access-Control-Allow-Origin",origin);response.headers.set("Vary","Origin");}
  return response;
}
export default {async fetch(request,env) {
  const url=new URL(request.url),origin=request.headers.get("Origin");
  // Never echo arbitrary origins or provide a read endpoint.
  if(origin!==null&&!loopbackOrigin(origin))return fail(403,"origin-denied");
  if(request.method==="OPTIONS"&&url.pathname==="/v1/reports"&&!url.search&&!url.hash&&origin!==null){
    if(request.headers.get("Access-Control-Request-Method")!=="POST"||request.headers.get("Access-Control-Request-Headers")?.trim().toLowerCase()!=="content-type")return cors(fail(403,"preflight-denied"),origin);
    return cors(new Response(null,{status:204,headers:{...jsonHeaders,"Access-Control-Allow-Methods":"POST","Access-Control-Allow-Headers":"Content-Type","Access-Control-Max-Age":"600"}}),origin);
  }
  return cors(await ingest(request,env),origin);
}};
