import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { conversation } from './conversation.js';
import { lookupFiles, parseAttachmentRequest } from './dsh.js';
import { completion } from './llm.js';

const MAX_IMAGES_BYTES=8*1024*1024;

function imageType(data){
  if(data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(data[0]===255&&data[1]===216&&data[2]===255)return 'image/jpeg';
  if(data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP')return 'image/webp';
  throw new Error('模型对话支持 PNG、JPEG、WebP 图片；文档请用 Agent 对话');
}

async function imageParts(store,peer,downloads,ids,signal){
  const root=await realpath(downloads);
  const parts=[];
  let remaining=MAX_IMAGES_BYTES;
  for(const id of ids){
    signal.throwIfAborted();
    const file=store.get("SELECT path,size FROM transfers WHERE id=? AND peer=? AND inbound=1 AND status='complete'",id,peer);
    if(!file)throw new Error('图片不可用，请重新发送并引用附件');
    if(file.size<1||file.size>remaining)throw new Error('同一条提问最多发送 8 MiB 图片');
    const actual=await realpath(file.path);
    const relative=path.relative(root,actual);
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)){
      throw new Error('图片不在下载目录');
    }
    if(!(await lstat(file.path)).isFile())throw new Error('图片不是普通文件');
    const handle=await open(actual,'r');
    try{
      const info=await handle.stat();
      if(!info.isFile()||info.size!==file.size)throw new Error('图片已变化，请重新发送');
      const bytes=Buffer.alloc(file.size);
      let offset=0;
      while(offset<bytes.length){
        signal.throwIfAborted();
        const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)throw new Error('图片已变化，请重新发送');
        offset+=bytesRead;
      }
      parts.push({type:'image_url',image_url:{url:'data:'+imageType(bytes)+';base64,'+bytes.toString('base64')}});
      remaining-=bytes.length;
    }finally{await handle.close();}
  }
  return parts;
}

export async function* modelCompletion({config,store,peer,request,downloads,signal}){
  const command=parseAttachmentRequest(request.body.text);
  if(command.reset){
    store.run("UPDATE messages SET model_input=? WHERE peer=? AND id=?",'reset:'+Date.now(),peer,request.id);
    yield '已开始新的模型对话。';
    return;
  }
  const allowed=()=>{
    const permissions=store.get('SELECT allow_ai,allow_model_images FROM peers WHERE peer=?',peer);
    return permissions?.allow_ai&&permissions.allow_model_images;
  };
  if(command.codes&&!config.vision)throw new Error('请在 Windows 模型配置中启用图片输入，并选用支持视觉的模型');
  if(command.codes&&!allowed())throw new Error('此联系人尚未获得模型图片输入权限');
  const reset=store.get(`SELECT MAX(CAST(substr(model_input,7) AS INTEGER)) AS at FROM messages
    WHERE peer=? AND session=? AND direction='in' AND ai_mode='model' AND model_input LIKE 'reset:%'`,
    peer,request.body.session||'legacy').at||0;
  const files=lookupFiles(store,peer,command.codes,reset).map(file=>file.id);
  const input={...request,body:{...request.body,text:command.prompt}};
  const context=config.contextWindow||48000;
  const maxTokens=Math.min(16384,Math.floor(context/8));
  const imageReserve=config.vision?Math.min(16384,Math.floor(context/8)):0;
  const contextBytes=context-maxTokens-imageReserve;
  if(Buffer.byteLength(command.prompt)+2000>contextBytes)throw new Error('提问超过当前模型的上下文预算');
  const {messages,lastImages}=conversation(store,peer,input,{
    attachmentHistory:true,contextBytes,maxTurns:config.contextWindow?100:20,
  });
  if(files.length){
    const parts=await imageParts(store,peer,downloads,files,signal);
    if(!allowed())throw new Error('模型图片输入权限已撤销');
    messages.at(-1).content=[{type:'text',text:command.prompt},...parts];
    signal.throwIfAborted();
    store.run('UPDATE messages SET model_input=? WHERE peer=? AND id=?',JSON.stringify({prompt:command.prompt,files}),peer,request.id);
  }else if(config.vision&&lastImages&&allowed()){
    const message=messages[lastImages.index];
    const parts=await imageParts(store,peer,downloads,lastImages.files,signal);
    if(allowed())message.content=[{type:'text',text:message.content},...parts];
  }
  yield* completion({...config,messages,signal,maxTokens:config.contextWindow?maxTokens:undefined});
}
