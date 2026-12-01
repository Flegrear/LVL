// Build the Win32 AppContainer owner and its isolated WebView2 worker.
// Reuse the exact SDK pin already used by the popup player.
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import AdmZip from "adm-zip";
import {WEBVIEW2_SDK,sdkPackage} from "./build-popup.mjs";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
export function buildSourceSandbox({out=path.join(root,"build/source-browser")}={}) {
  if(process.platform!=="win32")throw Error("Source sandbox is Windows-only");
  const windows=process.env.WINDIR||process.env.SystemRoot;
  const compiler=path.join(windows,"Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  if(!fs.existsSync(compiler))throw Error("Windows C# compiler is unavailable");
  fs.mkdirSync(out,{recursive:true});
  const exe=path.join(out,"LVL-SourceSandbox.exe");
  execFileSync(compiler,["/nologo","/target:exe","/platform:x64","/optimize+",`/out:${exe}`,path.join(root,"launcher/LvlSourceSandbox.cs")],
    {windowsHide:true,stdio:"inherit",timeout:60000});
  return exe;
}
export function buildSourceWebView({out=path.join(root,"build/source-browser"),
  sdk=path.join(root,"build/popup-cache",`microsoft.web.webview2.${WEBVIEW2_SDK.version}.nupkg`)}={}) {
  if(process.platform!=="win32")throw Error("Source WebView is Windows-only");
  extractWebViewSdk(out,sdk);
  return compileWebViewHost(out,"launcher/LvlSourceWebView.cs","LVL-SourceWebView.exe");
}
// The ordinary check window for sites behind a browser check (Cloudflare):
// not sandboxed; it hands that site's cookies and its user agent to LVL.
export function buildSourceCheck({out=path.join(root,"build/source-browser"),
  sdk=path.join(root,"build/popup-cache",`microsoft.web.webview2.${WEBVIEW2_SDK.version}.nupkg`)}={}) {
  if(process.platform!=="win32")throw Error("Source check is Windows-only");
  extractWebViewSdk(out,sdk);
  return compileWebViewHost(out,"launcher/LvlSourceCheck.cs","LVL-SourceCheck.exe");
}
function extractWebViewSdk(out,sdk) {
  const bytes=fs.readFileSync(sdk);
  if(createHash("sha256").update(bytes).digest("hex")!==WEBVIEW2_SDK.sha256)throw Error("Source WebView SDK pin mismatch");
  fs.mkdirSync(out,{recursive:true});
  const zip=new AdmZip(bytes);
  for(const [name,dest] of [
    ["lib/net462/Microsoft.Web.WebView2.Core.dll","Microsoft.Web.WebView2.Core.dll"],
    ["lib/net462/Microsoft.Web.WebView2.WinForms.dll","Microsoft.Web.WebView2.WinForms.dll"],
    ["runtimes/win-x64/native/WebView2Loader.dll","WebView2Loader.dll"],
    ["LICENSE.txt","WEBVIEW2-LICENSE.txt"],["NOTICE.txt","WEBVIEW2-NOTICE.txt"],
  ]) {
    const entry=zip.getEntry(name);
    if(!entry)throw Error("Pinned SDK entry missing: "+name);
    fs.writeFileSync(path.join(out,dest),entry.getData());
  }
}
function compileWebViewHost(out,source,name) {
  const compiler=path.join(process.env.WINDIR||process.env.SystemRoot,"Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const exe=path.join(out,name);
  execFileSync(compiler,["/nologo","/target:winexe","/platform:x64","/optimize+",
    `/out:${exe}`,"/reference:System.Windows.Forms.dll","/reference:System.Drawing.dll","/reference:System.Web.Extensions.dll",
    `/reference:${path.join(out,"Microsoft.Web.WebView2.Core.dll")}`,
    `/reference:${path.join(out,"Microsoft.Web.WebView2.WinForms.dll")}`,
    path.join(root,source)],{windowsHide:true,stdio:"inherit",timeout:60000});
  return exe;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const outAt=process.argv.indexOf("--out");
  if(outAt!==-1&&!process.argv[outAt+1])throw Error("Missing output folder");
  const out=outAt===-1?path.join(root,"build/source-browser"):path.resolve(process.argv[outAt+1]);
  const sdkAt=process.argv.indexOf("--sdk");
  if(sdkAt!==-1&&!process.argv[sdkAt+1])throw Error("Missing pinned SDK path");
  const sdk=process.argv.includes("--webview")?(sdkAt===-1?await sdkPackage(path.join(root,"build/popup-cache")):path.resolve(process.argv[sdkAt+1])):null;
  console.log(buildSourceSandbox({out}));
  if(sdk)console.log(buildSourceWebView({out,sdk}));
  if(sdk)console.log(buildSourceCheck({out,sdk}));
}
