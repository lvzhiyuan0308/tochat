import { DatabaseSync } from 'node:sqlite';
export class Store {
  constructor(path) {
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS peers(peer TEXT PRIMARY KEY,name TEXT NOT NULL DEFAULT '',capabilities TEXT NOT NULL DEFAULT '[]',allow_ai INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS group_messages(grp TEXT NOT NULL,id TEXT NOT NULL,sender TEXT NOT NULL,nick TEXT NOT NULL,text TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(grp,sender,id));
      CREATE TABLE IF NOT EXISTS group_deleted(grp TEXT NOT NULL,id TEXT NOT NULL,sender TEXT NOT NULL,PRIMARY KEY(grp,sender,id));
      CREATE TABLE IF NOT EXISTS requests(peer TEXT PRIMARY KEY,message TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(id TEXT NOT NULL,peer TEXT NOT NULL,direction TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,ts INTEGER NOT NULL,total INTEGER,PRIMARY KEY(id,peer));
      CREATE TABLE IF NOT EXISTS outbox(id TEXT NOT NULL,peer TEXT NOT NULL,packet TEXT NOT NULL,last_attempt INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,peer));
      CREATE TABLE IF NOT EXISTS received(id TEXT NOT NULL,peer TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(id,peer));
      CREATE TABLE IF NOT EXISTS chunks(stream TEXT NOT NULL,peer TEXT NOT NULL,seq INTEGER NOT NULL,text TEXT NOT NULL,PRIMARY KEY(stream,peer,seq));
      CREATE TABLE IF NOT EXISTS transfers(id TEXT PRIMARY KEY,peer TEXT NOT NULL,number INTEGER NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,done INTEGER NOT NULL DEFAULT 0,inbound INTEGER NOT NULL,status TEXT NOT NULL,path TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS ai_memory(peer TEXT NOT NULL,session TEXT NOT NULL,summary TEXT NOT NULL,last_row INTEGER NOT NULL,PRIMARY KEY(peer,session));
      CREATE TABLE IF NOT EXISTS ai_cancelled(peer TEXT NOT NULL,stream TEXT NOT NULL,PRIMARY KEY(peer,stream));
      CREATE TABLE IF NOT EXISTS network_events(id INTEGER PRIMARY KEY,time INTEGER NOT NULL,event TEXT NOT NULL,peer TEXT NOT NULL,detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dsh_sessions(peer TEXT NOT NULL, local_session TEXT NOT NULL, profile TEXT NOT NULL,
        remote_session TEXT NOT NULL, reset_at INTEGER NOT NULL, PRIMARY KEY(peer,local_session,profile));`);
    const add=(table,column,type)=>{if(!this.all(`PRAGMA table_info(${table})`).some(c=>c.name===column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);};
    add('peers','ai_session',"TEXT NOT NULL DEFAULT 'legacy'");
    add('messages','session',"TEXT NOT NULL DEFAULT 'legacy'");
    add('messages','ai_mode',"TEXT NOT NULL DEFAULT 'legacy'");
    add('messages','model_input',"TEXT NOT NULL DEFAULT ''");
    add('transfers','ts','INTEGER NOT NULL DEFAULT 0');add('transfers','hidden','INTEGER NOT NULL DEFAULT 0');
    add('transfers','completed_at','INTEGER NOT NULL DEFAULT 0');
    add('transfers','file_id',"TEXT NOT NULL DEFAULT ''");
    add('transfers','source_stamp',"TEXT NOT NULL DEFAULT ''");
    add('transfers','resume_offset','INTEGER NOT NULL DEFAULT 0');
    add('peers','allow_dsh','INTEGER NOT NULL DEFAULT 0');
    add('peers','allow_dsh_files','INTEGER NOT NULL DEFAULT 0');
    add('peers','allow_model_images','INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`CREATE INDEX IF NOT EXISTS messages_peer_time ON messages(peer,ts DESC);
      CREATE INDEX IF NOT EXISTS transfers_peer_time ON transfers(peer,ts DESC) WHERE hidden=0;
      CREATE INDEX IF NOT EXISTS group_messages_time ON group_messages(grp,ts DESC);`);
    this.db.exec('PRAGMA user_version=2');
    this.db.exec("UPDATE transfers SET status='interrupted' WHERE status IN ('offered','transferring');");
  }
  transaction(fn){this.db.exec('BEGIN IMMEDIATE');try{const value=fn();this.db.exec('COMMIT');return value;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  run(sql,...args){return this.db.prepare(sql).run(...args);}
  all(sql,...args){return this.db.prepare(sql).all(...args);}
  get(sql,...args){return this.db.prepare(sql).get(...args);}
  peerPreview(peer){
    const message=this.get('SELECT substr(text,1,160) AS preview,ts FROM messages WHERE peer=? ORDER BY ts DESC,rowid DESC LIMIT 1',peer);
    const file=this.get("SELECT '[文件] ' || name AS preview,ts FROM transfers WHERE peer=? AND hidden=0 ORDER BY ts DESC,rowid DESC LIMIT 1",peer);
    return file&&(!message||file.ts>message.ts)?file:message;
  }
  peer(peer,name=''){this.run("INSERT INTO peers(peer,name) VALUES(?,?) ON CONFLICT(peer) DO UPDATE SET name=CASE WHEN excluded.name='' THEN peers.name ELSE excluded.name END",peer,name);}
  queue(peer,p,show=true){
    this.transaction(()=>{
      this.run('INSERT OR IGNORE INTO outbox(id,peer,packet) VALUES(?,?,?)',p.id,peer,JSON.stringify(p));
      if(show)this.run('INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts,session,ai_mode) VALUES(?,?,?,?,?,?,?,?,?)',p.id,peer,'out',p.t,p.body.text,'queued',p.ts,p.body.session||'legacy',p.body.mode||'legacy');
    });
  }
  ack(peer,id){this.transaction(()=>{this.run('DELETE FROM outbox WHERE peer=? AND id=?',peer,id);this.run("UPDATE messages SET status='delivered' WHERE peer=? AND id=? AND direction='out' AND status IN ('queued','sending')",peer,id);});}
  close(){this.db.close();}
}
