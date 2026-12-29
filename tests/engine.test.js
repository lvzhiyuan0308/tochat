import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../shared/storage.js';
import { Engine } from '../desktop/src/engine.js';
import { envelope } from '../protocol/envelope.js';
const peer='A'.repeat(64);
class FakeNode {constructor(){this.sent=[];}call(c){if(c.op==='groups')return {groups:[]};if(c.op==='info')return {address:'id',connection:2,friends:[{peer,name:'Friend',connection:0}]};if(c.op==='send')this.sent.push(JSON.parse(c.data));return {ok:true};}poll(){return [];}close(){}}
test('a dropped peer triggers a throttled bootstrap even while the node stays online',()=>{
  const node=new FakeNode(),attempts=[];
  const call=node.call.bind(node);
  node.call=c=>{if(c.op==='bootstrap')attempts.push(c);return call(c);};
  const relay={host:'relay.example',key:'B'.repeat(64),port:33445,tcpPorts:[443,3389]};
  const engine=new Engine(node,new Store(':memory:'),{name:'Test',downloads:'.',bootstrap:[relay,relay]});
  try{
    assert.deepEqual(attempts.filter(c=>c.tcp).map(c=>c.port),[443]);
    engine.event({type:'connection',peer,connection:1});
    engine.event({type:'connection',peer,connection:0});
    assert.equal(engine.info.connection,2);
    engine.nextBootstrap=0;
    engine.tick();
    assert.equal(attempts.filter(c=>c.tcp).length,1);
    engine.peerOfflineAt.set(peer,engine.peerOfflineAt.get(peer)-21000);
    engine.tick();
    assert.deepEqual(attempts.filter(c=>c.tcp).map(c=>c.port),[443,443]);
    engine.tick();
    assert.equal(attempts.filter(c=>c.tcp).length,2);
    assert.equal(engine.action({op:'retryNetwork'}).skipped,true);
    engine.nextBootstrap=0;
    engine.tick();
    assert.deepEqual(attempts.filter(c=>c.tcp).map(c=>c.port),[443,443,3389]);
    engine.event({type:'connection',peer,connection:2});
    const events=engine.action({op:'networkDiagnostics'}).events;
    assert.equal(events[0].peer,peer.slice(-8));
    assert.match(events[0].detail,/离线 21 秒/);
    assert.ok(events.some(e=>e.event==='引导'&&e.detail.includes('联系人断线')));
  }finally{engine.close();}
});
test('a peer offline for over 2 minutes is retried every 20 seconds without filling diagnostics',()=>{
  const node=new FakeNode();let attempts=0;
  const call=node.call.bind(node);
  node.call=c=>{if(c.op==='bootstrap')attempts++;return call(c);};
  const engine=new Engine(node,new Store(':memory:'),{name:'Test',downloads:'.',bootstrap:[{host:'relay.example',key:'B'.repeat(64),port:33445,tcpPorts:[]}]});
  try{
    engine.info.connection=2;
    const logged=()=>engine.action({op:'networkDiagnostics'}).events.filter(e=>e.event==='引导').length;
    engine.peerOfflineAt.set(peer,performance.now()-130000);
    const before=logged();
    attempts=0;engine.lastBootstrap=performance.now()-19000;engine.nextBootstrap=performance.now()+40000;
    engine.tick();assert.equal(attempts,0);
    engine.lastBootstrap=performance.now()-20001;
    engine.tick();assert.equal(attempts,1);
    engine.tick();assert.equal(attempts,1);
    assert.equal(logged(),before);
  }finally{engine.close();}
});
test('changing model configuration updates local status and announces capabilities to online peers',()=>{
  const node=new FakeNode();const engine=new Engine(node,new Store(':memory:'),{name:'Test',downloads:'.'});
  engine.connections.set(peer,2);
  engine.setModel('openai',{baseURL:'http://localhost/v1',model:'test',key:'',vision:true});
  engine.setModel('dsh',{baseURL:'http://localhost/api/v1',model:'harness',backend:'dsh'});
  assert.equal(engine.snapshot().aiConfigured,true);
  assert.ok(['model-chat','model-vision','dsh-chat'].every(cap=>node.sent.at(-1).body.capabilities.includes(cap)));
  engine.setModel('openai',null);
  assert.ok(node.sent.at(-1).body.capabilities.includes('dsh-chat'));
  assert.ok(!node.sent.at(-1).body.capabilities.includes('model-chat'));
  engine.setModel('dsh',null);assert.equal(engine.snapshot().aiConfigured,false);engine.close();
});
test('outbox survives restart and waits for an application ACK from the correct peer',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tochat-test-'));let store=new Store(path.join(dir,'db'));let node=new FakeNode();let engine=new Engine(node,store,{name:'Test',downloads:dir});
  const {id}=engine.action({op:'chat',peer,text:'Offline hello'});assert.equal(store.get('SELECT status FROM messages').status,'queued');assert.equal(node.sent.length,0);engine.close();
  store=new Store(path.join(dir,'db'));node=new FakeNode();engine=new Engine(node,store,{name:'Test',downloads:dir});engine.event({type:'connection',peer,connection:2});engine.flush();assert.equal(store.get('SELECT status FROM messages').status,'sending');
  assert.throws(()=>engine.receive('B'.repeat(64),envelope('ack',{id})));assert.equal(store.get('SELECT COUNT(*) AS n FROM outbox').n,1);engine.receive(peer,envelope('ack',{id}));assert.equal(store.get('SELECT status FROM messages').status,'delivered');assert.equal(store.get('SELECT COUNT(*) AS n FROM outbox').n,0);engine.close();rmSync(dir,{recursive:true});
});
test('duplicate incoming messages are committed once and acknowledged again',()=>{
  const store=new Store(':memory:');const node=new FakeNode();const engine=new Engine(node,store,{name:'Test',downloads:'.'});const p=envelope('chat',{text:'hi'});engine.receive(peer,p);engine.receive(peer,p);assert.equal(store.all('SELECT * FROM messages').length,1);assert.equal(node.sent.filter(p=>p.t==='ack').length,2);engine.close();
});
test('reassembles AI chunks arriving after the end marker and rejects unsolicited streams',()=>{
  const store=new Store(':memory:');const node=new FakeNode();const engine=new Engine(node,store,{name:'Test',downloads:'.'});const {id}=engine.action({op:'agent.request',peer,mode:'model',text:'hello'});
  engine.receive(peer,envelope('stream.end',{stream:id,total:2}));engine.receive(peer,envelope('stream.chunk',{stream:id,seq:1,text:'世界'}));assert.equal(store.get("SELECT status FROM messages WHERE kind='stream'").status,'streaming');engine.receive(peer,envelope('stream.chunk',{stream:id,seq:0,text:'你好'}));assert.equal(store.get("SELECT text FROM messages WHERE kind='stream'").text,'你好世界');assert.equal(store.get("SELECT status FROM messages WHERE kind='stream'").status,'stored');
  // Deleted requests and unsolicited streams must not recreate messages or retain chunks.
  engine.receive(peer,envelope('stream.chunk',{stream:'unknown',seq:0,text:'x'}));
  assert.equal(store.get("SELECT 1 FROM messages WHERE id='unknown-reply'"),undefined);
  assert.equal(store.get("SELECT 1 FROM chunks WHERE stream='unknown'"),undefined);engine.close();
});
test('AI is denied until a friend is explicitly authorized',async()=>{
  const store=new Store(':memory:');const engine=new Engine(new FakeNode(),store,{name:'Test',downloads:'.',llm:{baseURL:'http://127.0.0.1:1',model:'test'}});const p=envelope('agent.request',{mode:'model',text:'hello'});engine.receive(peer,p);await new Promise(r=>setImmediate(r));const out=store.all('SELECT packet FROM outbox').map(r=>JSON.parse(r.packet));assert.equal(out.length,1);assert.equal(out[0].t,'stream.error');assert.match(out[0].body.text,/尚未授权/);engine.close();
});
test('failed transfer records may be hidden and restored without deleting source files or active transfers',()=>{
  const s=new Store(':memory:'),e=new Engine(new FakeNode(),s,{name:'Test',downloads:'.'});
  s.run('INSERT INTO transfers(id,peer,number,name,size,inbound,status,path) VALUES(?,?,?,?,?,?,?,?)','file',peer,0,'keep.bin',5,1,'interrupted','keep.bin');
  e.action({op:'hideTransfer',peer,id:'file'});assert.equal(e.snapshot(peer).transfers.length,0);assert.equal(s.get('SELECT path FROM transfers').path,'keep.bin');e.action({op:'restoreTransfer',peer,id:'file'});assert.equal(e.snapshot(peer).transfers.length,1);
  s.run("UPDATE transfers SET status='transferring'");assert.throws(()=>e.action({op:'hideTransfer',peer,id:'file'}));assert.throws(()=>e.action({op:'restoreTransfer',peer:'other',id:'file'}));e.close();
});
test('removing a contact clears its local data and ignores late events',()=>{
  const node=new FakeNode();const store=new Store(':memory:');const engine=new Engine(node,store,{name:'Test',downloads:'.'});
  engine.action({op:'chat',peer,text:'hi'});
  const call=node.call.bind(node);let removed=false;
  node.call=c=>{if(c.op==='remove'){removed=true;return {ok:true};}if(c.op==='info'&&removed)return {address:'id',connection:2,friends:[]};return call(c);};
  engine.action({op:'removePeer',peer});
  engine.event({type:'connection',peer,connection:2});engine.event({type:'name',peer,name:'Ghost'});engine.queue(peer,envelope('chat',{text:'late'}));
  for(const table of ['peers','messages','outbox'])assert.equal(store.get(`SELECT COUNT(*) AS n FROM ${table}`).n,0);
  assert.equal(engine.connections.has(peer),false);
  assert.ok(removed);engine.close();
});
test('removing a contact preserves downloads by default and only deletes app-owned copies',()=>{
  const root=mkdtempSync(path.join(tmpdir(),'tochat-remove-'));
  const downloads=path.join(root,'downloads'),uploads=path.join(root,'uploads');
  mkdirSync(downloads);mkdirSync(uploads);
  try{
    for(const files of [false,true]){
      const node=new FakeNode();
      const info=node.call({op:'info'}),call=node.call.bind(node);
      node.call=c=>{if(c.op==='remove')info.friends=[];return c.op==='info'?info:call(c);};
      const store=new Store(':memory:'),engine=new Engine(node,store,{name:'Test',downloads});
      try{
        const saved=path.join(downloads,'received'),copy=path.join(uploads,'upload'),outside=path.join(root,'original');
        for(const [i,file,inbound] of [[0,saved,1],[1,copy,0],[2,outside,1]]){
          writeFileSync(file,'x');
          store.run("INSERT INTO transfers(id,peer,number,name,size,inbound,status,path) VALUES(?,?,?,?,?,?,'complete',?)",
            String(i),peer,i,'test',1,inbound,file);
        }
        assert.deepEqual(engine.action({op:'removePeer',peer,files}),{ok:true,failed:0});
        assert.equal(existsSync(saved),!files);assert.equal(existsSync(copy),false);assert.ok(existsSync(outside));
      }finally{engine.close();}
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
