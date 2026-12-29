// Reopen only accepted transfers identified by the original file ID.
// The Tox worker handles liveness probes and seek negotiation.
export class TransferMonitor {
  constructor(engine){
    this.engine=engine;
    this.next=0;
    this.failures=new Map();
    this.hello=new Map();
  }
  tick(now){
    if(now<this.next)return;
    this.next=now+1000;
    const e=this.engine;
    for(const [peer,at] of this.hello){
      if(!e.connections.get(peer)){this.hello.delete(peer);continue;}
      if(now>=at)e.greet(peer);
    }
    for(const {peer} of e.store.all("SELECT DISTINCT peer FROM transfers WHERE status='interrupted' AND inbound=0 AND file_id<>'' AND hidden=0")){
      if(e.connections.get(peer)&&JSON.parse(e.store.get('SELECT capabilities FROM peers WHERE peer=?',peer)?.capabilities||'[]').includes('file-resume'))this.resume(peer,now);
    }
  }
  defer(id,permanent=false){
    const count=(this.failures.get(id)?.count||0)+1;
    this.failures.set(id,{count,at:permanent?Infinity:performance.now()+[2000,5000,10000,20000,30000][Math.min(4,count-1)]});
  }
  resume(peer,now=performance.now()){
    const e=this.engine;
    const rows=e.store.all("SELECT * FROM transfers WHERE peer=? AND inbound=0 AND status='interrupted' AND file_id<>'' AND hidden=0 ORDER BY rowid",peer);
    let attempts=0;
    for(const t of rows){
      if(this.failures.get(t.id)?.at>now)continue;
      if(attempts++>=2)break;
      try{
        e.sendFile({peer,path:t.path,name:t.name},t);
        e.recordNetwork('文件',peer,'重新发起续传 · '+t.done+' / '+t.size+' B');
      }catch(err){
        this.defer(t.id,/Original file changed|does not exist|Cannot open/.test(err.message));
        e.recordNetwork('文件',peer,'续传失败 · '+err.message);
      }
    }
  }
  event(x){
    const e=this.engine;
    if(!['fileStalled','fileInterrupted','fileResumed','fileFailed','fileDone','fileCancelled','fileProgress'].includes(x.type))return;
    const t=e.store.get("SELECT id,done,size,inbound FROM transfers WHERE peer=? AND number=? AND status IN ('offered','transferring')",x.peer,x.number);
    if(!t)return;
    if(x.type==='fileProgress'){if(x.done>t.done)this.failures.delete(t.id);return;}
    if(x.type==='fileInterrupted'){
      e.store.run("UPDATE transfers SET status='interrupted' WHERE id=?",t.id);
      if(!t.inbound)this.defer(t.id);
    }
    if(x.type==='fileFailed')this.defer(t.id,true);
    if(x.type==='fileDone'||x.type==='fileCancelled')this.failures.delete(t.id);
    const labels={fileStalled:'停滞探测',fileInterrupted:'等待重试',fileResumed:'断点恢复',fileFailed:'失败',fileDone:'已完成',fileCancelled:'已取消'};
    e.recordNetwork('文件',x.peer,labels[x.type]+' · '+(x.type==='fileDone'?t.size:x.offset??t.done)+' / '+t.size+' B · '+['离线','TCP 中继','UDP'][e.connections.get(x.peer)||0]+(x.message?' · '+x.message:''));
  }
}
