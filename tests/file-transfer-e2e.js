import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Engine } from '../desktop/src/engine.js';
import { ToxNode } from '../desktop/src/tox-node.js';
import { Store } from '../shared/storage.js';

const root=mkdtempSync(path.resolve('build/file-transfer-'));
const senderPassword=randomBytes(32).toString('hex');
const receiverPassword=randomBytes(32).toString('hex');
const basePort=Number(process.env.TOCHAT_BENCH_PORT||34641);
const bytes=Number(process.env.TOCHAT_BENCH_BYTES||4*1024*1024);
const baseline=process.argv.includes('--baseline');
const speedOnly=baseline||process.argv.includes('--speed-only');
const tcp=process.argv.includes('--tcp');
const bootstrap=tcp?JSON.parse(readFileSync(new URL('../shared/bootstrap.json',import.meta.url),'utf8')):[];
const fingerprint=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
let sender,receiver,senderInfo,receiverInfo;

function engine(name,password,port){
  const downloads=path.join(root,name+'-downloads');
  mkdirSync(downloads,{recursive:true});
  const node=new ToxNode({name,profile:path.join(root,name+'.tox'),password,port,udp:!tcp});
  return new Engine(node,new Store(path.join(root,name+'.sqlite')),{name,downloads,bootstrap,autoAcceptFiles:name==='receiver'});
}

async function until(fn,ms=180000){
  const end=Date.now()+ms;
  do{
    sender?.tick();
    receiver?.tick();
    const result=fn();
    if(result)return result;
    await delay(10);
  }while(Date.now()<end);
  throw new Error('Timed out in file transfer benchmark');
}

function bootstrapPair(){
  if(tcp)return;
  sender.node.call({op:'bootstrap',host:'127.0.0.1',port:receiverInfo.port,key:receiverInfo.dht});
  receiver.node.call({op:'bootstrap',host:'127.0.0.1',port:senderInfo.port,key:senderInfo.dht});
}

try{
  sender=engine('sender',senderPassword,basePort);
  receiver=engine('receiver',receiverPassword,basePort+1);
  senderInfo=sender.node.call({op:'info'});
  receiverInfo=receiver.node.call({op:'info'});
  const s=senderInfo.address.slice(0,64),r=receiverInfo.address.slice(0,64);
  sender.action({op:'add',address:receiverInfo.address});
  receiver.action({op:'accept',peer:s});
  bootstrapPair();
  await until(()=>sender.connections.get(r)===(tcp?1:2)&&receiver.connections.get(s)===(tcp?1:2));
  const source=path.join(root,'sample.bin');
  writeFileSync(source,randomBytes(bytes));
  const start=performance.now();
  sender.action({op:'sendFile',peer:r,path:source});
  const completed=await until(()=>receiver.store.get("SELECT * FROM transfers WHERE status='complete'"));
  const elapsed=(performance.now()-start)/1000;
  assert.equal(fingerprint(completed.path),fingerprint(source));
  console.log(JSON.stringify({kind:baseline?'baseline':'buffered',transport:tcp?'TCP relay':'UDP',bytes,
    seconds:Number(elapsed.toFixed(3)),mibPerSecond:Number((bytes/1024**2/elapsed).toFixed(3))}));
  if(!speedOnly&&!tcp){
    const resumeSource=path.join(root,'resume.bin');
    writeFileSync(resumeSource,randomBytes(Math.max(bytes,16*1024*1024)));
    sender.action({op:'sendFile',peer:r,path:resumeSource});
    const partial=await until(()=>receiver.store.get("SELECT * FROM transfers WHERE name='resume.bin' AND status='transferring' AND done>=262144 AND done<size"));
    sender.close();sender=null;
    receiver.close();receiver=null;
    const checkpoint=statSync(partial.path+'.part').size;
    assert.ok(checkpoint>=partial.done&&checkpoint<partial.size);
    sender=engine('sender',senderPassword,basePort);
    receiver=engine('receiver',receiverPassword,basePort+1);
    senderInfo=sender.node.call({op:'info'});
    receiverInfo=receiver.node.call({op:'info'});
    bootstrapPair();
    const resumed=await until(()=>receiver.store.get("SELECT * FROM transfers WHERE id=? AND status='complete'",partial.id));
    assert.ok(resumed.resume_offset>=checkpoint);
    assert.equal(fingerprint(resumed.path),fingerprint(resumeSource));
    assert.equal(receiver.store.get("SELECT COUNT(*) AS count FROM transfers WHERE name='resume.bin'").count,1);
    console.log(JSON.stringify({kind:'resume',bytes:resumed.size,resumedAt:resumed.resume_offset,
      remainingBytes:resumed.size-resumed.resume_offset,sha256:'match'}));
  }
}finally{sender?.close();receiver?.close();}
