import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Engine } from '../desktop/src/engine.js';
import { ToxNode } from '../desktop/src/tox-node.js';
import { Store } from '../shared/storage.js';

const root=mkdtempSync(path.resolve('build/file-transfer-'));
const senderPassword=randomBytes(32).toString('hex');
const receiverPassword=randomBytes(32).toString('hex');
const basePort=Number(process.env.TOCHAT_BENCH_PORT||35681);
const bootstrap=[];
const fingerprint=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
let sender,receiver,senderInfo,receiverInfo;

function engine(name,password,port){
  const downloads=path.join(root,name+'-downloads');
  mkdirSync(downloads,{recursive:true});
  const node=new ToxNode({name,profile:path.join(root,name+'.tox'),password,port,udp:true});
  return new Engine(node,new Store(path.join(root,name+'.sqlite')),{name,downloads,bootstrap,autoAcceptFiles:name==='receiver'});
}

async function until(fn,ms=180000){
  const end=Date.now()+ms;
  do{
    const t0=performance.now();sender?.tick();
    receiver?.tick();
    const result=fn();
    if(result)return result;
    await delay(Math.max(1,100-(performance.now()-t0)));
  }while(Date.now()<end);
  throw new Error('Timed out in file transfer benchmark');
}

function bootstrapPair(){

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
  await until(()=>sender.connections.get(r)===2&&receiver.connections.get(s)===2);
  const {group}=sender.action({op:'groupCreate',name:'local'});
  sender.action({op:'groupInvite',group,peer:r});
  const invite=await until(()=>receiver.groupInvites.keys().next().value,30000);
  receiver.action({op:'groupAccept',invite});
  await until(()=>sender.groupOnline.get(group)?.size &&receiver.groupOnline.get(group)?.size,45000);
  async function sendGroup(name,restart=false){
    const data=randomBytes(restart?4*1024*1024+31:2079015);
    const start=performance.now();
    sender.action({op:'groupFile',group,data:data.toString('base64'),name});
    const job=[...sender.files.active.values()][0];
    let checkpoint=0;
    if(restart){
      const partial=await until(()=>receiver.files.details(group).find(t=>t.inbound&&t.done>262144),30000);
      receiver.close();receiver=null;
      sender.close();sender=null;
      const dir=path.join(root,'receiver-downloads');
      const bitmap=path.join(dir,readdirSync(dir).find(n=>n.endsWith('.part.map')));
      const bits=readFileSync(bitmap);
      checkpoint=bits.subarray(64).indexOf(0);
      assert.ok(checkpoint>32);
      // Three lost blocks in an otherwise durable prefix. Also remove their bytes.
      const part=bitmap.slice(0,-4),temp=readFileSync(part);
      for(const i of [3,7,17]){bits[64+i]=0;temp.fill(0,i*480,(i+1)*480);}
      writeFileSync(bitmap,bits);writeFileSync(part,temp);
      sender=engine('sender',senderPassword,basePort);
      receiver=engine('receiver',receiverPassword,basePort+1);
      senderInfo=sender.node.call({op:'info'});receiverInfo=receiver.node.call({op:'info'});
      bootstrapPair();
      const restored=await until(()=>receiver.files.details(group).find(t=>t.inbound),90000);
      assert.ok(restored.done>=(checkpoint-3)*480);
      console.log({restored:restored.done,checkpoint:checkpoint*480,missing:3});
    }
    const rec=await until(()=>receiver.store.get("select * from transfers where inbound=1 and name=? and status='complete'",name),60000);
    const elapsed=(performance.now()-start)/1000;
    assert.ok(readFileSync(rec.path).equals(data));
    await until(()=>sender.store.get("select id from transfers where name=? and status='complete'",name),20000);
    assert.equal(receiver.store.get('select count(*) as n from transfers where name=?',name).n,1);
    if(!restart)assert.ok(job.v2);
    console.log({name,bytes:data.length,elapsed,KiBps:data.length/1024/elapsed,sha256:createHash('sha256').update(data).digest('hex')===fingerprint(rec.path)?'match':'mismatch',pressure:job.pressure});
  }
  await sendGroup('测试.bin');
  await sendGroup('resume.bin',true);
}finally{sender?.close();receiver?.close()}
