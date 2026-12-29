package org.tochat.app
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
class History(context: Context) : SQLiteOpenHelper(context, "history.sqlite", null, 5) {
    init { setWriteAheadLoggingEnabled(true) }
    override fun onConfigure(db: SQLiteDatabase) { db.execSQL("PRAGMA synchronous=FULL") }
    override fun onOpen(db: SQLiteDatabase) {
        super.onOpen(db)
        db.execSQL("CREATE TABLE IF NOT EXISTS group_messages(grp TEXT NOT NULL,id TEXT NOT NULL,sender TEXT NOT NULL,nick TEXT NOT NULL,text TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(grp,sender,id))")
        db.execSQL("CREATE TABLE IF NOT EXISTS group_deleted(grp TEXT NOT NULL,id TEXT NOT NULL,sender TEXT NOT NULL,PRIMARY KEY(grp,sender,id))")
        db.execSQL("CREATE INDEX IF NOT EXISTS group_messages_time ON group_messages(grp,ts DESC)")
        db.execSQL("CREATE INDEX IF NOT EXISTS messages_peer_time ON messages(peer,ts DESC)")
        db.execSQL("CREATE INDEX IF NOT EXISTS transfers_peer_time ON transfers(peer,ts DESC) WHERE hidden=0")
        db.execSQL("CREATE TABLE IF NOT EXISTS network_events(id INTEGER PRIMARY KEY,time INTEGER NOT NULL,event TEXT NOT NULL,peer TEXT NOT NULL,detail TEXT NOT NULL)")
    }
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE peers(peer TEXT PRIMARY KEY,name TEXT NOT NULL DEFAULT '',capabilities TEXT NOT NULL DEFAULT '[]',allow_ai INTEGER NOT NULL DEFAULT 0)")
        db.execSQL("CREATE TABLE requests(peer TEXT PRIMARY KEY,message TEXT NOT NULL)")
        db.execSQL("CREATE TABLE messages(id TEXT NOT NULL,peer TEXT NOT NULL,direction TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,ts INTEGER NOT NULL,total INTEGER,PRIMARY KEY(id,peer))")
        db.execSQL("CREATE TABLE outbox(id TEXT NOT NULL,peer TEXT NOT NULL,packet TEXT NOT NULL,last_attempt INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,peer))")
        db.execSQL("CREATE TABLE received(id TEXT NOT NULL,peer TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(id,peer))")
        db.execSQL("CREATE TABLE chunks(stream TEXT NOT NULL,peer TEXT NOT NULL,seq INTEGER NOT NULL,text TEXT NOT NULL,PRIMARY KEY(stream,peer,seq))")
        db.execSQL("CREATE TABLE transfers(id TEXT PRIMARY KEY,peer TEXT NOT NULL,number INTEGER NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,done INTEGER NOT NULL DEFAULT 0,inbound INTEGER NOT NULL,status TEXT NOT NULL,path TEXT NOT NULL DEFAULT '')")
        upgradeV2(db)
        upgradeV3(db)
        upgradeV4(db)
        upgradeV5(db)
    }
    private fun upgradeV2(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE peers ADD COLUMN ai_session TEXT NOT NULL DEFAULT 'legacy'")
        db.execSQL("ALTER TABLE messages ADD COLUMN session TEXT NOT NULL DEFAULT 'legacy'")
        db.execSQL("ALTER TABLE transfers ADD COLUMN ts INTEGER NOT NULL DEFAULT 0")
        db.execSQL("ALTER TABLE transfers ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")
    }
    private fun upgradeV3(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE messages ADD COLUMN ai_mode TEXT NOT NULL DEFAULT 'legacy'")
    }
    private fun upgradeV4(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE transfers ADD COLUMN file_id TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE transfers ADD COLUMN source_stamp TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE transfers ADD COLUMN resume_offset INTEGER NOT NULL DEFAULT 0")
    }
    private fun upgradeV5(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE peers ADD COLUMN alias TEXT NOT NULL DEFAULT ''")
    }
    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) {
        if(old<2)upgradeV2(db)
        if(old<3)upgradeV3(db)
        if(old<4)upgradeV4(db)
        if(old<5)upgradeV5(db)
    }
    fun run(sql: String, vararg args: Any?) { writableDatabase.execSQL(sql, args) }
    fun rows(sql: String, vararg args: Any?): List<JSONObject> {
        readableDatabase.rawQuery(sql, args.map { it.toString() }.toTypedArray()).use { c ->
            val result = mutableListOf<JSONObject>()
            while(c.moveToNext()) { val row = JSONObject(); for(i in 0 until c.columnCount) row.put(c.getColumnName(i), when(c.getType(i)){ android.database.Cursor.FIELD_TYPE_NULL -> JSONObject.NULL; android.database.Cursor.FIELD_TYPE_INTEGER -> c.getLong(i); else -> c.getString(i) }); result.add(row) }
            return result
        }
    }
    fun first(sql: String, vararg args: Any?) = rows(sql, *args).firstOrNull()
    fun peerPreview(peer: String): JSONObject? {
        val message = first("SELECT substr(text,1,160) AS preview,ts FROM messages WHERE peer=? ORDER BY ts DESC,rowid DESC LIMIT 1",peer)
        val file = first("SELECT '[文件] ' || name AS preview,ts FROM transfers WHERE peer=? AND hidden=0 ORDER BY ts DESC,rowid DESC LIMIT 1",peer)
        return if (file != null && (message == null || file.getLong("ts") > message.getLong("ts"))) file else message
    }
    fun <T> transaction(fn: () -> T): T { writableDatabase.beginTransaction();try { val r=fn();writableDatabase.setTransactionSuccessful();return r }finally{writableDatabase.endTransaction()} }
    fun peer(peer: String, name: String = "") { run("INSERT OR IGNORE INTO peers(peer,name) VALUES(?,?)", peer, name);if(name.isNotEmpty())run("UPDATE peers SET name=? WHERE peer=?",name,peer) }
    fun queue(peer: String, p: JSONObject, show: Boolean = true) { transaction {
        run("INSERT OR IGNORE INTO outbox(id,peer,packet) VALUES(?,?,?)",p.getString("id"),peer,p.toString())
        if(show){
            val body=p.getJSONObject("body")
            run("INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts,session,ai_mode) VALUES(?,?,?,?,?,?,?,?,?)",
                p.getString("id"),peer,"out",p.getString("t"),body.getString("text"),"queued",p.getLong("ts"),
                body.optString("session","legacy"),body.optString("mode","legacy"))
        }
    } }
}
