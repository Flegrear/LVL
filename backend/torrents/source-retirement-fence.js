// Trusted backend physical borrower fence. No route, issuer or peer demand.
// Attach only when a real internal borrower registers against a current session.
// The store must be WebTorrent's exact outer store (not the underlying FS store).
export function createTorrentSourceRetirementFence({isCurrent,timeoutMs=2100}={}) {
  if(typeof isCurrent!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>2100)
    throw new TypeError('Invalid source retirement fence');
  const torrents=new WeakMap(), stores=new WeakMap(), pending=new Set();
  const fault=()=>Error('Torrent source retirement unproven');
  let shutdown=false;
  function refresh(r) {
    if(r.entries.size||r.failed||(r.dispose&&!r.dispose.finished))pending.add(r);
    else pending.delete(r);
  }
  function fail(r) {r.failed=true;refresh(r);}
  function retireEntry(r,e) {
    if(e.operation)return e.operation;
    let resolve;
    e.operation=new Promise(done=>{resolve=done;});
    // Publish the receipt before any user callback can reenter disposal.
    let cancelOK=true;
    try {const result=e.lease.cancel();cancelOK=result===true;if(!cancelOK&&result&&typeof result.then==='function')void Promise.resolve(result).catch(()=>{});}catch{cancelOK=false;}
    let timer,done=false;
    function finish(ok) {
      if(done)return;
      done=true;clearTimeout(timer);
      if(ok===true&&cancelOK){r.entries.delete(e.lease);r.retired.set(e.lease,e.operation);}
      else fail(r);
      refresh(r);
      resolve(ok===true&&cancelOK);
    }
    timer=setTimeout(()=>finish(false),timeoutMs);
    try {Promise.resolve(e.lease.close()).then(finish,()=>finish(false));}
    catch{finish(false);}
    return e.operation;
  }
  function seal(r) {
    if(r.drain)return r.drain;
    r.sealed=true;
    let resolve;
    r.drain=new Promise(done=>{resolve=done;});
    const entries=[...r.entries.values()];
    // Each cancellation happens synchronously. No registration can interleave
    // after this boundary, including reentrant cancellation/close callbacks.
    const waits=entries.map(e=>retireEntry(r,e));
    Promise.all(waits).then(values=>resolve(!r.failed&&values.every(v=>v===true)&&r.entries.size===0),
      ()=>{fail(r);resolve(false);});
    return r.drain;
  }
  function dispose(r,method,receiver,cb) {
    if(typeof cb!=='function')cb=()=>{};
    if(receiver!==r.store){queueMicrotask(()=>cb(fault()));return;}
    if(r.dispose) {
      if(r.dispose.method!==method){queueMicrotask(()=>cb(fault()));return;}
      r.dispose.promise.then(error=>cb(error));
      return;
    }
    let resolve;
    const receipt={method,promise:new Promise(done=>{resolve=done;})};
    r.dispose=receipt;
    refresh(r);
    receipt.promise.then(error=>cb(error));
    const finish=error=>{
      if(receipt.finished)return;
      receipt.finished=true;
      if(error)fail(r);
      refresh(r);
      resolve(error||null);
    };
    // Capture receiver and original method before WebTorrent nulls its store.
    // Delay only the destructive store operation; never defer _destroy itself.
    if(!hooksCurrent(r)||r.torrent.store!==r.store)fail(r);
    seal(r).then(ok=>{
      if(ok!==true||r.failed){finish(fault());return;}
      let invoking=true,callbackSeen=false,callbackError;
      const callback=error=>{
        if(callbackSeen)return;
        callbackSeen=true;
        if(invoking)callbackError=error;
        else finish(error);
      };
      try {
        const returned=r.original[method].call(r.store,callback);
        invoking=false;
        if(returned&&typeof returned.then==='function'){
          void Promise.resolve(returned).catch(()=>{});
          finish(fault());
        } else if(callbackSeen)finish(callbackError);
      } catch(error){invoking=false;finish(error);}
    },()=>finish(fault()));
  }
  function install(session,store) {
    const torrent=session.torrent;
    const r={session,torrent,store,entries:new Map(),retired:new WeakMap(),sealed:false,failed:false,drain:null,dispose:null,
      original:{close:store.close,destroy:store.destroy},hooks:{}};
    if(typeof r.original.close!=='function'||typeof r.original.destroy!=='function')return null;
    const old={close:Object.getOwnPropertyDescriptor(store,'close'),destroy:Object.getOwnPropertyDescriptor(store,'destroy')};
    try {
      for(const method of ['close','destroy']) {
        // Do not replace exotic accessor or immutable own properties.
        if(old[method]&&(!('value' in old[method])||!old[method].configurable))throw fault();
        r.hooks[method]=function(cb){return dispose(r,method,this,cb);};
        Object.defineProperty(store,method,{value:r.hooks[method],configurable:true,writable:true,
          enumerable:old[method]?.enumerable??false});
      }
    } catch {
      for(const method of ['close','destroy']) {
        if(store[method]!==r.hooks[method])continue;
        try {if(old[method])Object.defineProperty(store,method,old[method]);else delete store[method];}catch{}
      }
      return null;
    }
    torrents.set(torrent,r);stores.set(store,r);
    return r;
  }
  function hooksCurrent(r) {
    return r.store.close===r.hooks.close&&r.store.destroy===r.hooks.destroy;
  }
  function register({session,store,lease}={}) {
    try {
      if(shutdown||!session||!store||!lease||typeof lease!=='object'||typeof lease.cancel!=='function'||typeof lease.close!=='function'||
         !session.torrent||session.torrent.store!==store||session.torrent.destroyed||
         session.closing||session.state!=='ready'||isCurrent(session)!==true)return false;
      let r=torrents.get(session.torrent);
      if(r) {
        if(r.session!==session||r.store!==store||r.sealed||r.failed||!hooksCurrent(r))return false;
      } else {
        if(stores.has(store))return false;
        r=install(session,store);
        if(!r)return false;
      }
      // No await, no callbacks after final ownership recheck and insertion.
      if(shutdown||r.sealed||r.failed||session.torrent!==r.torrent||r.torrent.store!==store||
         r.torrent.destroyed||session.closing||session.state!=='ready'||isCurrent(session)!==true||
         !hooksCurrent(r)||r.entries.has(lease)||r.retired.has(lease))return false;
      r.entries.set(lease,{lease,operation:null});refresh(r);
      return true;
    }catch{return false;}
  }
  // Exact owner may retire its own registered lease without closing a shared
  // torrent. Repeated calls return the same pending receipt while outstanding.
  function retire({session,store,lease}={}) {
    const r=store&&stores.get(store);
    if(!r||r.session!==session)return Promise.resolve(false);
    const e=r.entries.get(lease);
    return e?retireEntry(r,e):r.retired.get(lease)??Promise.resolve(false);
  }
  // Called before explicit cleanup awaits and before WebTorrent _destroy.
  // null means there has never been a registered borrower for this torrent.
  function begin(torrent) {
    const r=torrent&&torrents.get(torrent);
    if(!r)return null;
    // A direct store close can precede _destroy. Only permit the expected
    // post-destroy null store once the prior exact fence was already sealed.
    if(!hooksCurrent(r)||(torrent.store!==r.store&&!(r.sealed&&torrent.destroyed&&torrent.store==null)))fail(r);
    const drain=seal(r);
    return drain.then(ok=>ok===true&&!r.failed);
  }
  // Includes owners whose public session Map entry disappeared before the
  // shutdown snapshot. No new registration may succeed after this call.
  function drainAll() {
    shutdown=true;
    return Promise.all([...pending].map(async r=>{
      if(!await begin(r.torrent))return false;
      if(r.dispose&&await r.dispose.promise!==null)return false;
      return !r.failed;
    })).then(values=>values.every(v=>v===true)&&pending.size===0);
  }
  function ownedSession(torrent){return torrent&&torrents.get(torrent)?.session;}
  return Object.freeze({register,retire,begin,drainAll,ownedSession});
}
