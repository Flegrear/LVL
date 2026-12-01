// Bounded independent verification of actual WebTorrent infoBuffer bytes.
// No package resolution, network, disk, or caller-provided expected SHA256.
import {createHash} from 'node:crypto';
const MAX_BYTES=4*1024*1024,MAX_NODES=100000,MAX_DEPTH=16;
function need(ok){if(!ok)throw Error('Invalid authenticated torrent metadata');}
function parse(bytes){
  let at=0,nodes=0;
  function value(depth){
    need(depth<=MAX_DEPTH&&++nodes<=MAX_NODES&&at<bytes.length);
    const tag=bytes[at];
    if(tag===105){
      const end=bytes.indexOf(101,++at);need(end>=at&&end-at<=17);
      const s=bytes.toString('latin1',at,end);
      need(/^(?:0|-?[1-9][0-9]*)$/.test(s));const n=Number(s);
      need(Number.isSafeInteger(n));at=end+1;return n;
    }
    if(tag===108||tag===100){
      at++;const dict=tag===100,result=dict?new Map():[];let previous=null;
      while(at<bytes.length&&bytes[at]!==101){
        if(dict){
          const key=value(depth+1);
          need(Buffer.isBuffer(key)&&(!previous||Buffer.compare(previous,key)<0));
          previous=key;
          // Latin1 retains every byte (no invalid UTF8 alias).
          result.set(key.toString('latin1'),value(depth+1));
        }else result.push(value(depth+1));
      }
      need(at<bytes.length&&bytes[at++]===101);return result;
    }
    const colon=bytes.indexOf(58,at);need(colon>=at&&colon-at<=8);
    const s=bytes.toString('latin1',at,colon);need(/^(?:0|[1-9][0-9]*)$/.test(s));
    const len=Number(s),start=colon+1;need(len<=MAX_BYTES&&start+len<=bytes.length);
    at=start+len;return bytes.subarray(start,at);
  }
  const out=value(0);need(at===bytes.length&&out instanceof Map);return out;
}
export function authenticateWholeSourceMetadata(torrent,fileIndex,g,infoHash){
  try{
    const original=torrent.infoBuffer;
    need(original instanceof Uint8Array&&original.length>0&&original.length<=MAX_BYTES);
    const bytes=Buffer.from(original);need(createHash('sha1').update(bytes).digest('hex')===infoHash);
    const m=parse(bytes),pieceHashes=m.get('pieces'),fileList=m.get('files');
    need(m.get('piece length')===g.piece&&Buffer.isBuffer(pieceHashes)&&
      pieceHashes.length===Math.ceil(g.total/g.piece)*20);
    let length=0,offset=0,selected=null;
    if(fileList!==undefined){
      need(!m.has('length')&&Array.isArray(fileList)&&fileList.length>0&&fileList.length<=10000);
      for(let i=0;i<fileList.length;i++){
        const f=fileList[i];need(f instanceof Map);
        const n=f.get('length');need(Number.isSafeInteger(n)&&n>=0&&Number.isSafeInteger(length+n));
        if(i===fileIndex){offset=length;selected=n;}
        length+=n;
      }
    }else{
      need(fileIndex===0);length=m.get('length');selected=length;
      need(Number.isSafeInteger(length)&&length>0);
    }
    need(length===g.total&&offset===g.offset&&selected===g.length);
    const liveHashes=torrent._hashes;
    need(Array.isArray(liveHashes)&&liveHashes.length===pieceHashes.length/20);
    const selectedHashes=[];
    for(let i=0;i<g.pieces;i++){
      const at=(g.first+i)*20,h=pieceHashes.subarray(at,at+20).toString('hex');
      need(liveHashes[g.first+i]===h);selectedHashes.push(h);
    }
    // Return private snapshot; no raw metadata retained by caller. Original
    // hash commits the metadata and each selected piece's expected digest.
    const expected=i=>selectedHashes[i]??null;
    const current=()=>torrent.infoBuffer===original&&torrent._hashes===liveHashes;
    return Object.freeze({expected,current});
  }catch{return null;}
}
