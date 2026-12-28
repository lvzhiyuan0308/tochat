import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { statfsSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { envelope, packets, Reassembler, toxAddress, validate } from '../../protocol/envelope.js';
import { AGENT_REPLY_TIMEOUT_MS, attachmentCode, dshCompletion } from './dsh.js';
import { MODEL_REPLY_TIMEOUT_MS } from './llm.js';
import { modelCompletion } from './model-chat.js';
const CHAT_CAPS=['chat','file','ai-modes','file-resume'];
const AI_CAPS=[...CHAT_CAPS,'agent','llm','ai-session','ai-cancel','dsh-chat','model-chat','model-vision'];
const BOOTSTRAP_DELAYS=[10000,20000,40000,60000];
const PEER_RETRY_WINDOW=120000;
const LONG_OFFLINE_RETRY=20000;
const transport=['离线','TCP 中继','UDP'];
export class Engine {
  constructor(node,store,{name,downloads,llm=null,dsh=null,bootstrap=[],autoAcceptFiles=false}) {
    this.node=node;this.store=store;this.name=name;this.downloads=downloads;this.llm=llm;this.dsh=dsh;this.bootstrap=bootstrap;
    this.autoAcceptFiles=autoAcceptFiles;
    this.reassembler=new Reassembler();this.jobs=new Map();this.errors=[];this.connections=new Map();this.closed=false;
    this.bootstrapRound=0;this.nextBootstrap=Infinity;this.lastBootstrap=-Infinity;this.nodeOfflineAt=null;this.peerOfflineAt=new Map();
    this.aiPending=new Map();
    this.refresh();this.recordNetwork('启动','','本机 '+transport[this.info.connection]);this.connect('启动');
    // Previous requests must get an explicit terminal reply after a crash.
    for(const m of store.all("SELECT * FROM messages WHERE direction='in' AND kind='agent.request' AND status='processing'")){
      this.queue(m.peer,envelope('stream.error',{stream:m.id,text:'AI 节点已重启，请重新提问'}),false);store.run("UPDATE messages SET status='stored' WHERE id=? AND peer=?",m.id,m.peer);
    }
  }
  error(e){this.errors.push({time:Date.now(),message:e.message||String(e)});if(this.errors.length>10)this.errors.shift();}
  capabilities(){
    const caps=[...CHAT_CAPS];
    if(this.llm||this.dsh)caps.push('ai-cancel');
    if(this.llm)caps.push('model-chat');
    if(this.llm?.vision)caps.push('model-vision');
    if(this.dsh)caps.push('dsh-chat');
    return caps;
  }
  setModel(mode,config){
    if(mode==='dsh')this.dsh=config;
    else this.llm=config;
    for(const [peer,connection] of this.connections)if(connection){try{this.send(peer,envelope('hello',{name:this.name,capabilities:this.capabilities()}));}catch(e){this.error(e);}}
  }
  refresh(){
    this.info=this.node.call({op:'info'});
    for(const f of this.info.friends){
      if(!this.connections.has(f.peer)&&!f.connection)this.peerOfflineAt.set(f.peer,performance.now());
      this.connections.set(f.peer,f.connection);
      this.store.peer(f.peer,f.name);
    }
  }
  recordNetwork(event,peer='',detail=''){
    this.store.transaction(()=>{
      const {lastInsertRowid}=this.store.run('INSERT INTO network_events(time,event,peer,detail) VALUES(?,?,?,?)',Date.now(),event,peer,detail);
      this.store.run('DELETE FROM network_events WHERE id<=?',lastInsertRowid-100);
    });
  }
  connect(reason,quiet=false){
    if(!this.bootstrap.length)return;
    let submitted=0,failed=0;
    const relayKeys=new Set();
    for(const {host,key,port,tcpPorts=[]} of this.bootstrap){
      const submit=(port,tcp)=>{
        try{this.node.call({op:'bootstrap',host,key,port,tcp});submitted++;}
        catch{failed++;}
      };
      submit(port,false);
      // Tox keeps one connection per relay key. Rotate alternate ports on retries.
      const relayId=key.toUpperCase();
      if(tcpPorts.length&&!relayKeys.has(relayId)){
        relayKeys.add(relayId);
        submit(tcpPorts[this.bootstrapRound%tcpPorts.length],true);
      }
    }
    this.lastBootstrap=performance.now();
    this.nextBootstrap=this.lastBootstrap+BOOTSTRAP_DELAYS[Math.min(this.bootstrapRound,BOOTSTRAP_DELAYS.length-1)];
    this.bootstrapRound++;
    // 长时间离线的周期重试不写日志，避免挤掉最近 100 条诊断记录。
    if(!quiet||failed)this.recordNetwork('引导', '', `${reason} · 已提交 ${submitted} 项 · 调用失败 ${failed} 项`);
  }
  recordConnection(peer,previous,current){
    if(previous===current)return;
    const now=performance.now();
    const offlineAt=peer?this.peerOfflineAt.get(peer):this.nodeOfflineAt;
    const duration=current&&offlineAt!=null?` · 离线 ${Math.round((now-offlineAt)/1000)} 秒`:'';
    if(peer){
      if(current){
        this.peerOfflineAt.delete(peer);
        if(!this.peerOfflineAt.size&&this.info.connection)this.bootstrapRound=0;
      }
      else this.peerOfflineAt.set(peer,now);
    }else{
      this.nodeOfflineAt=current?null:now;
      if(!current)this.nextBootstrap=Math.min(this.nextBootstrap,Math.max(now+1000,this.lastBootstrap+5000));
      if(current)this.bootstrapRound=0;
    }
    this.recordNetwork(peer?'联系人':'本机',peer,transport[previous]+' → '+transport[current]+duration);
  }
  send(peer,p){for(const data of packets(p))this.node.call({op:'send',peer,data});}
  queue(peer,p,show=true){validate(p);if(this.hasPeer(peer))this.store.queue(peer,p,show);return p.id;}
  hasPeer(peer){return !!this.store.get('SELECT peer FROM peers WHERE peer=?',peer);}
  flush(now=Date.now()){
    for(const row of this.store.all('SELECT * FROM outbox WHERE last_attempt<? ORDER BY rowid LIMIT 128',now-5000)){
      if(!this.connections.get(row.peer))continue;
      try{this.send(row.peer,JSON.parse(row.packet));this.store.run('UPDATE outbox SET last_attempt=?,attempts=attempts+1 WHERE id=? AND peer=?',now,row.id,row.peer);this.store.run("UPDATE messages SET status='sending' WHERE id=? AND peer=? AND status='queued'",row.id,row.peer);}catch{break;}
    }
  }
  tick(){
    for(const e of this.node.poll()){try{this.event(e);}catch(err){this.error(err);}}
    const now=performance.now();
    const offline=[...this.peerOfflineAt.values()].map(since=>now-since);
    const waitingPeer=offline.some(age=>age>=20000&&age<PEER_RETRY_WINDOW);
    // 超过 2 分钟后固定每 20 秒重试，不受退避间隔限制。
    const longOffline=offline.some(age=>age>=PEER_RETRY_WINDOW);
    const due=now>=this.nextBootstrap&&(!this.info.connection||waitingPeer);
    const longDue=longOffline&&now-this.lastBootstrap>=LONG_OFFLINE_RETRY;
    if(due||longDue)this.connect(this.info.connection?'联系人断线':'本机离线',longOffline&&!waitingPeer&&!!this.info.connection);
    this.flush();
  }
  event(e){
    if(e.type==='selfConnection'){this.recordConnection('',this.info.connection,e.connection);this.info.connection=e.connection;return;}
    if(e.peer&&e.type!=='friendRequest'&&!this.hasPeer(e.peer))return;
    if(e.type==='connection'){
      this.recordConnection(e.peer,this.connections.get(e.peer)??0,e.connection);
      this.connections.set(e.peer,e.connection);
      if(e.connection){this.store.run('UPDATE outbox SET last_attempt=0 WHERE peer=?',e.peer);this.send(e.peer,envelope('hello',{name:this.name,capabilities:this.capabilities()}));}
      else {for(const t of this.store.all("SELECT * FROM transfers WHERE peer=? AND status IN ('offered','transferring')",e.peer))this.store.run("UPDATE transfers SET status='interrupted' WHERE id=?",t.id);}
      return;
    }
    if(e.type==='name'){this.store.peer(e.peer,e.name);return;}
    if(e.type==='friendRequest'){this.store.run('INSERT OR REPLACE INTO requests(peer,message) VALUES(?,?)',e.peer,e.message);return;}
    if(e.type==='packet'){const p=this.reassembler.read(e.peer,e.data);if(p)this.receive(e.peer,p);return;}
    if(e.type==='error'){this.error(e.message);return;}
    if(e.type==='fileOffer'){this.receiveFileOffer(e);return;}
    if(e.type==='fileResumed')this.store.run("UPDATE transfers SET resume_offset=? WHERE peer=? AND number=? AND inbound=0 AND status IN ('offered','transferring')",e.offset,e.peer,e.number);
    if(e.type==='fileProgress')this.store.run("UPDATE transfers SET done=?,status='transferring' WHERE peer=? AND number=? AND status IN ('offered','transferring')",e.done,e.peer,e.number);
    if(e.type==='fileDone'){
      const transfer=this.store.get("SELECT id,name,inbound FROM transfers WHERE peer=? AND number=? AND status IN ('offered','transferring')",e.peer,e.number);
      if(!transfer)return;
      this.store.run("UPDATE transfers SET done=size,status='complete',path=?,completed_at=? WHERE id=?",e.path,Date.now(),transfer.id);
      const auth=this.store.get('SELECT allow_ai,allow_dsh,allow_dsh_files,allow_model_images FROM peers WHERE peer=?',e.peer);
      const agentFiles=this.dsh&&auth?.allow_ai&&auth.allow_dsh&&auth.allow_dsh_files;
      const modelImages=this.llm?.vision&&auth?.allow_ai&&auth.allow_model_images&&/\.(png|jpe?g|webp)$/i.test(transfer.name);
      if(transfer.inbound&&(agentFiles||modelImages)){
        const code=attachmentCode(transfer.id);
        const modes=agentFiles&&modelImages?'Agent 对话或模型对话':agentFiles?'Agent 对话':'模型对话';
        this.queue(e.peer,envelope('chat',{text:'已接收 '+transfer.name+'。在'+modes+'中发送 /file '+code+' 你的问题。'}));
      }
    }
    if(e.type==='fileCancelled')this.store.run("UPDATE transfers SET status='cancelled' WHERE peer=? AND number=? AND status IN ('offered','transferring')",e.peer,e.number);
    if(e.type==='fileFailed'){
      this.store.run("UPDATE transfers SET status='interrupted' WHERE peer=? AND number=? AND status IN ('offered','transferring')",e.peer,e.number);
      this.error(new Error(e.message));
    }
  }
  receiveFileOffer({peer,number,name,size,fileId=''}){
    const previous=fileId&&this.store.get(`SELECT * FROM transfers WHERE peer=? AND inbound=1 AND file_id=?
      AND size=? AND name=? AND status IN ('interrupted','complete') AND path<>'' AND hidden=0 ORDER BY rowid DESC LIMIT 1`,
      peer,fileId,size,name);
    const id=previous?.id||randomUUID();
    if(previous){
      this.store.run("UPDATE transfers SET number=?,status='offered' WHERE id=?",number,id);
    }else{
      this.store.run('INSERT INTO transfers(id,peer,number,name,size,inbound,status,ts,file_id) VALUES(?,?,?,?,?,?,?,?,?)',
        id,peer,number,name,size,1,'offered',Date.now(),fileId);
    }
    if(!this.autoAcceptFiles&&!previous)return;
    try{
      const disk=statfsSync(this.downloads,{bigint:true});
      const {remaining}=this.store.get("SELECT COALESCE(SUM(size-done),0) AS remaining FROM transfers WHERE inbound=1 AND status='transferring'");
      if(BigInt(size-(previous?.done||0))+BigInt(remaining)>disk.bavail*disk.bsize)throw new Error('下载目录所在磁盘空间不足');
      this.action({op:'acceptFile',peer,id});
    }catch(err){
      try{this.node.call({op:'cancelFile',peer,number});}catch{}
      this.store.run("UPDATE transfers SET status='interrupted' WHERE id=?",id);
      this.error(new Error('自动接收附件失败：'+err.message));
    }
  }
  resumeOutgoing(peer){
    const rows=this.store.all(`SELECT * FROM transfers WHERE peer=? AND inbound=0
      AND status='interrupted' AND file_id<>'' AND hidden=0 ORDER BY rowid LIMIT 32`,peer);
    for(const transfer of rows){
      try{this.sendFile({peer,path:transfer.path,name:transfer.name},transfer);}
      catch(e){this.error(new Error('续传失败：'+e.message));}
    }
  }
  sendFile({peer,path:source,name},previous){
    const command={op:'sendFile',peer,path:source,name};
    if(previous)Object.assign(command,{fileId:previous.file_id,sourceStamp:previous.source_stamp,size:previous.size});
    const result=this.node.call(command);
    if(previous){
      this.store.run("UPDATE transfers SET number=?,status='offered',resume_offset=0 WHERE id=?",result.number,previous.id);
    }else{
      this.store.run('INSERT INTO transfers(id,peer,number,name,size,inbound,status,path,ts,file_id,source_stamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        randomUUID(),peer,result.number,result.name,result.size,0,'offered',source,Date.now(),result.fileId||'',result.sourceStamp||'');
    }
    return result;
  }
  receive(peer,p){
    const s=this.store,b=p.body;
    if(!s.get('SELECT peer FROM peers WHERE peer=?',peer))throw new Error('Unknown sender');
    if(p.t==='ack'){s.ack(peer,b.id);return;}
    if(p.t==='hello'){
      const caps=Array.isArray(b.capabilities)?b.capabilities.filter(x=>AI_CAPS.includes(x)):[];
      s.peer(peer,typeof b.name==='string'?b.name.slice(0,128):'');
      s.run('UPDATE peers SET capabilities=? WHERE peer=?',JSON.stringify(caps),peer);
      if(caps.includes('file-resume')&&this.connections.get(peer))this.resumeOutgoing(peer);
      return;
    }
    const duplicate=s.get('SELECT id FROM received WHERE id=? AND peer=?',p.id,peer);
    // Reserve independent history keys even if a peer supplies the other mode's session ID.
    if(p.t==='agent.request'&&b.mode==='model')p={...p,body:{...b,session:'model-default'}};
    const session=p.body.session||'legacy';
    if(!duplicate)s.transaction(()=>{
      s.run('INSERT INTO received VALUES(?,?,?)',p.id,peer,Date.now());
      if(p.t==='agent.cancel')s.run('INSERT OR IGNORE INTO ai_cancelled(peer,stream) VALUES(?,?)',peer,b.stream);
      if(p.t==='chat'||p.t==='agent.request')s.run('INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts,session,ai_mode) VALUES(?,?,?,?,?,?,?,?,?)',p.id,peer,'in',p.t,b.text,p.t==='agent.request'?'processing':'stored',p.ts,session,b.mode||'legacy');
      if(p.t.startsWith('stream.')){
        const request=s.get("SELECT id,session,ai_mode FROM messages WHERE peer=? AND id=? AND direction='out' AND kind='agent.request'",peer,b.stream);
        if(!request)throw new Error('Unsolicited AI stream');
        s.run('INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts) VALUES(?,?,?,?,?,?,?)',b.stream+'-reply',peer,'in','stream','', 'streaming',p.ts);
        s.run('UPDATE messages SET session=?,ai_mode=? WHERE id=? AND peer=?',request.session,request.ai_mode,b.stream+'-reply',peer);
        if(p.t==='stream.begin'||p.t==='stream.chunk')s.run("UPDATE messages SET status='processing' WHERE id=? AND peer=? AND status NOT IN ('cancelling','cancelled','answered')",b.stream,peer);
        if(p.t==='stream.chunk'){
          const size=s.get('SELECT COALESCE(SUM(length(text)),0) AS n FROM chunks WHERE stream=? AND peer=?',b.stream,peer).n;if(size+b.text.length>256000)throw new Error('AI response too long');
          s.run('INSERT OR IGNORE INTO chunks VALUES(?,?,?,?)',b.stream,peer,b.seq,b.text);const chunks=s.all('SELECT seq,text FROM chunks WHERE stream=? AND peer=? ORDER BY seq',b.stream,peer);
          s.run('UPDATE messages SET text=? WHERE id=? AND peer=?',chunks.map(c=>c.text).join(''),b.stream+'-reply',peer);
        }
        if(p.t==='stream.end')s.run('UPDATE messages SET total=? WHERE id=? AND peer=?',b.total,b.stream+'-reply',peer);
        if(p.t==='stream.error'){
          s.run("UPDATE messages SET status=?,text=text || ? WHERE id=? AND peer=?",b.cancelled?'cancelled':'error','\n'+String(b.text||'AI 请求失败').slice(0,1000),b.stream+'-reply',peer);
          s.run('UPDATE messages SET status=? WHERE id=? AND peer=?',b.cancelled?'cancelled':'failed',b.stream,peer);
        }
        const m=s.get('SELECT total,status FROM messages WHERE id=? AND peer=?',b.stream+'-reply',peer);const chunks=s.get('SELECT COUNT(*) AS n,MIN(seq) AS lo,MAX(seq) AS hi FROM chunks WHERE stream=? AND peer=?',b.stream,peer);
        if(!['error','cancelled'].includes(m.status)&&m.total!==null&&chunks.n===m.total&&(m.total===0||(chunks.lo===0&&chunks.hi===m.total-1))){s.run("UPDATE messages SET status='stored' WHERE id=? AND peer=?",b.stream+'-reply',peer);s.run("UPDATE messages SET status='answered' WHERE id=? AND peer=?",b.stream,peer);}
      }
    });
    try{this.send(peer,envelope('ack',{id:p.id}));}catch(e){this.error(e);}
    if(!duplicate&&p.t==='agent.cancel'){
      const job=this.jobs.get(peer+':'+b.stream);
      if(job?.peer===peer){job.stopped=true;job.controller.abort(new Error('已停止生成'));}
    }
    if(!duplicate&&p.t==='agent.request')this.dispatchAnswer(peer,p);
  }
  dispatchAnswer(peer,p){
    const pending=this.aiPending.get(peer);
    if((pending?.count||0)>=4){
      this.queue(peer,envelope('stream.error',{stream:p.id,text:'待处理的 AI 问题过多，请稍后重试'}),false);
      this.store.run("UPDATE messages SET status='stored' WHERE id=? AND peer=?",p.id,peer);
      return;
    }
    const entry={count:(pending?.count||0)+1};
    entry.tail=(pending?.tail||Promise.resolve()).then(async()=>{
      const mode=p.body.mode;
      const config=mode==='agent'?this.dsh:mode==='model'?this.llm:null;
      if(!this.closed&&this.store.get('SELECT id FROM messages WHERE peer=? AND id=?',peer,p.id))await this.answer(peer,p,config);
    }).catch(e=>{if(!this.closed)this.error(e);}).finally(()=>{
      const latest=this.aiPending.get(peer);
      if(latest && --latest.count===0)this.aiPending.delete(peer);
    });
    this.aiPending.set(peer,entry);
  }
  async answer(peer,p,config){
    if(!this.hasPeer(peer))return;
    const b={stream:p.id};let controller;
    const jobKey=peer+':'+p.id;
    const reply=p.id+'-reply';
    this.store.run('INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts) VALUES(?,?,?,?,?,?,?)',reply,peer,'out','stream','','streaming',Date.now());
    this.store.run('UPDATE messages SET session=?,ai_mode=? WHERE id=? AND peer=?',p.body.session||'legacy',p.body.mode||'legacy',reply,peer);
    try{
      if(!p.body.mode)throw new Error('旧版 AI 对话已停用，请更新 ToChat 后选择 Agent 对话或模型对话');
      if(!config)throw new Error(p.body.mode==='agent'?'此节点未启用 DeepSeek Harness':'此节点未启用 OpenAI 兼容模型');
      const auth=this.store.get('SELECT allow_ai,allow_dsh FROM peers WHERE peer=?',peer);
      if(!auth?.allow_ai)throw new Error('此节点尚未授权你使用 AI');
      if(p.body.mode==='agent'&&!auth.allow_dsh)throw new Error('此节点尚未授权你使用 DeepSeek Harness');
      if(this.store.get('SELECT stream FROM ai_cancelled WHERE peer=? AND stream=?',peer,p.id))throw new Error('已停止生成');
      if(this.jobs.size>=2||[...this.jobs.values()].some(j=>j.peer===peer))throw new Error('AI 正在处理其他问题，请稍后重试');
      controller=new AbortController();
      const replyTimeout=p.body.mode==='agent'?AGENT_REPLY_TIMEOUT_MS:MODEL_REPLY_TIMEOUT_MS;
      const timeout=setTimeout(()=>controller.abort(new Error('AI 回答超时')),replyTimeout);
      const job={peer,controller,timeout};
      this.jobs.set(jobKey,job);
      this.queue(peer,envelope('stream.begin',b),false);let seq=0,size=0;
      const answer=p.body.mode==='agent'
        ? dshCompletion({config,store:this.store,peer,request:p,downloads:this.downloads,job})
        : modelCompletion({config,store:this.store,peer,request:p,downloads:this.downloads,signal:controller.signal});
      for await(const delta of answer){
        controller.signal.throwIfAborted();
        size+=Buffer.byteLength(delta);if(size>256000||seq>=8192)throw new Error('回答超过上限');
        this.store.run('UPDATE messages SET text=text || ? WHERE id=? AND peer=?',delta,reply,peer);
        const characters=Array.from(delta);for(let i=0;i<characters.length;i+=256)this.queue(peer,envelope('stream.chunk',{...b,seq:seq++,text:characters.slice(i,i+256).join('')}),false);
        this.flush();
      }
      this.queue(peer,envelope('stream.end',{...b,total:seq}),false);
      this.store.run("UPDATE messages SET status='stored' WHERE id=? AND peer=?",reply,peer);
    }catch(e){if(!this.closed){const cancelled=e.message==='已停止生成'||this.jobs.get(jobKey)?.stopped;const text=cancelled?'已停止生成':e.message;this.queue(peer,envelope('stream.error',{...b,text,cancelled:!!cancelled}),false);this.store.run("UPDATE messages SET status=?,text=text || ? WHERE id=? AND peer=?",cancelled?'cancelled':'error','\n'+text,reply,peer);}}
    finally{if(controller){clearTimeout(this.jobs.get(jobKey)?.timeout);this.jobs.delete(jobKey);}if(!this.closed)this.store.run("UPDATE messages SET status='stored' WHERE id=? AND peer=?",p.id,peer);}
  }
  snapshot(peer){
    const s=this.store;return {platform:'windows',name:this.name,address:this.info.address,connection:this.info.connection,aiConfigured:!!(this.llm||this.dsh),dshConfigured:!!this.dsh,modelVision:!!this.llm?.vision,
      peers:s.all('SELECT * FROM peers ORDER BY name').map(p=>({...p,capabilities:JSON.parse(p.capabilities),connection:this.connections.get(p.peer)||0,...s.get('SELECT text AS preview,ts FROM messages WHERE peer=? ORDER BY ts DESC LIMIT 1',p.peer)})),
      requests:s.all('SELECT * FROM requests'),messages:peer?s.all('SELECT * FROM (SELECT rowid AS sort,* FROM messages WHERE peer=? ORDER BY ts DESC,rowid DESC LIMIT 300) ORDER BY ts,sort',peer):[],
      transfers:peer?s.all('SELECT * FROM transfers WHERE peer=? AND hidden=0 ORDER BY ts DESC,rowid DESC LIMIT 100',peer):[],outbox:s.get('SELECT COUNT(*) AS n FROM outbox').n,errors:this.errors};
  }
  removePeer(peer,deleteReceived){
    for(const job of this.jobs.values())if(job.peer===peer){job.stopped=true;job.controller.abort(new Error('已停止生成'));}
    const transfers=this.store.all('SELECT number,status,path,inbound FROM transfers WHERE peer=?',peer);
    for(const t of transfers)if(['offered','transferring'].includes(t.status)){try{this.node.call({op:'cancelFile',peer,number:t.number});}catch{}}
    // It may already be gone from Tox if an earlier attempt stopped halfway.
    if(this.node.call({op:'info'}).friends.some(f=>f.peer===peer))this.node.call({op:'remove',peer});
    this.store.transaction(()=>{for(const table of ['messages','transfers','outbox','received','chunks','requests','ai_memory','ai_cancelled','dsh_sessions','peers'])this.store.run(`DELETE FROM ${table} WHERE peer=?`,peer);});
    this.connections.delete(peer);this.peerOfflineAt.delete(peer);this.refresh();
    // Only our own copies are removed: upload copies always, received files when asked.
    let failed=0;
    for(const t of transfers){
      if(!t.path||(t.inbound&&!deleteReceived)||this.store.get('SELECT id FROM transfers WHERE path=?',t.path))continue;
      const folder=path.resolve(this.downloads,t.inbound?'.':'../uploads');
      for(const file of [t.path,t.path+'.part']){
        if(path.dirname(path.resolve(file))!==folder)continue;
        try{
          if(!path.relative(realpathSync(folder),path.dirname(realpathSync(file))))unlinkSync(file);
        }catch(e){if(e.code!=='ENOENT')failed++;}
      }
    }
    return {ok:true,failed};
  }
  action(c){
    if(c.op==='snapshot')return this.snapshot(c.peer);
    if(c.op==='networkDiagnostics')return {
      toxVersion:this.info.toxVersion||'',connection:this.info.connection,
      events:this.store.all("SELECT time,event,substr(peer,-8) AS peer,detail FROM network_events ORDER BY id DESC LIMIT 100"),
    };
    if(c.op==='retryNetwork'){
      if(performance.now()-this.lastBootstrap<5000)return {ok:true,skipped:true};
      this.bootstrapRound=0;this.connect('手动刷新');return {ok:true};
    }
    if(c.op==='add'){const r=this.node.call({op:'add',address:toxAddress(c.address)});this.store.peer(r.peer,c.name||'');this.refresh();return r;}
    if(c.op==='accept'){const r=this.node.call({op:'accept',peer:c.peer});this.store.peer(r.peer);this.store.run('DELETE FROM requests WHERE peer=?',c.peer);this.refresh();return r;}
    if(c.op==='reject'){this.store.run('DELETE FROM requests WHERE peer=?',c.peer);return {ok:true};}
    if(c.op==='name'){const name=String(c.name).trim();if(!name||Buffer.byteLength(name)>128)throw new Error('名称需在 1–128 字节内');this.node.call({op:'name',name});this.name=name;return {ok:true};}
    if(!this.store.get('SELECT peer FROM peers WHERE peer=?',c.peer))throw new Error('未找到联系人');
    if(c.op==='removePeer')return this.removePeer(c.peer,c.files===true);
    if(c.op==='chat'||c.op==='agent.request'){
      const body={text:c.text};
      if(c.op==='agent.request'){
        if(!['agent','model'].includes(c.mode))throw new Error('请选择 Agent 对话或模型对话');
        body.mode=c.mode;
        body.session=c.mode==='agent'?this.store.get('SELECT ai_session FROM peers WHERE peer=?',c.peer).ai_session:'model-default';
      }
      const p=envelope(c.op,body);this.queue(c.peer,p);this.flush();return {id:p.id};
    }
    if(c.op==='cancelAI'){
      const request=this.store.get("SELECT status FROM messages WHERE id=? AND peer=? AND direction='out' AND kind='agent.request'",c.id,c.peer);
      if(!request||['answered','failed','cancelled'].includes(request.status))throw new Error('此问题已结束');
      const out=this.store.get('SELECT attempts FROM outbox WHERE id=? AND peer=?',c.id,c.peer);
      if(out?.attempts===0){this.store.run('DELETE FROM outbox WHERE id=? AND peer=?',c.id,c.peer);this.store.run("UPDATE messages SET status='cancelled' WHERE id=? AND peer=?",c.id,c.peer);return {ok:true,local:true};}
      if(!JSON.parse(this.store.get('SELECT capabilities FROM peers WHERE peer=?',c.peer).capabilities).includes('ai-cancel'))throw new Error('请先升级对方的 ToChat 以支持停止生成');
      this.queue(c.peer,envelope('agent.cancel',{stream:c.id}),false);this.store.run("UPDATE messages SET status='cancelling' WHERE id=? AND peer=?",c.id,c.peer);this.flush();return {ok:true};
    }
    if(c.op==='allowAI'){this.store.run('UPDATE peers SET allow_ai=? WHERE peer=?',c.allow?1:0,c.peer);return {ok:true};}
    if(c.op==='allowModelImages'){this.store.run('UPDATE peers SET allow_model_images=? WHERE peer=?',c.allow?1:0,c.peer);return {ok:true};}
    if(c.op==='allowDSH'){this.store.run('UPDATE peers SET allow_dsh=?,allow_dsh_files=CASE WHEN ?=0 THEN 0 ELSE allow_dsh_files END WHERE peer=?',c.allow?1:0,c.allow?1:0,c.peer);return {ok:true};}
    if(c.op==='allowDSHFiles'){
      if(c.allow&&!this.store.get('SELECT allow_dsh FROM peers WHERE peer=?',c.peer)?.allow_dsh)throw new Error('请先授权使用 DSH');
      this.store.run('UPDATE peers SET allow_dsh_files=? WHERE peer=?',c.allow?1:0,c.peer);
      return {ok:true};
    }
    if(c.op==='sendFile')return this.sendFile(c);
    if(['hideTransfer','restoreTransfer','retryFile'].includes(c.op)){
      const t=this.store.get("SELECT * FROM transfers WHERE id=? AND peer=? AND status IN ('cancelled','interrupted')",c.id,c.peer);if(!t)throw new Error('只能处理已取消或中断的附件');
      if(c.op==='retryFile'){
        if(t.inbound)throw new Error('请让发送方重新发送');
        if(!this.connections.get(c.peer))throw new Error('对方离线，请上线后重试');
        const caps=JSON.parse(this.store.get('SELECT capabilities FROM peers WHERE peer=?',c.peer).capabilities);
        return this.sendFile({peer:c.peer,path:t.path,name:t.name},t.status==='interrupted'&&t.file_id&&caps.includes('file-resume')?t:null);
      }
      this.store.run('UPDATE transfers SET hidden=? WHERE id=? AND peer=?',c.op==='hideTransfer'?1:0,c.id,c.peer);return {ok:true};
    }
    if(c.op==='acceptFile'||c.op==='cancelFile'){
      const t=this.store.get('SELECT * FROM transfers WHERE id=? AND peer=?',c.id,c.peer);
      if(!t||!['offered','transferring'].includes(t.status))throw new Error('传输已结束');
      if(c.op==='cancelFile'){
        const result=this.node.call({op:c.op,peer:c.peer,number:t.number});
        this.store.run("UPDATE transfers SET status='cancelled' WHERE id=?",t.id);
        return result;
      }
      if(!t.inbound||t.status!=='offered')throw new Error('附件已接收或正在传输');
      const filename=path.basename(t.name).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_');
      const dest=t.path||path.join(this.downloads,t.id+'-'+filename);
      this.store.run('UPDATE transfers SET path=? WHERE id=?',dest,t.id);
      const r=this.node.call({op:c.op,peer:c.peer,number:t.number,path:dest,resume:!!(t.file_id&&t.path)});
      this.store.run("UPDATE transfers SET status='transferring',done=?,resume_offset=? WHERE id=?",r.offset||0,r.offset||0,t.id);
      return r;
    }
    throw new Error('未知操作');
  }
  close(){this.closed=true;for(const job of this.jobs.values()){clearTimeout(job.timeout);job.controller.abort();}this.node.close();this.store.close();}
}
