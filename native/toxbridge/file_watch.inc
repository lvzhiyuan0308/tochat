// A stalled sender only restarts after the receiver confirms the same file
// is still accepted. A normal user CANCEL has no restart marker.
bool signalFile(uint32_t f,const Transfer& tr,uint8_t kind) {
  auto v=unhex(tr.file_id,32);v.insert(v.begin(),{161,kind});
  return tox_friend_send_lossless_packet(tox,f,v.data(),v.size(),nullptr);
}
void fileSignal(uint32_t f,const uint8_t* packet,size_t len) {
  if(len!=34||packet[0]!=161)return;
  auto id=hex(packet+2,32);
  for(auto& [k,tr]:files){
    if(k.first!=f||tr.file_id!=id)continue;
    if(tr.inbound&&tr.accepted){
      if(packet[1]==1)signalFile(f,tr,2);
      if(packet[1]==3)tr.restart=nowMs();
    }else if(!tr.inbound&&packet[1]==2&&tr.probed)tr.restart=nowMs();
  }
}
Millis checked=0;
void checkFiles(){
  auto now=nowMs();if(now-checked<500)return;checked=now;
  for(auto i=files.begin();i!=files.end();){
    auto& t=i->second;
    auto [f,no]=i->first;
    if(t.inbound||!t.accepted||now-t.activity<15000||t.done==t.size){++i;continue;}
    if(now-t.probed>=5000){
      if(!t.probed)emit({{"type","fileStalled"},{"peer",key(f)},{"number",no}});
      signalFile(f,t,1);t.probed=now;
    }
    if(now-t.activity>=30000&&t.restart&&now-t.restart<12000&&signalFile(f,t,3)){
      Tox_Err_File_Control e;
      if(tox_file_control(tox,f,no,TOX_FILE_CONTROL_CANCEL,&e)){
        emit({{"type","fileInterrupted"},{"peer",key(f)},{"number",no}});
        i=files.erase(i);continue;
      }
    }
    ++i;
  }
}
