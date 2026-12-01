// Dormant internal source329 candidate, successor of exact tested closure343. No routes, source issuer, server import,
// path access, peer demand, probe refresh or producer. Import the exact live
// shared header reader, NOT a copied module with an independent slot pool.
import { performance } from 'node:perf_hooks';
import { readVerifiedHevcHeaderSlice } from './native-direct-header.js';
import { isTorrentFileFullyVerified } from './verified-torrent-file.js';
import { mediaAdmissionsClosed } from './media-shutdown.js';
import { originalSourceStreamEvidence, strictVideoEvidence } from '../../shared/media/source-video-evidence.js';

export const COMPLETE_SOURCE_READ_LIMITS=Object.freeze({
  requestBytes:65536,sliceBytes:4096,aggregateSlices:16,pieceBytes:8*1024*1024,
  readMs:1500,closeMs:2000,
});
const L=COMPLETE_SOURCE_READ_LIMITS;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH=/^[a-f0-9]{40}$/i;
const safe=n=>Number.isSafeInteger(n)&&n>=0;
const bounded=(n,max)=>Number.isSafeInteger(n)&&n>=1&&n<=max;
const refused=reason=>Object.freeze({kind:'refused',reason});
const EOF=Object.freeze({kind:'eof'});
// One logical borrower per exact store, not an additional physical slot pool.
// A failed close is sticky, retaining quarantine even after a late callback.
const heldStores=new WeakMap();
// Exact source scope from current native probe, not from an output plan.
// MP4 entry must be an explicit caller expectation and actual native metadata.
// No hvc1 default for absent/unknown entry, and no claim of all stsd samples.
function streamScope(name,media,sourceEntry,audioTrackOrder,audioStreamIndex){
  const v=media?.video,a=media?.audioTracks;
  if(typeof name!=='string'||!v||!Array.isArray(a)||
     !originalSourceStreamEvidence(media,a.length?audioTrackOrder:0))return null;
  const ev=strictVideoEvidence(media);
  if(ev.codec!=='hevc'||!ev.mp4Copy)return null;
  let container;
  if(/\.mkv$/i.test(name)&&media.nativeFormat==='matroska,webm'&&
      sourceEntry===null&&v.hevcSampleEntry==null)container='matroska';
  else if(/\.(?:mp4|m4v)$/i.test(name)&&
      typeof media.nativeFormat==='string'&&media.nativeFormat.split(',').some(x=>x==='mov'||x==='mp4')&&
      ['hvc1','hev1'].includes(sourceEntry)&&v.hevcSampleEntry===sourceEntry)container='mp4';
  else return null;
  const track=a[audioTrackOrder];
  if(a.length){
    if(!safe(audioTrackOrder)||!track||track.order!==audioTrackOrder||
       track.streamIndex!==audioStreamIndex||!safe(audioStreamIndex)||
       track.codec!=='aac'||track.profile!=='LC')return null;
  }else if(audioTrackOrder!==-1||audioStreamIndex!==-1)return null;
  return {container,sourceEntry,video:v,audio:a,track:track??null,
    videoStreamIndex:v.streamIndex,depth:ev.depth,
    signature:JSON.stringify([media.nativeFormat,media.videoStreamCount,v,a])};
}

/**
 * Trusted backend-only borrowing of a preexisting lease. Default off.
 * isSessionCurrent MUST use the actual session Map exact object.
 * getNativeProbeGeneration MUST be actual nativeCopyProbeGeneration from
 * torrent-probe.js (strict current probe, not continuation signature).
 * isOwnerCurrent MUST name the exact non-resurrecting outer borrower epoch.
 * registerRetirement MUST synchronously register the exact read lease with
 * the outer physical disposal fence, including forced session/store teardown
 * and native/delay-owner retirement. It receives a private object only;
 * no caller can start reads until registration returns literal true.
 * These callbacks are not client input or new authority; this module does
 * not implement the missing outer issuer/teardown integration.
 */
export function acquireVerifiedCompleteSourceReadLease({
  enabled=false,session,fileIndex,media,leaseToken,incarnation,
  isSessionCurrent,getNativeProbeGeneration,isOwnerCurrent,registerRetirement,
  sourceEntry,audioTrackOrder,audioStreamIndex,readMode='slice',closeTimeoutMs=L.closeMs,
}={}){
  if(enabled!==true||typeof isSessionCurrent!=='function'||
     typeof getNativeProbeGeneration!=='function'||typeof isOwnerCurrent!=='function'||
     typeof registerRetirement!=='function'||!bounded(closeTimeoutMs,L.closeMs)||
     !['slice','avio'].includes(readMode))return null;
  let reservedStore=null,reservation=null,keepReservation=false;
  try{
    const torrent=session?.torrent,files=torrent?.files,file=files?.[fileIndex];
    const store=torrent?.store,bits=torrent?.bitfield,pieces=torrent?.pieces;
    const get=store?.get,bitGet=bits?.get,leases=session?.leases;
    const offset=file?.offset,length=file?.length,pieceLength=torrent?.pieceLength,total=torrent?.length;
    const id=session?.id,infoHash=session?.infoHash,name=file?.name,path=file?.path;
    if(!safe(fileIndex)||!file||!Array.isArray(files)||!Array.isArray(pieces)||
       !store||typeof get!=='function'||typeof bitGet!=='function'||!(leases instanceof Map)||
       !safe(offset)||!safe(length)||!length||!bounded(pieceLength,L.pieceBytes)||
       !safe(total)||!safe(offset+length)||offset+length>total||
       pieces.length!==Math.ceil(total/pieceLength)||
       typeof id!=='string'||!/^[a-zA-Z0-9-]{1,64}$/.test(id)||
       typeof infoHash!=='string'||!HASH.test(infoHash)||torrent.infoHash!==infoHash||
       typeof name!=='string'||typeof path!=='string'||
       typeof leaseToken!=='string'||!UUID.test(leaseToken)||
       typeof incarnation!=='string'||!UUID.test(incarnation)||
       heldStores.has(store))return null;
    // Reserve before any trusted owner/probe callback or whole-file scan.
    // Same-store reentrant acquisition must see this reservation already.
    reservedStore=store;reservation={};heldStores.set(store,reservation);
    const scope=streamScope(name,media,sourceEntry,audioTrackOrder,audioStreamIndex);
    if(!scope)return null;
    const generation=getNativeProbeGeneration(session,fileIndex,media);
    if(!safe(generation)||generation===0)return null;
    const pieceCount=pieces.length;
    let admitted=false,revoked=false,reason=null,active=null,closePromise=null,closeResolve=null;
    let closeTimer=null,closed=false,uncertain=false,aggregatePending=false,admissionPending=true;
    const identity=Object.freeze({sessionId:id,incarnation,infoHash,fileIndex,
      fileOffset:offset,fileLength:length,pieceLength,probeGeneration:generation,
      sourceContainer:scope.container,sourceEntry:scope.sourceEntry,videoStreamIndex:scope.videoStreamIndex,
      audioTrackOrder,audioStreamIndex,audioCodec:scope.track?.codec??null,depth:scope.depth});
    function scopeCurrent(){
      // The actual native generation checks the full signed probe shape.
      // Explicitly retain the selected object and entry too, so an equal
      // replacement cannot silently become the borrowed track.
      const next=streamScope(name,media,sourceEntry,audioTrackOrder,audioStreamIndex);
      return !!next&&next.video===scope.video&&next.audio===scope.audio&&next.track===scope.track&&
        next.signature===scope.signature&&next.container===scope.container&&next.depth===scope.depth;
    }
    function revoke(why){
      if(!revoked){revoked=true;reason=why;}
      active?.interrupt();
    }
    function sourceCurrent(){
      if(revoked||closed||uncertain)return false;
      try{
        const until=leases.get(leaseToken);
        if(!mediaAdmissionsClosed()&&isSessionCurrent(session)===true&&isOwnerCurrent(identity)===true&&
           session.state==='ready'&&!session.closing&&session.id===id&&session.incarnation===incarnation&&
           session.infoHash===infoHash&&session.torrent===torrent&&session.leases===leases&&
           Number.isFinite(until)&&until>Date.now()&&!torrent.destroyed&&torrent.infoHash===infoHash&&
           torrent.files===files&&files[fileIndex]===file&&torrent.store===store&&store.get===get&&
           torrent.bitfield===bits&&bits.get===bitGet&&torrent.pieces===pieces&&pieces.length===pieceCount&&
           torrent.pieceLength===pieceLength&&torrent.length===total&&file.offset===offset&&
           file.length===length&&file.name===name&&file.path===path&&file.done===true&&
           getNativeProbeGeneration(session,fileIndex,media)===generation&&scopeCurrent()&&
           heldStores.get(store)===reservation&&!revoked&&!closed&&!uncertain)return true;
      }catch{}
      revoke('source-retired');return false;
    }
    if(!sourceCurrent())return null;
    function rangeCurrent(start,size,piece){
      if(!sourceCurrent()||!safe(start)||!bounded(size,L.sliceBytes)||size>length-start||
         !safe(piece)||piece>=pieceCount||
         Math.floor((offset+start)/pieceLength)!==piece||
         Math.floor((offset+start+size-1)/pieceLength)!==piece)return false;
      try{
        const v=bitGet.call(bits,piece);
        if(v!==true&&v!==1){revoke('piece-unverified');return false;}
      }catch{revoke('piece-unverified');return false;}
      return sourceCurrent();
    }
    function drained(){
      if(active&&active.logicalDone&&active.physicalDone)active=null;
      if(closeResolve&&!active&&!aggregatePending&&!admissionPending&&!uncertain&&!closed){
        closed=true;clearTimeout(closeTimer);
        if(heldStores.get(store)===reservation)heldStores.delete(store);
        const resolve=closeResolve;closeResolve=null;resolve(true);
      }
    }
    function cancel(){revoke('cancelled');return true;}
    function close(){
      if(closePromise)return closePromise;
      revoke('closed-by-owner');
      closePromise=new Promise(resolve=>{closeResolve=resolve;});
      closeTimer=setTimeout(()=>{
        if(closed||uncertain)return;
        uncertain=true;
        const resolve=closeResolve;closeResolve=null;resolve(false);
        // DO NOT release heldStores, even if a late callback finally arrives.
      },closeTimeoutMs);
      drained();
      return closePromise;
    }
    async function readOne(start,cap,deadline){
      if(!sourceCurrent())return refused(reason??'not-admitted');
      if(active)return refused('read-in-flight');
      // Positive short reads are intentional: a single physical slice, a
      // single checked piece, at most 4096 bytes. CacheChunkStore may charge a
      // whole piece on miss, hence the separate 8 MiB piece geometry bound.
      const absolute=offset+start,piece=Math.floor(absolute/pieceLength),within=absolute%pieceLength;
      const size=Math.min(cap,L.sliceBytes,length-start,pieceLength-within);
      if(!rangeCurrent(start,size,piece))return refused(reason??'unverified-range');
      let interrupt;
      const interrupted=new Promise(resolve=>{interrupt=()=>resolve(null);});
      const rec={logicalDone:false,physicalDone:false,started:false,callbackSeen:false,
        threw:false,interrupt};
      active=rec;
      // Facade does not create another store or reader. It forwards exactly
      // one get to the captured live store with the original receiver. If get
      // throws after dispatch, the shared helper's own catch would otherwise
      // treat that throw as physical completion. Swallow the throw here,
      // retaining the shared physical slot until a real callback, if any.
      const guarded={get(p,opts,finish){
        if(p!==piece||opts?.offset!==within||opts?.length!==size||
           !rangeCurrent(start,size,piece)||performance.now()>=deadline){
          revoke('range-retired-before-read');
          finish(Error('Range retired before physical read'));return;
        }
        rec.started=true;
        const callback=(error,bytes)=>{
          if(rec.callbackSeen)return;
          rec.callbackSeen=true;
          try{finish(error,bytes);}catch{rec.threw=true;revoke('reader-fault');}
        };
        try{
          const returned=get.call(store,p,opts,callback);
          // Callback-style store contract only. Unexpected thenables never
          // count as physical retirement; absorb rejection as sticky fault.
          if(returned&&typeof returned.then==='function'){
            revoke('reader-contract-fault');
            void Promise.resolve(returned).catch(()=>{});
          }
        }
        catch{rec.threw=true;revoke('reader-fault');}
      }};
      function physicalDone(){
        // The helper also invokes physicalDone synchronously on shared slot
        // refusal/no dispatch. Actual started reads require callback evidence.
        if(!rec.started||rec.callbackSeen){rec.physicalDone=true;drained();}
      }
      let timer;
      try{
        const remaining=deadline-performance.now();
        if(remaining<=0){rec.physicalDone=true;revoke('deadline');return refused(reason);}
        let work;
        try{work=readVerifiedHevcHeaderSlice(guarded,piece,within,size,remaining,physicalDone);}
        catch{if(!rec.started)rec.physicalDone=true;revoke('reader-fault');return refused(reason);}
        // Extra logical deadline covers a malformed helper/callback result.
        // No timeout/abort is used as evidence of physical completion.
        const timeout=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,deadline-performance.now()));});
        const part=await Promise.race([Promise.resolve(work).catch(()=>null),interrupted,timeout]);
        if(revoked||rec.threw)return refused(reason??'reader-fault');
        if(!rec.started&&rec.physicalDone&&!part)return refused('shared-slot-unavailable');
        if(!rec.physicalDone||!(part instanceof Uint8Array)||part.length!==size||
           performance.now()>=deadline){revoke('read-failed-or-timed-out');return refused(reason);}
        if(!rangeCurrent(start,size,piece))return refused(reason??'unverified-range');
        return Object.freeze({kind:'bytes',bytes:part});
      }catch{revoke('reader-fault');return refused(reason);}
      finally{clearTimeout(timer);rec.logicalDone=true;drained();}
    }
    async function readAt(start,cap,options={}){
      if(!admitted||revoked||closed||uncertain)return refused(reason??'not-admitted');
      if(!options||typeof options!=='object'||Array.isArray(options))return refused('invalid-range');
      const {timeoutMs=L.readMs}=options;
      if(!safe(start)||start>length||!bounded(cap,L.requestBytes)||!bounded(timeoutMs,L.readMs))
        return refused('invalid-range');
      if(active||aggregatePending)return refused('read-in-flight');
      const deadline=performance.now()+timeoutMs;
      aggregatePending=true;
      try{
        if(!sourceCurrent())return refused(reason??'not-admitted');
        if(start===length)return EOF;
        if(readMode==='slice')return await readOne(start,cap,deadline);
        // Optional AVIO-sized logical callback. Sequential same-piece physical
        // slices under one original deadline; no extra shared slot or parallel
        // demand. Never publish a partial aggregate if a later slice fails.
        const within=(offset+start)%pieceLength;
        const count=Math.min(cap,L.requestBytes,length-start,pieceLength-within);
        const piece=Math.floor((offset+start)/pieceLength);
        const bytes=new Uint8Array(count);
        let used=0,slices=0;
        while(used<count){
          if(!sourceCurrent()||performance.now()>=deadline||++slices>L.aggregateSlices){
            revoke('aggregate-retired-or-timed-out');return refused(reason);
          }
          const part=await readOne(start+used,count-used,deadline);
          if(part.kind!=='bytes'||part.bytes.length!==Math.min(count-used,L.sliceBytes)){
            // Shared-slot saturation before any dispatch remains a refusal,
            // not EOF or an automatic retry. Mid-aggregate failure revokes.
            if(used||part.kind!=='refused'||part.reason!=='shared-slot-unavailable')
              revoke('aggregate-read-failed');
            return refused(reason??part.reason??'aggregate-read-failed');
          }
          bytes.set(part.bytes,used);used+=part.bytes.length;
        }
        // All slices touch exactly one piece. Revalidate that piece again
        // after assembling, rather than doing a whole-file re-scan.
        if(!rangeCurrent(start,Math.min(count,L.sliceBytes),piece)||performance.now()>=deadline){
          revoke('aggregate-retired-or-timed-out');return refused(reason);
        }
        return Object.freeze({kind:'bytes',bytes});
      }catch{revoke('aggregate-read-failed');return refused(reason);}
      finally{aggregatePending=false;drained();}
    }
    const lease=Object.freeze({identity,length,current:()=>admitted&&sourceCurrent(),
      readAt,cancel,close,status:()=>Object.freeze({state:closed?'closed':uncertain?'uncertain':
        closePromise?'closing':revoked?'revoked':admitted?'active':'registering',
        reason,logicalPending:admissionPending||aggregatePending||!!active&&!active.logicalDone,
        physicalPending:!!active&&!active.physicalDone})});
    // Register before full-file scan and first read, while exact store reservation held.
    // A partial/throwing registration may still retain the close capability;
    // deny acquisition, drain this no-read lease, never return it to caller.
    try{
      // Once registration is attempted, only close/drained releases the
      // reservation; a partially registered retirement can hold the lease.
      keepReservation=true;
      const registered=registerRetirement(Object.freeze({session,store,lease}));
      if(registered!==true){
        // The trusted contract is synchronous. Never accept or leave an
        // accidental rejected async registration promise unobserved.
        if(registered&&typeof registered.then==='function')void Promise.resolve(registered).catch(()=>{});
        void close();return null;
      }
      // One complete-file snapshot, now under both reservations. No later
      // full-file scan or file.downloaded access on the chunk path.
      if(!sourceCurrent()||!isTorrentFileFullyVerified(torrent,fileIndex)||!sourceCurrent()){
        void close();return null;
      }
      admitted=true;
      return lease;
    }catch{void close();return null;}
    finally{admissionPending=false;drained();}
  }catch{return null;}
  finally{if(!keepReservation&&reservedStore&&heldStores.get(reservedStore)===reservation)heldStores.delete(reservedStore);}
}
