// Backend-private source byte generation, installed at raw store birth.
// No disk/path reads, peer demand, producer, public route or source grant.
const rawStores=new WeakMap(), bitfields=new WeakMap();
// Tracking is inert on the existing product path until separately armed by
// trusted backend owner code before a new ordinary session creates its store.
// Arming only instruments future writes; it neither acquires nor grants a source.
let armed=false;
export function armWholeSourceBackingTracking(){
  if(armed)return false;
  armed=true;return true;
}
export function maybeTrackWholeSourceStoreClass(Base){
  return armed?trackWholeSourceStoreClass(Base):Base;
}
function advance(s){ if(s.epoch===Number.MAX_SAFE_INTEGER)s.failed=true;else s.epoch++; }
export function trackWholeSourceStoreClass(Base){
  if(typeof Base!=='function')throw TypeError('Missing exact guarded store class');
  return class WholeSourceTrackedStore extends Base {
    constructor(...args){
      super(...args);
      rawStores.set(this,{epoch:0,pending:0,failed:false,retired:false,
        put:this.put,get:this.get,close:this.close,destroy:this.destroy});
    }
    put(index,bytes,cb){
      const s=rawStores.get(this);
      if(!s)throw Error('Untracked physical store');
      advance(s);s.pending++;
      let called=false;
      const done=(...args)=>{
        if(!called){
          called=true;s.pending--;
          // FSChunkStore parallel can signal an error before other writes
          // retire. This generation can never again assert immutable bytes.
          if(args[0])s.failed=true;
        }
        if(typeof cb==='function')return cb(...args);
      };
      try{
        const result=super.put(index,bytes,done);
        if(result&&typeof result.then==='function'){
          s.failed=true;void Promise.resolve(result).catch(()=>{});
        }
        return result;
      }catch(error){s.failed=true;throw error;}
    }
    close(...args){
      const s=rawStores.get(this);if(s){s.retired=true;advance(s);}
      return super.close(...args);
    }
    destroy(...args){
      const s=rawStores.get(this);if(s){s.retired=true;advance(s);}
      return super.destroy(...args);
    }
  };
}
function watchBits(bits){
  const found=bitfields.get(bits);
  if(found)return found;
  if(!(bits?.buffer instanceof Uint8Array)||typeof bits.get!=='function'||
    typeof bits.set!=='function'||typeof bits.setAll!=='function')return null;
  const b={epoch:0,failed:false,get:bits.get,buffer:bits.buffer,hooks:{}},old={};
  try{
    for(const method of ['set','setAll']){
      old[method]=Object.getOwnPropertyDescriptor(bits,method);
      if(old[method]&&(!old[method].configurable||!('value' in old[method])))throw Error('Immutable setter');
      const original=bits[method];
      b.hooks[method]=function(...args){
        advance(b);
        if(this!==bits)b.failed=true;
        try{return original.apply(this,args);}
        catch(error){b.failed=true;throw error;}
      };
      Object.defineProperty(bits,method,{value:b.hooks[method],configurable:true,writable:true,
        enumerable:old[method]?.enumerable??false});
    }
    bitfields.set(bits,b);return b;
  }catch{
    for(const method of ['set','setAll']){
      if(bits[method]!==b.hooks[method])continue;
      try{if(old[method])Object.defineProperty(bits,method,old[method]);else delete bits[method];}catch{}
    }
    return null;
  }
}
// Trusted caller must supply the actual current session, never a wire object.
// This is a process-local generation, not a claim of OS-level read-only files.
// The receipt additionally authenticates every exposed byte against cached
// cryptographic block digests, including after out-of-band backing corruption.
export function captureWholeSourceBacking(session){
  try{
    const torrent=session?.torrent,outer=torrent?.store,bits=torrent?.bitfield;
    if(!outer||torrent.destroyed||!bits)return null;
    const chain=[outer];
    while(!rawStores.has(chain.at(-1))&&chain.length<3){
      const next=chain.at(-1).store;
      if(!next||chain.includes(next))return null;
      chain.push(next);
    }
    const raw=chain.at(-1),s=rawStores.get(raw);
    if(!s||s.pending!==0||s.failed||s.retired||raw.closed!==false)return null;
    const b=watchBits(bits);
    if(!b||b.failed||bits.buffer!==b.buffer)return null;
    const epoch=s.epoch,bitEpoch=b.epoch,methods=chain.map(store=>[store.get,store.put]);
    const current=()=>{
      try{
        return session.torrent===torrent&&!torrent.destroyed&&torrent.store===outer&&
          torrent.bitfield===bits&&bits.get===b.get&&bits.set===b.hooks.set&&
          bits.setAll===b.hooks.setAll&&bits.buffer===b.buffer&&b.epoch===bitEpoch&&!b.failed&&
          s.epoch===epoch&&s.pending===0&&!s.failed&&!s.retired&&raw.closed===false&&
          raw.get===s.get&&raw.put===s.put&&raw.close===s.close&&raw.destroy===s.destroy&&
          chain.every((store,i)=>store.get===methods[i][0]&&store.put===methods[i][1]&&
            (i===chain.length-1||store.store===chain[i+1]));
      }catch{return false;}
    };
    return current()?Object.freeze({current}):null;
  }catch{return null;}
}
