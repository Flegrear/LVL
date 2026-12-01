// Private whole-source SHA authority over the exact v2 verified borrower.
// No persistent ledger, direct store reads, peer demand, producer or public route.
import {createHash,timingSafeEqual} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {authenticateWholeSourceMetadata} from './whole-source-metadata.js';
export const WHOLE_SOURCE_LIMITS=Object.freeze({
  maxBytes:2*1024**3,maxBlocks:65536,maxPieces:32768,maxPhysicalSlices:600000,
  blockBytes:65536,sliceBytes:4096,readMs:1500,prepareMs:120000,closeReserveMs:2200,cacheEntries:4,
});
const L=WHOLE_SOURCE_LIMITS,sha1=/^[0-9a-f]{40}$/;
const safe=n=>Number.isSafeInteger(n)&&n>=0;
const positive=(n,max)=>safe(n)&&n>0&&n<=max;
const denied=reason=>Object.freeze({kind:'refused',reason});
const eof=Object.freeze({kind:'eof'});
const digest=bytes=>createHash('sha256').update(bytes).digest();
const fields=['sessionId','incarnation','infoHash','fileIndex','fileOffset','fileLength','pieceLength',
  'probeGeneration','sourceContainer','sourceEntry','videoStreamIndex','audioTrackOrder','audioStreamIndex','audioCodec','depth'];
function geometry(offset,length,piece,total){
  if(!safe(offset)||!positive(length,L.maxBytes)||!positive(piece,8388608)||
    piece<L.sliceBytes||piece%L.sliceBytes!==0||!safe(total)||!safe(offset+length)||
    offset+length>total||offset%piece!==0||
    ((offset+length)%piece!==0&&offset+length!==total))return null;
  // Every selected piece must be covered in full, except the true final torrent
  // piece whose length is total%piece. No read into other torrent files.
  const pieces=Math.ceil(length/piece),per=Math.ceil(piece/L.blockBytes);
  const last=length-(pieces-1)*piece;
  const blocks=(pieces-1)*per+Math.ceil(last/L.blockBytes);
  const slices=Math.ceil(length/L.sliceBytes);
  if(!positive(pieces,L.maxPieces)||!positive(blocks,L.maxBlocks)||!positive(slices,L.maxPhysicalSlices))return null;
  return Object.freeze({offset,length,piece,total,pieces,blocks,per,slices,first:offset/piece,
    blockAt(at){
      const relPiece=Math.floor(at/piece),within=at%piece,block=Math.floor(within/L.blockBytes);
      const start=relPiece*piece+block*L.blockBytes;
      return {start,size:Math.min(L.blockBytes,length-start,piece-block*L.blockBytes),
        index:relPiece*per+block,piece:relPiece,endsPiece:start+Math.min(L.blockBytes,length-start,piece-block*L.blockBytes)===Math.min(length,(relPiece+1)*piece)};
    },
  });
}
export function createWholeSourceReceiptAuthority({acquire,isSessionCurrent,getNativeProbeGeneration,captureBacking,admissionsClosed}={}){
  if(![acquire,isSessionCurrent,getNativeProbeGeneration,captureBacking,admissionsClosed].every(f=>typeof f==='function'))
    throw TypeError('Whole-source authority requires actual backend dependencies');
  const cache=new Map(),owners=new WeakMap();
  let preparing=false;
  // Independent process-local identity. Never select by caller SHA, filename,
  // torrent hash alone, media content hash or an arbitrary supplied receipt.
  function binding(args){
    try{
      const {session,fileIndex,media,incarnation,sourceEntry,audioTrackOrder,audioStreamIndex}=args;
      const torrent=session?.torrent,store=torrent?.store,files=torrent?.files,file=files?.[fileIndex],
        bits=torrent?.bitfield,pieces=torrent?.pieces,hashes=torrent?._hashes;
      const id=session?.id,infoHash=session?.infoHash,offset=file?.offset,length=file?.length,
        piece=torrent?.pieceLength,total=torrent?.length,name=file?.name,path=file?.path;
      const generation=getNativeProbeGeneration(session,fileIndex,media);
      const g=geometry(offset,length,piece,total);
      if(args.enabled!==true||!safe(fileIndex)||!store||!g||!file||!Array.isArray(files)||
        !Array.isArray(pieces)||!Array.isArray(hashes)||hashes.length!==Math.ceil(total/piece)||
        pieces.length!==hashes.length||!bits||typeof bits.get!=='function'||!sha1.test(infoHash??'')||
        typeof args.isOwnerCurrent!=='function'||!positive(generation,Number.MAX_SAFE_INTEGER))return null;
      const backing=captureBacking(session);
      if(!backing||typeof backing.current!=='function')return null;
      const metadata=authenticateWholeSourceMetadata(torrent,fileIndex,g,infoHash);
      if(!metadata)return null;
      const video=media?.video,audios=media?.audioTracks,selected=audios?.[audioTrackOrder]??null;
      const nameScope=()=>JSON.stringify([media.nativeFormat,media.videoStreamCount,video,audios]);
      const signature=nameScope(),bitGet=bits.get;
      const sourceCurrent=()=>{
        try{return admissionsClosed()===false&&isSessionCurrent(session)===true&&session.id===id&&session.incarnation===incarnation&&
          session.infoHash===infoHash&&session.state==='ready'&&!session.closing&&session.torrent===torrent&&
          torrent.ready===true&&!torrent.destroyed&&torrent.infoHash===infoHash&&torrent.store===store&&
          torrent.files===files&&files[fileIndex]===file&&file.done===true&&file.offset===offset&&
          file.length===length&&file.name===name&&file.path===path&&torrent.pieceLength===piece&&
          torrent.length===total&&torrent.pieces===pieces&&pieces.length===hashes.length&&
          torrent._hashes===hashes&&hashes.length===Math.ceil(total/piece)&&
          torrent.bitfield===bits&&bits.get===bitGet&&media.video===video&&media.audioTracks===audios&&
          (audios?.[audioTrackOrder]??null)===selected&&nameScope()===signature&&
          getNativeProbeGeneration(session,fileIndex,media)===generation&&backing.current()===true&&metadata.current()===true;
        }catch{return false;}
      };
      const matches=a=>a?.enabled===true&&a.session===session&&a.fileIndex===fileIndex&&a.media===media&&
        a.incarnation===incarnation&&a.sourceEntry===sourceEntry&&a.audioTrackOrder===audioTrackOrder&&
        a.audioStreamIndex===audioStreamIndex&&typeof a.isOwnerCurrent==='function';
      const expected=i=>{
        const h=hashes[g.first+i];
        return sha1.test(h??'')&&h===metadata.expected(i)?h:null;
      };
      return sourceCurrent()?{store,g,matches,sourceCurrent,expected}:null;
    }catch{return null;}
  }
  function invalidate(entry){
    entry.invalid=true;entry.leaves=[];entry.pieceHashes=[];entry.sha=null;
    if(cache.get(entry.binding.store)===entry)cache.delete(entry.binding.store);
  }
  function live(entry){
    if(!entry||entry.invalid)return false;
    if(!entry.binding.sourceCurrent()){invalidate(entry);return false;}
    return true;
  }
  function find(args){
    const entry=cache.get(args?.session?.torrent?.store);
    return live(entry)&&entry.binding.matches(args)?entry:null;
  }
  function exactOwner(args,identity){
    try{return args.isOwnerCurrent(identity)===true;}catch{return false;}
  }
  function matchesIdentity(a,b){return !!a&&!!b&&fields.every(k=>Object.hasOwn(a,k)&&Object.hasOwn(b,k)&&a[k]===b[k]);}
  function openUnderlying(args){
    const {session,fileIndex,media,leaseToken,incarnation,sourceEntry,audioTrackOrder,audioStreamIndex,isOwnerCurrent}=args;
    try{return acquire({enabled:true,session,fileIndex,media,leaseToken,incarnation,sourceEntry,
      audioTrackOrder,audioStreamIndex,isOwnerCurrent,readMode:'avio'});}
    catch{return null;}
  }
  async function retire(source){
    try{return await source.close()===true;}catch{return false;}
  }
  function trimCache(){
    for(const e of [...cache.values()])live(e);
    if(cache.size<L.cacheEntries)return true;
    for(const [store,e] of cache){
      if(!active(e)){invalidate(e);return cache.size<L.cacheEntries;}
    }
    return false;
  }
  function active(e){
    for(const base of e.active){
      try{if(base.status().state==='closed')e.active.delete(base);}
      catch{}
    }
    return e.active.size;
  }
  // Explicit preparation, never invoked automatically from open(), lookup()
  // or readAt(). Only one scan in this authority, same borrower reservation
  // and existing shared 4 physical slice slots. No automatic retries.
  async function prepare(args={},options={}){
    if(args?.enabled!==true||preparing||admissionsClosed()!==false||
       !positive(options?.timeoutMs??L.prepareMs,L.prepareMs)||(options?.timeoutMs??L.prepareMs)<=L.closeReserveMs)
      return denied('preparation-disabled-or-busy');
    preparing=true;
    let source=null,entry=null,retired=false,reason='preparation-refused';
    const end=performance.now()+(options.timeoutMs??L.prepareMs),scanEnd=end-L.closeReserveMs;
    try {
    const existing=find(args);
    if(existing){
      return exactOwner(args,existing.identity)?Object.freeze({kind:'cached'}):denied('owner-retired');
    }
    try{
      // Never replace a receipt used by an active source, even another track.
      const prior=cache.get(args.session?.torrent?.store);
      if(prior&&live(prior)&&active(prior)!==0)return denied('source-in-use');
      if(prior)invalidate(prior);
      if(!trimCache())return denied('cache-busy');
      const b=binding(args);
      if(!b)return denied('unproven-backing-or-partial-piece');
      source=openUnderlying(args);
      if(!source||!source.current()||!exactOwner(args,source.identity)||!b.sourceCurrent()||
        source.length!==b.g.length||source.identity?.fileOffset!==b.g.offset||
        source.identity?.pieceLength!==b.g.piece){reason='borrower-refused';throw Error(reason);}
      const identity=source.identity;
      const whole=createHash('sha256'),leaves=new Array(b.g.blocks),pieceHashes=new Array(b.g.pieces);
      let at=0,count=0,physical=0,pieceIndex=-1,pieceHash=null,expected=null;
      const current=()=>performance.now()<scanEnd&&b.sourceCurrent()&&source.current()&&exactOwner(args,identity);
      while(at<source.length){
        if(!current()){reason='preparation-retired-or-deadline';throw Error(reason);}
        const block=b.g.blockAt(at);
        if(block.start!==at||block.index!==count||block.size<=0||
           ++count>L.maxBlocks||(physical+=Math.ceil(block.size/L.sliceBytes))>L.maxPhysicalSlices)
          throw Error('geometry');
        if(block.piece!==pieceIndex){
          pieceIndex=block.piece;expected=b.expected(pieceIndex);
          if(!expected)throw Error('Missing authenticated piece hash');
          pieceHash=createHash('sha1');
        }
        const timeoutMs=Math.min(L.readMs,Math.floor(scanEnd-performance.now()));
        if(timeoutMs<1){reason='preparation-deadline';throw Error(reason);}
        const out=await source.readAt(at,block.size,{timeoutMs});
        if(!current()||out?.kind!=='bytes'||!(out.bytes instanceof Uint8Array)||out.bytes.length!==block.size){
          reason=out?.reason??'incomplete-verified-read';throw Error(reason);
        }
        // Exact bytes of this one admitted logical block, never any caller SHA.
        const bytes=Buffer.from(out.bytes);
        whole.update(bytes);pieceHash.update(bytes);leaves[block.index]=digest(bytes);
        if(block.endsPiece){
          const actual=pieceHash.digest('hex');
          if(actual!==expected||b.expected(pieceIndex)!==expected){
            reason='torrent-piece-hash-mismatch';throw Error(reason);
          }
          pieceHashes[pieceIndex]=expected;
          pieceHash=null;
        }
        at+=bytes.length;
        if(count%16===0)await yieldTurn(); // at most 1MiB before yielding
      }
      const sha=whole.digest('hex');
      if(at!==source.length||count!==b.g.blocks||physical!==b.g.slices||
         pieceIndex!==b.g.pieces-1||pieceHash!==null||!current()||/^0{64}$/.test(sha))
        throw Error('incomplete scan');
      // EOF is explicit and checked, but never substitute EOF for bytes.
      const remaining=Math.min(L.readMs,Math.floor(scanEnd-performance.now()));
      if(remaining<1||(await source.readAt(at,1,{timeoutMs:remaining}))?.kind!=='eof'||!current())
        throw Error('missing exact EOF');
      entry={binding:b,identity,sha,leaves,pieceHashes,active:new Set(),invalid:false,
        verifiedBytes:at,physicalSlices:physical};
    }catch{entry=null;}
    finally{
      // Close even on shared-slot refusal/timeout. A logical deadline alone
      // never frees a physical slot or publishes a positive cache entry.
      if(source)retired=await retire(source);
    }
    if(!entry||!retired||performance.now()>=end||!live(entry)||!exactOwner(args,entry.identity))
      return denied(!retired&&source?'physical-retirement-unproven':reason);
    // No await after the final generation/owner check and publication.
    cache.set(entry.binding.store,entry);
    return Object.freeze({kind:'prepared',verifiedBytes:entry.verifiedBytes,physicalSlices:entry.physicalSlices});
    } finally {preparing=false;}
  }
  // Cached admission is synchronous; the exact v2 acquisition does its existing
  // bitfield snapshot only. No file bytes or full digest are recomputed here.
  function open(args={}){
    if(args?.enabled!==true||preparing||admissionsClosed()!==false)return null;
    const entry=find(args);
    if(!entry||!exactOwner(args,entry.identity))return null;
    const base=openUnderlying(args);
    if(!base)return null;
    if(base.length!==entry.verifiedBytes||!matchesIdentity(base.identity,entry.identity)||
       !base.current()||!live(entry)||!exactOwner(args,base.identity)){
      void retire(base);return null;
    }
    entry.active.add(base);
    let invalid=false,reading=false,closePromise=null,checking=false;
    const current=()=>{
      if(invalid||checking)return false;
      checking=true;
      try{
        const ok=live(entry)&&base.current()===true&&exactOwner(args,base.identity)&&!invalid&&!entry.invalid;
        if(!ok)invalid=true;
        return ok;
      }catch{invalid=true;return false;}
      finally{checking=false;}
    };
    const cancel=()=>{invalid=true;try{return base.cancel()===true;}catch{return false;}};
    const close=()=>{
      if(closePromise)return closePromise;
      invalid=true;
      let resolve;closePromise=new Promise(done=>{resolve=done;});
      void retire(base).then(ok=>{
        if(ok)entry.active.delete(base);else invalidate(entry);
        resolve(ok);
      });
      return closePromise;
    };
    async function readAt(offset,cap,options={}){
      if(!safe(offset)||offset>base.length||!positive(cap,L.blockBytes)||
         !positive(options?.timeoutMs??L.readMs,L.readMs))return denied('invalid-range');
      if(reading)return denied('read-in-flight');
      if(!current())return denied('receipt-retired');
      if(offset===base.length)return eof;
      reading=true;
      const end=performance.now()+(options.timeoutMs??L.readMs);
      try{
        const block=entry.binding.g.blockAt(offset);
        // Re-read only the canonical block containing this request; all
        // returned bytes must be inside its cached authenticated SHA256.
        // A legitimate short read at a block/piece boundary preserves AVIO.
        if(entry.binding.expected(block.piece)!==entry.pieceHashes[block.piece]){
          invalidate(entry);cancel();return denied('piece-metadata-drift');
        }
        const timeoutMs=Math.floor(end-performance.now());
        if(timeoutMs<1)return denied('deadline');
        const out=await base.readAt(block.start,block.size,{timeoutMs});
        if(!current())return denied('receipt-retired');
        if(out?.kind!=='bytes'){
          if(out?.kind==='refused'&&out.reason==='shared-slot-unavailable')return out;
          cancel();return denied('receipt-read-refused');
        }
        if(!(out.bytes instanceof Uint8Array)||out.bytes.length!==block.size||
          !timingSafeEqual(digest(out.bytes),entry.leaves[block.index])){
          invalidate(entry);cancel();return denied('immutable-block-mismatch');
        }
        const within=offset-block.start;
        const bytes=Uint8Array.from(out.bytes.subarray(within,within+Math.min(cap,block.size-within)));
        if(!current()||performance.now()>=end){cancel();return denied('receipt-retired-or-deadline');}
        return Object.freeze({kind:'bytes',bytes});
      }catch{cancel();return denied('receipt-read-fault');}
      finally{reading=false;}
    }
    const source=Object.freeze({identity:base.identity,length:base.length,current,readAt,cancel,close,status:base.status});
    // Different owner epochs get different receipt objects even when they reuse
    // the same immutable byte ledger. Digest bytes are a defensive copy.
    const receipt=Object.freeze({source,length:base.length,verifiedBytes:entry.verifiedBytes,
      digest:()=>current()?Buffer.from(entry.sha,'hex'):null});
    owners.set(source,{receipt,current});
    return source;
  }
  function lookup(source,length){
    const owned=owners.get(source);
    if(!owned||length!==owned.receipt.length||!owned.current())return null;
    return owned.receipt;
  }
  return Object.freeze({prepare,open,lookup});
}
