package org.tochat.app

import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

// Persistent sender queue. The native worker owns the per-member windows and the receive bitmap.
class GroupFiles(
    private val db: History, private val call: (JSONObject) -> JSONObject,
    private val downloads: File, private val log: (String,String,String) -> Unit
) {
    private val jobs = mutableMapOf<String, JSONObject>()
    private val receiving = mutableMapOf<String, JSONObject>()
    val size get() = jobs.size
    private var next = 0L

    init {
        db.run("CREATE TABLE IF NOT EXISTS group_jobs(id TEXT PRIMARY KEY,grp TEXT NOT NULL,recipients TEXT NOT NULL,confirmed TEXT NOT NULL,v2 INTEGER NOT NULL)")
    }

    fun enqueue(group: String, id: String, members: Set<String>) {
        db.run("INSERT OR IGNORE INTO group_jobs VALUES(?,?,?,'[]',0)",id,group,JSONArray(members.toList()).toString())
        next = 0
    }

    fun pump(online: Map<String,Map<String,JSONObject>>, legacy: Int) {
        val now = SystemClock.elapsedRealtime()
        if (now < next) return
        next = now + 2000
        receiving.values.removeAll { now-it.getLong("time")>120000 }
        if (size+legacy>=4) return
        for (t in db.rows("SELECT j.*,t.path,t.name,t.size FROM group_jobs j JOIN transfers t ON j.id=t.id AND j.grp=t.peer WHERE t.inbound=0 AND t.status IN ('transferring','interrupted')")) {
            val id=t.getString("id")
            val group=t.getString("grp")
            if (id in jobs) continue
            val recipients=JSONArray(t.getString("recipients"))
            val confirmed=JSONArray(t.getString("confirmed"))
            val pending=(0 until recipients.length()).map { recipients.getString(it) }.toSet() -
                (0 until confirmed.length()).map { confirmed.getString(it) }.toSet()
            if (pending.isNotEmpty()&&pending.none { online[group]?.containsKey(it)==true }) continue
            try {
                call(JSONObject().put("op","groupStartV2").put("id",id).put("group",group)
                    .put("path",t.getString("path")).put("size",t.getLong("size")).put("name",t.getString("name"))
                    .put("recipients",recipients).put("confirmed",confirmed).put("v2",t.getInt("v2")!=0))
                db.run("UPDATE transfers SET status='transferring' WHERE id=?",id)
                jobs[id]=t.put("recipients",recipients).put("confirmed",confirmed).put("members",JSONArray())
                    .put("total",recipients.length()).put("count",confirmed.length()).put("done",0)
            } catch (e: Exception) {
                db.run("UPDATE transfers SET status='group-unconfirmed' WHERE id=?",id)
                log("群文件",group,e.message?:"启动失败")
            }
            if (size+legacy>=4) break
        }
    }

    fun stop(group: String, id: String) {
        if (id in jobs) call(JSONObject().put("op","groupStopV2").put("group",group).put("id",id))
        jobs.remove(id)
        db.run("DELETE FROM group_jobs WHERE id=? AND grp=?",id,group)
    }

    fun leave(group: String) {
        jobs.values.removeAll { it.getString("grp")==group }
        receiving.values.removeAll { it.getString("group")==group }
        db.run("DELETE FROM group_jobs WHERE grp=?",group)
    }

    fun incoming(x: JSONObject,name: String) {
        val group=x.getString("group")
        val id=x.getString("id")
        val member=x.getString("member")
        val local=MessageDigest.getInstance("SHA-256").digest("$group:$member:$id".toByteArray()).take(16).joinToString("") { "%02x".format(it) }
        downloads.mkdirs()
        val path=File(downloads,"$local-$name").path
        val have=db.first("SELECT 1 FROM group_deleted WHERE grp=? AND id=? AND sender=?",group,local,member)!=null ||
            db.first("SELECT 1 FROM transfers WHERE id=? AND peer=? AND inbound=1 AND status='complete'",local,group)!=null
        val ready=x.getString("type")=="groupReady"
        val length=x.getLong("size")
        if (ready) {
            if (local!=x.getString("local")||path!=x.getString("path"))return
            receiving.remove(local)
            if (!have) db.transaction {
                val now=System.currentTimeMillis()
                db.run("INSERT INTO transfers(id,peer,number,name,size,done,inbound,status,path,ts) VALUES(?,?,0,?,?,?,1,'complete',?,?)",local,group,name,length,length,path,now)
                db.run("INSERT INTO group_messages VALUES(?,?,?,?,?,?)",group,local,member,x.getString("nick"),"[文件] $name",now)
            }
            log("群文件",group,"接收校验通过 · $length B")
        }
        call(JSONObject().put("op","groupReceiveV2").put("group",group).put("member",member)
            .put("id",id).put("local",local).put("name",name).put("path",path).put("size",length)
            .put("hash",x.optString("hash")).put("have",have||ready))
    }

    fun update(x: JSONObject): JSONObject? {
        val group=x.getString("group")
        val id=x.getString("id")
        if (x.getString("type")=="groupReceiving") {
            val local=x.getString("local")
            receiving[local]=x.put("id",local).put("inbound",true).put("time",SystemClock.elapsedRealtime())
            return null
        }
        val t=jobs[id]?:return null
        if (t.getString("grp")!=group)return null
        if (x.getString("type")=="groupLegacy") {
            stop(group,id)
            log("群文件",group,"兼容旧版成员，使用旧协议")
            return t
        }
        val confirmed=x.getJSONArray("confirmed")
        val count=confirmed.length()
        val v2=if(x.optBoolean("v2"))1 else 0
        if (v2!=t.getInt("v2")||count!=t.getInt("count"))
            db.run("UPDATE group_jobs SET confirmed=?,v2=? WHERE id=?",confirmed.toString(),v2,id)
        t.put("confirmed",confirmed).put("count",count).put("v2",v2)
            .put("members",x.getJSONArray("members")).put("done",x.getLong("done"))
        val status=x.getString("status")
        if (status!="transferring") {
            jobs.remove(id)
            db.transaction {
                db.run("UPDATE transfers SET status=?,done=? WHERE id=?",if(status=="interrupted")"group-unconfirmed" else status,x.getLong("done"),id)
                if(status=="complete")db.run("DELETE FROM group_jobs WHERE id=?",id)
            }
            log("群文件",group,"V2 · $count/"+t.getInt("total")+" 人确认 · "+t.getLong("size")+" B · 补片 "+x.optInt("retries")+" · 队列退让 "+x.optInt("pressure"))
        }
        return null
    }

    fun details(group: String): JSONArray {
        val result=JSONArray()
        for(t in jobs.values+receiving.values)if(t.optString("grp",t.optString("group"))==group){
            val row=JSONObject()
            for(k in listOf("id","name","done","size","members","total","count","inbound","connection"))if(t.has(k))row.put(k,t.get(k))
            result.put(row)
        }
        return result
    }
}
