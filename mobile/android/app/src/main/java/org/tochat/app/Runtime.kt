package org.tochat.app
import android.content.Context
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class Runtime(private val context: Context) {
    private val groups by lazy { Groups(db, ::call, java.io.File(context.filesDir,"downloads"),::recordNetwork) }
    private val executor=Executors.newSingleThreadScheduledExecutor()
    private var node=0L
    private lateinit var db: History
    private var name="我的 Android"
    private var info=JSONObject()
    private val connections=mutableMapOf<String,Int>()
    private val errors=mutableListOf<JSONObject>()
    private val fragments=Reassembler()
    private val bootstrapDelays=listOf(10000L,20000L,40000L,60000L)
    private val transport=listOf("离线","TCP 中继","UDP")
    private val publicNodes by lazy {
        JSONArray(context.assets.open("bootstrap.json").bufferedReader().use { it.readText() })
    }
    private var customNodes=JSONArray()
    private var bootstrapRound=0
    private var lastBootstrap=-5000L
    private var nextBootstrap=Long.MAX_VALUE
    private var nodeOfflineAt: Long?=null
    private val peerOfflineAt=mutableMapOf<String,Long>()
    private var pendingBootstrap: String?=null
    private val prefs=context.getSharedPreferences("tochat",Context.MODE_PRIVATE)
    init {
        executor.execute {
            try {
                name=prefs.getString("name",name)!!
                node=Native.create(JSONObject().put("name",name).put("profile",File(context.filesDir,"identity.tox").path).put("password",ProfileKey.get(context)).toString())
                check(node!=0L){Native.error()}
                db=History(context);db.run("UPDATE transfers SET status='interrupted' WHERE status IN ('offered','transferring')")
                try{
                    customNodes=parseNodes(prefs.getString("bootstrapExtra","[]")!!)
                }catch(e:Exception){error(Exception("无法加载自定义 Tox 节点："+e.message))}
                refresh()
                recordNetwork("启动",detail="本机 "+transport[info.optInt("connection")])
                bootstrap("启动")
            }catch(e: Exception){error(e)}
        }
        executor.scheduleWithFixedDelay({if(node!=0L && ::db.isInitialized)try{tick()}catch(e:Exception){error(e)}},100,100,TimeUnit.MILLISECONDS)
    }
    private fun error(e: Exception){errors.add(JSONObject().put("time",System.currentTimeMillis()).put("message",e.message?:"节点错误"));if(errors.size>10)errors.removeAt(0)}
    private fun call(c: JSONObject): JSONObject { check(node!=0L){errors.lastOrNull()?.optString("message")?:"节点尚未启动"};val r=JSONObject(Native.call(node,c.toString()));check(!r.has("error")){r.optString("error")};return r }
    private fun command(op: String, peer: String = "")=JSONObject().put("op",op).put("peer",peer)
    private fun refresh(){
        info=call(command("info"))
        val friends=info.getJSONArray("friends")
        for(i in 0 until friends.length()){
            val friend=friends.getJSONObject(i)
            val peer=friend.getString("peer")
            val status=friend.getInt("connection")
            if(!connections.containsKey(peer)&&status==0)peerOfflineAt[peer]=SystemClock.elapsedRealtime()
            connections[peer]=status
            db.peer(peer,friend.getString("name"))
        }
    }
    private fun parseNodes(text: String): JSONArray {
        val nodes=JSONArray(text)
        check(nodes.length()<=8){"最多 8 个自定义节点"}
        val host=Regex("[A-Za-z0-9.:-]{1,253}")
        val key=Regex("[0-9a-fA-F]{64}")
        fun validPort(value: Any?)=value is Int && value in 1..65535
        for(i in 0 until nodes.length()){
            val node=nodes.getJSONObject(i)
            val ports=node.getJSONArray("tcpPorts")
            check((node.opt("host") as? String)?.matches(host)==true&&(node.opt("key") as? String)?.matches(key)==true&&
                validPort(node.opt("port"))&&ports.length()<=4&&(0 until ports.length()).all { validPort(ports.opt(it)) }){
                "节点需包含有效的 host、key、port 和 tcpPorts"
            }
        }
        return nodes
    }
    private fun recordNetwork(event: String,peer: String="",detail: String="") {
        db.transaction {
            db.run("INSERT INTO network_events(time,event,peer,detail) VALUES(?,?,?,?)",System.currentTimeMillis(),event,peer,detail)
            db.run("DELETE FROM network_events WHERE id<=(SELECT MAX(id)-100 FROM network_events)")
        }
    }
    private fun bootstrap(reason: String,quiet: Boolean=false) {
        var submitted=0
        var failed=0
        val relayKeys=mutableSetOf<String>()
        for(nodes in listOf(customNodes,publicNodes))for(i in 0 until nodes.length()){
            val n=nodes.getJSONObject(i)
            val host=n.getString("host")
            val key=n.getString("key").uppercase()
            fun submit(port: Int,tcp: Boolean){
                try{
                    call(JSONObject().put("op","bootstrap").put("host",host).put("key",key).put("port",port).put("tcp",tcp))
                    submitted++
                }catch(_:Exception){failed++}
            }
            submit(n.getInt("port"),false)
            val ports=n.getJSONArray("tcpPorts")
            if(ports.length()>0&&relayKeys.add(key))submit(ports.getInt(bootstrapRound%ports.length()),true)
        }
        lastBootstrap=SystemClock.elapsedRealtime()
        nextBootstrap=lastBootstrap+bootstrapDelays[minOf(bootstrapRound,bootstrapDelays.lastIndex)]
        bootstrapRound++
        pendingBootstrap=null
        // 长时间离线的周期重试不写日志，避免挤掉最近 100 条诊断记录。
        if(!quiet||failed>0)recordNetwork("引导",detail="$reason · 已提交 $submitted 项 · 调用失败 $failed 项")
    }
    private fun recordConnection(peer: String,previous: Int,current: Int){
        if(previous==current)return
        val now=SystemClock.elapsedRealtime()
        val offlineAt=if(peer.isEmpty())nodeOfflineAt else peerOfflineAt[peer]
        val duration=if(current!=0&&offlineAt!=null)" · 离线 ${(now-offlineAt+500)/1000} 秒" else ""
        if(peer.isEmpty()){
            nodeOfflineAt=if(current==0)now else null
            if(current==0)nextBootstrap=minOf(nextBootstrap,maxOf(now+1000,lastBootstrap+5000))
            else bootstrapRound=0
        }else if(current==0){
            peerOfflineAt[peer]=now
        }else{
            peerOfflineAt.remove(peer)
            if(peerOfflineAt.isEmpty()&&info.optInt("connection")!=0)bootstrapRound=0
        }
        recordNetwork(if(peer.isEmpty())"本机" else "联系人",peer,transport[previous]+" → "+transport[current]+duration)
    }
    private fun send(peer: String,p: JSONObject){for(packet in Protocol.packets(p))call(command("send",peer).put("data",packet))}
    private fun flush(){val now=System.currentTimeMillis();for(row in db.rows("SELECT * FROM outbox WHERE last_attempt<? ORDER BY rowid LIMIT 128",now-5000)){
        val peer=row.getString("peer");if((connections[peer]?:0)==0)continue
        try{send(peer,JSONObject(row.getString("packet")));db.run("UPDATE outbox SET last_attempt=?,attempts=attempts+1 WHERE id=? AND peer=?",now,row.getString("id"),peer);db.run("UPDATE messages SET status='sending' WHERE id=? AND peer=? AND status='queued'",row.getString("id"),peer)}catch(_:Exception){break}
    }}
    private fun tick(){
        val events=JSONArray(Native.poll(node))
        for(i in 0 until events.length())try{event(events.getJSONObject(i))}catch(e:Exception){error(e)}
        val now=SystemClock.elapsedRealtime()
        val offline=info.optInt("connection")==0
        val waitingPeer=peerOfflineAt.values.any { now-it in 20000L until 120000L }
        // 超过 2 分钟后固定每 20 秒重试，不受退避间隔限制。
        val longOffline=peerOfflineAt.values.any { now-it>=120000L }
        val due=now>=nextBootstrap&&(pendingBootstrap!=null||offline||waitingPeer)
        val longDue=longOffline&&now-lastBootstrap>=20000L
        if(due||longDue){
            bootstrap(pendingBootstrap?:if(offline)"本机离线" else "联系人断线",
                longOffline&&!waitingPeer&&!offline&&pendingBootstrap==null)
        }
        flush();checkTransfers(now);groups.pump()
    }
    private fun event(e: JSONObject){val type=e.getString("type");val peer=e.optString("peer")
        if(type.startsWith("group")){groups.event(e);return}
        if(peer.isNotEmpty()&&type!="friendRequest"&&!connections.containsKey(peer))return
        if(type.startsWith("file")&&type!="fileOffer")fileEvent(e,peer,type)
        when(type){
            "selfConnection" -> {
                val status=e.getInt("connection")
                recordConnection("",info.optInt("connection"),status)
                info.put("connection",status)
            }
            "connection" -> {
                val status=e.getInt("connection")
                recordConnection(peer,connections[peer]?:0,status)
                connections[peer]=status
                if(status!=0){
                    db.run("UPDATE outbox SET last_attempt=0 WHERE peer=?",peer)
                    greet(peer)
                }else db.run("UPDATE transfers SET status='interrupted' WHERE peer=? AND status IN ('offered','transferring')",peer)
            }
            "friendRequest" -> db.run("INSERT OR REPLACE INTO requests(peer,message) VALUES(?,?)",peer,e.getString("message"))
            "name" -> db.peer(peer,e.getString("name"))
            "packet" -> fragments.read(peer,e.getString("data"))?.let { receive(peer,it) }
            "fileOffer" -> receiveFileOffer(peer,e)
            "fileResumed" -> db.run("UPDATE transfers SET resume_offset=? WHERE peer=? AND number=? AND inbound=0 AND status IN ('offered','transferring')",e.getLong("offset"),peer,e.getInt("number"))
            "fileFailed" -> {
                db.run("UPDATE transfers SET status='interrupted' WHERE peer=? AND number=? AND status IN ('offered','transferring')",peer,e.getInt("number"))
                error(Exception(e.optString("message")))
            }
            "fileProgress" -> db.run("UPDATE transfers SET done=?,status='transferring' WHERE peer=? AND number=? AND status IN ('offered','transferring')",e.getLong("done"),peer,e.getInt("number"))
            "fileDone" -> db.run("UPDATE transfers SET done=size,status='complete',path=? WHERE peer=? AND number=? AND status IN ('offered','transferring')",e.getString("path"),peer,e.getInt("number"))
            "fileCancelled" -> db.run("UPDATE transfers SET status='cancelled' WHERE peer=? AND number=? AND status IN ('offered','transferring')",peer,e.getInt("number"))
            "error" -> error(Exception(e.optString("message")))
        }
    }
    private fun hasResume(peer: String): Boolean {
        val caps=db.first("SELECT capabilities FROM peers WHERE peer=?",peer) ?: return false
        val list=JSONArray(caps.getString("capabilities"))
        return (0 until list.length()).any { list.optString(it)=="file-resume" }
    }

    private fun sendFile(c: JSONObject, previous: JSONObject? = null): JSONObject {
        if(previous!=null)c.put("fileId",previous.getString("file_id"))
            .put("size",previous.getLong("size")).put("sourceStamp",previous.getString("source_stamp"))
        val result=call(c)
        if(previous!=null){
            db.run("UPDATE transfers SET number=?,status='offered',resume_offset=0 WHERE id=?",result.getInt("number"),previous.getString("id"))
        }else{
            db.run("INSERT INTO transfers(id,peer,number,name,size,inbound,status,path,ts,file_id,source_stamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                UUID.randomUUID().toString(),c.getString("peer"),result.getInt("number"),result.getString("name"),result.getLong("size"),
                0,"offered",c.getString("path"),System.currentTimeMillis(),result.optString("fileId"),result.optString("sourceStamp"))
        }
        return result
    }

    private val retries=mutableMapOf<String,Pair<Int,Long>>()
    private val greetings=mutableMapOf<String,Long>()
    private var nextCheck=0L
    private fun greet(peer: String) {
        try {
            send(peer,Protocol.envelope("hello",JSONObject().put("name",name).put("capabilities",JSONArray(listOf("chat","file","file-resume")))))
            greetings.remove(peer)
        }catch(_:Exception){greetings[peer]=SystemClock.elapsedRealtime()+2000}
    }
    private fun checkTransfers(now: Long) {
        if(now<nextCheck)return
        nextCheck=now+1000
        for((peer,time) in greetings.toMap()) {
            if((connections[peer]?:0)==0)greetings.remove(peer) else if(now>=time)greet(peer)
        }
        for(row in db.rows("SELECT DISTINCT peer FROM transfers WHERE status='interrupted' AND inbound=0 AND file_id<>'' AND hidden=0")){
            val peer=row.getString("peer")
            if((connections[peer]?:0)!=0&&hasResume(peer))resumeOutgoing(peer)
        }
    }
    private fun defer(id: String,permanent: Boolean=false) {
        val n=(retries[id]?.first?:0)+1
        retries[id]=n to if(permanent)Long.MAX_VALUE else SystemClock.elapsedRealtime()+listOf(2000,5000,10000,20000,30000)[minOf(n-1,4)]
    }
    private fun fileEvent(e: JSONObject,peer: String,type: String) {
        val t=db.first("SELECT id,done,size,inbound FROM transfers WHERE peer=? AND number=? AND status IN ('offered','transferring')",peer,e.getInt("number"))?:return
        val id=t.getString("id")
        val label=when(type) {
            "fileProgress" -> {if(e.getLong("done")>t.getLong("done"))retries.remove(id);return}
            "fileInterrupted" -> {
                db.run("UPDATE transfers SET status='interrupted' WHERE id=?",id)
                if(t.getInt("inbound")==0)defer(id)
                "等待重试"
            }
            "fileStalled" -> "停滞探测"
            "fileResumed" -> "断点恢复"
            "fileDone" -> {retries.remove(id);"已完成"}
            "fileFailed" -> {defer(id,true);"失败 "+e.optString("message")}
            "fileCancelled" -> {retries.remove(id);"已取消"}
            else -> return
        }
        val bytes=if(type=="fileDone")t.getLong("size") else e.optLong("offset",t.getLong("done"))
        recordNetwork("文件",peer,"$label · $bytes / "+t.getLong("size")+" B · "+transport[connections[peer]?:0])
    }
    private fun resumeOutgoing(peer: String) {
        val now=SystemClock.elapsedRealtime()
        val rows=db.rows("SELECT * FROM transfers WHERE peer=? AND inbound=0 AND status='interrupted' AND file_id<>'' AND hidden=0 ORDER BY rowid",peer)
        for(row in rows.filter { (retries[it.getString("id")]?.second?:0L)<=now }.take(2))try {
            sendFile(command("sendFile",peer).put("path",row.getString("path")).put("name",row.getString("name")),row)
            recordNetwork("文件",peer,"重新发起续传 · "+row.getLong("done")+" / "+row.getLong("size")+" B")
        } catch(e: Exception){
            defer(row.getString("id"),Regex("Original file changed|does not exist|Cannot open").containsMatchIn(e.message.orEmpty()))
            recordNetwork("文件",peer,"续传失败 · "+e.message)
        }
    }

    private fun receiveFileOffer(peer: String, event: JSONObject) {
        val number=event.getInt("number")
        val fileId=event.optString("fileId")
        val name=event.getString("name")
        val size=event.getLong("size")
        val previous=if(fileId.isEmpty())null else db.first(
            "SELECT * FROM transfers WHERE peer=? AND inbound=1 AND file_id=? AND size=? AND name=? AND status IN ('interrupted','complete') AND path<>'' AND hidden=0 ORDER BY rowid DESC LIMIT 1",
            peer,fileId,size,name)
        if(previous==null){
            db.run("INSERT INTO transfers(id,peer,number,name,size,inbound,status,ts,file_id) VALUES(?,?,?,?,?,?,?,?,?)",
                UUID.randomUUID().toString(),peer,number,name,size,1,"offered",System.currentTimeMillis(),fileId)
            return
        }
        val id=previous.getString("id")
        db.run("UPDATE transfers SET number=?,status='offered' WHERE id=?",number,id)
        try { action(command("acceptFile",peer).put("id",id)) }
        catch(e: Exception){
            runCatching { call(command("cancelFile",peer).put("number",number)) }
            db.run("UPDATE transfers SET status='interrupted' WHERE id=?",id)
            error(Exception("续传失败："+e.message))
        }
    }

    // Only files inside the app's private folders, and only if no other record still uses them.
    private fun removeFile(path: String) {
        if(path.isEmpty()||db.first("SELECT id FROM transfers WHERE path=?",path)!=null)return
        val roots=listOf("downloads","uploads").map { File(context.filesDir,it).canonicalPath+File.separator }
        for(file in listOf(File(path),File("$path.part")))
            if(roots.any { file.canonicalPath.startsWith(it) } && file.exists() && !file.delete())error(Exception("无法删除文件："+file.name))
    }

    // Local deletion only. Contacts stay, and the "received" table stays so retries do not bring messages back.
    private fun deleteHistory(peer: String, messages: List<String>, transfers: List<String>) {
        val canCancel=db.first("SELECT capabilities FROM peers WHERE peer=?",peer)!!.getString("capabilities").contains("\"ai-cancel\"")
        val ids=messages.flatMap { val base=it.removeSuffix("-reply");listOf(base,"$base-reply") }.distinct()
        val paths=mutableListOf<String>()
        for(id in transfers){
            val t=db.first("SELECT * FROM transfers WHERE id=? AND peer=?",id,peer) ?: continue
            if(t.getString("status") in listOf("offered","transferring"))runCatching { call(command("cancelFile",peer).put("number",t.getInt("number"))) }
            paths.add(t.getString("path"))
        }
        db.transaction {
            for(id in ids){
                val m=db.first("SELECT kind,status FROM messages WHERE id=? AND peer=?",id,peer)
                val sent=(db.first("SELECT attempts FROM outbox WHERE id=? AND peer=?",id,peer)?.getInt("attempts") ?: 1)>0
                db.run("DELETE FROM outbox WHERE id=? AND peer=?",id,peer)
                if(canCancel && sent && m?.getString("kind")=="agent.request" && m.getString("status") !in listOf("answered","failed","cancelled"))
                    db.queue(peer,Protocol.envelope("agent.cancel",JSONObject().put("stream",id)),false)
                db.run("DELETE FROM chunks WHERE stream=? AND peer=?",id,peer)
                db.run("DELETE FROM messages WHERE id=? AND peer=?",id,peer)
            }
            for(id in transfers)db.run("DELETE FROM transfers WHERE id=? AND peer=?",id,peer)
        }
        paths.forEach { removeFile(it) }
    }

    private fun receive(peer: String,p: JSONObject){
        check(db.first("SELECT peer FROM peers WHERE peer=?",peer)!=null){"Unknown sender"};val b=p.getJSONObject("body");val t=p.getString("t");val id=p.getString("id")
        if(t.startsWith("group."))return
        if(t=="ack"){db.transaction{db.run("DELETE FROM outbox WHERE id=? AND peer=?",b.getString("id"),peer);db.run("UPDATE messages SET status='delivered' WHERE id=? AND peer=? AND direction='out' AND status IN ('queued','sending')",b.getString("id"),peer)};return}
        if(t=="hello"){db.peer(peer,b.optString("name").take(128));val caps=b.optJSONArray("capabilities")?:JSONArray();val allowed=JSONArray();for(i in 0 until caps.length())if(caps.optString(i) in listOf("chat","file","agent","llm","ai-session","ai-cancel","ai-modes","dsh-chat","model-chat","model-vision","file-resume"))allowed.put(caps.getString(i));db.run("UPDATE peers SET capabilities=? WHERE peer=?",allowed.toString(),peer);if((connections[peer]?:0)!=0&&hasResume(peer))resumeOutgoing(peer);return}
        val duplicate=db.first("SELECT id FROM received WHERE id=? AND peer=?",id,peer)!=null
        // A late AI reply to a deleted question is acknowledged and dropped.
        val orphan=t.startsWith("stream.") && db.first("SELECT id FROM messages WHERE id=? AND peer=?",b.getString("stream"),peer)==null
        if(!duplicate && !orphan)db.transaction {
            db.run("INSERT INTO received VALUES(?,?,?)",id,peer,System.currentTimeMillis())
            if(t=="chat"||t=="agent.request")db.run("INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts,session,ai_mode) VALUES(?,?,?,?,?,?,?,?,?)",id,peer,"in",t,b.getString("text"),"stored",p.getLong("ts"),b.optString("session","legacy"),b.optString("mode","legacy"))
            if(t.startsWith("stream.")){
                val stream=b.getString("stream");check(db.first("SELECT id FROM messages WHERE id=? AND peer=? AND direction='out' AND kind='agent.request'",stream,peer)!=null){"Unsolicited AI stream"}
                val reply="$stream-reply";db.run("INSERT OR IGNORE INTO messages(id,peer,direction,kind,text,status,ts) VALUES(?,?,?,?,?,?,?)",reply,peer,"in","stream","","streaming",p.getLong("ts"))
                val request=db.first("SELECT session,ai_mode FROM messages WHERE id=? AND peer=?",stream,peer)!!
                db.run("UPDATE messages SET session=?,ai_mode=? WHERE id=? AND peer=?",request.getString("session"),request.getString("ai_mode"),reply,peer)
                if(t=="stream.begin"||t=="stream.chunk")db.run("UPDATE messages SET status='processing' WHERE id=? AND peer=? AND status NOT IN ('cancelling','cancelled','answered')",stream,peer)
                if(t=="stream.chunk"){
                    val size=db.first("SELECT COALESCE(SUM(length(text)),0) AS n FROM chunks WHERE stream=? AND peer=?",stream,peer)!!.getInt("n");check(size+b.getString("text").length<=256000)
                    db.run("INSERT OR IGNORE INTO chunks VALUES(?,?,?,?)",stream,peer,b.getInt("seq"),b.getString("text"));val text=db.rows("SELECT text FROM chunks WHERE stream=? AND peer=? ORDER BY seq",stream,peer).joinToString(""){it.getString("text")};db.run("UPDATE messages SET text=? WHERE id=? AND peer=?",text,reply,peer)
                }
                if(t=="stream.end")db.run("UPDATE messages SET total=? WHERE id=? AND peer=?",b.getInt("total"),reply,peer)
                if(t=="stream.error"){val cancelled=b.optBoolean("cancelled");db.run("UPDATE messages SET status=?,text=text || ? WHERE id=? AND peer=?",if(cancelled)"cancelled" else "error","\n"+b.optString("text","AI 请求失败").take(1000),reply,peer);db.run("UPDATE messages SET status=? WHERE id=? AND peer=?",if(cancelled)"cancelled" else "failed",stream,peer)}
                val m=db.first("SELECT total,status FROM messages WHERE id=? AND peer=?",reply,peer)!!;val chunks=db.first("SELECT COUNT(*) AS n,MIN(seq) AS lo,MAX(seq) AS hi FROM chunks WHERE stream=? AND peer=?",stream,peer)!!
                if(m.getString("status") !in listOf("error","cancelled")&&!m.isNull("total")&&m.getInt("total")==chunks.getInt("n")&&(m.getInt("total")==0||(chunks.getInt("lo")==0&&chunks.getInt("hi")==m.getInt("total")-1))){db.run("UPDATE messages SET status='stored' WHERE id=? AND peer=?",reply,peer);db.run("UPDATE messages SET status='answered' WHERE id=? AND peer=?",stream,peer)}
            }
            if(t=="agent.request")db.queue(peer,Protocol.envelope("stream.error",JSONObject().put("stream",id).put("text","此 Android 节点未提供 AI 服务")),false)
        }
        try{send(peer,Protocol.envelope("ack",JSONObject().put("id",id)))}catch(e:Exception){error(e)}
    }
    fun request(c: JSONObject): JSONObject = executor.submit<JSONObject>{ action(c) }.get(15,TimeUnit.SECONDS)
    private fun action(c: JSONObject): JSONObject {
        val op=c.getString("op");val peer=c.optString("peer")
        if(op.startsWith("group")){check(::db.isInitialized&&node!=0L){"正在启动 Tox 节点"};return groups.action(c)}
        if(op in listOf("networkDiagnostics","retryNetwork","setBootstrap")){
            check(::db.isInitialized&&node!=0L){"正在启动 Tox 节点"}
            if(op=="networkDiagnostics")return JSONObject()
                .put("toxVersion",info.optString("toxVersion")).put("connection",info.optInt("connection"))
                .put("bootstrapExtra",customNodes.toString(2))
                .put("events",JSONArray(db.rows("SELECT time,event,substr(peer,-8) AS peer,detail FROM network_events ORDER BY id DESC LIMIT 100")))
            if(op=="setBootstrap"){
                val extra=parseNodes(c.getString("value"))
                check(prefs.edit().putString("bootstrapExtra",extra.toString()).commit()){"无法保存自定义节点"}
                customNodes=extra
                scheduleReconnect("自定义节点更新")
            }else{
                val skipped=SystemClock.elapsedRealtime()-lastBootstrap<5000
                if(!skipped)scheduleReconnect("手动刷新")
                return JSONObject().put("ok",true).put("skipped",skipped)
            }
            return JSONObject().put("ok",true)
        }
        if(op=="snapshot"){
            check(::db.isInitialized && node!=0L){errors.lastOrNull()?.optString("message")?:"正在启动 Tox 节点"}
            val peers=JSONArray();for(p in db.rows("SELECT * FROM peers ORDER BY name")){val key=p.getString("peer");p.put("connection",connections[key]?:0).put("capabilities",JSONArray(p.getString("capabilities")));db.peerPreview(key)?.let{p.put("preview",it.getString("preview")).put("ts",it.getLong("ts"))};peers.put(p)}
            val snapshot=JSONObject().put("platform","android").put("name",name).put("address",info.getString("address")).put("connection",info.optInt("connection")).put("aiConfigured",false).put("realtime",prefs.getBoolean("realtime",true)).put("peers",peers).put("requests",JSONArray(db.rows("SELECT * FROM requests"))).put("messages",if(peer.isEmpty())JSONArray() else JSONArray(db.rows("SELECT * FROM (SELECT rowid AS sort,* FROM messages WHERE peer=? ORDER BY ts DESC,rowid DESC LIMIT 300) ORDER BY ts,sort",peer))).put("transfers",if(peer.isEmpty())JSONArray() else JSONArray(db.rows("SELECT * FROM transfers WHERE peer=? AND hidden=0 ORDER BY ts DESC,rowid DESC LIMIT 100",peer))).put("outbox",db.first("SELECT COUNT(*) AS n FROM outbox")!!.getInt("n")).put("errors",JSONArray(errors))
            return groups.addToSnapshot(snapshot,c.optString("group"))
        }
        if(op=="add"){val r=call(command("add").put("address",Protocol.address(c.getString("address"))));db.peer(r.getString("peer"));val alias=c.optString("name").trim();if(alias.isNotEmpty())db.run("UPDATE peers SET alias=? WHERE peer=?",alias.take(60),r.getString("peer"));refresh();return r}
        if(op=="accept"){val r=call(command("accept",peer));db.peer(peer);db.run("DELETE FROM requests WHERE peer=?",peer);refresh();return r}
        if(op=="reject"){db.run("DELETE FROM requests WHERE peer=?",peer);return JSONObject().put("ok",true)}
        if(op=="name"){val n=c.getString("name").trim();check(n.isNotEmpty()&&n.toByteArray().size<=128){"名称需在 1–128 字节内"};call(command("name").put("name",n));name=n;prefs.edit().putString("name",name).commit();return JSONObject().put("ok",true)}
        check(op in listOf("filePath","filePreview")||db.first("SELECT peer FROM peers WHERE peer=?",peer)!=null){"未找到联系人"}
        if(op=="filePreview"){
            val t=db.first("SELECT t.* FROM transfers t WHERE t.id=? AND t.peer=? AND (t.status='complete' OR (t.inbound=0 AND EXISTS (SELECT 1 FROM group_messages m WHERE m.grp=t.peer AND m.id=t.id AND m.sender='self')))",c.getString("id"),peer)?:error("图片未接收完成")
            val f=File(t.getString("path"));check(f.isFile&&f.length()<=8*1024*1024){"图片过大或不存在"}
            val h=ByteArray(12);f.inputStream().use{it.read(h)}
            val mime=when {
                h.take(8).map{it.toInt() and 255}==listOf(137,80,78,71,13,10,26,10)->"image/png"
                h[0].toInt() and 255==255 && h[1].toInt() and 255==216 && h[2].toInt() and 255==255->"image/jpeg"
                String(h,0,6,Charsets.US_ASCII) in listOf("GIF87a","GIF89a")->"image/gif"
                String(h,0,4,Charsets.US_ASCII)=="RIFF" && String(h,8,4,Charsets.US_ASCII)=="WEBP"->"image/webp"
                else->error("不支持的图片")
            }
            return JSONObject().put("path",f.path).put("mime",mime)
        }
        if(op=="filePath"){val t=db.first("SELECT t.* FROM transfers t WHERE t.id=? AND t.peer=? AND ((t.inbound=1 AND t.status='complete') OR (t.inbound=0 AND EXISTS (SELECT 1 FROM group_messages m WHERE m.grp=t.peer AND m.id=t.id AND m.sender='self')))",c.getString("id"),peer)?:error("文件不存在");return JSONObject().put("path",t.getString("path")).put("name",t.getString("name"))}
        if(op=="chat"||op=="agent.request"){
            val body=JSONObject().put("text",c.getString("text"))
            if(op=="agent.request"){
                val mode=c.optString("mode")
                check(mode in setOf("agent","model")){"请选择 Agent 对话或模型对话"}
                val session=if(mode=="agent")db.first("SELECT ai_session FROM peers WHERE peer=?",peer)!!.getString("ai_session") else "model-default"
                body.put("mode",mode).put("session",session)
            }
            val p=Protocol.validate(Protocol.envelope(op,body))
            db.queue(peer,p);flush()
            return JSONObject().put("id",p.getString("id"))
        }
        if(op=="cancelAI"){
            val id=c.getString("id");val request=db.first("SELECT status FROM messages WHERE id=? AND peer=? AND direction='out' AND kind='agent.request'",id,peer)?:error("未找到问题")
            check(request.getString("status") !in listOf("answered","failed","cancelled")){"此问题已结束"}
            val out=db.first("SELECT attempts FROM outbox WHERE id=? AND peer=?",id,peer)
            if(out?.getInt("attempts")==0){db.run("DELETE FROM outbox WHERE id=? AND peer=?",id,peer);db.run("UPDATE messages SET status='cancelled' WHERE id=? AND peer=?",id,peer);return JSONObject().put("ok",true).put("local",true)}
            val caps=db.first("SELECT capabilities FROM peers WHERE peer=?",peer)!!.getString("capabilities");check(caps.contains("\"ai-cancel\"")){"请先升级对方的 ToChat 以支持停止生成"}
            db.queue(peer,Protocol.envelope("agent.cancel",JSONObject().put("stream",id)),false);db.run("UPDATE messages SET status='cancelling' WHERE id=? AND peer=?",id,peer);flush();return JSONObject().put("ok",true)
        }
        if(op=="setAlias"){db.run("UPDATE peers SET alias=? WHERE peer=?",c.getString("alias").trim().take(60),peer);return JSONObject().put("ok",true)}
        if(op=="removePeer"){
            val paths=db.rows("SELECT DISTINCT path FROM transfers WHERE peer=? AND path<>''",peer).map { it.getString("path") }
            // It may already be gone from Tox if an earlier attempt stopped halfway.
            refresh()
            val friends=info.getJSONArray("friends")
            if((0 until friends.length()).any { friends.getJSONObject(it).getString("peer")==peer })call(command("remove",peer))
            db.transaction { for(table in listOf("messages","transfers","outbox","received","chunks","requests","peers"))db.run("DELETE FROM $table WHERE peer=?",peer) }
            connections.remove(peer);peerOfflineAt.remove(peer);refresh()
            val failed=paths.count { runCatching { removeFile(it) }.isFailure }
            return JSONObject().put("ok",true).put("failed",failed)
        }
        if(op=="clearHistory"){
            val messages=db.rows("SELECT id FROM messages WHERE peer=?",peer).map { it.getString("id") }
            val transfers=if(c.optBoolean("files"))db.rows("SELECT id FROM transfers WHERE peer=?",peer).map { it.getString("id") } else emptyList()
            deleteHistory(peer,messages,transfers);return JSONObject().put("ok",true)
        }
        if(op=="deleteItems"){
            fun list(key: String): List<String> { val a=c.getJSONArray(key);return (0 until a.length()).map { a.getString(it) } }
            deleteHistory(peer,list("messages"),list("transfers"));return JSONObject().put("ok",true)
        }
        if(op=="sendFile")return sendFile(c)
        if(op in listOf("hideTransfer","restoreTransfer","retryFile")){
            val t=db.first("SELECT * FROM transfers WHERE id=? AND peer=? AND status IN ('cancelled','interrupted')",c.getString("id"),peer)?:error("只能处理已取消或中断的附件")
            if(op=="retryFile"){
                check(t.getInt("inbound")==0){"请让发送方重新发送"}
                check((connections[peer]?:0)!=0){"对方离线，请上线后重试"}
                val request=command("sendFile",peer).put("path",t.getString("path")).put("name",t.getString("name"))
                val previous=t.takeIf { it.getString("status")=="interrupted"&&it.getString("file_id").isNotEmpty()&&hasResume(peer) }
                retries.remove(t.getString("id"))
                return sendFile(request,previous)
            }
            db.run("UPDATE transfers SET hidden=? WHERE id=? AND peer=?",if(op=="hideTransfer")1 else 0,c.getString("id"),peer);return JSONObject().put("ok",true)
        }
        if(op=="acceptFile"||op=="cancelFile"){
            val t=db.first("SELECT * FROM transfers WHERE id=? AND peer=?",c.getString("id"),peer)?:error("传输不存在");check(t.getString("status") in listOf("offered","transferring")){"传输已结束"}
            val request=command(op,peer).put("number",t.getInt("number"))
            if(op=="cancelFile"){
                val result=call(request)
                db.run("UPDATE transfers SET status='cancelled' WHERE id=?",t.getString("id"))
                return result
            }
            check(t.getInt("inbound")==1&&t.getString("status")=="offered"){"附件已接收或正在传输"}
            val destination=File(File(context.filesDir,"downloads"),t.getString("id")+"-"+File(t.getString("name")).name.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1f]"),"_"))
            val previous=t.getString("path")
            val dest=previous.ifEmpty { destination.path }
            db.run("UPDATE transfers SET path=? WHERE id=?",dest,t.getString("id"))
            val result=call(request.put("path",dest).put("resume",previous.isNotEmpty()&&t.getString("file_id").isNotEmpty()))
            val offset=result.optLong("offset")
            db.run("UPDATE transfers SET status='transferring',done=?,resume_offset=? WHERE id=?",offset,offset,t.getString("id"))
            return result
        }
        error("未知操作")
    }
    private fun scheduleReconnect(reason: String){
        pendingBootstrap=reason
        bootstrapRound=0
        nextBootstrap=minOf(nextBootstrap,maxOf(SystemClock.elapsedRealtime()+1000,lastBootstrap+5000))
    }
    fun reconnect(event: String){
        executor.execute {
            if(node!=0L&&::db.isInitialized)try{
                recordNetwork("系统网络",detail=event)
                scheduleReconnect("系统网络变化")
            }catch(e:Exception){error(e)}
        }
    }
    fun close(){executor.submit {if(node!=0L){Native.destroy(node);node=0};if(::db.isInitialized)db.close()}.get(15,TimeUnit.SECONDS);executor.shutdownNow()}
}
