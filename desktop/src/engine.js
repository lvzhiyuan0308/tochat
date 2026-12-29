import { GroupFiles,safeGroupFileName } from './group-files.js';
import { TransferMonitor } from './transfer-monitor.js';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { statfsSync, realpathSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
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
const GROUP_FILE_LIMIT=5*1024*1024;
const GROUP_CHUNK_SIZE=600;
const GROUP_CHUNKS_PER_TICK=64;
const GROUP_TRANSFER_IDLE_MS=120000;
const GROUP_RECEIPT_WAIT_MS=15000;
const GROUP_SEND_STALL_MS=30000;
const transport=['离线','TCP 中继','UDP'];
export class Engine {
  constructor(node,store,{name,downloads,llm=null,dsh=null,bootstrap=[],autoAcceptFiles=false}) {
    this.node=node;this.store=store;this.name=name;this.downloads=downloads;this.llm=llm;this.dsh=dsh;this.bootstrap=bootstrap;
    this.autoAcceptFiles=autoAcceptFiles;
    this.reassembler=new Reassembler();this.jobs=new Map();this.errors=[];this.connections=new Map();this.closed=false;
    this.bootstrapRound=0;this.nextBootstrap=Infinity;this.lastBootstrap=-Infinity;this.nodeOfflineAt=null;this.peerOfflineAt=new Map();
    this.aiPending=new Map();this.groupOnline=new Map();this.groupInvites=new Map();this.groupIn=new Map();this.groupOut=[];
    this.groupReassembler=new Reassembler();this.groupReceipts=new Map();
    this.files=new GroupFiles(this);this.monitor=new TransferMonitor(this);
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
    this.flush();this.monitor.tick(now);this.files.pump();this.pumpGroups();
  }
  groupEvent(e){
    if(['groupOffer','groupReceiving','groupReady','groupLegacy','groupUpload'].includes(e.type)){this.files.event(e);return;}
    if(e.type==='groupInvite'){
      if(!this.hasPeer(e.peer))return;
      if(this.groupInvites.size>=100)this.groupInvites.delete(this.groupInvites.keys().next().value);
      this.groupInvites.set(e.invite,{peer:e.peer,invite:e.invite,name:e.name});return;
    }
    const online=this.groupOnline.get(e.group)||new Map();this.groupOnline.set(e.group,online);
    if(e.type==='groupJoin')online.set(e.member,{member:e.member,nick:e.nick,pid:e.pid});
    if(e.type==='groupKicked')this.groupAction({op:'groupLeave',group:e.group});
    if(e.type==='groupExit'){
      const departing=[...online.values()].find(member=>member.pid===e.pid);
      if(departing)this.dropGroupMember(e.group,departing.member);
    }
    if(e.type==='groupPacket'){
      const p=this.groupReassembler.read(e.group+':'+e.member,e.data);
      if(p?.t==='group.chunk')this.groupChunk(e,p.body);
      if(p?.t==='group.fileAck'){
        const job=this.groupOut.find(j=>j.group===e.group&&j.id===p.body.f);
        if(job?.recipients.has(e.member))job.received.add(e.member);
      }
      if(p?.t==='group.chat'&&!this.groupMessageDeleted(e.group,p.id,e.member)){
        this.store.run('INSERT OR IGNORE INTO group_messages VALUES(?,?,?,?,?,?)',e.group,p.id,e.member,e.nick,p.body.text,Date.now());
      }
    }
  }
  dropGroupMember(group,member){
    this.groupOnline.get(group)?.delete(member);
  }
  groupMessageDeleted(group,id,sender){
    return !!this.store.get('SELECT 1 FROM group_deleted WHERE grp=? AND id=? AND sender=?',group,id,sender);
  }
  groupChunk(e,{f,i,n,name,d,receipt}){
    if(typeof f!=='string'||!/^[\da-f-]{36}$/i.test(f)||!Number.isInteger(n)||n<1||n>Math.ceil(GROUP_FILE_LIMIT/GROUP_CHUNK_SIZE)||!Number.isInteger(i)||i<0||i>=n||typeof name!=='string'||typeof d!=='string'||!d.length||d.length>800||d.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(d))return;
    const part=Buffer.from(d,'base64');
    if(i<n-1?part.length!==GROUP_CHUNK_SIZE:!part.length||(n-1)*GROUP_CHUNK_SIZE+part.length>GROUP_FILE_LIMIT)return;
    const key=e.group+':'+e.member+':'+f;let file=this.groupIn.get(key);
    if(!file){
      const id=createHash('sha256').update(key).digest('hex').slice(0,32);
      if(this.groupMessageDeleted(e.group,id,e.member)||this.store.get("SELECT id FROM transfers WHERE id=? AND peer=? AND inbound=1 AND status='complete'",id,e.group)){
        if(receipt===true&&i===n-1)this.queueGroupReceipt(e.group,f);
        return;
      }
      if(this.groupIn.size>=4)return;
      this.groupIn.set(key,file={id,group:e.group,n,name,updated:performance.now(),parts:new Map()});
    }
    if(file.n!==n||file.name!==name||file.parts.has(i))return;
    file.updated=performance.now();file.parts.set(i,part);if(file.parts.size<n)return;
    this.groupIn.delete(key);
    const data=Buffer.concat(Array.from({length:n},(_,x)=>file.parts.get(x)));
    // Completing a group transfer automatically saves it to the local downloads folder.
    this.saveGroupFile(e.group,file.id,e.member,e.nick,safeGroupFileName(name),data,true);
    if(receipt===true)this.queueGroupReceipt(e.group,f);
  }
  saveGroupFile(group,id,sender,nick,name,data,inbound){
    const target=path.join(this.downloads,id+'-'+name),ts=Date.now();
    writeFileSync(target,data,{flag:'wx'});
    try{this.store.transaction(()=>{
      this.store.run('INSERT INTO transfers(id,peer,number,name,size,done,inbound,status,path,ts) VALUES(?,?,0,?,?,?,?,?,?,?)',id,group,name,data.length,inbound?data.length:0,inbound?1:0,inbound?'complete':'transferring',target,ts);
      this.store.run('INSERT INTO group_messages VALUES(?,?,?,?,?,?)',group,id,sender,nick,'[文件] '+name,ts);
    });}catch(error){try{unlinkSync(target);}catch{}throw error;}
  }
  queueGroupReceipt(group,f){
    if(this.groupReceipts.size<128)this.groupReceipts.set(group+':'+f,{group,f,until:performance.now()+GROUP_SEND_STALL_MS});
  }
  finishGroupFile(job,status){
    this.store.run('UPDATE transfers SET status=?,done=? WHERE id=? AND peer=?',status,Math.min(job.data.length,job.i*GROUP_CHUNK_SIZE),job.id,job.group);
    this.groupOut.shift();
  }
  pumpGroups(){
    const now=performance.now();
    for(const [key,file] of this.groupIn)if(now-file.updated>GROUP_TRANSFER_IDLE_MS)this.groupIn.delete(key);
    for(const [key,receipt] of this.groupReceipts){
      if(now>=receipt.until){this.groupReceipts.delete(key);continue;}
      try{
        this.node.call({op:'groupSend',group:receipt.group,data:JSON.stringify(envelope('group.fileAck',{f:receipt.f}))});
        this.groupReceipts.delete(key);
      }catch{}
      break;
    }
    const job=this.groupOut[0];if(!job)return;
    if(job.deadline===Infinity)job.deadline=now+GROUP_SEND_STALL_MS;
    if(job.received.size===job.recipients.size){this.finishGroupFile(job,'complete');return;}
    if(job.i===job.n){
      if(now<job.deadline)return;
      if(job.retried){this.finishGroupFile(job,job.received.size?'group-partial':'group-unconfirmed');return;}
      job.i=0;job.retried=true;job.batch=8;job.deadline=now+GROUP_SEND_STALL_MS;
    }
    if(now>=job.deadline){this.finishGroupFile(job,job.received.size?'group-partial':'interrupted');return;}
    const online=this.groupOnline.get(job.group);
    if(![...job.recipients].some(member=>online?.has(member)&&!job.received.has(member)))return;
    try{
      for(let k=0;k<job.batch&&job.i<job.n;k++){
        const p=envelope('group.chunk',{f:job.id,i:job.i,n:job.n,name:job.name,receipt:true,d:job.data.subarray(job.i*GROUP_CHUNK_SIZE,(job.i+1)*GROUP_CHUNK_SIZE).toString('base64')},job.id+'-'+job.i);
        // Retrying a fragment must reproduce exactly the same bytes.
        p.ts=0;
        for(const data of packets(p))this.node.call({op:'groupSend',group:job.group,data});
        job.i++;job.deadline=now+(job.i===job.n?GROUP_RECEIPT_WAIT_MS:GROUP_SEND_STALL_MS);
      }
      job.batch=Math.min(GROUP_CHUNKS_PER_TICK,job.batch+4);
    }catch{job.batch=Math.max(1,Math.floor(job.batch/2));}
  }
  groupList(){
    return this.node.call({op:'groups'}).groups.map(g=>({
      ...g,members:[...(this.groupOnline.get(g.group)?.values()||[])],
      ...this.store.get('SELECT substr(text,1,160) AS preview,ts,nick AS previewNick,sender AS previewSender FROM group_messages WHERE grp=? ORDER BY ts DESC,rowid DESC LIMIT 1',g.group),
    }));
  }
  groupHistory(group){
    return this.store.all(`SELECT m.*,t.name AS fileName,t.size AS fileSize,t.status AS fileStatus
      FROM (SELECT rowid AS n,* FROM group_messages WHERE grp=? ORDER BY ts DESC,rowid DESC LIMIT 200) m
      LEFT JOIN transfers t ON t.id=m.id AND t.peer=m.grp
      ORDER BY m.ts,m.n`,group);
  }
  groupProgress(group){
    return this.groupOut.filter(j=>j.group===group).map(j=>j.name+' '+(j.i===j.n?'等待接收确认':Math.floor(j.i*100/j.n)+'%'));
  }
  deleteGroupMessage(group,id,sender,deleteFile=true){
    if(typeof group!=='string'||typeof id!=='string'||typeof sender!=='string')throw new Error('无效的群消息');
    if(!this.store.get('SELECT 1 FROM group_messages WHERE grp=? AND id=? AND sender=?',group,id,sender))return {ok:true};
    const file=this.store.get('SELECT path FROM transfers WHERE peer=? AND id=? AND inbound=?',group,id,sender==='self'?0:1);
    this.store.transaction(()=>{
      this.store.run('INSERT OR IGNORE INTO group_deleted VALUES(?,?,?)',group,id,sender);
      this.store.run('DELETE FROM group_messages WHERE grp=? AND id=? AND sender=?',group,id,sender);
      if(file)this.store.run('DELETE FROM transfers WHERE peer=? AND id=?',group,id);
    });
    if(sender==='self')this.files.stop(group,id);
    if(sender==='self')this.groupOut=this.groupOut.filter(job=>job.group!==group||job.id!==id);
    let fileKept=false;
    if(deleteFile&&file?.path&&!this.store.get('SELECT 1 FROM transfers WHERE path=?',file.path)){
      try{
        const root=realpathSync(this.downloads);
        if(path.dirname(realpathSync(file.path))===root)unlinkSync(file.path);else fileKept=true;
      }catch(error){if(error.code!=='ENOENT')fileKept=true;}
    }
    return {ok:true,fileKept};
  }
  groupAction(c){
    if(c.op==='groupDeleteMessage')return this.deleteGroupMessage(c.group,c.id,c.sender,c.files!==false);
    if(c.op==='groupDeleteItems'){
      if(!Array.isArray(c.items)||!c.items.length||c.items.length>200||c.items.some(m=>typeof m?.id!=='string'||typeof m.sender!=='string'))throw new Error('请选择有效的群消息');
      let fileKept=false;
      for(const {id,sender} of c.items){
        const result=this.deleteGroupMessage(c.group,id,sender,c.files===true);
        fileKept=result.fileKept||fileKept;
      }
      return {ok:true,fileKept};
    }
    if(c.op==='groupState')return {
      groups:this.groupList(),
      files:this.store.all('SELECT id FROM transfers WHERE peer=? AND inbound=1',c.group||'').map(r=>r.id),
      sending:this.groupProgress(c.group),progress:this.files.details(c.group),
      invites:[...this.groupInvites.values()],friends:this.store.all('SELECT peer,name FROM peers'),
      messages:this.store.all('SELECT * FROM (SELECT rowid AS n,* FROM group_messages WHERE grp=? ORDER BY rowid DESC LIMIT 200) ORDER BY n',c.group||''),
    };
    if(c.op==='groupCreate'){const name=String(c.name||'').trim();if(!name||Buffer.byteLength(name)>48)throw new Error('群名称需为 1–48 字节');return this.node.call({op:c.op,name});}
    if(c.op==='groupInvite')return this.node.call({op:c.op,group:c.group,peer:c.peer});
    if(c.op==='groupAccept'||c.op==='groupReject'){
      const invite=this.groupInvites.get(c.invite);if(!invite)throw new Error('邀请已失效');
      const result=c.op==='groupAccept'?this.node.call({op:c.op,peer:invite.peer,invite:invite.invite}):{ok:true};
      this.groupInvites.delete(c.invite);return result;
    }
    if(c.op==='groupRename'){const name=String(c.name||'').trim();if(!name||Buffer.byteLength(name)>48)throw new Error('群名称需为 1–48 字节');return this.node.call({op:c.op,group:c.group,name});}
    if(c.op==='groupKick'){
      const result=this.node.call({op:c.op,group:c.group,member:c.member,pid:c.pid});
      this.dropGroupMember(c.group,c.member);return result;
    }
    if(c.op==='groupFile'||c.op==='groupRetryFile'){
      const recipients=new Set(this.groupOnline.get(c.group)?.keys());
      if(!recipients.size)throw new Error('当前没有其他成员在线');
      if(this.groupOut.length+this.files.active.size>=4)throw new Error('群文件发送队列已满');
      const previous=c.op==='groupRetryFile'?this.store.get("SELECT t.* FROM transfers t JOIN group_messages m ON m.grp=t.peer AND m.id=t.id AND m.sender='self' WHERE t.id=? AND t.peer=? AND t.inbound=0 AND t.status IN ('interrupted','group-unconfirmed','group-partial')",c.id,c.group):null;
      if(c.op==='groupRetryFile'&&!previous)throw new Error('找不到可重试的群文件');
      const id=previous?.id||randomUUID(),name=previous?.name||safeGroupFileName(c.name);
      const data=previous?readFileSync(previous.path):Buffer.from(String(c.data),'base64');
      if(!data.length||data.length>GROUP_FILE_LIMIT)throw new Error('群文件需在 5 MB 以内');
      if(previous){
        const job=this.store.get("SELECT * FROM group_jobs WHERE id=?",id);
        if(job&&!JSON.parse(job.recipients).some(m=>recipients.has(m)&&!JSON.parse(job.confirmed).includes(m)))throw new Error('等待未收齐的成员上线后重试');
        this.store.run("UPDATE transfers SET status='transferring',done=0 WHERE id=?",id);
      }
      else this.saveGroupFile(c.group,id,'self','我',name,data,false);
      this.files.enqueue(c.group,id,recipients);return {ok:true};
    }
    if(c.op==='groupSend'){
      if(!this.groupOnline.get(c.group)?.size)throw new Error('当前没有其他成员在线，暂时无法发送');
      const p=envelope('group.chat',{text:c.text});
      for(const data of packets(p))this.node.call({op:c.op,group:c.group,data});
      this.store.run('INSERT INTO group_messages VALUES(?,?,?,?,?,?)',c.group,p.id,'self','我',c.text,p.ts);return {ok:true};
    }
    if(c.op==='groupLeave'){
      this.node.call({op:c.op,group:c.group});this.groupOnline.delete(c.group);this.files.leave(c.group);
      this.groupOut=this.groupOut.filter(job=>job.group!==c.group);
      for(const [key,file] of this.groupIn)if(file.group===c.group)this.groupIn.delete(key);
      for(const [key,receipt] of this.groupReceipts)if(receipt.group===c.group)this.groupReceipts.delete(key);
      this.store.run('DELETE FROM group_messages WHERE grp=?',c.group);return {ok:true};
    }
    throw new Error('Unknown group action');
  }
  event(e){
    if(e.type.startsWith('group')){this.groupEvent(e);return;}
    if(e.type==='selfConnection'){this.recordConnection('',this.info.connection,e.connection);this.info.connection=e.connection;return;}
    if(e.peer&&e.type!=='friendRequest'&&!this.hasPeer(e.peer))return;
    if(e.type==='connection'){
      this.recordConnection(e.peer,this.connections.get(e.peer)??0,e.connection);
      this.connections.set(e.peer,e.connection);
      if(e.connection){this.store.run('UPDATE outbox SET last_attempt=0 WHERE peer=?',e.peer);this.greet(e.peer);}
      else {for(const t of this.store.all("SELECT * FROM transfers WHERE peer=? AND status IN ('offered','transferring')",e.peer))this.store.run("UPDATE transfers SET status='interrupted' WHERE id=?",t.id);}
      return;
    }
    if(e.type==='name'){this.store.peer(e.peer,e.name);return;}
    if(e.type==='friendRequest'){this.store.run('INSERT OR REPLACE INTO requests(peer,message) VALUES(?,?)',e.peer,e.message);return;}
    if(e.type==='packet'){const p=this.reassembler.read(e.peer,e.data);if(p)this.receive(e.peer,p);return;}
    if(e.type==='error'){this.error(e.message);return;}
    if(e.type.startsWith('file'))this.monitor.event(e);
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
    if(fileId&&this.store.get("SELECT 1 FROM transfers WHERE peer=? AND inbound=1 AND file_id=? AND hidden=1 AND status='removed'",peer,fileId)){
      this.node.call({op:'cancelFile',peer,number});return;
    }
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
  greet(peer){
    try{
      this.send(peer,envelope('hello',{name:this.name,capabilities:this.capabilities()}));
      this.monitor.hello.delete(peer);
    }catch{this.monitor.hello.set(peer,performance.now()+2000);}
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
    if(p.t.startsWith('group.'))return;
    if(p.t==='ack'){s.ack(peer,b.id);return;}
    if(p.t==='hello'){
      const caps=Array.isArray(b.capabilities)?b.capabilities.filter(x=>AI_CAPS.includes(x)):[];
      s.peer(peer,typeof b.name==='string'?b.name.slice(0,128):'');
      s.run('UPDATE peers SET capabilities=? WHERE peer=?',JSON.stringify(caps),peer);
      if(caps.includes('file-resume')&&this.connections.get(peer))this.monitor.resume(peer);
      return;
    }
    const duplicate=s.get('SELECT id FROM received WHERE id=? AND peer=?',p.id,peer);
    // Reserve independent history keys even if a peer supplies the other mode's session ID.
    if(p.t==='agent.request'&&b.mode==='model')p={...p,body:{...b,session:'model-default'}};
    const session=p.body.session||'legacy';
    // A late reply can arrive after its question was deleted locally.
    const orphan=p.t.startsWith('stream.')&&!s.get("SELECT 1 FROM messages WHERE peer=? AND id=? AND direction='out' AND kind='agent.request'",peer,b.stream);
    if(!duplicate&&!orphan)s.transaction(()=>{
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
  snapshot(peer,group){
    const groups=this.groupList();
    const currentGroup=groups.find(g=>g.group===group);
    const s=this.store;return {platform:'windows',name:this.name,address:this.info.address,connection:this.info.connection,aiConfigured:!!(this.llm||this.dsh),dshConfigured:!!this.dsh,modelVision:!!this.llm?.vision,
      peers:s.all('SELECT * FROM peers ORDER BY name').map(p=>({...p,capabilities:JSON.parse(p.capabilities),connection:this.connections.get(p.peer)||0,...s.peerPreview(p.peer)})),
      groups,groupInvites:[...this.groupInvites.values()],
      groupChat:currentGroup?{group,messages:this.groupHistory(group),sending:this.groupProgress(group),progress:this.files.details(group)}:null,
      requests:s.all('SELECT * FROM requests'),messages:peer?s.all('SELECT * FROM (SELECT rowid AS sort,* FROM messages WHERE peer=? ORDER BY ts DESC,rowid DESC LIMIT 300) ORDER BY ts,sort',peer):[],
      transfers:peer?s.all('SELECT * FROM transfers WHERE peer=? AND hidden=0 ORDER BY ts DESC,rowid DESC LIMIT 100',peer):[],outbox:s.get('SELECT COUNT(*) AS n FROM outbox').n,errors:this.errors};
  }
  deletePeerMessage(peer,id){
    if(typeof id!=='string')throw new Error('无效的消息');
    const s=this.store;
    const message=s.get('SELECT * FROM messages WHERE peer=? AND id=?',peer,id);
    if(!message)return {ok:true};
    const ids=[id];
    let stream=null;
    if(message.kind==='agent.request'){
      stream=id;
      if(s.get("SELECT 1 FROM messages WHERE peer=? AND id=? AND kind='stream' AND direction<>?",peer,id+'-reply',message.direction))ids.push(id+'-reply');
    }else if(message.kind==='stream'&&id.endsWith('-reply')){
      stream=id.slice(0,-6);
      if(s.get("SELECT 1 FROM messages WHERE peer=? AND id=? AND kind='agent.request' AND direction<>?",peer,stream,message.direction))ids.push(stream);
    }
    const request=stream?s.get("SELECT * FROM messages WHERE peer=? AND id=? AND kind='agent.request'",peer,stream):null;
    const job=stream?this.jobs.get(peer+':'+stream):null;
    const neverSent=!!request&&request.direction==='out'&&s.get('SELECT attempts FROM outbox WHERE peer=? AND id=?',peer,stream)?.attempts===0;
    s.transaction(()=>{
      for(const item of ids){
        s.run('DELETE FROM outbox WHERE peer=? AND id=?',peer,item);
        s.run('DELETE FROM messages WHERE peer=? AND id=?',peer,item);
      }
      if(stream){
        s.run('DELETE FROM chunks WHERE peer=? AND stream=?',peer,stream);
        s.run("DELETE FROM outbox WHERE peer=? AND json_extract(packet,'$.body.stream')=?",peer,stream);
        s.run('DELETE FROM ai_memory WHERE peer=? AND session=?',peer,request?.session||message.session);
      }
    });
    if(job){job.stopped=true;job.controller.abort(new Error('已停止生成'));}
    else if(request?.direction==='in'&&request.status==='processing')this.queue(peer,envelope('stream.error',{stream,cancelled:true,text:'已停止生成'}),false);
    if(request?.direction==='out'&&!neverSent&&!['answered','cancelled','failed'].includes(request.status)){
      const capabilities=JSON.parse(s.get('SELECT capabilities FROM peers WHERE peer=?',peer).capabilities);
      if(capabilities.includes('ai-cancel'))this.queue(peer,envelope('agent.cancel',{stream}),false);
    }
    return {ok:true};
  }
  deleteConversationItems(peer,{messages,transfers,files}){
    if(!Array.isArray(messages)||!Array.isArray(transfers)||messages.length+transfers.length>400||
      [...messages,...transfers].some(id=>typeof id!=='string'))throw new Error('请选择有效的记录');
    const records=[...new Set(transfers)].map(id=>this.store.get(
      "SELECT * FROM transfers WHERE peer=? AND id=? AND hidden=0",peer,id)).filter(Boolean);
    if(records.some(t=>['offered','transferring'].includes(t.status)))throw new Error('请先取消正在传输的附件');
    for(const id of new Set(messages))this.deletePeerMessage(peer,id);
    this.store.transaction(()=>{
      for(const t of records)this.store.run("UPDATE transfers SET hidden=1,status='removed' WHERE peer=? AND id=?",peer,t.id);
    });
    let fileKept=false;
    if(files===true)for(const t of records){
      if(!t.path||this.store.get("SELECT 1 FROM transfers WHERE path=? AND status<>'removed'",t.path))continue;
      const folder=path.resolve(this.downloads,t.inbound?'.':'../uploads');
      for(const file of [t.path,t.path+'.part']){
        if(path.dirname(path.resolve(file))!==folder){fileKept=true;continue;}
        try{
          if(path.relative(realpathSync(folder),path.dirname(realpathSync(file)))){fileKept=true;continue;}
          unlinkSync(file);
        }catch(error){if(error.code!=='ENOENT')fileKept=true;}
      }
    }
    return {ok:true,fileKept};
  }
  transferCenter(){
    return this.store.all(`SELECT t.id,t.peer,t.name,t.size,t.done,t.status,t.inbound,t.ts,
      EXISTS(SELECT 1 FROM group_messages m WHERE m.grp=t.peer AND m.id=t.id) AS isGroup
      FROM transfers t WHERE t.hidden=0 AND (
        EXISTS(SELECT 1 FROM peers p WHERE p.peer=t.peer)
        OR EXISTS(SELECT 1 FROM group_messages m WHERE m.grp=t.peer AND m.id=t.id))
      ORDER BY (t.status IN ('transferring','offered')) DESC,t.ts DESC,t.rowid DESC LIMIT 100`);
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
    if(c.op.startsWith('group'))return this.groupAction(c);
    if(c.op==='transferCenter')return this.transferCenter();
    if(c.op==='snapshot')return this.snapshot(c.peer,c.group);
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
    if(c.op==='deleteMessage')return this.deletePeerMessage(c.peer,c.id);
    if(c.op==='deleteItems')return this.deleteConversationItems(c.peer,c);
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
        if(t.inbound)throw new Error('请让发送方重新发送');this.monitor.failures.delete(t.id);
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
