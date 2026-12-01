// Independent diagnostic-only output proof. No decoder/capability/admission.
// Actual emitted fMP4 init must be inspected, never substitute source private.
import {createHash} from 'node:crypto';
const CAP=4*1024*1024, INIT_CAP=64*1024;
const sha=b=>createHash('sha256').update(b).digest('hex');
const need=(ok)=>{if(!ok)throw Error('Unverified HEVC output initialization');};
function box(b,p,end){
  need(p+8<=end);
  let n=b.readUInt32BE(p),h=8;
  const type=b.toString('latin1',p+4,p+8);
  if(n===1){need(p+16<=end);const wide=b.readBigUInt64BE(p+8);need(wide<=BigInt(Number.MAX_SAFE_INTEGER));n=Number(wide);h=16;}
  need(n>=h&&n<=end-p);
  return {type,body:p+h,end:p+n,start:p};
}
function children(b,p,end,budget){
  const out=[];while(p<end){need(++budget.count<=512);const e=box(b,p,end);out.push(e);p=e.end;}
  return out;
}
function only(list,type){const a=list.filter(x=>x.type===type);need(a.length===1);return a[0];}
function readInit(prefix){
  need(Buffer.isBuffer(prefix)&&prefix.length<=CAP);
  let p=0,ftyp=null,moov=null;
  while(p<prefix.length){
    // moof may be beyond the small init cap; only its actual header is needed.
    need(p+8<=prefix.length&&p<=INIT_CAP);
    const type=prefix.toString('latin1',p+4,p+8);
    if(type==='moof'){
      need(ftyp&&moov&&p>=32);
      box(prefix,p,prefix.length);
      const init=prefix.subarray(0,p);return {init,moov};
    }
    const e=box(prefix,p,prefix.length);
    need(e.end<=INIT_CAP);
    if(type==='ftyp'){need(!ftyp&&!moov&&p===0);ftyp=e;}
    else if(type==='moov'){need(ftyp&&!moov);moov=e;}
    else need(['free','skip','sidx','styp'].includes(type));
    p=e.end;
  }
  throw Error('Missing actual fMP4 media boundary');
}
function parseConfig(c){
  need(c.length>=23&&c.length<=16384&&c[0]===1&&(c[13]&240)===240&&(c[15]&252)===252&&
    (c[16]&252)===252&&(c[17]&248)===248&&(c[18]&248)===248&&(c[21]&3)===3);
  const profile=c[1]&31,space=c[1]>>>6,depth=8+(c[17]&7),level=c[12];
  need(space===0&&[1,2].includes(profile)&&depth===(profile===1?8:10)&&level>0&&(c[16]&3)===1&&(c[18]&7)===depth-8);
  let at=23,count=0;const arrays=new Map();
  need(c[22]>=3&&c[22]<=5);
  for(let i=0;i<c[22];i++){
    need(at+3<=c.length);const head=c[at],type=head&63,n=c.readUInt16BE(at+1);at+=3;
    count+=n;need(!(head&64)&&[32,33,34,39,40].includes(type)&&!arrays.has(type)&&n>0&&count<=64);arrays.set(type,n);
    for(let j=0;j<n;j++){need(at+2<=c.length);const len=c.readUInt16BE(at);at+=2;
      need(len>=3&&at+len<=c.length&&(c[at]>>>1)===type&&!(c[at]&1)&&(c[at+1]>>>3)===0&&(c[at+1]&7)!==0);at+=len;
    }
  }
  need(at===c.length&&[32,33,34].every(t=>arrays.get(t)===1));
  let compat=0;for(let i=0;i<32;i++)if(c[2+(i>>>3)]&(128>>(i&7)))compat+=2**i;
  const constraints=[...c.subarray(6,12)];while(constraints.length&&constraints.at(-1)===0)constraints.pop();
  const suffix=[profile,compat.toString(16).toUpperCase(),(c[1]&32?'H':'L')+level,...constraints.map(v=>v.toString(16).toUpperCase())].join('.');
  return {profile,depth,suffix,configSha256:sha(c)};
}
export function inspectActualHevcOutputInit(prefix){
  const {init,moov}=readInit(prefix),budget={count:0};
  const kid=e=>children(init,e.body,e.end,budget);
  const tracks=kid(moov).filter(e=>e.type==='trak');
  need(tracks.length===2);
  let video=null,audio=false;
  for(const track of tracks){
    const mdia=only(kid(track),'mdia'),handler=only(kid(mdia),'hdlr');
    need(handler.body+12<=handler.end);
    const kind=init.toString('latin1',handler.body+8,handler.body+12);
    const stbl=only(kid(only(kid(mdia),'minf')),'stbl'),stsd=only(kid(stbl),'stsd');
    need(stsd.body+8<=stsd.end&&init.readUInt32BE(stsd.body+4)===1);
    const entries=children(init,stsd.body+8,stsd.end,budget);need(entries.length===1);
    const e=entries[0];
    if(kind==='soun'){need(!audio&&e.type==='mp4a');audio=true;continue;}
    need(kind==='vide'&&!video&&['hvc1','hev1'].includes(e.type)&&e.body+78<=e.end);
    const hvc=only(children(init,e.body+78,e.end,budget),'hvcC');
    const config=parseConfig(init.subarray(hvc.body,hvc.end));
    video={...config,sampleEntry:e.type,codec:e.type+'.'+config.suffix,
      width:init.readUInt16BE(e.body+24),height:init.readUInt16BE(e.body+26)};
  }
  need(video&&audio&&video.width>0&&video.height>0);
  return Object.freeze({...video,initBytes:init.length,initSha256:sha(init)});
}
// No exception/negative status may change pre-existing playback admission.
export function observeHevcOutputConfig(prefix,proof,context){
  try{
    if(!proof?.current()||proof.source.probeGeneration!==context.probeGeneration||
       proof.source.streamIndex!==context.videoStreamIndex||context.sampleEntry!=='hvc1')return {status:'source-unverified'};
    const out=inspectActualHevcOutputInit(prefix);
    if(!proof.current())return {status:'source-retired'};
    const matches=out.sampleEntry===context.sampleEntry&&out.suffix===proof.codecSuffix&&
      out.depth===proof.depth&&out.profile===proof.profile&&out.width===context.width&&out.height===context.height;
    return Object.freeze({status:matches?'actual-init-matches-source-hvcC-header-fields':'actual-init-mismatch',
      sourceConfigSha256:proof.configSha256,actualConfigSha256:out.configSha256,actualCodec:out.codec,
      initSha256:out.initSha256,probeGeneration:context.probeGeneration,
      videoStreamIndex:context.videoStreamIndex,audioStreamIndex:context.audioStreamIndex,
      startSeconds:context.startSeconds,effectiveStartSeconds:context.effectiveStartSeconds,
      decoderVerified:false,admissionAuthority:false});
  }catch{return {status:'actual-init-unverified'};}
}
export function hevcOutputDiagnosticHeaders(observation){
  const h={'X-LVL-Hevc-Config-Diagnostic':observation?.status||'source-unverified'};
  if(observation?.actualCodec){
    h['X-LVL-Hevc-Actual-Codec']=observation.actualCodec;
    h['X-LVL-Hevc-Actual-Init-Sha256']=observation.initSha256;
    h['X-LVL-Hevc-Source-Config-Sha256']=observation.sourceConfigSha256;
    h['X-LVL-Hevc-Actual-Config-Sha256']=observation.actualConfigSha256;
    h['X-LVL-Hevc-Probe-Generation']=String(observation.probeGeneration);
    h['X-LVL-Hevc-Video-Stream']=String(observation.videoStreamIndex);
    h['X-LVL-Hevc-Audio-Stream']=String(observation.audioStreamIndex);
  }
  return h;
}

