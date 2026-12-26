// A short voluntary reproduction note, not a freeform log upload. This filter
// catches common accidental disclosures; it cannot detect every identifier.
// Browser preview and Worker validation both call it, and the Worker rejects
// anything whose canonical value differs from the preview.
export const DESCRIPTION_MAX=500;
export const DESCRIPTION_BYTES=800;
export function checkReportDescription(value) {
  if(typeof value!=="string")return {ok:false,reason:"invalid"};
  // Bound the input before normalization; reject controls other than newline/tab.
  if(value.length>2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]/.test(value))return {ok:false,reason:"invalid"};
  const text=value.normalize("NFC").replace(/\r\n?/g,"\n").replace(/\t/g," ").trim();
  if(!text)return {ok:true,text:""};
  if(text.length>DESCRIPTION_MAX||new TextEncoder().encode(text).byteLength>DESCRIPTION_BYTES||text.split("\n").length>10)
    return {ok:false,reason:"length"};
  const scan=text.normalize("NFKC");
  const sensitive=[
    /\b(?:[a-z][a-z\d+.-]{1,15}:\/\/|www\.|magnet\s*:|file\s*:)/i,
    /\b(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:com|net|org|io|dev|app|me|info|xyz|edu|gov|ar|uk|es|invalid)\b/i,
    /\b[^\s@]+@[^\s@]+\.[^\s@]+/u,
    /(?:^|[\s('"])[a-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s('"])(?:~|\/(?:Users|home|mnt|var|tmp|etc|opt|private|Volumes|data|storage|sdcard|AppData))(?:[\\/])/im,
    /\b(?:password|passwd|pwd|api[_ -]?key|secret|authorization|refresh[_ -]?token|access[_ -]?token)\s*[:=]\s*\S|\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i,
    /\b(?:github_pat_|gh[pousr]_|sk-)[A-Za-z0-9_-]{10,}|\b[A-Za-z0-9_-]{32,}\b/,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[\da-f]{0,4}:){3,}[\da-f]{0,4}\b/i,
    /(?:^|\s)\+\d(?:[\d ()-]{6,18}\d)|\b\d{13,19}\b/,
    /\b[^\s]+\.(?:mkv|mp4|avi|mov|webm|torrent|srt|ass|vtt|log)\b/i,
    /(?:^|\n)\s*at\s+.+:\d+:\d+\)?\s*$|\b(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\s*[:\]]\s*.*(?:\d{4}-\d{2}-\d{2}|\bpid\s*[:=])|(?:^|\n)\s*(?:User-Agent|Cookie|Set-Cookie)\s*:/im,
  ];
  return sensitive.some(re=>re.test(scan))?{ok:false,reason:"sensitive"}:{ok:true,text};
}
