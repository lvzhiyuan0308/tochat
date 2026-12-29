/* ToChat UI talks only to the local Windows API or Android's private asset bridge. */
const $=id=>document.getElementById(id);
const el=(tag,className,text)=>{const e=document.createElement(tag);if(className)e.className=className;if(text!==undefined)e.textContent=text;return e;};
let selected=null,selectedGroup=null,state=null,busy=false,polling=null,refreshAgain=false,lastRender='',lastContacts='',notice='',toastTimer;
const native=!!window.ToChat;
const workspace=document.querySelector('.workspace');
let desktopFilter='all',desktopPanelKey='',desktopTransfersTimer;
const modes=new Map(),openedTransfers=new Map(),savingTransfers=new Set();let activeAI=null;
const drafts=new Map();
const modeOptions=[['chat','chat-mode'],['agent','agent-mode'],['model','model-mode']];
const modeLabels={agent:'Agent',model:'模型'};
function canUseMode(peer,mode){
  if(mode==='chat')return true;
  return !!peer?.capabilities.includes(mode==='agent'?'dsh-chat':'model-chat');
}
const currentMode=()=>modes.get(selected)||'chat';
async function action(c){let r;if(native)r=JSON.parse(window.ToChat.request(JSON.stringify(c)));else{const response=await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(c)});if(response.status===401)throw new Error('请从启动脚本输出的地址重新打开界面');r=await response.json();}if(r.error)throw new Error(r.error);return r;}
function toast(text,undo){$('toast').replaceChildren(el('span','',text));if(undo){const b=el('button','secondary','撤销');b.onclick=undo;$('toast').append(b);}$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,undo?8000:5000);}
const status=c=>c===2?'UDP 连接':c===1?'TCP 中继':'离线';
const initials=p=>(p?.alias||p?.name||p?.peer||'T').slice(0,1).toUpperCase();
const name=p=>p.alias||p.name||p.peer.slice(0,8)+'…';
const time=ts=>new Date(ts).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
const sizes=n=>n<1024?n+' B':n<1024**2?(n/1024).toFixed(1)+' KB':(n/1024**2).toFixed(1)+' MB';
function open(id){$(id).showModal();}
const conversationKey=()=>selectedGroup?'group:'+selectedGroup:selected?'peer:'+selected:'';
const welcome=$('messages').firstElementChild;
function setConversation(peer,group){
  if(peer===selected&&group===selectedGroup){
    document.querySelector('.workspace').classList.toggle('selected',!!conversationKey());
    return refresh(true);
  }
  const oldKey=conversationKey();
  if(oldKey)drafts.set(oldKey,$('message').value);
  leaveModes();if(!native)setDesktopDetails(false);selected=peer;selectedGroup=group;lastRender='';activeAI=null;
  $('message').value=drafts.get(conversationKey())||'';
  $('composer').hidden=$('peer-details').hidden=$('group-details').hidden=$('more').hidden=true;
  $('notice').hidden=true;notice='';

  workspace.classList.toggle('selected',!!conversationKey());
  workspace.classList.toggle('group-chat',!!group);
  $('peer-avatar').classList.toggle('group-avatar',!!group);
  const info=group?state?.groups?.find(g=>g.group===group):state?.peers.find(p=>p.peer===peer);
  $('peer-name').textContent=info?(group?info.name:name(info)):'连接你的人与设备';
  $('peer-avatar').textContent=group?'群':initials(info);
  $('peer-status').textContent=conversationKey()?'正在读取聊天记录…':'每台设备，一个独立身份';
  $('messages').replaceChildren(conversationKey()?el('div','empty-chat','正在读取聊天记录…'):welcome);
  updateLatest();
  return refresh(true);
}
function select(peer){return setConversation(peer,null);}
function selectGroup(group){return setConversation(null,group);}
function clearConversation(){return setConversation(null,null);}
function refresh(force=false){
  if(polling){refreshAgain||=force;return polling;}
  polling=(async()=>{
    do{
      refreshAgain=false;
      const peer=selected,group=selectedGroup;
      try{
        const latest=await action({op:'snapshot',peer:peer||'',group:group||''});
        if(peer===selected&&group===selectedGroup){state=latest;render();}
      }catch(e){$('self-status').textContent='本地节点未响应';$('self-dot').className='dot';$('notice').textContent='无法读取此设备的节点状态：'+e.message;$('notice').hidden=false;}
    }while(refreshAgain);
  })().finally(()=>{polling=null;});
  return polling;
}
function render(){
  $('self-name').textContent=state.name;$('self-status').textContent=status(state.connection);$('self-dot').className='dot'+(state.connection?' online':'');
  $('outbox-count').textContent=state.outbox?state.outbox+' 个数据包等待送达':'历史保存在此设备';
  if(!native){
    $('desktop-node-label').textContent='本机 · '+(state.connection===2?'UDP 在线':status(state.connection));
    $('desktop-network').querySelector('.dot').classList.toggle('online',!!state.connection);
    $('desktop-select').hidden=$('desktop-details').hidden=!conversationKey();
  }
  const query=$('search').value.trim().toLowerCase();
  const conversations=[...state.peers.map(p=>({id:p.peer,title:name(p),search:[p.name,p.peer],avatar:initials(p),preview:p.preview||status(p.connection),ts:p.ts,online:p.connection})),
    ...(state.groups||[]).map(g=>({id:g.group,group:true,title:g.name,search:[g.group],avatar:'群',preview:g.preview?(g.previewSender==='self'?'我：':g.previewNick?g.previewNick+'：':'')+g.preview:'还没有群消息',ts:g.ts,online:!!g.members.length}))];
  const list=conversations.filter(c=>(native||desktopFilter==='all'||!!c.group===(desktopFilter==='group'))&&[c.title,...c.search].join(' ').toLowerCase().includes(query))
    .sort((a,b)=>(b.ts||0)-(a.ts||0)||a.title.localeCompare(b.title,'zh-CN')||a.id.localeCompare(b.id));
  const contactKey=JSON.stringify([list,state.requests,selected,selectedGroup]);
  if(contactKey!==lastContacts){lastContacts=contactKey;$('contacts').replaceChildren();
    for(const c of list){
      const active=c.id===(c.group?selectedGroup:selected),button=el('button','contact'+(active?' active':''));
      button.type='button';if(active)button.setAttribute('aria-current','true');
      const avatar=el('span','avatar'+(c.group?' group-avatar':''),c.avatar);
      const copy=el('span','contact-copy');copy.append(el('strong','',c.title),el('p','',c.preview));
      button.append(avatar,copy,el('span','contact-meta',c.ts?shortDate(c.ts):c.online?'在线':''));
      if(c.group){button.dataset.group=c.id;button.onclick=()=>selectGroup(c.id);}
      else{button.dataset.peer=c.id;button.onclick=()=>select(c.id);}
      $('contacts').append(button);
    }
    if(!list.length)$('contacts').append(el('p','empty-chat',conversations.length?'没有匹配的会话':'还没有会话。添加好友或新建群。'));
    $('requests').replaceChildren();for(const r of state.requests){const card=el('div','request');card.append(el('strong','',r.peer.slice(0,12)+'…'),el('p','',r.message));const buttons=el('div','buttons');for(const [op,label] of [['accept','接受'],['reject','忽略']]){const button=el('button','secondary',label);button.onclick=async()=>{try{await action({op,peer:r.peer});if(op==='accept')select(r.peer);await refresh();}catch(e){toast(e.message);}};buttons.append(button);}card.append(buttons);$('requests').append(card);}
  }
  groupUI.render(state);
  if(selectedGroup){
    const group=state.groups?.find(g=>g.group===selectedGroup);
    if(!group){clearConversation();return;}
    if(state.groupChat?.group===selectedGroup)renderGroup(group,state.groupChat);
    if(!native)renderDesktopDetails(group,state.groupChat);
    return;
  }
  const p=state.peers.find(p=>p.peer===selected);if(!p){if(selected)clearConversation();return;}
  $('composer').hidden=false;$('peer-details').hidden=false;$('group-details').hidden=true;$('peer-name').textContent=name(p);$('peer-avatar').textContent=initials(p);
  $('peer-status').textContent=(!native&&p.connection===2?'UDP 直连':status(p.connection))+(canUseMode(p,'agent')||canUseMode(p,'model')?' · 个人 AI 节点':' · Tox 联系人');
  if(!canUseMode(p,currentMode()))modes.set(selected,'chat');
  syncMode(p);
  const ai=currentMode()!=='chat';
  $('queue-hint').textContent=p.connection?(ai?'发送 /new 重置会话 · /file 引用附件':'消息直接发给对方'):(ai?'对方离线 · 上线后处理':'对方离线 · 消息已保留，等待重连');
  $('send').textContent=p.connection?'发送':'排队';
  activeAI=[...state.messages].reverse().find(m=>m.direction==='out'&&m.kind==='agent.request'&&!['answered','failed','cancelled'].includes(m.status)&&!state.messages.some(r=>r.id===m.id+'-reply'&&['stored','error','cancelled'].includes(r.status)));
  $('stop-ai').hidden=!activeAI;$('stop-ai').disabled=!!activeAI&&(activeAI.status==='cancelling'||(!p.capabilities.includes('ai-cancel')&&activeAI.status!=='queued'));
  $('stop-ai').textContent=activeAI?.status==='cancelling'?'等待停止…':activeAI?.status==='queued'?'取消排队':'停止生成';
  for(const t of state.transfers)measureTransfer(t);
  const messageKey=JSON.stringify([state.messages,state.transfers,p.connection]);renderHistory(messageKey,area=>{
    let previous='';
    const entries=[...state.messages.map(m=>({...m,entry:'message'})),...state.transfers.map(t=>({...t,entry:'file'}))].sort((a,b)=>a.ts-b.ts||(a.sort||0)-(b.sort||0));
    for(const m of entries){
      const day=m.ts?new Date(m.ts).toLocaleDateString('zh-CN'):'较早附件（升级前）';if(day!==previous){area.append(el('div','day-label',day));previous=day;}
      if(m.entry==='file'){area.append(fileCard(m,p.peer));continue;}
      const row=el('div','message-row '+m.direction);row.dataset.key='message-'+m.id;const bubble=el('div','bubble'+(m.kind==='stream'?' ai':''));
      if(m.kind==='stream'||m.kind==='agent.request'){
        const label=modeLabels[m.ai_mode]||'AI';
        bubble.append(el('span','message-label',label+(m.kind==='stream'?' 回答':' 提问')));
      }
      const text=el('div','message-text'+(m.kind==='stream'?' markdown':''));if(m.kind==='stream'&&m.text)text.append(tochatMarkdown.render(m.text));else text.textContent=m.text||'正在生成…';bubble.append(text);
      const labels={queued:m.kind==='agent.request'?'已排队 · 上线后处理':'已排队',sending:'等待对方接收',delivered:m.kind==='agent.request'?'对方已收到 · 等待处理':'对方已收到',stored:'',streaming:'回答中…',processing:'AI 已开始回答',answered:'已回答',failed:'处理失败',cancelling:'等待停止…',cancelled:'已停止',error:'回答中断'};
      const meta=el('div','message-meta'+(m.status==='error'?' error':''));meta.append(el('span','',time(m.ts)),el('span','',labels[m.status]||''));bubble.append(meta);
      if(m.kind==='stream'&&m.text){const tools=el('div','message-tools');const copy=el('button','quiet','复制回答');copy.type='button';copy.onclick=()=>copyText(m.text);tools.append(copy);bubble.append(tools);}
      row.append(bubble);area.append(row);
    }
    if(!entries.length)area.append(el('div','empty-chat','发送第一条消息，开始你们的连接。'));
  });
  updateLatest();
  if(native){$('more').hidden=false;workspace.classList.toggle('plain-chat',!canUseMode(p,'agent')&&!canUseMode(p,'model'));}
  else renderDesktopDetails(p);
  decorate();
  const lastError=state.errors?.at(-1);showNotice(lastError&&Date.now()-lastError.time<30000?lastError.message:'');
}
function showNotice(text){notice=text;$('notice').textContent=notice;$('notice').hidden=!notice;}
function renderHistory(key,fill){
  if(key===lastRender)return;
  const area=$('messages'),atEnd=area.scrollHeight-area.scrollTop-area.clientHeight<70||!lastRender,oldTop=area.scrollTop;
  const top=area.getBoundingClientRect().top;
  const anchor=atEnd?null:[...area.querySelectorAll('[data-key]')].find(row=>row.getBoundingClientRect().bottom>top);
  const anchorKey=anchor?.dataset.key,offset=anchor?anchor.getBoundingClientRect().top-top:0;
  lastRender=key;area.replaceChildren();fill(area);
  if(atEnd)area.scrollTop=area.scrollHeight;
  else{
    const restored=[...area.querySelectorAll('[data-key]')].find(row=>row.dataset.key===anchorKey);
    area.scrollTop=oldTop;
    if(restored)area.scrollTop+=restored.getBoundingClientRect().top-top-offset;
  }
  updateLatest();
}
function renderGroup(group,chat){
  $('composer').hidden=$('group-details').hidden=false;
  $('peer-details').hidden=$('more').hidden=$('stop-ai').hidden=true;
  $('peer-name').textContent=group.name;
  const others=group.members.length;
  $('peer-status').textContent=others?'群聊 · '+(others+1)+' 人在线':'群聊 · 暂无其他成员在线';
  $('message').placeholder='写下群消息…';
  $('queue-hint').textContent=others?'':'等待其他群成员上线';
  $('send').textContent='发送';
  const progress=chat.progress||[],notices=chat.sending.map(item=>'兼容模式 · '+item);
  for(const t of progress){
    measureTransfer(t);
    if(t.inbound)notices.push('正在接收 '+t.name+' · '+progressText(t)+' · '+status(t.connection));
  }
  showNotice(notices.join('，'));
  renderHistory(JSON.stringify([chat.messages,progress,group.members]),area=>{
    let previous='';
    for(const m of chat.messages){
      const day=new Date(m.ts).toLocaleDateString('zh-CN');
      if(day!==previous){area.append(el('div','day-label',day));previous=day;}
      if(m.fileName){
        const inbound=m.sender!=='self';
        const row=fileCard({id:m.id,name:m.fileName,size:m.fileSize,ts:m.ts,inbound,status:m.fileStatus||'complete',...progress.find(t=>t.id===m.id)},group.group,true);
        row.dataset.key='group:'+m.sender+':'+m.id;
        if(inbound)row.querySelector('.file-card').prepend(el('div','group-file-sender',m.nick||'成员'));
        area.append(row);continue;
      }
      const outgoing=m.sender==='self',row=el('div','message-row '+(outgoing?'out':'in'));
      row.dataset.key='group:'+m.sender+':'+m.id;
      const bubble=el('div','bubble');
      if(!outgoing)bubble.append(el('span','message-label',m.nick||'成员'));
      bubble.append(el('div','message-text',m.text),el('div','message-meta',time(m.ts)));
      row.append(bubble);area.append(row);
    }
    if(!chat.messages.length)area.append(el('div','empty-chat','还没有群消息。'));
  });
  if(!native)decorate();
  updateLatest();
}
function syncMode(p){
  const mode=currentMode();
  for(const [value,id] of modeOptions){
    const button=$(id);
    button.setAttribute('aria-pressed',String(mode===value));
    button.disabled=!canUseMode(p,value);
    button.title=button.disabled?'对方未启用此模式，或需要更新 ToChat':'';
  }
  $('message').placeholder=mode==='chat'?'写下消息…':'向'+modeLabels[mode]+'提问…';
}
function updateLatest(){const a=$('messages');$('latest').hidden=a.scrollHeight-a.scrollTop-a.clientHeight<80;}
async function copyText(text){try{if(native)await action({op:'copy',text});else await navigator.clipboard.writeText(text);toast('已复制');}catch{toast('复制失败，请长按文字复制');}}
const samples=new Map();
function measureTransfer(t){
  if(t.status&&t.status!=='transferring'){samples.delete(t.id);return;}
  const now=performance.now(),prev=samples.get(t.id);
  if(!prev||t.done<prev.done||now-prev.seen>8000){
    samples.set(t.id,{done:t.done,time:now,moved:now,seen:now,rate:0});
    if(samples.size>128)samples.delete(samples.keys().next().value);
    return;
  }
  prev.seen=now;
  if(t.done>prev.done&&now-prev.time>=300){
    const current=(t.done-prev.done)*1000/(now-prev.time);
    prev.rate=prev.rate?prev.rate*0.4+current*0.6:current;
    prev.done=t.done;prev.time=prev.moved=now;
  }
  if(now-prev.moved>4000)prev.rate=0;
  if(prev.rate)t.rate=Math.round(prev.rate);
  if(now-prev.moved>=15000)t.stalled=true;
}
function progressText(t){
  const percent=Math.floor(100*t.done/(t.size||1))+'%';
  if(t.stalled)return percent+' · 等待连接恢复';
  if(!t.rate)return percent;
  const seconds=Math.ceil((t.size-t.done)/t.rate);
  const eta=seconds>60?Math.ceil(seconds/60)+' 分钟':Math.max(1,seconds)+' 秒';
  return percent+' · '+sizes(t.rate)+'/s'+(t.done<t.size?' · 约剩 '+eta:'');
}
function fileCard(t,peer,group=false){
  const row=el('div','message-row '+(t.inbound?'in':'out'));row.dataset.key='file-'+t.id;const card=el('details','file-card');card.open=openedTransfers.get(t.id)??['offered','transferring'].includes(t.status);card.ontoggle=()=>openedTransfers.set(t.id,card.open);
  const resumable=!!t.file_id&&!!state?.peers.find(p=>p.peer===peer)?.capabilities.includes('file-resume');
  const summary=el('summary'),copy=el('div','transfer-copy'),labels={offered:t.inbound?'等待接收':'等待对方接收',transferring:t.resume_offset?'正在续传':'正在传输',complete:'已完成',cancelled:'已取消',interrupted:resumable?'连接中断 · 等待续传':'连接中断 · 请重发'};
  const groupLabels={complete:t.inbound?'已接收':'在线成员已确认接收',transferring:'发送中 / 等待确认',interrupted:'发送中断','group-unconfirmed':'未收到接收确认','group-partial':'部分成员已确认接收'};
  if((t.status==='complete'||group&&!t.inbound)&&t.size<=8*1024*1024&&/\.(png|jpe?g|gif|webp)$/i.test(t.name)){
    const img=el('img','file-thumb');img.loading='lazy';img.draggable=false;img.alt='图片附件';img.src=(native?'/preview':'/api/preview')+'?peer='+encodeURIComponent(peer)+'&id='+encodeURIComponent(t.id);img.onerror=()=>img.remove();
    const showPreview=e=>{e.preventDefault();e.stopPropagation();$('preview-name').textContent=t.name;$('preview-image').src=img.src;open('preview-dialog');};
    if(native){img.onclick=showPreview;summary.append(img);}
    else{
      const preview=el('button','desktop-preview');
      preview.type='button';preview.setAttribute('aria-label','预览 '+t.name);preview.append(img);
      preview.onclick=showPreview;img.onerror=()=>preview.replaceWith(el('span','file-badge','文件'));
      summary.append(preview);
    }
  }else summary.append(el('span','file-badge','文件'));
  copy.append(el('strong','',t.name),el('span','',sizes(t.size)+' · '+(group?groupLabels:labels)[t.status]+(t.ts?' · '+time(t.ts):'')));summary.append(copy,el('span','file-expand','⌄'));card.append(summary);
  const body=el('div','file-actions');
  if(t.status==='transferring'&&t.done!=null){
    const bar=el('progress');bar.max=t.size||1;bar.value=t.done;
    const link=group?t.count+'/'+t.total+' 人已收齐':status(state.peers.find(p=>p.peer===peer)?.connection);
    body.append(bar,el('span','muted transfer-info',progressText(t)+' · '+link));
    if(group&&t.members?.length){
      const list=el('div','transfer-members');
      const members=state.groups.find(g=>g.group===peer)?.members||[];
      for(const m of t.members){
        const who=members.find(a=>a.member===m.member)?.nick||'成员 '+m.member.slice(-5);
        const detail=m.received?'已接收':Math.floor(m.done*100/t.size)+'% · '+status(m.connection);
        list.append(el('span','muted',who+' · '+detail));
      }
      body.append(list);
    }
  }
  function button(label,callback){const b=el('button','secondary',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{await callback();}catch(e){toast(e.message);}finally{b.disabled=false;}};body.append(b);return b;}
  if(!group)for(const [op,label] of t.status==='offered'&&t.inbound?[['acceptFile','接收'],['cancelFile','拒绝']]:['offered','transferring'].includes(t.status)?[['cancelFile','取消']]:[])button(label,async()=>{await action({op,peer,id:t.id});await refresh();});
  if((t.status==='complete'&&t.inbound)||(group&&!t.inbound)){const b=button(savingTransfers.has(t.id)?'选择保存位置…':'保存副本',async()=>{savingTransfers.add(t.id);b.textContent='选择保存位置…';try{if(!native)toast('已打开 Windows 保存窗口');const r=await action({op:'saveFile',peer,id:t.id});if(!native)toast(r.cancelled?'已取消保存':'副本已保存至：'+r.path);}finally{savingTransfers.delete(t.id);b.textContent='保存副本';}});b.disabled=savingTransfers.has(t.id);}
  if(group){
    if(!t.inbound&&['interrupted','group-unconfirmed','group-partial'].includes(t.status))button('重试发送',async()=>{await action({op:'groupRetryFile',group:peer,id:t.id});await refresh(true);});
    card.append(body);row.append(card);return row;
  }
  if(['cancelled','interrupted'].includes(t.status)){
    if(!t.inbound)button(resumable&&t.status==='interrupted'?'继续传输':'重新发送',async()=>{await action({op:'retryFile',peer,id:t.id});await refresh();toast('传输已提交');});
    else body.append(el('span','muted',resumable&&t.status==='interrupted'?'对方重新上线后会尝试续传':'请让对方重新发送此附件'));
    button('移除记录',async()=>{await action({op:'hideTransfer',peer,id:t.id});await refresh();toast('已移除附件记录，原文件仍保留',async()=>{try{await action({op:'restoreTransfer',peer,id:t.id});await refresh();toast('已恢复记录');}catch(e){toast(e.message);}});});
  }
  if(!body.childNodes.length)body.append(el('span','muted','附件已发送完成'));card.append(body);row.append(card);return row;
}
$('messages').onscroll=updateLatest;$('latest').onclick=()=>{$('messages').scrollTop=$('messages').scrollHeight;updateLatest();};
window.addEventListener('resize',updateLatest);
for(const [mode,id] of modeOptions)$(id).onclick=()=>{modes.set(selected,mode);state&&render();};
$('stop-ai').onclick=async()=>{if(!activeAI)return;$('stop-ai').disabled=true;try{const r=await action({op:'cancelAI',peer:selected,id:activeAI.id});await refresh();toast(r.local?'已取消排队，此问题不会发送':state.peers.find(p=>p.peer===selected)?.connection?'已请求停止':'停止请求已排队，上线后生效');}catch(e){toast(e.message);}finally{state&&render();}};
function resizeInput(){const input=$('message');input.style.height='auto';const minimum=parseFloat(getComputedStyle(input).minHeight)||48;input.style.height=Math.min(120,Math.max(minimum,input.scrollHeight))+'px';}
$('message').oninput=resizeInput;
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>b.closest('dialog').close();
for(const d of document.querySelectorAll('dialog'))d.addEventListener('click',e=>{
  if(e.target!==d)return;
  const r=d.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)d.close();
});
$('add').onclick=$('welcome-add').onclick=()=>{$('add-error').textContent='';open('add-dialog');};
$('search').oninput=()=>state&&render();$('back').onclick=clearConversation;
$('add-form').onsubmit=async e=>{
  e.preventDefault();
  const button=$('add-form').querySelector('[type="submit"]');
  if(button.disabled)return;
  button.disabled=true;$('add-error').textContent='';
  const address=$('tox-address').value,name=$('contact-name').value.trim();
  try{
    let result;
    try{result=await action({op:'add',address,name});}
    catch(err){
      if(err.message!=='Add friend failed: 5')throw err;
      result={peer:address.trim().replace(/^tox:/i,'').slice(0,64).toUpperCase(),status:'existing'};
    }
    $('add-dialog').close();$('add-form').reset();select(result.peer);
    const labels={existing:'已在联系人列表中，或已提交好友请求',updated:'已更新对方的 Tox 地址',requested:'好友请求已提交，等待对方接受'};
    toast(labels[result.status]||labels.requested);
  }catch(err){$('add-error').textContent=err.message;}finally{button.disabled=false;}
};
$('identity').onclick=()=>{if(!state)return;$('my-address').textContent=state.address;$('device-name').value=state.name;$('qr').replaceChildren();const qr=qrcode(0,'M');qr.addData('tox:'+state.address);qr.make();const wrapper=el('div');wrapper.innerHTML=qr.createSvgTag({cellSize:4,margin:2,scalable:true});wrapper.querySelector('svg').setAttribute('aria-label','我的 Tox ID 二维码');$('qr').append(wrapper);$('ai-config-info').textContent=state.aiConfigured?'模型已配置 · 需逐个授权联系人':'未配置模型';$('model-settings').hidden=native;$('android-mode').hidden=!native;$('realtime').checked=!!state.realtime;open('identity-dialog');};
let modelSettings;
let diagnosticText='';
async function showNetwork(loadSettings=false){
  try{
    const data=await action({op:'networkDiagnostics'});
    const summary='本机 '+status(data.connection)+(data.toxVersion?' · Tox '+data.toxVersion:'');
    const entries=data.events.map(e=>[
      new Date(e.time).toLocaleString('zh-CN'),e.event,e.peer?'…'+e.peer:'',e.detail,
    ].filter(Boolean).join(' '));
    $('network-summary').textContent=summary;
    $('network-events').textContent=entries.join('\n')||'暂无连接记录';
    diagnosticText=[summary,...entries].join('\n');
    if(loadSettings&&native)$('network-nodes').value=data.bootstrapExtra||'[]';
  }catch(e){$('network-summary').textContent=e.message;$('network-events').textContent='';diagnosticText='';}
}
$('network-settings').onclick=()=>{
  $('identity-dialog').close();$('network-extra').hidden=!native;open('network-dialog');showNetwork(true);
};
$('network-refresh').onclick=()=>showNetwork();
$('network-copy').onclick=()=>{if(diagnosticText)copyText(diagnosticText);};
$('network-retry').onclick=async()=>{
  const button=$('network-retry');button.disabled=true;
  try{
    const result=await action({op:'retryNetwork'});await showNetwork();
    $('network-summary').textContent+=result.skipped?' · 刚刚已请求重连，稍后可再试':' · 已请求重连';
  }catch(e){$('network-summary').textContent=e.message;}finally{button.disabled=false;}
};
$('network-extra').onsubmit=async e=>{
  e.preventDefault();
  const button=$('network-extra').querySelector('[type="submit"]');if(button.disabled)return;button.disabled=true;
  try{
    await action({op:'setBootstrap',value:$('network-nodes').value});
    await showNetwork(true);$('network-summary').textContent+=' · 自定义节点已保存';
  }catch(err){$('network-summary').textContent=err.message;}finally{button.disabled=false;}
};
let dshModelsByProvider=new Map();
let dshCatalogRequest;
function fillDSHModels(preferredModel=''){
  const models=dshModelsByProvider.get($('dsh-provider').value)||[];
  const list=$('dsh-model-list');
  list.replaceChildren(new Option(models.length?'选择 DSH 模型':'请先选择供应商',''));
  for(const {model,label} of models)list.add(new Option(label,model));
  if(models.some(item=>item.model===preferredModel))list.value=preferredModel;
  else if(models.length===1)list.value=models[0].model;
  list.disabled=!models.length;
}
function fillModelSettings(){
  dshCatalogRequest=undefined;
  $('dsh-model-test').disabled=false;
  const backend=$('model-backend').value;
  const c=modelSettings[backend], dsh=backend==='dsh';
  $('model-enabled').checked=c.enabled;
  $('model-vision').checked=c.vision===true;
  $('model-context').value=dsh?131072:c.contextWindow;
  $('model-context').disabled=dsh;
  $('model-base-url').value=c.baseURL;
  $('model-name').value=dsh?'':c.model;
  $('model-address-hint').textContent=dsh?'填写本机 DSH 的 API 地址，例如 http://127.0.0.1:31811/api/v1。':'填写接口根地址，例如以 /v1 结尾的地址。';
  $('dsh-model-options').hidden=!dsh;
  $('openai-model-options').hidden=dsh;
  $('dsh-local-key-option').hidden=!modelSettings.hasLocalDSHKey;
  $('dsh-local-key').checked=dsh&&!c.hasKey&&modelSettings.hasLocalDSHKey;
  dshModelsByProvider=new Map();
  const provider=$('dsh-provider');
  provider.replaceChildren(new Option('先测试连接，获取供应商',''));
  if(dsh&&c.provider){
    dshModelsByProvider.set(c.provider,c.model?[{model:c.model,label:c.model}]:[]);
    provider.add(new Option(c.provider,c.provider,true,true));
  }
  provider.disabled=!dshModelsByProvider.size;
  fillDSHModels(c.model);
  $('model-key').value='';
  $('model-key').placeholder=c.hasKey?'已保存，留空保持原密钥':dsh?'输入 DSH API 密钥':'无鉴权的服务可留空';
  $('model-key-hint').textContent='密钥仅保存在此设备，不会发送给联系人。';
  $('model-clear-key').checked=false;
  $('model-error').textContent='';
}
function modelForm(){
  const backend=$('model-backend').value;
  return { backend, enabled:$('model-enabled').checked, baseURL:$('model-base-url').value.trim(),
    model:$(backend==='dsh'?'dsh-model-list':'model-name').value, provider:$('dsh-provider').value, key:$('model-key').value,
    clearKey:$('model-clear-key').checked, useLocalKey:$('dsh-local-key').checked,
    vision:$('model-vision').checked,contextWindow:$('model-context').valueAsNumber };
}
$('model-settings').onclick=async()=>{try{
  modelSettings=await action({op:'modelSettings'});
  $('model-backend').value=modelSettings.backend;
  fillModelSettings();$('identity-dialog').close();open('model-dialog');
}catch(e){toast(e.message);}};
$('model-backend').onchange=fillModelSettings;
$('dsh-model-test').onclick=async()=>{
  const button=$('dsh-model-test');
  const form=modelForm();
  const request={};
  const isCurrent=()=>{
    const current=modelForm();
    return dshCatalogRequest===request &&
      ['backend','baseURL','key','clearKey','useLocalKey'].every(field=>current[field]===form[field]);
  };
  dshCatalogRequest=request;
  button.disabled=true;
  try{
    const models=await action({op:'dshModels',...form});
    if(!isCurrent())return;
    const provider=$('dsh-provider');
    const previous=provider.value;
    const previousModel=$('dsh-model-list').value;
    dshModelsByProvider=new Map();
    for(const model of models){
      if(!dshModelsByProvider.has(model.provider))dshModelsByProvider.set(model.provider,[]);
      dshModelsByProvider.get(model.provider).push(model);
    }
    const providers=[...dshModelsByProvider.keys()].sort();
    provider.replaceChildren(new Option('选择 DSH 供应商',''),...providers.map(id=>new Option(id,id)));
    if(dshModelsByProvider.has(previous))provider.value=previous;
    else if(providers.length===1)provider.value=providers[0];
    provider.disabled=!providers.length;
    fillDSHModels(provider.value===previous?previousModel:'');
    $('model-error').textContent='';
    toast('DSH 连接成功，已获取 '+providers.length+' 个供应商');
  }catch(e){if(isCurrent())$('model-error').textContent=e.message;}
  finally{if(dshCatalogRequest===request)button.disabled=false;}
};
$('dsh-provider').onchange=()=>fillDSHModels();
$('model-key').oninput=()=>{if($('model-key').value)$('model-clear-key').checked=false;};
$('model-clear-key').onchange=()=>{if($('model-clear-key').checked)$('model-key').value='';};
$('model-form').onsubmit=async e=>{e.preventDefault();const button=e.submitter;button.disabled=true;$('model-error').textContent='';try{await action({op:'saveModel',...modelForm()});$('model-key').value='';await refresh();$('model-dialog').close();toast(state.aiConfigured?'模型配置已保存并启用，记得授权联系人':'配置已保存，AI 已停用');}catch(err){$('model-error').textContent=err.message;}finally{button.disabled=false;}};
$('model-dialog').addEventListener('close',()=>{$('model-key').value='';dshCatalogRequest=undefined;});
$('copy-id').onclick=async()=>{try{if(native)await action({op:'copy',text:state.address});else await navigator.clipboard.writeText(state.address);toast('已复制 Tox ID');}catch{toast('请长按或选中上方 ID 复制');}};
$('name-form').onsubmit=async e=>{e.preventDefault();try{await action({op:'name',name:$('device-name').value});toast('设备名称已保存');await refresh();}catch(err){toast(err.message);}};
$('realtime').onchange=async()=>{try{await action({op:'mode',realtime:$('realtime').checked});await refresh();}catch(e){toast(e.message);}};
$('peer-details').onclick=()=>{const p=state.peers.find(p=>p.peer===selected);$('peer-id').textContent=p.peer;$('ai-permission').hidden=!state.aiConfigured;$('allow-ai').checked=!!p.allow_ai;
  $('dsh-permission').hidden=!state.dshConfigured;$('allow-dsh').checked=!!p.allow_dsh;$('allow-dsh-files').checked=!!p.allow_dsh_files;
  $('model-image-permission').hidden=!state.modelVision;$('allow-model-images').checked=!!p.allow_model_images;
  $('allow-dsh-files').disabled=!p.allow_dsh;open('peer-dialog');};
for(const [id,op] of [['allow-dsh','allowDSH'],['allow-dsh-files','allowDSHFiles'],['allow-model-images','allowModelImages']]){
  $(id).onchange=async()=>{
    const checkbox=$(id), allow=checkbox.checked;
    checkbox.disabled=true;
    try{
      await action({op,peer:selected,allow});
      if(id==='allow-dsh'){
        $('allow-dsh-files').disabled=!allow;
        if(!allow)$('allow-dsh-files').checked=false;
      }
      await refresh();
    }catch(e){checkbox.checked=!allow;toast(e.message);}finally{checkbox.disabled=false;}
  };
}
$('allow-ai').onchange=async()=>{try{await action({op:'allowAI',peer:selected,allow:$('allow-ai').checked});toast($('allow-ai').checked?'已授权此联系人使用 AI':'已撤销 AI 授权');await refresh();}catch(e){toast(e.message);}};
$('composer').onsubmit=async e=>{
  e.preventDefault();
  const key=conversationKey(),text=$('message').value;
  if(busy||!key||!text.trim())return;
  const mode=currentMode(),peer=selected,group=selectedGroup;
  busy=true;$('send').disabled=true;
  try{
    if(group)await action({op:'groupSend',group,text});
    else await action({op:mode==='chat'?'chat':'agent.request',mode,peer,text});
    if(drafts.get(key)===text)drafts.delete(key);
    if(conversationKey()===key&&$('message').value===text){$('message').value='';resizeInput();}
    await refresh(true);
  }catch(err){toast(err.message);}finally{busy=false;$('send').disabled=false;if(conversationKey()===key&&!native)$('message').focus();}
};
$('message').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&!matchMedia('(max-width:600px)').matches){e.preventDefault();$('composer').requestSubmit();}};
let filePeer=null;
$('attach').onclick=async()=>{
  if(selectedGroup){
    if(!state?.groups?.find(g=>g.group===selectedGroup)?.members.length){toast('文件发送需要有其他群成员在线');return;}
    groupUI.pickFile(selectedGroup);return;
  }
  if(!state?.peers.find(p=>p.peer===selected)?.connection){toast('文件发送需要对方在线');return;}
  if(native){try{await action({op:'pickFile',peer:selected});}catch(e){toast(e.message);}}
  else{filePeer=selected;$('file-picker').click();}
};
$('file-picker').onchange=async e=>{const file=e.target.files[0],peer=filePeer;filePeer=null;if(!file||!peer)return;$('attach').disabled=true;try{toast('正在准备文件…');const r=await (await fetch('/api/upload?peer='+encodeURIComponent(peer)+'&name='+encodeURIComponent(file.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file})).json();if(r.error)throw new Error(r.error);await refresh(true);}catch(err){toast(err.message);}finally{$('attach').disabled=false;e.target.value='';}};
if(!native)$('scan').onclick=()=>$('qr-picker').click();
$('qr-picker').onchange=async e=>{const file=e.target.files[0];if(!file)return;try{const bitmap=await createImageBitmap(file);const scale=Math.min(1,1600/Math.max(bitmap.width,bitmap.height));const canvas=document.createElement('canvas');canvas.width=bitmap.width*scale;canvas.height=bitmap.height*scale;const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);const code=jsQR(pixels.data,pixels.width,pixels.height);if(!code)throw new Error('没有识别到二维码，请选择清晰、完整的二维码图片');$('tox-address').value=code.data;$('add-error').textContent='已读取二维码，请确认后发送好友请求';}catch(err){$('add-error').textContent=err.message;}finally{e.target.value='';}};
// Selection uses the same stable keys as the history renderer.
const picked=new Set();let selecting=false,pending=null;
const shortDate=ts=>{const d=new Date(ts);return d.toDateString()===new Date().toDateString()?time(ts):(d.getMonth()+1)+'/'+d.getDate();};
// A question and its AI answer are always deleted together.
const partners=key=>{if(!key.startsWith('message-'))return [key];const base=key.slice(8).replace(/-reply$/,'');return ['message-'+base,'message-'+base+'-reply'].filter(k=>k===key||state.messages.some(m=>'message-'+m.id===k));};
function decorate(){
  if(!native){decorateDesktopSelection();return;}
  const rows=[...$('messages').querySelectorAll('[data-key]')],keys=new Set(rows.map(r=>r.dataset.key)),query=$('find').value.trim().toLowerCase();
  for(const key of picked)if(!keys.has(key))picked.delete(key);
  for(const row of rows){row.classList.toggle('picked',picked.has(row.dataset.key)||row.dataset.key===held);row.hidden=!!query&&!row.textContent.toLowerCase().includes(query);}
  for(const label of $('messages').querySelectorAll('.day-label'))label.hidden=!!query;
  document.querySelector('.chat').classList.toggle('selecting',selecting);
  $('select-bar').hidden=$('delete-bar').hidden=!selecting;
  $('select-count').textContent='已选 '+picked.size+' 条';
  $('delete-selected').textContent='从本机删除（'+picked.size+'）';$('delete-selected').disabled=!picked.size;$('select-copy').disabled=!picked.size;
}
// Long press opens a menu for one item.
let held=null;
// "F" codes come from the Tox file ID, which both devices share; "A" codes are the PC's own IDs.
function quoteFile(code,allowedModes){
  const p=state.peers.find(p=>p.peer===selected);
  const usable=mode=>allowedModes.includes(mode)&&canUseMode(p,mode)&&(mode!=='model'||p.capabilities.includes('model-vision'));
  const mode=currentMode()!=='chat'&&usable(currentMode())?currentMode():['agent','model'].find(usable);
  if(!mode){toast('对方没有可处理此附件的 AI 模式');return;}
  const input=$('message'),old=/^\/file\s+(\S+)\s*([\s\S]*)$/.exec(input.value);
  const codes=[...new Set([...(old&&!old[1].includes('最近')?old[1].split(','):[]),code])];
  if(codes.length>3){toast('一次最多引用 3 个附件');return;}
  modes.set(selected,mode);
  input.value='/file '+codes.join(',')+' '+(old?old[2]:input.value);
  render();resizeInput();input.focus();input.setSelectionRange(input.value.length,input.value.length);
}
function openMenu(row){
  const key=row.dataset.key,peer=selected,p=state.peers.find(p=>p.peer===peer);
  const message=state.messages.find(m=>'message-'+m.id===key),file=state.transfers.find(t=>'file-'+t.id===key);
  if(!message&&!file)return;
  const items=[],add=(label,run,danger)=>{const b=el('button',danger?'danger':'',label);b.type='button';b.onclick=async()=>{$('sheet').close();try{await run();}catch(e){toast(e.message);}};items.push(b);};
  const ai=canUseMode(p,'agent')||canUseMode(p,'model');
  const busyFile=file&&['offered','transferring'].includes(file.status);
  if(message){
    const quoted=/\/file (A[0-9A-F]{12})(?=\s|$)/.exec(message.text);
    if(quoted&&message.direction==='in'&&ai){
      const modes=message.text.includes('在Agent 对话中发送')?['agent']:message.text.includes('在模型对话中发送')?['model']:['agent','model'];
      add('引用此附件',()=>quoteFile(quoted[1],modes));
    }
    add('复制',()=>copyText(message.text));
    add('选择文字',()=>{$('text-body').textContent=message.text;open('text-dialog');});
  }else{
    // Only files this phone sent to the PC can be quoted: the PC's AI reads what it received.
    if(ai&&!file.inbound&&file.status==='complete'&&/^[0-9a-f]{64}$/i.test(file.file_id)&&/\.[a-z0-9]{1,8}$/i.test(file.name)){
      const modes=/\.(png|jpe?g|webp)$/i.test(file.name)?['agent','model']:['agent'];
      add('引用提问',()=>quoteFile('F'+file.file_id.slice(0,12).toUpperCase(),modes));
    }
    if(file.inbound&&file.status==='complete')add('保存副本',()=>action({op:'saveFile',peer,id:file.id}));
    if(busyFile)add('取消传输',async()=>{await action({op:'cancelFile',peer,id:file.id});await refresh();});
  }
  if(!busyFile)add('删除',()=>askDelete(false,partners(key)),true);
  add('多选',()=>{selecting=true;toggle(row);});
  $('sheet').replaceChildren(...items);held=key;decorate();open('sheet');
}
function openMessageActions(message,group,target){
  if(!native){
    const key=group?'group:'+message.sender+':'+message.id:message.entry==='file'?'file-'+message.id:'message-'+message.id;
    openDesktopMessageActions(message,key);
    return;
  }
  const dialog=$('sheet');
  if(dialog.open||$('delete-dialog').open)return;
  const button=(label,run,danger=false)=>{
    const item=el('button',danger?'danger':'',label);
    item.type='button';item.onclick=()=>{dialog.close();run();};return item;
  };
  const items=[];
  if(message.text)items.push(button('复制',()=>copyText(message.text)));
  items.push(button('从本机删除',()=>{
    pending=group?{op:'groupDeleteMessage',group:target,id:message.id,sender:message.sender}:{op:'deleteMessage',peer:target,id:message.id};
    $('delete-title').textContent=message.fileName?'删除群附件？':'删除这条消息？';
    $('delete-text').textContent=message.fileName?'将删除此设备上的附件记录和应用内副本。':
      !group&&['agent.request','stream'].includes(message.kind)?'将删除此设备上的 AI 问答记录。':'将删除此设备上的这条消息。';
    $('delete-files-option').classList.add('gone');
    open('delete-dialog');
  },true));
  dialog.replaceChildren(...items);open('sheet');
}
let aliasPeer=null;
function editAlias(peer){
  const p=state.peers.find(p=>p.peer===peer);if(!p)return;
  aliasPeer=peer;$('alias-input').value=p.alias||'';$('alias-original').textContent='对方昵称：'+(p.name||'未设置');open('alias-dialog');
}
let removing=null,camera=null,scanAttempt=0;
function askRemove(peer){
  const p=state.peers.find(p=>p.peer===peer);if(!p)return;
  removing=peer;
  $('remove-text').textContent='将从本机删除“'+name(p)+'”及其聊天记录'+(native?'、应用内附件和备注':'')+'。以后可重新添加好友，已删除的记录无法恢复。';
  $('remove-files').checked=false;open('remove-dialog');
}
function stopCamera(){scanAttempt++;camera?.getTracks().forEach(t=>t.stop());camera=null;$('scan-video').srcObject=null;}
async function scanCamera(){
  const video=$('scan-video'),canvas=document.createElement('canvas'),ctx=canvas.getContext('2d',{willReadFrequently:true});
  stopCamera();const attempt=scanAttempt;
  $('scan-hint').textContent='将二维码放在画面中';open('scan-dialog');
  try{
    const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'},audio:false});
    if(attempt!==scanAttempt||!$('scan-dialog').open||document.hidden){stream.getTracks().forEach(t=>t.stop());return;}
    camera=stream;video.srcObject=stream;await video.play();
    const read=()=>{
      if(camera!==stream||!$('scan-dialog').open)return;
      if(video.videoWidth){
        const scale=Math.min(1,800/Math.max(video.videoWidth,video.videoHeight));canvas.width=video.videoWidth*scale;canvas.height=video.videoHeight*scale;
        ctx.drawImage(video,0,0,canvas.width,canvas.height);
        const code=jsQR(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height);
        if(code){
          const value=code.data.trim();
          if(/^(tox:)?[0-9a-f]{76}$/i.test(value)){$('tox-address').value=value;$('add-error').textContent='已读取二维码，请确认后发送好友请求';$('scan-dialog').close();stopCamera();return;}
          $('scan-hint').textContent='这不是 Tox ID 二维码';
        }
      }
      setTimeout(read,200);
    };
    read();
  }catch(e){if(attempt===scanAttempt){stopCamera();if($('scan-dialog').open)$('scan-hint').textContent=e.name==='NotAllowedError'?'没有相机权限。请在系统设置中允许，或改用相册读取。':'无法打开摄像头，请改用相册读取。';}}
}
function leaveModes(){selecting=false;picked.clear();$('find').value='';$('find-bar').hidden=true;$('chat-menu').hidden=true;decorate();}
function toggle(row){const keys=partners(row.dataset.key),remove=picked.has(row.dataset.key);for(const k of keys)remove?picked.delete(k):picked.add(k);decorate();}
function askDelete(all,keys=[...picked]){
  const p=state.peers.find(p=>p.peer===selected);if(!p)return;
  pending={peer:p.peer,all,messages:keys.filter(k=>k.startsWith('message-')).map(k=>k.slice(8)),transfers:keys.filter(k=>k.startsWith('file-')).map(k=>k.slice(5))};
  $('delete-title').textContent=all?'清空聊天记录？':'删除 '+keys.length+' 条记录？';
  $('delete-text').textContent='将删除本机上与“'+name(p)+'”的'+(all?'聊天记录':'所选记录')+'，并保留联系人。所选记录中尚未发出的消息、正在生成的 AI 回答和未完成的传输可能会取消。删除后无法恢复。';
  $('delete-files-option').classList.toggle('gone',!all);
  $('delete-files').checked=true;open('delete-dialog');
}
if(native){
  document.body.classList.add('android');
  $('search-toggle').hidden=false;
  $('identity').textContent='☰';$('identity').setAttribute('aria-label','菜单');
  $('search-toggle').onclick=()=>{const on=document.querySelector('.sidebar').classList.toggle('searching');if(on)$('search').focus();else{$('search').value='';state&&render();}};
  $('more').onclick=()=>$('chat-menu').hidden=!$('chat-menu').hidden;
  $('chat-menu').onclick=e=>{const choice=e.target.dataset.menu;if(!choice)return;leaveModes();
    if(choice==='search'){$('find-bar').hidden=false;$('find').focus();}
    else if(choice==='select'){selecting=true;decorate();}
    else if(choice==='alias')editAlias(selected);
    else if(choice==='remove')askRemove(selected);
    else if(choice==='info')$('peer-details').click();
    else askDelete(true);};
  $('contacts').addEventListener('contextmenu',e=>{const item=e.target.closest('[data-peer]');if(!item)return;e.preventDefault();
    const b=el('button','','修改备注');b.type='button';b.onclick=()=>{$('sheet').close();editAlias(item.dataset.peer);};const d=el('button','danger','删除好友');d.type='button';d.onclick=()=>{$('sheet').close();askRemove(item.dataset.peer);};$('sheet').replaceChildren(b,d);open('sheet');});
  $('alias-form').onsubmit=async e=>{
    e.preventDefault();const button=$('alias-form').querySelector('[type="submit"]');if(button.disabled)return;button.disabled=true;
    try{await action({op:'setAlias',peer:aliasPeer,alias:$('alias-input').value.trim()});$('alias-dialog').close();await refresh();toast('备注已保存');}catch(err){toast(err.message);}finally{button.disabled=false;}
  };
  $('scan').textContent='扫描二维码';
  $('scan').onclick=()=>{const items=[['打开摄像头扫码',scanCamera],['从相册读取',()=>$('qr-picker').click()]].map(([label,run])=>{const b=el('button','',label);b.type='button';b.onclick=()=>{$('sheet').close();run();};return b;});$('sheet').replaceChildren(...items);open('sheet');};
  $('scan-dialog').addEventListener('close',()=>{if(!$('scan-dialog').open)stopCamera();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden&&$('scan-dialog').open){$('scan-dialog').close();stopCamera();}});
  $('find').oninput=decorate;$('find-close').onclick=leaveModes;$('select-cancel').onclick=leaveModes;
  $('text-copy').onclick=()=>{copyText($('text-body').textContent);$('text-dialog').close();};
  $('messages').addEventListener('click',e=>{$('chat-menu').hidden=true;if(!selecting)return;e.preventDefault();e.stopPropagation();const row=e.target.closest('[data-key]');if(row)toggle(row);},true);
  $('select-copy').onclick=()=>{const text=state.messages.filter(m=>picked.has('message-'+m.id)).map(m=>m.text).join('\n');if(!text){toast('所选内容没有可复制的文字');return;}copyText(text);leaveModes();};
  $('delete-selected').onclick=()=>askDelete(false);
}
$('messages').addEventListener('contextmenu',e=>{
  const row=e.target.closest('[data-key]');if(!row)return;
  if(selectedGroup){
    const m=state?.groupChat?.group===selectedGroup&&state.groupChat.messages.find(m=>'group:'+m.sender+':'+m.id===row.dataset.key);
    if(m){e.preventDefault();openMessageActions(m,true,selectedGroup);}
    return;
  }
  if(native){e.preventDefault();if(selecting)toggle(row);else openMenu(row);return;}
  const item=desktopHistoryItems().find(entry=>entry.key===row.dataset.key);
  if(item){e.preventDefault();openDesktopMessageActions(item.value,item.key);}
});
$('sheet').addEventListener('close',()=>{held=null;decorate();});
$('delete-confirm').onclick=async()=>{
  if(!pending)return;
  const b=$('delete-confirm');b.disabled=true;$('delete-error').textContent='';
  try{
    const {all,...request}=pending;
    const result=await action(request.op?{...request,...(!native&&{files:$('delete-files').checked})}:{...request,op:all?'clearHistory':'deleteItems',files:$('delete-files').checked});
    $('delete-dialog').close();leaveModes();lastRender='';await refresh(true);
    toast(result.fileKept?'记录已删除，应用内文件未能删除':'已从本机删除');
  }catch(e){$('delete-error').textContent=e.message;}finally{b.disabled=false;}
};
$('delete-dialog').addEventListener('close',()=>{$('delete-error').textContent='';});
$('remove-peer').onclick=()=>{$('peer-dialog').close();askRemove(selected);};
$('remove-confirm').onclick=async()=>{
  const button=$('remove-confirm'),peer=removing;button.disabled=true;
  try{
    const result=await action({op:'removePeer',peer,files:$('remove-files').checked});
    $('remove-dialog').close();modes.delete(peer);
    if(selected===peer)clearConversation();
    drafts.delete('peer:'+peer);
    lastRender='';await refresh(true);
    toast(result.failed?'已删除好友，'+result.failed+' 个文件未能删除':'已删除好友');
  }catch(e){toast(e.message);}finally{button.disabled=false;}
};
window.tochatBack=()=>{
  const dialog=[...document.querySelectorAll('dialog[open]')].at(-1);if(dialog){dialog.close();return true;}
  if(!$('chat-menu').hidden){$('chat-menu').hidden=true;return true;}
  if(selecting||!$('find-bar').hidden){leaveModes();return true;}
  if(conversationKey()){clearConversation();return true;}
  return false;
};
function desktopHistoryItems(){
  if(!state)return [];
  if(selectedGroup)return (state.groupChat?.group===selectedGroup?state.groupChat.messages:[]).map(m=>({
    key:'group:'+m.sender+':'+m.id,value:m,file:!!m.fileName
  }));
  if(!selected)return [];
  return [
    ...state.messages.map(m=>({key:'message-'+m.id,value:m,file:false})),
    ...state.transfers.map(t=>({key:'file-'+t.id,value:t,file:true}))
  ];
}
const activeDesktopFile=item=>!selectedGroup&&item?.file&&['offered','transferring'].includes(item.value.status);
function decorateDesktopSelection(){
  const items=new Map(desktopHistoryItems().map(item=>[item.key,item]));
  for(const key of picked)if(!items.has(key)||activeDesktopFile(items.get(key)))picked.delete(key);
  for(const row of $('messages').querySelectorAll('[data-key]')){
    const item=items.get(row.dataset.key);
    row.classList.toggle('picked',picked.has(row.dataset.key));
    let check=row.querySelector('.desktop-check');
    if(!selecting||!item||activeDesktopFile(item)){check?.remove();continue;}
    if(!check){
      check=el('input','desktop-check');
      check.type='checkbox';
      check.setAttribute('aria-label',item.file?'选择附件 '+(item.value.name||item.value.fileName):'选择消息');
      check.onchange=()=>toggle(row);
      row.prepend(check);
    }
    check.checked=picked.has(row.dataset.key);
  }
  $('desktop-select').setAttribute('aria-pressed',String(selecting));
  $('desktop-selection').hidden=!selecting;
  $('desktop-select-count').textContent='已选 '+picked.size+' 条';
  $('desktop-delete-selected').disabled=!picked.size;
  workspace.classList.toggle('desktop-selecting',selecting);
}
function askDesktopDelete(keys){
  const items=desktopHistoryItems().filter(item=>keys.includes(item.key)&&!activeDesktopFile(item));
  if(!items.length)return;
  pending=selectedGroup?
    {op:'groupDeleteItems',group:selectedGroup,items:items.map(({value})=>({id:value.id,sender:value.sender}))}:
    {op:'deleteItems',peer:selected,messages:items.filter(i=>!i.file).map(i=>i.value.id),transfers:items.filter(i=>i.file).map(i=>i.value.id)};
  $('delete-title').textContent='从本机删除 '+items.length+' 条记录？';
  $('delete-text').textContent='所选记录将从本机聊天历史移除。对方设备上的记录会保留。'+
    (items.some(i=>['agent.request','stream'].includes(i.value.kind))?'相关的 AI 问答会一起删除。':'');
  $('delete-error').textContent='';
  $('delete-files-label').textContent='同时删除 ToChat 保存的本机附件副本';
  $('delete-files-option').classList.toggle('gone',!items.some(i=>i.file));
  $('delete-files').checked=false;
  open('delete-dialog');
}
function openDesktopMessageActions(message,key){
  const sheet=$('sheet');
  if(sheet.open||$('delete-dialog').open)return;
  const item=desktopHistoryItems().find(i=>i.key===key);
  if(!item)return;
  const buttons=[];
  const add=(label,run,danger=false)=>{
    const button=el('button',danger?'danger':'',label);
    button.type='button';
    button.onclick=()=>{sheet.close();run();};
    buttons.push(button);
  };
  if(!item.file&&message.text)add('复制',()=>copyText(message.text));
  if(activeDesktopFile(item)){
    add('取消传输',async()=>{try{
      await action({op:'cancelFile',peer:selected,id:message.id});
      await refresh(true);
    }catch(e){toast(e.message);}});
  }else{
    add('多选',()=>{selecting=true;for(const k of partners(key))picked.add(k);decorate();});
    add('从本机删除',()=>askDesktopDelete(partners(key)),true);
  }
  sheet.replaceChildren(...buttons);
  open('sheet');
}
function setDesktopDetails(show){
  show=show&&!!conversationKey();
  $('desktop-panel').hidden=!show;
  $('desktop-details').setAttribute('aria-expanded',String(show));
  workspace.classList.toggle('desktop-has-panel',show);
  desktopPanelKey='';
  if(show&&state){
    const entity=selectedGroup?state.groups?.find(g=>g.group===selectedGroup):state.peers.find(p=>p.peer===selected);
    if(entity)renderDesktopDetails(entity,state.groupChat);
  }
}
function desktopInfoRow(label,detail){
  const row=el('div','desktop-info-row');
  row.append(el('strong','',label),el('span','muted',detail));
  return row;
}
function renderDesktopDetails(entity,chat){
  if($('desktop-panel').hidden)return;
  const group=!!selectedGroup;
  const files=group?(chat?.messages||[]).filter(m=>m.fileName).slice(-8).reverse().map(m=>({name:m.fileName,size:m.fileSize})):state.transfers.slice(0,8);
  const key=JSON.stringify([entity,files.map(f=>[f.name,f.size]),group]);
  if(key===desktopPanelKey)return;
  desktopPanelKey=key;
  const panel=$('desktop-panel-content');
  panel.replaceChildren();
  if(group){
    panel.append(el('h3','','在线成员'));
    for(const m of entity.members)panel.append(desktopInfoRow(m.nick||'群成员','在线'));
    if(!entity.members.length)panel.append(el('p','muted','暂无其他成员在线'));
  }else panel.append(el('h3','','当前连接'),desktopInfoRow(name(entity),entity.connection===2?'UDP 直连':status(entity.connection)));
  panel.append(el('h3','','最近附件'));
  for(const f of files)panel.append(desktopInfoRow(f.name,sizes(f.size)));
  if(!files.length)panel.append(el('p','muted','暂无附件'));
  const manage=el('button','secondary',group?'群管理':'联系人设置');
  manage.type='button';manage.onclick=()=>$(group?'group-details':'peer-details').click();panel.append(manage);
}
function desktopContacts(){
  if(!state)return;
  const dialog=$('desktop-contacts-dialog'),list=$('desktop-contacts-list');
  list.replaceChildren();
  for(const [isGroup,records] of [[false,state.peers],[true,state.groups||[]]]){
    if(!records.length)continue;
    list.append(el('h3','',isGroup?'群聊':'好友'));
    for(const item of records){
      const button=el('button','desktop-info-row',isGroup?item.name:name(item));button.type='button';
      button.onclick=()=>{dialog.close();isGroup?selectGroup(item.group):select(item.peer);};list.append(button);
    }
  }
  if(!list.childNodes.length)list.append(el('p','muted','暂无联系人与群聊'));
  open('desktop-contacts-dialog');
}
async function desktopTransfers(){
  const dialog=$('desktop-transfers-dialog'),list=$('desktop-transfers-list');
  try{
    const files=await action({op:'transferCenter'});
    if(!dialog.open)return;
    const labels={complete:'已完成',offered:'等待接收',transferring:'传输中',interrupted:'已中断',cancelled:'已取消','group-unconfirmed':'未收到接收确认','group-partial':'部分成员已接收'};
    const key=JSON.stringify(files);
    if(list.dataset.key===key)return;
    list.dataset.key=key;
    const rows=files.map(t=>{
      const row=el('div','desktop-info-row'),button=el('button','quiet',t.name);
      button.type='button';button.onclick=()=>{dialog.close();t.isGroup?selectGroup(t.peer):select(t.peer);};
      row.append(button,el('span','muted',sizes(t.size)+' · '+(labels[t.status]||'等待处理')));
      return row;
    });
    list.replaceChildren(...(rows.length?rows:[el('p','muted','暂无传输记录')]));
  }catch(e){if(dialog.open){delete list.dataset.key;list.textContent=e.message;}}
}
function bindDesktop(){
  document.body.classList.add('desktop');
  for(const id of ['desktop-top','desktop-rail','desktop-filters'])$(id).hidden=false;
  $('desktop-chats').onclick=()=>{if(matchMedia('(max-width:700px)').matches&&conversationKey())clearConversation();$('search').focus();};
  $('desktop-contacts').onclick=desktopContacts;
  $('desktop-add').onclick=()=>{$('desktop-contacts-dialog').close();$('add').click();};
  $('desktop-groups').onclick=()=>{$('desktop-contacts-dialog').close();$('groups-open').click();};
  $('desktop-settings').onclick=()=>open('desktop-settings-dialog');
  $('desktop-identity').onclick=()=>{$('desktop-settings-dialog').close();$('identity').click();};
  $('desktop-model').onclick=()=>{$('desktop-settings-dialog').close();$('model-settings').click();};
  $('desktop-diagnostics').onclick=()=>{$('desktop-settings-dialog').close();$('network-settings').click();};
  $('desktop-network').onclick=()=>$('network-settings').click();
  $('desktop-transfers').onclick=()=>{
    delete $('desktop-transfers-list').dataset.key;
    $('desktop-transfers-list').textContent='正在读取传输记录…';
    open('desktop-transfers-dialog');desktopTransfers();
    clearInterval(desktopTransfersTimer);desktopTransfersTimer=setInterval(desktopTransfers,2000);
  };
  $('desktop-transfers-dialog').addEventListener('close',()=>clearInterval(desktopTransfersTimer));
  $('desktop-filters').onclick=e=>{
    if(!e.target.dataset.filter)return;
    desktopFilter=e.target.dataset.filter;
    for(const b of $('desktop-filters').querySelectorAll('button'))b.setAttribute('aria-pressed',String(b===e.target));
    if(state)render();
  };
  $('desktop-details').onclick=()=>setDesktopDetails($('desktop-panel').hidden);
  $('desktop-panel-close').onclick=()=>{setDesktopDetails(false);$('desktop-details').focus();};
  $('desktop-select').onclick=()=>{if(selecting)leaveModes();else{selecting=true;decorate();}};
  $('desktop-select-cancel').onclick=()=>{leaveModes();$('desktop-select').focus();};
  $('desktop-delete-selected').onclick=()=>askDesktopDelete([...picked]);
  $('messages').addEventListener('click',e=>{
    if(!selecting||e.target.matches('.desktop-check'))return;
    const row=e.target.closest('[data-key]');
    if(!row)return;
    e.preventDefault();e.stopPropagation();
    const item=desktopHistoryItems().find(i=>i.key===row.dataset.key);
    if(item&&!activeDesktopFile(item))toggle(row);
  },true);
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&selecting&&!document.querySelector('dialog[open]'))leaveModes();
  });
}
window.tochatFileResult=msg=>{toast(msg);refresh(true);};groupUI.bind();if(!native)bindDesktop();refresh();setInterval(refresh,1000);
