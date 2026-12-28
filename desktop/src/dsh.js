import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import path from 'node:path';
import { Agent, fetch } from 'undici';

const MAX_FILE = 8 * 1024 * 1024;
const PRESET = 'tochat';
export const AGENT_REPLY_TIMEOUT_MS = 30 * 60 * 1000;
const agentDispatcher = new Agent({
  headersTimeout: AGENT_REPLY_TIMEOUT_MS,
  bodyTimeout: AGENT_REPLY_TIMEOUT_MS,
});
const bytesPath = id => '/sessions/'+encodeURIComponent(id);
export const attachmentCode = id => 'A'+id.replaceAll('-', '').slice(0, 12).toUpperCase();

export function dshURL(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname.replace(/\/$/, '') !== '/api/v1') {
    throw new Error('DSH 地址须为本机 API，例如 http://127.0.0.1:31811/api/v1');
  }
  return url.href.replace(/\/$/, '');
}

async function call(config, route, { method = 'GET', json, file, signal, stream = false } = {}) {
  // The Agent job already covers the full stream, starting before session setup.
  let deadline = signal;
  if (!stream) {
    const requestDeadline = AbortSignal.timeout(20000);
    deadline = signal ? AbortSignal.any([signal, requestDeadline]) : requestDeadline;
  }
  let response;
  try {
    response = await fetch(config.baseURL+route, {
      method, redirect: 'error', signal: deadline,
      ...(stream ? { dispatcher:agentDispatcher } : {}),
      headers: { Authorization: 'Bearer '+config.key, ...(json ? {'Content-Type':'application/json'} : {}),
        ...(file ? {'Content-Type':'application/octet-stream'} : {}) },
      body: json ? JSON.stringify(json) : file,
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error('无法连接本机 DSH 或请求超时');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw new Error('DSH 鉴权失败，请检查 API 密钥');
    if (response.status === 404) throw new Error('DSH 接口或会话不存在，请检查版本或发送 /new');
    throw new Error('DSH 请求失败（HTTP '+response.status+'）');
  }
  if (stream) {
    if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw new Error('DSH 未返回事件流');
    }
    return response.body;
  }
  const result = await response.json();
  if (!result.ok) throw new Error('DSH 未完成请求');
  return result.data;
}

export async function dshModels(config) {
  const features = await call(config, '/tochat/capabilities');
  if (features?.originalAttachments !== 1) throw new Error('请使用 ToChat 专用 DSH 启动脚本加载附件适配器');
  const result = await call(config, '/models');
  return (result.models || []).filter(m => typeof m.id === 'string' && typeof m.provider === 'string')
    .map(m => ({ model:m.id, provider:m.provider, label:m.name || m.id }));
}

export function parseAttachmentRequest(text) {
  if (text.trim() === '/new') return { reset:true };
  if (!/^\/file(?:\s|$)/.test(text.trim())) return { prompt:text };
  const match = /^\/file\s+(\S+)\s+([\s\S]+)$/.exec(text.trim());
  if (!match) throw new Error('用法：/file 附件编号 问题');
  const codes = [...new Set(match[1].split(',').map(s=>s.toUpperCase()))];
  if (codes.length > 3 || codes.some(s=>s!=='最近' && !/^[AF][0-9A-F]{12}$/.test(s))) {
    throw new Error('请引用 1–3 个附件编号，或使用 /file 最近 问题');
  }
  return { prompt:match[2], codes };
}

export function lookupFiles(store, peer, codes, resetAt) {
  if (!codes) return [];
  if (codes.includes('最近')) {
    if (codes.length !== 1) throw new Error('“最近”请单独使用');
    const rows = store.all(`SELECT * FROM transfers WHERE peer=? AND inbound=1 AND status='complete'
      AND completed_at>=? ORDER BY completed_at DESC LIMIT 2`, peer, Math.max(resetAt, Date.now()-15*60000));
    if (rows.length !== 1) throw new Error('最近的附件为空或有多份，请等接收完成后用附件编号指定');
    return rows;
  }
  return codes.map(code=>{
    const rows = store.all(`SELECT * FROM transfers WHERE peer=? AND inbound=1 AND status='complete'
      AND upper(substr(${code[0]==='F'?'file_id':"replace(id,'-','')"},1,12))=? LIMIT 2`, peer, code.slice(1));
    if (rows.length !== 1) throw new Error('附件 '+code+' 不存在或尚未接收完成');
    return rows[0];
  });
}

async function upload(config, id, downloadDir, file, signal) {
  const root = await realpath(downloadDir);
  const original = await realpath(file.path);
  const rel = path.relative(root, original);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('附件不在下载目录');
  const info = await stat(original);
  if (!info.isFile() || info.size !== file.size) throw new Error('原文件不存在或已变化');
  const ext = path.extname(file.name).toLowerCase();
  if (!/^\.[a-z0-9]{1,8}$/.test(ext)) throw new Error('DSH 需要带文件扩展名的附件');
  const name = 'tochat-'+randomUUID()+ext;
  const result = await call(config, bytesPath(id)+'/files?filename='+name, {
    method:'POST', file:await openAsBlob(original), signal,
  });
  const uploaded = result?.files?.[0];
  if (uploaded?.name !== name || uploaded.size !== file.size) throw new Error('DSH 未确认原文件上传');
  return name;
}

async function createSession(config, cwd, id, signal) {
  await mkdir(cwd, { recursive:true });
  const result = await call(config, '/sessions', { method:'POST', signal, json:{
    sessionId:id, cwd, title:'ToChat '+id.slice(-8), agentPreset:PRESET,
    provider:config.provider, model:config.model, permission:'read-only', teamMode:false,
  } });
  if (result?.sessionId !== id) throw new Error('DSH 未确认新会话');
}

async function verifySession(config, id, cwd, signal) {
  const permission = await call(config, bytesPath(id)+'/permission', { signal });
  const session = await call(config, bytesPath(id), { signal });
  if (session.agentPreset !== PRESET || permission.sandbox !== 'read-only' || permission.approval !== 'ask' ||
      session.teamMode?.enabled || path.relative(cwd, session.cwd || '') !== '') {
    throw new Error('DSH 未启用 ToChat 受限会话，请检查专用配置');
  }
  if (session.status === 'running') throw new Error('该 DSH 会话仍在处理上一轮，请稍后重试');
  if (session.model?.provider !== config.provider || session.model?.model !== config.model) {
    throw new Error('DSH 未选中所配置的模型，请检查供应商和模型后发送 /new');
  }
}

async function* streamText(config, id, json, signal) {
  const chunks = await call(config, bytesPath(id)+'/prompt-stream', { method:'POST', json, stream:true, signal });
  const decoder = new TextDecoder('utf-8');
  let buffer = '', event = '', data = [], eventSize = 0;
  let completed = false;
  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream:true });
    if (buffer.length > 1024*1024) throw new Error('DSH 事件过大');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0,index).replace(/\r$/,'');
      buffer = buffer.slice(index+1);
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        eventSize += line.length;
        if (eventSize > 1024*1024) throw new Error('DSH 事件过大');
        data.push(line.slice(5).trimStart());
      }
      else if (!line) {
        if (event === 'done') {
          if (completed) return;
          throw new Error('DSH 未正常完成回答，请检查本机会话状态');
        }
        if (event === 'turn_end') completed = JSON.parse(data.join('\n')).reason?.kind === 'completed';
        if (event === 'error') {
          const details = JSON.parse(data.join('\n')).message || '';
          const known = /(?:当前 DSH 模型未声明|DSH 暂|DSH 文本|DSH 未启用)[^\r\n]{1,80}/.exec(details);
          throw new Error(known?.[0] || 'DSH 处理失败，请在本机检查会话及模型状态');
        }
        if (event === 'delta') {
          const delta = JSON.parse(data.join('\n')).delta;
          if (typeof delta === 'string' && delta) yield delta;
        }
        event = ''; data = []; eventSize = 0;
      }
    }
  }
  throw new Error('DSH 回答中断，请先检查本机会话状态再重试');
}

export async function* dshCompletion({ config, store, peer, request, downloads, job }) {
  const signal = job.controller.signal;
  const command = parseAttachmentRequest(request.body.text);
  const localSession = request.body.session || 'legacy';
  const profile = createHash('sha256').update(JSON.stringify([config.baseURL,config.workspace,config.provider,config.model])).digest('hex');
  const existing = store.get('SELECT * FROM dsh_sessions WHERE peer=? AND local_session=? AND profile=?',peer,localSession,profile);
  const id = !command.reset && existing ? existing.remote_session : 'tochat-'+randomUUID();
  const cwd = path.resolve(config.workspace,id);
  const files = lookupFiles(store,peer,command.codes,existing?.reset_at || 0);
  if (files.length && !store.get('SELECT allow_dsh_files FROM peers WHERE peer=?',peer)?.allow_dsh_files) {
    throw new Error('此联系人尚未获得 DSH 附件分析授权');
  }
  if (files.some(file=>file.size<1 || file.size>MAX_FILE)) throw new Error('DSH 单份附件须为非空且不超过 8 MiB');
  if (command.reset || !existing) await createSession(config,cwd,id,signal);
  await verifySession(config,id,cwd,signal);
  signal.throwIfAborted();
  if (command.reset || !existing) {
    store.run(`INSERT INTO dsh_sessions VALUES(?,?,?,?,?)
      ON CONFLICT(peer,local_session,profile) DO UPDATE SET remote_session=excluded.remote_session,reset_at=excluded.reset_at`,
      peer,localSession,profile,id,command.reset ? Date.now() : 0);
  }
  if (command.reset) { yield '已开始新的 DeepSeek Harness 对话。'; return; }
  const names = [];
  if (files.length) {
    const features = await call(config,'/tochat/capabilities',{signal});
    if (features?.originalAttachments !== 1) throw new Error('DSH 未加载 ToChat 附件适配器');
    for (const file of files) names.push(await upload(config,id,downloads,file,signal));
  }
  const json = { prompt:command.prompt, stallTimeoutMs:AGENT_REPLY_TIMEOUT_MS, ...(names.length ? { tochatFiles:names } : {}) };
  let hasText = false;
  let finished = false;
  try {
    for await (const delta of streamText(config,id,json,signal)) { hasText = true; yield delta; }
    finished = true;
    if (!hasText) throw new Error('DSH 没有返回可显示的回答');
  } finally {
    if (!finished) {
      await call(config,bytesPath(id)+'/cancel',{method:'POST',json:{},signal:AbortSignal.timeout(5000)}).catch(()=>{});
    }
  }
}
