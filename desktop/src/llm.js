import { Agent, fetch } from 'undici';

export const MODEL_REPLY_TIMEOUT_MS = 10 * 60 * 1000;
// Match the reply deadline so the HTTP client's shorter defaults cannot cut off a slow model.
const modelDispatcher = new Agent({
  headersTimeout: MODEL_REPLY_TIMEOUT_MS,
  bodyTimeout: MODEL_REPLY_TIMEOUT_MS,
});

export async function* completion({baseURL,key,model,text,messages,signal,maxTokens}) {
  const url=new URL(baseURL);if(!['http:','https:'].includes(url.protocol))throw new Error('Invalid LLM URL');
  const response=await fetch(url.href.replace(/\/$/,'')+'/chat/completions',{
    method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})},
    body:JSON.stringify({model,stream:true,...(maxTokens?{max_tokens:maxTokens}:{}),messages:messages||[{role:'system',content:'你是 ToChat 的个人 AI 助手，请用用户使用的语言回答。'},{role:'user',content:text}]}),signal,dispatcher:modelDispatcher
  });
  if(!response.ok){
    await response.body?.cancel();
    const hasImage=messages?.some(message=>Array.isArray(message.content)&&message.content.some(part=>part.type==='image_url'));
    const hint=hasImage&&[400,413,415,422].includes(response.status)?'，请检查模型是否支持图片输入及图片大小限制':'';
    throw new Error('模型服务返回 HTTP '+response.status+hint);
  }
  if(!response.body)throw new Error('模型没有返回流');
  const decoder=new TextDecoder();let pending='',done=false,surrogate='';
  for await(const chunk of response.body){
    pending+=decoder.decode(chunk,{stream:true});if(pending.length>1024*1024)throw new Error('模型 SSE 数据过大');
    const lines=pending.split('\n');pending=lines.pop();
    for(const line of lines){if(!line.startsWith('data:'))continue;const raw=line.slice(5).trim();if(raw==='[DONE]'){done=true;break;}if(!raw)continue;
      const event=JSON.parse(raw);if(event.error)throw new Error('模型服务返回错误');const delta=event.choices?.[0]?.delta?.content;
      if(typeof delta==='string'&&delta){let text=surrogate+delta;surrogate='';const last=text.charCodeAt(text.length-1);if(last>=0xd800&&last<=0xdbff){surrogate=text.slice(-1);text=text.slice(0,-1);}if(text)yield text;}
    }
    if(done)break;
  }
  if(!done)throw new Error('模型流中断，请重试');
  if(surrogate)throw new Error('模型返回了不完整的 Unicode 字符');
}
