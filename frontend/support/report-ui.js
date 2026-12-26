// One preview, reused across LVL; no second modal inside subtitle finder.
import {checkReportHealth,reportAt,reportText,reviewReport,reviewDetailedReport,withReportDescription} from "./problem-report.js";
import {checkReportDescription} from "../../shared/support/report-description.js";
import {REPORT_SEND_ENABLED,sendReviewedReport} from "./report-send.js";
import {t} from "../ui/ui-i18n.js";

const shell=document.querySelector("#problem-report-dialog"),panel=document.querySelector("#problem-report-panel");
const heading=panel.querySelector("h2"),output=panel.querySelector("#problem-report-json"),copy=panel.querySelector("[data-copy]");
const save=panel.querySelector("[data-save]"),send=panel.querySelector("[data-send]"),detail=panel.querySelector("[data-report-detail]");
const status=panel.querySelector("[role=status]");
const description=panel.querySelector("#problem-report-description");
let view=null;
function message(text){status.textContent=t(text);}
function refreshActions(session) {
  const ready=Boolean(session?.preview),busy=Boolean(session?.sending);
  copy.disabled=save.disabled=!ready;detail.disabled=description.disabled=!session?.base||busy||Boolean(session?.sent);
  send.disabled=!REPORT_SEND_ENABLED||!ready||busy||Boolean(session?.sent);
}
function preview(session) {
  const checked=checkReportDescription(description.value);
  if(!checked.ok){session.preview=null;output.value="";description.setAttribute("aria-invalid","true");refreshActions(session);
    message(checked.reason==="length"?"Shorten the description (500 characters maximum).":"Remove links, private details, keys or logs from the description.");return;}
  const value=detail.checked?reviewDetailedReport(session.base,session.event,session.detailHealth,navigator):session.base;
  const report=withReportDescription(value,checked.text),serialized=reportText(report);
  if(!report||new TextEncoder().encode(serialized).byteLength>2048){session.preview=null;output.value="";description.setAttribute("aria-invalid","true");refreshActions(session);message("Report is too large. Shorten your description.");return;}
  description.removeAttribute("aria-invalid");session.preview=serialized;output.value=session.preview;refreshActions(session);readyMessage();
}
function restore(session,returnFocus=true) {
  if(!session||view!==session)return;
  view=null;
  session.host.removeEventListener("close",session.closed);
  session.host.removeEventListener("cancel",session.cancel);
  if(session.inline){shell.append(panel);for(const child of session.hidden)child.hidden=false;}
  else if(shell.open)shell.close();
  if(returnFocus&&session.trigger.isConnected)session.trigger.focus();
  output.value="";description.value="";description.removeAttribute("aria-invalid");status.textContent="";refreshActions(null);
}
function readyMessage(){message(REPORT_SEND_ENABLED?"":"Online sending unavailable. Copy or save the report.");}
export async function showReport(trigger,surface=trigger.dataset.reportOpen) {
  if(view)return;
  const host=trigger.closest("dialog[open]")||shell,session={host,trigger,inline:host!==shell,hidden:[],
    event:reportAt(surface),base:null,preview:null,detailHealth:null,revision:0,sending:false,sent:false};
  view=session;session.closed=()=>restore(session,false);session.cancel=event=>{if(session.inline){event.preventDefault();restore(session);}};
  host.addEventListener("close",session.closed);host.addEventListener("cancel",session.cancel);
  if(session.inline){for(const child of host.children)if(!child.hidden){session.hidden.push(child);child.hidden=true;}host.append(panel);}
  else if(!host.open)host.showModal();
  heading.dataset.i18n=surface==="latest"&&session.event.surface!=="app"?"Last problem report":"Problem report";
  heading.textContent=t(heading.dataset.i18n);heading.focus();
  detail.checked=true;description.value="";description.removeAttribute("aria-invalid");
  output.value="";message("Checking LVL.");refreshActions(session);
  const health=await checkReportHealth(globalThis.fetch,{detailed:true});
  if(view!==session)return;
  session.base=reviewReport(session.event,navigator.userAgent,health);
  session.detailHealth=health;
  preview(session);
}
detail.addEventListener("change",()=>{
  const current=view;if(!current?.base||current.sending||current.sent)return;
  // Both projections use the same captured issue. Toggling off immediately
  // restores the minimal payload, with zero extra fields.
  preview(current);
});
description.addEventListener("input",()=>{if(view?.base&&!view.sending&&!view.sent)preview(view);});
document.addEventListener("click",event=>{const trigger=event.target.closest?.("button[data-report-open]");if(trigger)void showReport(trigger);});
panel.querySelector("[data-report-back]").addEventListener("click",()=>restore(view));
copy.addEventListener("click",async()=>{
  const current=view;if(!current?.preview)return;
  try{await navigator.clipboard.writeText(current.preview);if(view===current)message("Copied");}
  catch{if(view===current){output.focus();output.select();message("Copy the selected report.");}}
});
save.addEventListener("click",()=>{
  if(!view?.preview)return;const url=URL.createObjectURL(new Blob([view.preview+"\n"],{type:"application/json"}));
  const link=document.createElement("a");link.href=url;link.download="lvl-problem-report.json";panel.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
});
send.addEventListener("click",async()=>{
  const current=view;if(!current?.preview||current.sending||current.sent||!REPORT_SEND_ENABLED)return;
  current.sending=true;refreshActions(current);message("Sending report.");
  const receipt=await sendReviewedReport(current.preview);current.sending=false;
  if(view!==current)return;
  if(receipt.kind==="sent"){current.sent=true;status.textContent=t("Report sent. ID: {id}",{id:receipt.id});}
  else if(receipt.kind==="limited")message("Report limit reached. Try later or save a copy.");
  else if(receipt.kind==="unconfirmed")message("Delivery not confirmed. You can save a copy or retry.");
  else message("Could not send report. Try again or save a copy.");
  refreshActions(current);
});
