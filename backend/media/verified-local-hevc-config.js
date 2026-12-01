// Diagnostic-only staged module. No call site, admission, peer demand or output MIME.
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {originalSourceStreamEvidence,strictVideoEvidence} from '../../shared/media/source-video-evidence.js';
import {readVerifiedHevcHeaderSlice} from './native-direct-header.js';

export const SOURCE_CONFIG_LIMITS=Object.freeze({prefixBytes:65536,privateBytes:16384,
  sliceBytes:4096,pieces:16,reads:32,deadlineMs:1500,operations:1,
  pieceBytes:8*1024*1024,uniquePieceBytes:8*1024*1024,chargedReadPieceBytes:32*1024*1024});
const L=SOURCE_CONFIG_LIMITS;
const NEED=Symbol('more bounded prefix needed');
const bad=()=>{throw Error('Unverified Matroska HEVC source configuration');};
const check=x=>{if(!x)bad();};
const uint=(b,e)=>{
  check(e.end-e.body>=1&&e.end-e.body<=8);
  let n=0n;for(let i=e.body;i<e.end;i++)n=(n<<8n)|BigInt(b[i]);
  return n;
};
const small=(b,e)=>{const n=uint(b,e);check(n<=BigInt(Number.MAX_SAFE_INTEGER));return Number(n);};
const text=(b,e)=>Buffer.from(b.subarray(e.body,e.end)).toString('latin1');
const safeInt=n=>Number.isSafeInteger(n)&&n>=0;

function header(b,at,limit){
  function vint(p,size){
    check(p<limit);
    if(p>=b.length)throw NEED;
    let mask=128,n=1;
    while(n<=(size?8:4)&&!(b[p]&mask)){mask>>=1;n++;}
    check(n<=(size?8:4)&&p+n<=limit);
    if(p+n>b.length)throw NEED;
    let v=BigInt(size?b[p]&(mask-1):b[p]);
    for(let i=1;i<n;i++)v=(v<<8n)|BigInt(b[p+i]);
    if(size&&v===(1n<<BigInt(7*n))-1n)return {v:null,next:p+n};
    check(v<=BigInt(Number.MAX_SAFE_INTEGER));
    return {v:Number(v),next:p+n};
  }
  const id=vint(at,false),s=vint(id.next,true);
  const end=s.v===null?null:s.next+s.v;
  check(end===null||(Number.isSafeInteger(end)&&end<=limit));
  return {id:id.v,start:at,body:s.next,end};
}
function complete(e,b){check(e.end!==null&&e.end<=L.prefixBytes);if(e.end>b.length)throw NEED;return e;}
function children(b,parent,budget){
  const out=[];
  for(let p=parent.body;p<parent.end;){
    check(++budget.count<=512);
    const e=complete(header(b,p,parent.end),b);
    out.push(e);p=e.end;
  }
  return out;
}
function only(list,id,optional=false){
  const items=list.filter(e=>e.id===id);
  check(items.length===1||(optional&&items.length===0));
  return items[0]??null;
}
function expectation(media){
  const v=media?.video, ev=strictVideoEvidence(media);
  // Restrict to the actual retained layout: unique primary video, stream 0,
  // exact track ordering, all audio/subtitle indices corroborated by probe.
  if(!originalSourceStreamEvidence(media)||!ev.mp4Copy||ev.codec!=='hevc'
    || v.streamIndex!==0||media.nativeFormat!=='matroska,webm'
    || v.hevcSampleEntry!=null||!safeInt(v.width)||!safeInt(v.height)||!v.width||!v.height
    || !Array.isArray(media.subtitleTracks)||media.subtitleTracks.length>64)return null;
  const tracks=[{index:0,type:1},...media.audioTracks.map(a=>({index:a.streamIndex,type:2})),
    ...media.subtitleTracks.map(s=>({index:s.streamIndex,type:17}))].sort((a,b)=>a.index-b.index);
  if(tracks.length>64||!tracks.every((t,i)=>t.index===i))return null;
  return {profile:ev.depth===10?2:1,depth:ev.depth,width:v.width,height:v.height,tracks};
}
function configRecord(b,expected){
  check(b.length>=23&&b.length<=L.privateBytes&&b[0]===1);
  const profile=b[1]&31,space=b[1]>>>6,depth=8+(b[17]&7);
  check(profile===expected.profile&&depth===expected.depth&&space===0&&b[12]>0
    &&(b[16]&3)===1&&(b[18]&7)===depth-8&&(b[21]&3)===3);
  // ISO reserved bits and structurally complete distinct arrays. Do not
  // claim SPS/PTL or active-slice semantics from this record alone.
  check((b[13]&240)===240&&(b[15]&252)===252&&(b[16]&252)===252
    &&(b[17]&248)===248&&(b[18]&248)===248);
  let p=23;const types=new Set();
  check(b[22]>=3&&b[22]<=64);
  for(let i=0;i<b[22];i++){
    check(p+3<=b.length);
    const type=b[p]&63,count=b[p+1]*256+b[p+2];
    check(!(b[p]&64)&&!types.has(type)&&count>=1&&count<=64);
    types.add(type);p+=3;
    for(let n=0;n<count;n++){
      check(p+2<=b.length);const len=b[p]*256+b[p+1];p+=2;
      check(len>=2&&p+len<=b.length&&!(b[p]&128)&&((b[p]>>>1)&63)===type&&(b[p+1]&7)!==0);
      p+=len;
    }
  }
  check(p===b.length&&[32,33,34].every(t=>types.has(t)));
  let flags=0;
  for(let i=0;i<32;i++)flags=flags*2+((b[2+(i>>>3)]>>>(7-(i&7)))&1); // raw flags
  let reversed=0;for(let i=0;i<32;i++){reversed=reversed*2+(flags&1);flags>>>=1;}
  const constraints=Array.from(b.subarray(6,12));while(constraints.length&&constraints.at(-1)===0)constraints.pop();
  const suffix=[profile,reversed.toString(16).toUpperCase(),((b[1]&32)?'H':'L')+b[12],
    ...constraints.map(x=>x.toString(16).toUpperCase())].join('.');
  return {profile,depth,level:b[12],profileSpace:space,codecSuffix:suffix,
    configBytes:b.length,configSha256:createHash('sha256').update(b).digest('hex')};
}

// Only a finite initial Tracks element, before any Cluster. Never search
// payloads for signatures. Prefix acquisition cannot certify late Tracks,
// future parameter updates or the whole movie. No MP4 sample entry is inferred.
function parse(b,fileLength,expected){
  const budget={count:0};
  check(b instanceof Uint8Array&&b.length<=L.prefixBytes&&safeInt(fileLength)&&b.length<=fileLength);
  const ebml=complete(header(b,0,fileLength),b);
  check(ebml.id===0x1a45dfa3&&ebml.end<=4096);
  const doc=only(children(b,ebml,budget),0x4282);
  check(doc.end-doc.body===8&&text(b,doc)==='matroska');
  const seg=header(b,ebml.end,fileLength);check(seg.id===0x18538067);
  const segmentEnd=seg.end??fileLength;
  let tr=null;
  for(let p=seg.body;p<segmentEnd;){
    check(++budget.count<=512);
    const e=header(b,p,segmentEnd);
    check(e.id!==0x1f43b675);
    complete(e,b);
    if(e.id===0x1654ae6b){tr=e;break;}
    p=e.end;
  }
  check(tr!==null);
  const entries=children(b,tr,budget).filter(e=>e.id===0xae);
  check(entries.length===expected.tracks.length);
  const nums=new Set(),uids=new Set();let result=null;
  for(let i=0;i<entries.length;i++){
    const fields=children(b,entries[i],budget);
    const number=small(b,only(fields,0xd7)),uid=uint(b,only(fields,0x73c5)).toString();
    const type=small(b,only(fields,0x83)),codec=text(b,only(fields,0x86));
    const enabled=only(fields,0xb9,true);
    check(number>0&&!nums.has(number)&&uid!=='0'&&!uids.has(uid)
      &&type===expected.tracks[i].type&&(!enabled||small(b,enabled)===1));
    nums.add(number);uids.add(uid);
    check((type===1&&codec==='V_MPEGH/ISO/HEVC')||(type===2&&codec.startsWith('A_'))||(type===17&&codec.startsWith('S_')));
    if(type!==1)continue;
    check(i===0&&result===null&&!only(fields,0x6d80,true));
    const video=children(b,only(fields,0xe0),budget);
    check(small(b,only(video,0xb0))===expected.width&&small(b,only(video,0xba))===expected.height);
    const priv=only(fields,0x63a2);
    check(priv.end-priv.body<=L.privateBytes);
    result={...configRecord(b.subarray(priv.body,priv.end),expected),trackNumber:number,trackUid:uid,
      streamIndex:0,privateStart:priv.body,privateEnd:priv.end,tracksEnd:tr.end};
  }
  check(result!==null);
  // Reject another immediately visible Tracks header before first Cluster.
  // Do not require reads of large unrelated Attachments/Cues following Tracks.
  if(tr.end<segmentEnd){
    const following=header(b,tr.end,segmentEnd);
    check(following.id!==0x1654ae6b);
  }
  for(let p=tr.end;p<segmentEnd&&p<b.length;){
    let next;try{next=header(b,p,segmentEnd);}catch(e){if(e===NEED)break;throw e;}
    check(next.id!==0x1654ae6b);
    if(next.id===0x1f43b675||next.end===null||next.end>b.length)break;
    check(++budget.count<=512);p=next.end;
  }
  return Object.freeze({...result,kind:'matroska-codec-private-diagnostic',sampleEntry:null,deliveryVerified:false,decoderVerified:false});
}
export function parseMatroskaHevcSourceConfig(prefix,fileLength,media){
  try{const expected=expectation(media);return expected?parse(prefix,fileLength,expected):null;}catch{return null;}
}

// One logical HEVC acquisition; physical callbacks share native-direct-header's
// existing four WebM slots. No independent pool; timeout holds logical slot.
let busy=false;
export async function acquireVerifiedMatroskaHevcSourceConfig({session,fileIndex,media,
  leaseToken,incarnation,isSessionCurrent,getNativeProbeGeneration}={}){
  if(busy)return null;
  busy=true;
  let pending=false,finished=false;
  try{
    const expected=expectation(media);
    if(!expected||typeof isSessionCurrent!=='function'||typeof getNativeProbeGeneration!=='function'
      ||!safeInt(fileIndex)||typeof leaseToken!=='string'||leaseToken.length!==36
      ||typeof incarnation!=='string'||!incarnation)return null;
    const torrent=session?.torrent,files=torrent?.files,file=files?.[fileIndex];
    const store=torrent?.store,bits=torrent?.bitfield,pieces=torrent?.pieces;
    const offset=file?.offset,length=file?.length,pieceLength=torrent?.pieceLength,total=torrent?.length;
    const infoHash=session?.infoHash,id=session?.id,name=file?.name,path=file?.path,leases=session?.leases;
    if(!file||typeof store?.get!=='function'||typeof bits?.get!=='function'||!Array.isArray(files)
      ||!safeInt(offset)||!safeInt(length)||!length||!safeInt(pieceLength)||!pieceLength||pieceLength>L.pieceBytes
      ||!safeInt(total)||!safeInt(offset+length)||offset+length>total
      ||!Array.isArray(pieces)||pieces.length!==Math.ceil(total/pieceLength)
      ||typeof name!=='string'||!/\.mkv$/i.test(name)||typeof path!=='string'
      ||typeof id!=='string'||typeof infoHash!=='string'||! /^[a-f0-9]{40}$/i.test(infoHash)
      ||torrent.infoHash!==infoHash||!(leases instanceof Map))return null;
    const pieceCount=pieces.length;
    const generation=getNativeProbeGeneration(session,fileIndex,media);
    if(!Number.isSafeInteger(generation)||generation<=0)return null;
    const signature=JSON.stringify(expected);
    let retired=false;
    const ownerCurrent=()=>{
      if(retired)return false;
      try{
        const until=leases.get(leaseToken);
        retired=!(isSessionCurrent(session)===true&&session.state==='ready'&&!session.closing
          &&session.id===id&&session.incarnation===incarnation&&session.infoHash===infoHash
          &&session.torrent===torrent&&session.leases===leases&&Number.isFinite(until)&&until>Date.now()
          &&!torrent.destroyed&&torrent.infoHash===infoHash&&torrent.files===files&&files[fileIndex]===file
          &&torrent.store===store&&torrent.bitfield===bits&&torrent.pieces===pieces&&pieces.length===pieceCount
          &&torrent.pieceLength===pieceLength&&torrent.length===total
          &&file.offset===offset&&file.length===length&&file.name===name&&file.path===path
          &&getNativeProbeGeneration(session,fileIndex,media)===generation
          &&JSON.stringify(expectation(media))===signature);
      }catch{retired=true;}
      return !retired;
    };
    const rangeCurrent=end=>{
      if(!ownerCurrent()||!safeInt(end)||end<=0||end>Math.min(length,L.prefixBytes))return false;
      const first=Math.floor(offset/pieceLength),last=Math.floor((offset+end-1)/pieceLength);
      // CacheChunkStore may read an entire piece on a miss, even for a
      // small logical slice. Conservatively charge its full declared size;
      // this is an upper bound on intersected piece geometry, not measured I/O.
      const pieceCount=last-first+1;
      if(pieceCount>L.pieces||pieceCount*pieceLength>L.uniquePieceBytes)return false;
      try{for(let i=first;i<=last;i++){
        const bit=bits.get(i);if(bit!==true&&bit!==1){retired=true;return false;}
      }}catch{retired=true;return false;}
      return ownerCurrent();
    };
    if(!ownerCurrent())return null;
    // No await before acquiring slot. Never release a timed-out physical read early.
    const deadline=performance.now()+L.deadlineMs;
    const buffer=new Uint8Array(Math.min(length,L.prefixBytes));
    let used=0,reads=0,chargedReadPieceBytes=0;
    const slice=async(piece,within,size,end)=>{
      const remaining=deadline-performance.now();
      if(remaining<=0||!rangeCurrent(end))return null;
      pending=true;
      const physicalDone=()=>{pending=false;if(finished)busy=false;};
      const part=await readVerifiedHevcHeaderSlice(store,piece,within,size,remaining,physicalDone);
      return part&&performance.now()<deadline&&rangeCurrent(end)?part:null;
    };
    while(used<buffer.length&&reads<L.reads&&performance.now()<deadline){
      const absolute=offset+used,piece=Math.floor(absolute/pieceLength),within=absolute%pieceLength;
      const size=Math.min(buffer.length-used,L.sliceBytes,pieceLength-within),end=used+size;
      // Also bound repeat requests for the same piece: cache hit/eviction
      // and actual lower-level bytes are unknown. Charge every logical call
      // as one full piece, never assume the cache makes repeated slices free.
      if(chargedReadPieceBytes+pieceLength>L.chargedReadPieceBytes)return null;
      chargedReadPieceBytes+=pieceLength;
      reads++;const part=await slice(piece,within,size,end);
      if(!part||!rangeCurrent(end)||performance.now()>=deadline)return null;
      buffer.set(part,used);used=end;
      try{
        const value=parse(buffer.subarray(0,used),length,expected);
        if(!rangeCurrent(used)||performance.now()>=deadline)return null;
        const checkedEnd=used;
        return Object.freeze({...value,source:Object.freeze({sessionId:id,incarnation,infoHash,fileIndex,
          fileLength:length,fileOffset:offset,probeGeneration:generation,streamIndex:0}),
          verifiedPrefixBytes:checkedEnd,current(){return rangeCurrent(checkedEnd);}});
      }catch(e){if(e!==NEED)return null;}
    }
    return null;
  }catch{return null;}
  finally{finished=true;if(!pending)busy=false;}
}

