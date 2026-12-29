const groupUI=(()=>{
  let managedGroup='',membersKey='',invitesKey='',pendingConfirmation=null,fileGroup='';
  const button=(label,style,run)=>{
    const result=el('button',style,label);
    result.type='button';
    result.onclick=run;
    return result;
  };
  function feedback(message=''){
    $('group-status').textContent=message;
    $('group-status').hidden=!message;
  }
  function updateOptions(select,rows,value,label,preferred=''){
    const labels=rows.map(row=>[row[value],label(row)]);
    const key=JSON.stringify(labels);
    if(select.dataset.key!==key){
      const previous=select.value;
      select.replaceChildren(...labels.map(([id,text])=>new Option(text,id)));
      if(labels.some(([id])=>id===previous))select.value=previous;
      select.dataset.key=key;
    }
    if(preferred&&labels.some(([id])=>id===preferred))select.value=preferred;
  }
  function render(snapshot){
    const dialog=$('groups-dialog');
    const invites=snapshot?.groupInvites||[];
    $('groups-open').textContent=invites.length?'群管理 ('+invites.length+')':'群管理';
    if(!dialog.open)return;
    const groups=snapshot?.groups||[],friends=snapshot?.peers||[];
    const picker=$('group-select');
    updateOptions(picker,groups,'group',g=>g.name,managedGroup);
    picker.hidden=!groups.length;
    managedGroup=picker.value;
    const group=groups.find(g=>g.group===managedGroup);
    $('group-tools').hidden=!group;
    $('group-rename').hidden=!group?.founder;

    const inviteKey=JSON.stringify(invites.map(i=>[i.invite,i.name,i.peer,friends.find(p=>p.peer===i.peer)?.alias,friends.find(p=>p.peer===i.peer)?.name]));
    if(inviteKey!==invitesKey){
      invitesKey=inviteKey;
      const area=$('group-invites');
      area.hidden=!invites.length;
      area.replaceChildren();
      if(invites.length)area.append(el('h3','','入群邀请'));
      for(const i of invites){
        const from=friends.find(p=>p.peer===i.peer);
        const row=el('div','group-member');
        const info=el('div','group-member-copy');
        info.append(el('strong','',i.name||'群聊'),el('small','',from?name(from)+' 的邀请':'好友发来的邀请'));
        row.append(info);
        for(const [op,label] of [['groupAccept','接受'],['groupReject','拒绝']]){
          row.append(button(label,'secondary',e=>submit(e.currentTarget,{op,invite:i.invite},op==='groupAccept'?'已接受邀请':'已拒绝邀请')));
        }
        area.append(row);
      }
    }

    if(!group)return;
    const eligible=friends.filter(friend=>friend.connection);
    updateOptions($('group-friend'),eligible,'peer',name);
    $('group-friend').disabled=!eligible.length;
    $('group-invite').disabled=!eligible.length;
    if(!eligible.length&&$('group-friend').options.length===0)$('group-friend').append(new Option('暂无在线好友',''));

    const key=JSON.stringify([group.group,group.founder,group.members]);
    if(key!==membersKey){
      membersKey=key;
      const you=el('div','group-member');
      you.append(el('span','group-member-copy','我'),el('small','muted',group.founder?'群主':'成员'));
      $('group-members').replaceChildren(you);
      for(const member of group.members){
        const nick=member.nick||'成员';
        const row=el('div','group-member');
        row.append(el('span','group-member-copy',nick));
        if(group.founder)row.append(button('移出','quiet danger',()=>confirmAction(
          '移出成员？','将“'+nick+'”移出“'+group.name+'”。','移出',
          {op:'groupKick',group:group.group,member:member.member,pid:member.pid},'已移出成员'
        )));
        $('group-members').append(row);
      }
    }
  }
  function show(group=''){
    managedGroup=group;
    membersKey=invitesKey='';
    feedback();
    $('group-create').reset();
    $('group-create').hidden=true;
    $('group-rename').reset();
    open('groups-dialog');
    render(state);
    refresh();
  }
  async function submit(control,request,success){
    if(control?.dataset.pending)return false;
    if(control){control.dataset.pending='true';control.disabled=true;}
    try{
      const result=await action(request);
      if(request.op==='groupLeave'){
        if(selectedGroup===request.group)clearConversation();
        if(managedGroup===request.group)managedGroup='';
        drafts.delete('group:'+request.group);
      }
      if(result.group)managedGroup=result.group;
      feedback(success);
      await refresh(true);
      return true;
    }catch(error){feedback(error.message);return false;}
    finally{
      if(control){delete control.dataset.pending;if(control.isConnected)control.disabled=false;}
      render(state);
    }
  }
  function confirmAction(title,description,label,request,success){
    pendingConfirmation={request,success};
    $('group-confirm-title').textContent=title;
    $('group-confirm-text').textContent=description;
    $('group-confirm').textContent=label;
    open('group-confirm-dialog');
  }
  function pickFile(group){
    fileGroup=group;
    $('group-file').click();
  }
  function bind(){
    $('groups-open').onclick=()=>show();
    $('group-details').onclick=()=>show(selectedGroup);
    $('group-open-chat').onclick=()=>{
      if(!managedGroup)return;
      $('groups-dialog').close();
      selectGroup(managedGroup);
    };
    $('group-select').onchange=e=>{
      managedGroup=e.target.value;
      $('group-rename').reset();
      feedback();
      render(state);
    };
    $('group-new').onclick=()=>{
      const form=$('group-create');
      form.hidden=!form.hidden;
      if(!form.hidden)$('group-name').focus();
    };
    $('group-create').onsubmit=async e=>{
      e.preventDefault();
      const form=e.currentTarget;
      if(await submit(e.submitter,{op:'groupCreate',name:$('group-name').value},'群聊已创建')){
        form.reset();
        form.hidden=true;
      }
    };
    $('group-invite').onclick=e=>{
      const peer=$('group-friend').value;
      if(managedGroup&&peer)submit(e.currentTarget,{op:'groupInvite',group:managedGroup,peer},'邀请已发送');
    };
    $('group-rename').onsubmit=async e=>{
      e.preventDefault();
      const form=e.currentTarget;
      if(await submit(e.submitter,{op:'groupRename',group:managedGroup,name:$('group-title').value},'群名已修改'))form.reset();
    };
    $('group-leave').onclick=()=>{
      const group=state?.groups?.find(item=>item.group===managedGroup);
      if(group)confirmAction('退出群聊？','退出“'+group.name+'”会删除本机的群消息记录。','退出群聊',
        {op:'groupLeave',group:group.group},'已退出群聊');
    };
    $('group-confirm').onclick=e=>{
      const confirmation=pendingConfirmation;
      $('group-confirm-dialog').close();
      if(confirmation)submit(e.currentTarget,confirmation.request,confirmation.success);
    };
    $('group-confirm-dialog').addEventListener('close',()=>{pendingConfirmation=null;});
    $('group-file').onchange=async e=>{
      const input=e.currentTarget,file=input.files[0],group=fileGroup;
      input.value='';
      fileGroup='';
      if(!file||!group)return;
      if(!file.size||file.size>5*1024*1024){toast('请选择非空且不超过 5 MB 的文件');return;}
      try{
        const value=await new Promise((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(reader.result);
          reader.onerror=()=>reject(new Error('无法读取文件'));
          reader.readAsDataURL(file);
        });
        await action({op:'groupFile',group,name:file.name,data:value.split(',')[1]});
        toast('群文件已加入发送队列');
        refresh(true);
      }catch(error){toast(error.message);}
    };
  }
  return {bind,render,pickFile};
})();
