import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';

export const safeGroupFileName=name=>Array.from(String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_')).slice(-55).join('')||'file';
export class GroupFiles {
  constructor(engine){
    this.e=engine;
    this.active=new Map();
    this.incoming=new Map();
    this.next=0;
    engine.store.run("CREATE TABLE IF NOT EXISTS group_jobs(id TEXT PRIMARY KEY,grp TEXT NOT NULL,recipients TEXT NOT NULL,confirmed TEXT NOT NULL,v2 INTEGER NOT NULL)");
  }
  enqueue(group,id,recipients){
    this.e.store.run("INSERT OR IGNORE INTO group_jobs VALUES(?,?,?,'[]',0)",id,group,JSON.stringify([...recipients]));
    this.next=0;
    this.pump();
  }
  pump(){
    const e=this.e,now=performance.now();
    if(now<this.next)return;
    this.next=now+2000;
    for(const [k,x] of this.incoming)if(now-x.time>120000)this.incoming.delete(k);
    if(this.active.size+e.groupOut.length>=4)return;
    for(const t of e.store.all("SELECT j.*,t.path,t.name,t.size FROM group_jobs j JOIN transfers t ON j.id=t.id AND j.grp=t.peer WHERE t.inbound=0 AND t.status IN ('transferring','interrupted')")){
      if(this.active.has(t.id))continue;
      const recipients=JSON.parse(t.recipients),confirmed=JSON.parse(t.confirmed);
      if(!recipients.some(m=>e.groupOnline.get(t.grp)?.has(m)&&!confirmed.includes(m))&&confirmed.length<recipients.length)continue;
      try{
        e.node.call({op:'groupStartV2',id:t.id,group:t.grp,path:t.path,name:t.name,size:t.size,recipients,confirmed,v2:!!t.v2});
        e.store.run("UPDATE transfers SET status='transferring' WHERE id=?",t.id);
        this.active.set(t.id,{...t,recipients,confirmed,members:[],done:0});
      }catch(err){
        e.store.run("UPDATE transfers SET status='group-unconfirmed' WHERE id=?",t.id);
        e.error(err);
      }
      if(this.active.size+e.groupOut.length>=4)break;
    }
  }
  stop(group,id){
    if(this.active.has(id))this.e.node.call({op:'groupStopV2',group,id});
    this.active.delete(id);
    this.e.store.run('DELETE FROM group_jobs WHERE id=? AND grp=?',id,group);
  }
  leave(group){
    for(const [id,t] of this.active)if(t.grp===group)this.active.delete(id);
    for(const [id,t] of this.incoming)if(t.group===group)this.incoming.delete(id);
    this.e.store.run('DELETE FROM group_jobs WHERE grp=?',group);
  }
  event(x){
    const e=this.e,s=e.store,{group,id,member}=x;
    if(x.type==='groupOffer'||x.type==='groupReady'){
      const local=createHash('sha256').update(group+':'+member+':'+id).digest('hex').slice(0,32);
      const name=safeGroupFileName(x.name),dest=path.join(e.downloads,local+'-'+name);
      const have=e.groupMessageDeleted(group,local,member)||!!s.get("SELECT 1 FROM transfers WHERE id=? AND peer=? AND inbound=1 AND status='complete'",local,group);
      if(x.type==='groupReady'){
        if(x.local!==local||x.path!==dest)return;
        this.incoming.delete(local);
        if(!have)s.transaction(()=>{
          s.run("INSERT INTO transfers(id,peer,number,name,size,done,inbound,status,path,ts,completed_at) VALUES(?,?,0,?,?,?,1,'complete',?,?,?)",local,group,name,x.size,x.size,dest,Date.now(),Date.now());
          s.run("INSERT INTO group_messages VALUES(?,?,?,?,?,?)",group,local,member,x.nick,'[文件] '+name,Date.now());
        });
        e.recordNetwork('群文件',group,'接收校验通过 · '+x.size+' B');
      }
      e.node.call({op:'groupReceiveV2',id,group,member,name,local,path:dest,size:x.size,hash:x.hash,have:have||x.type==='groupReady'});
      return;
    }
    if(x.type==='groupReceiving'){
      this.incoming.set(x.local,{...x,time:performance.now()});return;
    }
    const t=this.active.get(id);
    if(!t||t.grp!==group)return;
    if(x.type==='groupLegacy'){
      this.stop(group,id);
      try{
        const data=readFileSync(t.path);
        if(data.length!==t.size)throw new Error('群文件已变更');
        e.groupOut.push({group,id,name:t.name,data,i:0,n:Math.ceil(data.length/600),batch:16,deadline:Infinity,retried:false,recipients:new Set(t.recipients),received:new Set()});
        e.recordNetwork('群文件',group,'兼容旧版成员，使用旧协议');
      }catch(err){s.run("UPDATE transfers SET status='interrupted' WHERE id=?",id);throw err;}
      return;
    }
    if(x.type!=='groupUpload')return;
    if(x.v2&&!t.v2||t.confirmed.length!==x.confirmed.length)
      s.run("UPDATE group_jobs SET confirmed=?,v2=? WHERE id=?",JSON.stringify(x.confirmed),x.v2?1:0,id);
    Object.assign(t,x);
    if(x.status==='transferring')return;
    this.active.delete(id);
    s.transaction(()=>{
      s.run("UPDATE transfers SET done=?,status=?,completed_at=? WHERE id=?",x.done,x.status,x.status==='complete'?Date.now():0,id);
      if(x.status==='complete')s.run("DELETE FROM group_jobs WHERE id=?",id);
      else if(x.status==='interrupted')s.run("UPDATE transfers SET status='group-unconfirmed' WHERE id=?",id);
    });
    e.recordNetwork('群文件',group,'V2 · '+x.confirmed.length+'/'+t.recipients.length+' 人确认 · '+t.size+' B · 补片 '+(x.retries||0)+' · 队列退让 '+(x.pressure||0));
  }
  details(group){
    return [...this.incoming.values()].filter(t=>t.group===group).map(t=>({id:t.local,done:t.done,size:t.size,name:t.name,connection:t.connection,inbound:true}))
      .concat([...this.active.values()].filter(t=>t.grp===group).map(t=>({id:t.id,done:t.done,size:t.size,members:t.members,count:t.confirmed.length,total:t.recipients.length})));
  }
}
