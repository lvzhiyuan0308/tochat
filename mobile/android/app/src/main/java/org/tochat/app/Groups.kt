package org.tochat.app

import android.os.SystemClock
import android.util.Base64
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

class Groups(private val db: History, private val call: (JSONObject) -> JSONObject, private val downloads: File, log: (String,String,String) -> Unit) {
    private val files=GroupFiles(db,call,downloads,log)
    private companion object {
        const val FILE_LIMIT = 5 * 1024 * 1024
        const val CHUNK_SIZE = 600
        const val CHUNKS_PER_TICK = 64
        const val TRANSFER_IDLE_MS = 120000L
        const val RECEIPT_WAIT_MS = 15000L
        const val SEND_STALL_MS = 30000L
        val invalidFileChars = Regex("[<>:\"/\\\\|?*\\x00-\\x1f]")
        val transferId = Regex("[0-9a-fA-F-]{36}")
        val base64 = Regex("[A-Za-z0-9+/]+={0,2}")
    }
    private class Job(val group: String, val id: String, val name: String, val data: ByteArray, val recipients: Set<String>) {
        val n = (data.size + CHUNK_SIZE - 1) / CHUNK_SIZE
        var i = 0
        var batch = 16
        var deadline = Long.MAX_VALUE
        var retried = false
        val received = mutableSetOf<String>()
    }
    private class Incoming(val id: String, val group: String, val n: Int, val name: String) {
        var updated = SystemClock.elapsedRealtime()
        val parts = HashMap<Int, ByteArray>()
    }
    private val online = HashMap<String, LinkedHashMap<String, JSONObject>>()
    private val invites = LinkedHashMap<String, JSONObject>()
    private val incoming = HashMap<String, Incoming>()
    private val outgoing = ArrayDeque<Job>()
    private data class Receipt(val group: String, val id: String, val expires: Long)
    private val receipts = LinkedHashMap<String, Receipt>()
    private val reassembler = Reassembler()
    private fun safeName(name: String) = name.replace(invalidFileChars, "_").takeLast(55).dropWhile { it.isLowSurrogate() }.ifEmpty { "file" }

    private fun save(group: String, id: String, sender: String, nick: String, text: String) =
        db.run("INSERT OR IGNORE INTO group_messages VALUES(?,?,?,?,?,?)", group, id, sender, nick, text, System.currentTimeMillis())

    fun event(e: JSONObject) {
        val type = e.getString("type")
        if (type == "groupInvite") {
            if (db.first("SELECT peer FROM peers WHERE peer=?", e.getString("peer")) == null) return
            if (invites.size >= 100) invites.remove(invites.keys.first())
            invites[e.getString("invite")] = e
            return
        }
        val group = e.getString("group"); val member = e.optString("member")
        if(type=="groupOffer"||type=="groupReady"){
            files.incoming(e,safeName(e.getString("name")));return
        }
        if(type=="groupUpload"||type=="groupReceiving"||type=="groupLegacy"){
            val t=files.update(e)?:return
            try {
                val data=File(t.getString("path")).readBytes()
                check(data.size==t.getInt("size")){"群文件已变更"}
                val targets=t.getJSONArray("recipients")
                outgoing.addLast(Job(group,t.getString("id"),t.getString("name"),data,(0 until targets.length()).map {targets.getString(it)}.toSet()))
            } catch(err: Exception){
                db.run("UPDATE transfers SET status='interrupted' WHERE id=?",t.getString("id"));throw err
            }
            return
        }
        val members = online.getOrPut(group) { LinkedHashMap() }
        when (type) {
            "groupJoin" -> members[member] = JSONObject().put("member", member).put("nick", e.getString("nick")).put("pid", e.getInt("pid"))
            "groupExit" -> {
                val departing = members.entries.firstOrNull { it.value.getInt("pid") == e.getInt("pid") }?.key ?: return
                dropMember(group, departing)
            }
            "groupKicked" -> leave(group)
            "groupPacket" -> {
                val p = reassembler.read("$group:$member", e.getString("data")) ?: return
                val b = p.getJSONObject("body")
                if (p.getString("t") == "group.chat" && !deleted(group, p.getString("id"), member)) {
                    save(group, p.getString("id"), member, e.getString("nick"), b.getString("text"))
                }
                if (p.getString("t") == "group.chunk") chunk(group, member, e.getString("nick"), b)
                if (p.getString("t") == "group.fileAck") {
                    val job = outgoing.firstOrNull { it.group == group && it.id == b.optString("f") }
                    if (job != null && member in job.recipients) job.received.add(member)
                }
            }
        }
    }

    private fun dropMember(group: String, member: String) {
        online[group]?.remove(member)
    }

    private fun deleted(group: String, id: String, sender: String) =
        db.first("SELECT 1 FROM group_deleted WHERE grp=? AND id=? AND sender=?", group, id, sender) != null

    private fun chunk(group: String, member: String, nick: String, b: JSONObject) {
        val n = b.getInt("n"); val i = b.getInt("i"); val f = b.getString("f"); val d = b.getString("d")
        val filename = b.getString("name")
        if (n !in 1..((FILE_LIMIT + CHUNK_SIZE - 1) / CHUNK_SIZE) || i !in 0 until n ||
            !transferId.matches(f) || d.length !in 4..800 || d.length % 4 != 0 || !base64.matches(d)) return
        val part = Base64.decode(d, Base64.NO_WRAP)
        if (i < n - 1 && part.size != CHUNK_SIZE) return
        if (i == n - 1 && (part.isEmpty() || (n - 1) * CHUNK_SIZE + part.size > FILE_LIMIT)) return
        val key = "$group:$member:$f"
        val wantsReceipt = b.opt("receipt") == true
        val file = incoming[key] ?: run {
            val id = MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).take(16).joinToString("") { "%02x".format(it) }
            if (deleted(group, id, member) || db.first("SELECT id FROM transfers WHERE id=? AND peer=? AND inbound=1 AND status='complete'", id, group) != null) {
                if (wantsReceipt && i == n - 1) queueReceipt(group, f)
                return
            }
            if (incoming.size >= 4) return
            Incoming(id, group, n, filename).also { incoming[key] = it }
        }
        if (file.n != n || file.name != filename || i in file.parts) return
        file.updated = SystemClock.elapsedRealtime()
        file.parts[i] = part
        if (file.parts.size < n) return
        incoming.remove(key)
        val bytes = java.io.ByteArrayOutputStream()
        for (x in 0 until n) bytes.write(file.parts.getValue(x))
        // Save incoming group files automatically when all chunks are available.
        saveFile(group, file.id, member, nick, safeName(filename), bytes.toByteArray(), true)
        if (wantsReceipt) queueReceipt(group, f)
    }

    private fun saveFile(group: String, id: String, sender: String, nick: String, name: String, data: ByteArray, inbound: Boolean) {
        downloads.mkdirs()
        val target = File(downloads, "$id-$name")
        check(target.createNewFile()) { "群文件副本已存在" }
        try {
            target.writeBytes(data)
            db.transaction {
                db.run("INSERT INTO transfers(id,peer,number,name,size,done,inbound,status,path,ts) VALUES(?,?,0,?,?,?,?,?,?,?)",
                    id, group, name, data.size, if (inbound) data.size else 0, if (inbound) 1 else 0,
                    if (inbound) "complete" else "transferring", target.path, System.currentTimeMillis())
                save(group, id, sender, nick, "[文件] $name")
            }
        } catch (error: Exception) { target.delete(); throw error }
    }

    private fun queueReceipt(group: String, id: String) {
        if (receipts.size < 128) receipts["$group:$id"] = Receipt(group, id, SystemClock.elapsedRealtime() + SEND_STALL_MS)
    }

    private fun finish(job: Job, status: String) {
        db.run("UPDATE transfers SET status=?,done=? WHERE id=? AND peer=?", status, minOf(job.data.size, job.i * CHUNK_SIZE), job.id, job.group)
        outgoing.removeFirst()
    }

    fun pump() {
        files.pump(online,outgoing.size)
        val now = SystemClock.elapsedRealtime()
        incoming.values.removeAll { now - it.updated > TRANSFER_IDLE_MS }
        receipts.values.removeAll { now >= it.expires }
        receipts.entries.firstOrNull()?.let { (key,receipt) ->
            try {
                send(receipt.group, Protocol.envelope("group.fileAck",JSONObject().put("f",receipt.id)).toString())
                receipts.remove(key)
            } catch (_: Exception) { }
        }
        val job = outgoing.firstOrNull() ?: return
        if (job.deadline == Long.MAX_VALUE) job.deadline = now + SEND_STALL_MS
        if (job.received.size == job.recipients.size) { finish(job, "complete"); return }
        if (job.i == job.n) {
            if (now < job.deadline) return
            if (job.retried) { finish(job, if (job.received.isEmpty()) "group-unconfirmed" else "group-partial"); return }
            job.i = 0
            job.retried = true
            job.batch = 8
            job.deadline = now + SEND_STALL_MS
        }
        if (now >= job.deadline) { finish(job, if (job.received.isEmpty()) "interrupted" else "group-partial"); return }
        if (job.recipients.none { online[job.group]?.containsKey(it) == true && it !in job.received }) return
        try {
            var sent = 0
            while (sent++ < job.batch && job.i < job.n) {
                val part = job.data.copyOfRange(job.i * CHUNK_SIZE, minOf(job.data.size, (job.i + 1) * CHUNK_SIZE))
                val body = JSONObject().put("f", job.id).put("i", job.i).put("n", job.n).put("name", job.name)
                    .put("receipt", true).put("d", Base64.encodeToString(part, Base64.NO_WRAP))
                // JSONObject may escape slashes, so a 600 byte chunk can still need fragmentation.
                val packetId = "${job.id}-${job.i}"
                val envelope = Protocol.envelope("group.chunk", body, packetId).put("ts", 0)
                for (packet in Protocol.packets(envelope)) send(job.group, packet)
                job.i++
                job.deadline = now + if (job.i == job.n) RECEIPT_WAIT_MS else SEND_STALL_MS
            }
            job.batch = minOf(CHUNKS_PER_TICK, job.batch + 4)
        } catch (_: Exception) { job.batch = maxOf(1, job.batch / 2) }
    }

    private fun send(group: String, data: String) { call(JSONObject().put("op", "groupSend").put("group", group).put("data", data)) }

    private fun leave(group: String): JSONObject {
        val r = call(JSONObject().put("op", "groupLeave").put("group", group))
        online.remove(group); files.leave(group); outgoing.removeAll { it.group == group }
        incoming.values.removeAll { it.group == group }
        receipts.values.removeAll { it.group == group }
        db.run("DELETE FROM group_messages WHERE grp=?", group)
        return r
    }

    private fun list(): JSONArray {
        val groups = call(JSONObject().put("op", "groups")).getJSONArray("groups")
        for (i in 0 until groups.length()) {
            val group = groups.getJSONObject(i)
            val id = group.getString("group")
            group.put("members", JSONArray(online[id]?.values?.toList() ?: emptyList<JSONObject>()))
            val latest = db.first("SELECT substr(text,1,160) AS preview,ts,nick AS previewNick,sender AS previewSender FROM group_messages WHERE grp=? ORDER BY ts DESC,rowid DESC LIMIT 1",id)
            if (latest != null) for (key in listOf("preview","ts","previewNick","previewSender")) group.put(key,latest.get(key))
        }
        return groups
    }

    private fun progress(group: String) = JSONArray(outgoing.filter { it.group == group }.map {
        if (it.i == it.n) "${it.name} 等待接收确认" else "${it.name} ${it.i * 100 / it.n}%"
    })

    private fun deleteMessage(group: String, id: String, sender: String): JSONObject {
        if (db.first("SELECT 1 FROM group_messages WHERE grp=? AND id=? AND sender=?", group,id,sender) == null) return JSONObject().put("ok",true)
        val file = db.first("SELECT path FROM transfers WHERE peer=? AND id=? AND inbound=?", group,id,if (sender == "self") 0 else 1)
        db.transaction {
            db.run("INSERT OR IGNORE INTO group_deleted VALUES(?,?,?)",group,id,sender)
            db.run("DELETE FROM group_messages WHERE grp=? AND id=? AND sender=?",group,id,sender)
            if (file != null) db.run("DELETE FROM transfers WHERE peer=? AND id=?",group,id)
        }
        if (sender == "self") files.stop(group,id)
        if (sender == "self") outgoing.removeAll { it.group == group && it.id == id }
        var fileKept = false
        val localPath = file?.optString("path").orEmpty()
        if (localPath.isNotEmpty() && db.first("SELECT 1 FROM transfers WHERE path=?",localPath) == null) {
            fileKept = runCatching {
                val target = File(localPath)
                target.exists() && (target.canonicalFile.parentFile != downloads.canonicalFile || !target.delete())
            }.getOrDefault(true)
        }
        return JSONObject().put("ok",true).put("fileKept",fileKept)
    }

    fun addToSnapshot(snapshot: JSONObject, group: String): JSONObject {
        val groups = list()
        snapshot.put("groups", groups).put("groupInvites", JSONArray(invites.values.toList()))
        if (group.isEmpty() || (0 until groups.length()).none { groups.getJSONObject(it).getString("group") == group }) return snapshot
        val messages = db.rows("""SELECT m.*,t.name AS fileName,t.size AS fileSize,t.status AS fileStatus
            FROM (SELECT rowid AS n,* FROM group_messages WHERE grp=? ORDER BY ts DESC,rowid DESC LIMIT 200) m
            LEFT JOIN transfers t ON t.id=m.id AND t.peer=m.grp
            ORDER BY m.ts,m.n""",group)
        return snapshot.put("groupChat", JSONObject().put("group",group).put("messages",JSONArray(messages)).put("sending",progress(group)).put("progress",files.details(group)))
    }

    fun action(c: JSONObject): JSONObject {
        val op = c.getString("op"); val group = c.optString("group")
        fun hasPeers() = check(!online[group].isNullOrEmpty()) { "当前没有其他成员在线" }
        fun title() = c.getString("name").trim().also { check(it.isNotEmpty() && it.toByteArray().size <= 48) { "群名称需为 1–48 字节" } }
        return when (op) {
            "groupDeleteMessage" -> deleteMessage(group,c.getString("id"),c.getString("sender"))
            "groupState" -> {
                JSONObject().put("groups", list())
                    .put("invites", JSONArray(invites.values.toList()))
                    .put("friends", JSONArray(db.rows("SELECT peer,name FROM peers")))
                    .put("files", JSONArray(db.rows("SELECT id FROM transfers WHERE peer=? AND inbound=1", group).map { it.getString("id") }))
                    .put("sending", progress(group)).put("progress",files.details(group))
                    .put("messages", JSONArray(db.rows("SELECT * FROM (SELECT rowid AS n,* FROM group_messages WHERE grp=? ORDER BY rowid DESC LIMIT 200) ORDER BY n", group)))
            }
            "groupCreate" -> call(JSONObject().put("op", op).put("name", title()))
            "groupRename" -> call(JSONObject().put("op", op).put("group", group).put("name", title()))
            "groupInvite" -> call(c)
            "groupKick" -> call(c).also { dropMember(group, c.getString("member")) }
            "groupAccept", "groupReject" -> {
                val invite = invites[c.getString("invite")] ?: error("邀请已失效")
                val r = if (op == "groupAccept") call(JSONObject().put("op", op).put("peer", invite.getString("peer")).put("invite", invite.getString("invite"))) else JSONObject().put("ok", true)
                invites.remove(c.getString("invite")); r
            }
            "groupSend" -> {
                hasPeers()
                val p = Protocol.envelope("group.chat", JSONObject().put("text", c.getString("text")))
                for (data in Protocol.packets(p)) send(group, data)
                save(group, p.getString("id"), "self", "我", c.getString("text"))
                JSONObject().put("ok", true)
            }
            "groupFile", "groupRetryFile" -> {
                hasPeers()
                check(outgoing.size+files.size < 4) { "群文件发送队列已满" }
                val existing = if (op == "groupRetryFile") db.first("SELECT t.* FROM transfers t JOIN group_messages m ON m.grp=t.peer AND m.id=t.id AND m.sender='self' WHERE t.id=? AND t.peer=? AND t.inbound=0 AND t.status IN ('interrupted','group-unconfirmed','group-partial')", c.getString("id"),group)
                    ?: error("找不到可重试的群文件") else null
                val id = existing?.getString("id") ?: UUID.randomUUID().toString()
                val filename = existing?.getString("name") ?: safeName(c.getString("name"))
                val data = if (existing != null) File(existing.getString("path")).readBytes() else Base64.decode(c.getString("data"), Base64.DEFAULT)
                check(data.isNotEmpty() && data.size <= FILE_LIMIT) { "群文件需在 5 MB 以内" }
                if (existing == null) saveFile(group,id,"self","我",filename,data,false)
                else {
                    db.first("SELECT * FROM group_jobs WHERE id=?",id)?.let { job ->
                        val all=JSONArray(job.getString("recipients"))
                        val confirmed=JSONArray(job.getString("confirmed"))
                        val done=(0 until confirmed.length()).map { confirmed.getString(it) }.toSet()
                        check((0 until all.length()).any { all.getString(it) in online.getValue(group) && all.getString(it) !in done }){"等待未收齐的成员上线后重试"}
                    }
                    db.run("UPDATE transfers SET status='transferring',done=0 WHERE id=?",id)
                }
                files.enqueue(group,id,online.getValue(group).keys.toSet())
                JSONObject().put("ok", true)
            }
            "groupLeave" -> leave(group)
            else -> error("Unknown group action")
        }
    }
}
