import {reportText} from "./problem-report.js";

// Owner-approved collector deployed and verified with synthetic v1/v3 receipts.
// Fixed endpoint and explicit click only; never infer a destination or enable
// automatic delivery from a user setting, URL or incoming request.
export const REPORT_SEND_ENABLED = true;
export const REPORT_DESTINATION = "https://ingest.lvl-reports.workers.dev/v1/reports";

export async function sendReviewedReport(preview,{fetcher=globalThis.fetch,enabled=REPORT_SEND_ENABLED}={}) {
  if(!enabled)return {kind:"unavailable"};
  // The UI passes its immutable preview string, not live state or edits to DOM.
  // Reproject and reject a disallowed/mismatched payload rather than silently
  // sending data that differs from what the user reviewed.
  try {if(typeof preview!=="string" || new TextEncoder().encode(preview).byteLength>2048 || reportText(JSON.parse(preview))!==preview)return {kind:"invalid"};}
  catch{return {kind:"invalid"};}
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
  try {
    const response=await fetcher(REPORT_DESTINATION,{method:"POST",body:preview,headers:{"Content-Type":"application/json"},
      credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",cache:"no-store",mode:"cors",signal:controller.signal});
    if(response.status===429)return {kind:"limited"};
    if(response.status!==201)return {kind:"failed"};
    const data=await response.json();
    return data?.ok===true && typeof data.reportId==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.reportId)
      ? {kind:"sent",id:data.reportId} : {kind:"unconfirmed"};
  }catch{return {kind:"unconfirmed"};}
  finally{clearTimeout(timer);}
}
