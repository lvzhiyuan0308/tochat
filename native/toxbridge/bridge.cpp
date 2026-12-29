#include "bridge.h"
#include "json.hpp"
#include <toxcore/tox.h>
#include <toxencryptsave/toxencryptsave.h>
#include <sodium.h>
#include <atomic>
#include <array>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <future>
#include <map>
#include <set>
#include <algorithm>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif
using json = nlohmann::json;
namespace fs = std::filesystem;
static thread_local std::string last_error;
static std::string hex(const uint8_t* p, size_t n) {
  std::string s(n*2, '0'); const char* chars="0123456789ABCDEF";
  for(size_t i=0;i<n;i++){s[i*2]=chars[p[i]>>4];s[i*2+1]=chars[p[i]&15];} return s;
}
static std::vector<uint8_t> unhex(const std::string& s, size_t n) {
  if(s.size()!=n*2) throw std::runtime_error("Invalid hex length");
  std::vector<uint8_t> b(n);size_t size=0;
  if(sodium_hex2bin(b.data(),n,s.data(),s.size(),nullptr,&size,nullptr)!=0 || size!=n)throw std::runtime_error("Invalid hex");return b;
}
static char* result(const json& j){auto s=j.dump(-1,' ',false,json::error_handler_t::replace);auto p=new char[s.size()+1];memcpy(p,s.c_str(),s.size()+1);return p;}
struct Task {json command; std::promise<json> response;};
struct FileStream {
  std::array<char, 64 * 1024> buffer;
  std::fstream stream;

  FileStream(const fs::path& path, std::ios::openmode mode) {
    stream.rdbuf()->pubsetbuf(buffer.data(), buffer.size());
    stream.open(path, mode | std::ios::binary);
    if (!stream) throw std::runtime_error("Cannot open transfer file");
  }
};
struct Transfer {
  fs::path path;
  uint64_t size=0,done=0,read_position=0;
  int64_t activity=0,probed=0,restart=0,reported=0;
  bool inbound=false,accepted=false,verify_existing=false;
  std::string name,file_id;
  std::unique_ptr<FileStream> io;
};
struct Node {
  Tox* tox=nullptr;std::string profile,password;std::thread worker;std::atomic<bool> running{true};
  std::mutex mutex;std::condition_variable wake;std::deque<std::shared_ptr<Task>> tasks;std::deque<json> events;
  std::map<std::pair<uint32_t,uint32_t>,Transfer> files;
  std::chrono::steady_clock::time_point last_chunk{};
  std::string key(uint32_t f){uint8_t b[TOX_PUBLIC_KEY_SIZE];Tox_Err_Friend_Get_Public_Key e;if(!tox_friend_get_public_key(tox,f,b,&e))throw std::runtime_error("Unknown friend");return hex(b,sizeof(b));}
  uint32_t friendNo(const std::string& k){auto b=unhex(k,32);Tox_Err_Friend_By_Public_Key e;auto f=tox_friend_by_public_key(tox,b.data(),&e);if(e!=TOX_ERR_FRIEND_BY_PUBLIC_KEY_OK)throw std::runtime_error("Unknown friend");return f;}
  void emit(json j){std::lock_guard<std::mutex> l(mutex);if(events.size()>4096) {running=false;return;}events.push_back(std::move(j));}
  #include "group_files.inc"
  #include "file_watch.inc"
  void fail_file(uint32_t f,uint32_t no,const std::string& reason){
    Tox_Err_File_Control error;
    tox_file_control(tox,f,no,TOX_FILE_CONTROL_CANCEL,&error);
    files.erase({f,no});
    emit({{"type","fileFailed"},{"peer",key(f)},{"number",no},{"message",reason}});
  }
  void progress(uint32_t f,uint32_t no,Transfer& tr,uint64_t position){
    const auto previous=tr.done;
    tr.done=position;
    tr.activity=nowMs();tr.probed=tr.restart=0;
    if(position==tr.size || tr.activity-tr.reported>=500 || (position/262144!=previous/262144&&tr.activity-tr.reported>=100)){
      tr.reported=tr.activity;
      emit({{"type","fileProgress"},{"peer",key(f)},{"number",no},{"done",position},{"size",tr.size}});
    }
  }
  void save(){
    std::vector<uint8_t> plain(tox_get_savedata_size(tox)),cipher(plain.size()+TOX_PASS_ENCRYPTION_EXTRA_LENGTH);
    tox_get_savedata(tox,plain.data());Tox_Err_Encryption e;
    bool ok=tox_pass_encrypt(plain.data(),plain.size(),(const uint8_t*)password.data(),password.size(),cipher.data(),&e);
    sodium_memzero(plain.data(),plain.size());if(!ok)throw std::runtime_error("Profile encryption failed");
    auto p=fs::u8path(profile);if(!p.parent_path().empty())fs::create_directories(p.parent_path());auto tmp=p;tmp+=".tmp";
    {std::ofstream out(tmp,std::ios::binary|std::ios::trunc);out.write((const char*)cipher.data(),cipher.size());out.flush();if(!out)throw std::runtime_error("Cannot save profile");}
#ifdef _WIN32
    if(!MoveFileExW(tmp.c_str(),p.c_str(),MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH))throw std::runtime_error("Cannot replace profile");
#else
    fs::rename(tmp,p);fs::permissions(p,fs::perms::owner_read|fs::perms::owner_write);
#endif
  }
  explicit Node(const json& c){
    profile=c.at("profile");password=c.at("password");if(password.size()<32)throw std::runtime_error("Profile password too short");
    std::vector<uint8_t> saved;auto p=fs::u8path(profile);
    if(fs::exists(p)){
      std::ifstream in(p,std::ios::binary);std::vector<uint8_t> enc((std::istreambuf_iterator<char>(in)),{});
      if(enc.size()<=TOX_PASS_ENCRYPTION_EXTRA_LENGTH || !tox_is_data_encrypted(enc.data()))throw std::runtime_error("Invalid encrypted profile");
      saved.resize(enc.size()-TOX_PASS_ENCRYPTION_EXTRA_LENGTH);Tox_Err_Decryption e;
      if(!tox_pass_decrypt(enc.data(),enc.size(),(const uint8_t*)password.data(),password.size(),saved.data(),&e))throw std::runtime_error("Cannot decrypt profile; identity was not replaced");
    }
    Tox_Err_Options_New oe;auto opts=tox_options_new(&oe);if(!opts)throw std::runtime_error("Options allocation failed");
    tox_options_set_ipv6_enabled(opts,true);tox_options_set_udp_enabled(opts,c.value("udp",true));tox_options_set_local_discovery_enabled(opts,true);
    tox_options_set_experimental_groups_persistence(opts,true);
    if(c.contains("port")){tox_options_set_start_port(opts,c["port"]);tox_options_set_end_port(opts,c["port"]);}
    if(!saved.empty()){tox_options_set_savedata_type(opts,TOX_SAVEDATA_TYPE_TOX_SAVE);tox_options_set_savedata_data(opts,saved.data(),saved.size());}
    Tox_Err_New e;tox=tox_new(opts,&e);tox_options_free(opts);sodium_memzero(saved.data(),saved.size());if(!tox)throw std::runtime_error("tox_new failed: "+std::to_string(e));
    try {
      auto name=c.value("name",std::string("ToChat"));Tox_Err_Set_Info se;tox_self_set_name(tox,(const uint8_t*)name.data(),name.size(),&se);
      callbacks();save();worker=std::thread([this]{loop();});
    }catch(...){tox_kill(tox);tox=nullptr;throw;}
  }
  ~Node(){running=false;wake.notify_all();if(worker.joinable())worker.join();if(tox)tox_kill(tox);sodium_memzero(password.data(),password.size());}
  std::string chatId(uint32_t g){uint8_t id[TOX_GROUP_CHAT_ID_SIZE]={0};tox_group_get_chat_id(tox,g,id,nullptr);return hex(id,sizeof(id));}
  uint32_t groupNo(const std::string& id){std::vector<uint32_t> l(tox_group_get_group_list_size(tox));tox_group_get_group_list(tox,l.data());for(auto g:l)if(chatId(g)==id)return g;throw std::runtime_error("Unknown group");}
  std::string member(uint32_t g,uint32_t p){uint8_t k[TOX_PUBLIC_KEY_SIZE]={0};tox_group_peer_get_public_key(tox,g,p,k,nullptr);return hex(k,sizeof(k));}
  std::string nick(uint32_t g,uint32_t p){std::string s(tox_group_peer_get_name_size(tox,g,p,nullptr),'\0');tox_group_peer_get_name(tox,g,p,(uint8_t*)s.data(),nullptr);return s;}
  std::string selfName(){std::string s(tox_self_get_name_size(tox),'\0');tox_self_get_name(tox,(uint8_t*)s.data());return s.empty()?"ToChat":s;}
  json groups(){std::vector<uint32_t> l(tox_group_get_group_list_size(tox));tox_group_get_group_list(tox,l.data());json out=json::array();
    for(auto g:l){std::string s(tox_group_get_name_size(tox,g,nullptr),'\0');tox_group_get_name(tox,g,(uint8_t*)s.data(),nullptr);std::string t(tox_group_get_topic_size(tox,g,nullptr),'\0');tox_group_get_topic(tox,g,(uint8_t*)t.data(),nullptr);out.push_back({{"group",chatId(g)},{"name",t.empty()?s:t},{"founder",tox_group_self_get_role(tox,g,nullptr)==TOX_GROUP_ROLE_FOUNDER}});}return out;}
  void callbacks(){
    tox_callback_group_invite(tox,[](Tox*,uint32_t f,const uint8_t* d,size_t n,const uint8_t* name,size_t len,void* u){auto x=(Node*)u;x->emit({{"type","groupInvite"},{"peer",x->key(f)},{"invite",hex(d,n)},{"name",std::string((const char*)name,len)}});});
    tox_callback_group_peer_join(tox,[](Tox*,uint32_t g,uint32_t p,void* u){((Node*)u)->joined(g,p);});
    tox_callback_group_moderation(tox,[](Tox* t,uint32_t g,uint32_t,uint32_t target,Tox_Group_Mod_Event ev,void* u){auto x=(Node*)u;if(ev==TOX_GROUP_MOD_EVENT_KICK&&target==tox_group_self_get_peer_id(t,g,nullptr))x->emit({{"type","groupKicked"},{"group",x->chatId(g)}});});
    // Tox removes the member before delivering this callback; the peer ID is still available.
    tox_callback_group_peer_exit(tox,[](Tox*,uint32_t g,uint32_t p,Tox_Group_Exit_Type,const uint8_t*,size_t,const uint8_t*,size_t,void* u){((Node*)u)->departed(g,p);});
    tox_callback_group_self_join(tox,[](Tox*,uint32_t,void* u){((Node*)u)->save();});
    tox_callback_group_custom_private_packet(tox,[](Tox*,uint32_t g,uint32_t p,const uint8_t* d,size_t n,void* u){
      auto x=(Node*)u;
      try{x->privatePacket(g,p,d,n);}catch(const std::exception& e){x->emit({{"type","error"},{"message",e.what()}});}
    });
    tox_callback_group_custom_packet(tox,[](Tox*,uint32_t g,uint32_t p,const uint8_t* d,size_t n,void* u){if(n<2||d[0]!=160)return;auto x=(Node*)u;x->emit({{"type","groupPacket"},{"group",x->chatId(g)},{"member",x->member(g,p)},{"nick",x->nick(g,p)},{"data",std::string((const char*)d+1,n-1)}});});
    tox_callback_self_connection_status(tox,[](Tox*,Tox_Connection s,void* u){((Node*)u)->emit({{"type","selfConnection"},{"connection",(int)s}});});
    tox_callback_friend_connection_status(tox,[](Tox*,uint32_t f,Tox_Connection s,void* u){auto n=(Node*)u;if(s==TOX_CONNECTION_NONE){for(auto it=n->files.begin();it!=n->files.end();){if(it->first.first==f)it=n->files.erase(it);else ++it;}}n->emit({{"type","connection"},{"peer",n->key(f)},{"connection",(int)s}});});
    tox_callback_friend_request(tox,[](Tox*,const uint8_t* pk,const uint8_t* data,size_t len,void* u){((Node*)u)->emit({{"type","friendRequest"},{"peer",hex(pk,32)},{"message",std::string((const char*)data,len)}});});
    tox_callback_friend_name(tox,[](Tox*,uint32_t f,const uint8_t* data,size_t len,void* u){auto n=(Node*)u;n->emit({{"type","name"},{"peer",n->key(f)},{"name",std::string((const char*)data,len)}});});
    tox_callback_friend_lossless_packet(tox,[](Tox*,uint32_t f,const uint8_t* data,size_t len,void* u){if(len==34&&data[0]==161){((Node*)u)->fileSignal(f,data,len);return;}if(len<2||data[0]!=160)return;auto n=(Node*)u;n->emit({{"type","packet"},{"peer",n->key(f)},{"data",std::string((const char*)data+1,len-1)}});});
    tox_callback_file_recv(tox,[](Tox*,uint32_t f,uint32_t no,uint32_t kind,uint64_t size,const uint8_t* name,size_t len,void* u){
      auto n=(Node*)u;Tox_Err_File_Control e;
      if(kind!=TOX_FILE_KIND_DATA || size>1024ULL*1024*1024){tox_file_control(n->tox,f,no,TOX_FILE_CONTROL_CANCEL,&e);return;}
      auto filename=fs::u8path(std::string((const char*)name,len)).filename().u8string();if(filename.empty()||filename=="."||filename=="..")filename="file";
      std::array<uint8_t,TOX_FILE_ID_LENGTH> id{};
      Tox_Err_File_Get get_error;
      if(!tox_file_get_file_id(n->tox,f,no,id.data(),&get_error)){
        n->fail_file(f,no,"Cannot determine file ID");return;
      }
      Transfer tr;
      tr.inbound=true;tr.size=size;tr.name=filename;tr.file_id=hex(id.data(),id.size());
      n->emit({{"type","fileOffer"},{"peer",n->key(f)},{"number",no},{"name",filename},{"size",size},{"fileId",tr.file_id}});
      n->files[{f,no}]=std::move(tr);
    });
    tox_callback_file_recv_control(tox,[](Tox*,uint32_t f,uint32_t no,Tox_File_Control c,void* u){auto n=(Node*)u;auto it=n->files.find({f,no});if(it==n->files.end())return;
      if(c==TOX_FILE_CONTROL_CANCEL){
        const auto& t=it->second;
        const bool retry=t.inbound&&t.restart&&nowMs()-t.restart<30000;
        n->files.erase(it);n->emit({{"type",retry?"fileInterrupted":"fileCancelled"},{"peer",n->key(f)},{"number",no}});
      }else if(c==TOX_FILE_CONTROL_RESUME){
        it->second.accepted=true;it->second.activity=nowMs();it->second.probed=0;
        n->progress(f,no,it->second,it->second.done);
      }});
    tox_callback_file_chunk_request(tox,[](Tox*,uint32_t f,uint32_t no,uint64_t pos,size_t len,void* u){
      auto n=(Node*)u;auto it=n->files.find({f,no});if(it==n->files.end()||it->second.inbound)return;auto& tr=it->second;
      if(len==0){n->emit({{"type","fileDone"},{"peer",n->key(f)},{"number",no},{"path",tr.path.u8string()},{"inbound",false}});n->files.erase(it);return;}
      std::array<uint8_t, 1373> bytes;
      if(len>bytes.size()||pos>tr.size||len>tr.size-pos){n->fail_file(f,no,"Invalid file chunk");return;}
      auto& in=tr.io->stream;
      if(pos!=tr.read_position)in.seekg(static_cast<std::streamoff>(pos));
      in.read(reinterpret_cast<char*>(bytes.data()),len);
      if(static_cast<size_t>(in.gcount())!=len){n->fail_file(f,no,"Source file changed or is unreadable");return;}
      tr.read_position=pos+len;
      Tox_Err_File_Send_Chunk e;
      if(!tox_file_send_chunk(n->tox,f,no,pos,bytes.data(),len,&e)){
        if(e==TOX_ERR_FILE_SEND_CHUNK_SENDQ||e==TOX_ERR_FILE_SEND_CHUNK_FRIEND_NOT_CONNECTED)return;
        n->fail_file(f,no,tox_err_file_send_chunk_to_string(e));return;
      }
      n->last_chunk=std::chrono::steady_clock::now();
      if(tr.done==0&&pos>0)n->emit({{"type","fileResumed"},{"peer",n->key(f)},{"number",no},{"offset",pos}});
      n->progress(f,no,tr,tr.read_position);
    });
    tox_callback_file_recv_chunk(tox,[](Tox*,uint32_t f,uint32_t no,uint64_t pos,const uint8_t* data,size_t len,void* u){
      auto n=(Node*)u;auto it=n->files.find({f,no});if(it==n->files.end()||!it->second.accepted)return;auto& tr=it->second;
      if(len==0){
        auto& stream=tr.io->stream;
        stream.close();
        if(tr.done!=tr.size||stream.fail()){n->fail_file(f,no,"File incomplete or cannot be saved");return;}
        auto final=tr.path;
        if(!tr.verify_existing){
          final.replace_extension("");
          std::error_code ec;
          if(fs::exists(final,ec)||ec){n->fail_file(f,no,"Destination exists or cannot be checked");return;}
          fs::rename(tr.path,final,ec);
          if(ec){n->fail_file(f,no,"Cannot finalize received file");return;}
        }
        n->emit({{"type","fileDone"},{"peer",n->key(f)},{"number",no},{"path",final.u8string()},{"inbound",true}});
        n->files.erase(it);return;
      }
      if(pos!=tr.done||pos>tr.size||len>tr.size-pos){n->fail_file(f,no,"Invalid received file offset");return;}
      n->last_chunk=std::chrono::steady_clock::now();
      auto& stream=tr.io->stream;
      if(tr.verify_existing){
        char last;
        if(len!=1||!stream.get(last)||static_cast<uint8_t>(last)!=data[0]){
          n->fail_file(f,no,"Completed file does not match");return;
        }
      }else{
        stream.write(reinterpret_cast<const char*>(data),len);
        if(!stream){n->fail_file(f,no,"Cannot write received file");return;}
      }
      n->progress(f,no,tr,pos+len);
    });
  }
  json execute(const json& c){
    const auto op=c.at("op").get<std::string>();
    if(op=="info"){
      uint8_t address[TOX_ADDRESS_SIZE];tox_self_get_address(tox,address);uint8_t dht[32];tox_self_get_dht_id(tox,dht);
      json friends=json::array();std::vector<uint32_t> ids(tox_self_get_friend_list_size(tox));tox_self_get_friend_list(tox,ids.data());
      for(auto f:ids){Tox_Err_Friend_Query e;std::vector<uint8_t> name(tox_friend_get_name_size(tox,f,&e));tox_friend_get_name(tox,f,name.data(),&e);friends.push_back({{"peer",key(f)},{"name",std::string(name.begin(),name.end())},{"connection",(int)tox_friend_get_connection_status(tox,f,&e)}});}
      Tox_Err_Get_Port e;return {{"address",hex(address,sizeof(address))},{"dht",hex(dht,32)},{"port",tox_self_get_udp_port(tox,&e)},{"connection",(int)tox_self_get_connection_status(tox)},{"friends",friends},
        {"toxVersion",std::to_string(tox_version_major())+"."+std::to_string(tox_version_minor())+"."+std::to_string(tox_version_patch())}};
    }
    if(op=="bootstrap"){
      auto pk=unhex(c.at("key"),32);std::string host=c.at("host");uint16_t port=c.at("port");Tox_Err_Bootstrap e;
      bool ok=c.value("tcp",false)?tox_add_tcp_relay(tox,host.c_str(),port,pk.data(),&e):tox_bootstrap(tox,host.c_str(),port,pk.data(),&e);
      if(!ok)throw std::runtime_error("Bootstrap failed: "+std::to_string(e));return {{"ok",true}};
    }
    if(op=="add"){
      const auto address=unhex(c.at("address"),TOX_ADDRESS_SIZE);
      const auto msg=c.value("message",std::string("ToChat 好友请求"));
      Tox_Err_Friend_Add error;
      const auto friendNumber=tox_friend_add(tox,address.data(),reinterpret_cast<const uint8_t*>(msg.data()),msg.size(),&error);
      if(error==TOX_ERR_FRIEND_ADD_OK){
        save();
        return {{"peer",key(friendNumber)},{"status","requested"}};
      }
      if(error==TOX_ERR_FRIEND_ADD_ALREADY_SENT||error==TOX_ERR_FRIEND_ADD_SET_NEW_NOSPAM){
        const auto peer=hex(address.data(),TOX_PUBLIC_KEY_SIZE);
        const bool updated=error==TOX_ERR_FRIEND_ADD_SET_NEW_NOSPAM;
        if(updated)save();
        return {{"peer",key(friendNo(peer))},{"status",updated?"updated":"existing"}};
      }
      if(error==TOX_ERR_FRIEND_ADD_OWN_KEY)throw std::runtime_error("请输入对方的 Tox ID");
      if(error==TOX_ERR_FRIEND_ADD_BAD_CHECKSUM)throw std::runtime_error("Tox ID 校验失败，请重新复制完整地址");
      throw std::runtime_error(std::string("添加联系人失败：")+tox_err_friend_add_to_string(error));
    }
    if(op=="accept"){
      auto pk=unhex(c.at("peer"),32);Tox_Err_Friend_Add e;auto f=tox_friend_add_norequest(tox,pk.data(),&e);
      if(e==TOX_ERR_FRIEND_ADD_ALREADY_SENT)f=friendNo(c.at("peer"));else if(e!=TOX_ERR_FRIEND_ADD_OK)throw std::runtime_error("Accept friend failed");save();return {{"peer",key(f)}};
    }
    if(op=="name"){std::string name=c.at("name");Tox_Err_Set_Info e;if(!tox_self_set_name(tox,(const uint8_t*)name.data(),name.size(),&e))throw std::runtime_error("Invalid name");save();return {{"ok",true}};}
    if(op=="groupStartV2"){startGroup(c);return {{"ok",true}};}
    if(op=="groupReceiveV2"){receiveOffer(c);return {{"ok",true}};}
    if(op=="groupStopV2"){stopGroup(c.at("group"),c.at("id"));return {{"ok",true}};}
    if(op=="groups")return {{"groups",groups()}};
    if(op=="groupCreate"){const std::string name=c.at("name"),me=selfName();Tox_Err_Group_New e;
      auto g=tox_group_new(tox,TOX_GROUP_PRIVACY_STATE_PRIVATE,(const uint8_t*)name.data(),name.size(),(const uint8_t*)me.data(),me.size(),&e);
      if(e!=TOX_ERR_GROUP_NEW_OK)throw std::runtime_error("Create group failed");save();return {{"group",chatId(g)}};}
    if(op=="groupAccept"){const std::string h=c.at("invite"),me=selfName();auto d=unhex(h,h.size()/2);Tox_Err_Group_Invite_Accept e;
      auto g=tox_group_invite_accept(tox,friendNo(c.at("peer")),d.data(),d.size(),(const uint8_t*)me.data(),me.size(),nullptr,0,&e);
      if(e!=TOX_ERR_GROUP_INVITE_ACCEPT_OK)throw std::runtime_error("Accept invite failed");save();return {{"group",chatId(g)}};}
    if(op=="groupInvite"){if(!tox_group_invite_friend(tox,groupNo(c.at("group")),friendNo(c.at("peer")),nullptr))throw std::runtime_error("Invite failed");return {{"ok",true}};}
    if(op=="groupSend"){const std::string data=c.at("data");std::vector<uint8_t> b={160};b.insert(b.end(),data.begin(),data.end());
      Tox_Err_Group_Send_Custom_Packet error;
      if(!tox_group_send_custom_packet(tox,groupNo(c.at("group")),true,b.data(),b.size(),&error)){
        if(error==TOX_ERR_GROUP_SEND_CUSTOM_PACKET_DISCONNECTED)throw std::runtime_error("群聊连接已中断，请稍后重试");
        if(error==TOX_ERR_GROUP_SEND_CUSTOM_PACKET_FAIL_SEND)throw std::runtime_error("群聊发送队列暂不可用，请稍后重试");
        throw std::runtime_error(std::string("群聊发送失败：")+tox_err_group_send_custom_packet_to_string(error));
      }
      return {{"ok",true}};}
    if(op=="groupRename"){const std::string n=c.at("name");if(!tox_group_set_topic(tox,groupNo(c.at("group")),(const uint8_t*)n.data(),n.size(),nullptr))throw std::runtime_error("Rename failed");save();return {{"ok",true}};}
    if(op=="groupKick"){auto g=groupNo(c.at("group"));uint32_t p=c.at("pid");if(member(g,p)!=c.at("member").get<std::string>()||!tox_group_kick_peer(tox,g,p,nullptr))throw std::runtime_error("Kick failed");save();return {{"ok",true}};}
    if(op=="groupLeave"){if(!tox_group_leave(tox,groupNo(c.at("group")),nullptr,0,nullptr))throw std::runtime_error("Leave failed");stopGroup(c.at("group"),"");save();return {{"ok",true}};}
    auto f=friendNo(c.at("peer"));
    if(op=="remove"){
      Tox_Err_Friend_Delete e;
      if(!tox_friend_delete(tox,f,&e))throw std::runtime_error("Remove failed");
      auto file=files.lower_bound({f,0});
      while(file!=files.end()&&file->first.first==f)file=files.erase(file);
      save();return {{"ok",true}};
    }
    if(op=="send"){
      std::string data=c.at("data");if(data.size()>1372)throw std::runtime_error("Packet exceeds Tox limit");std::vector<uint8_t> b={160};b.insert(b.end(),data.begin(),data.end());Tox_Err_Friend_Custom_Packet e;
      if(!tox_friend_send_lossless_packet(tox,f,b.data(),b.size(),&e))throw std::runtime_error("Send failed: "+std::to_string(e));return {{"ok",true}};
    }
    if(op=="sendFile"){
      auto p=fs::u8path(c.at("path").get<std::string>());
      if(!fs::is_regular_file(p))throw std::runtime_error("File does not exist");
      const auto size=fs::file_size(p);
      if(size>1024ULL*1024*1024)throw std::runtime_error("File exceeds 1 GiB");
      const auto stamp=std::to_string(static_cast<int64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(fs::last_write_time(p).time_since_epoch()).count()));
      if(c.contains("fileId")&&(c.at("size")!=size||c.at("sourceStamp")!=stamp)){
        throw std::runtime_error("Original file changed; send it as a new attachment");
      }
      const auto name=c.value("name",p.filename().u8string());
      if(name.empty()||name.size()>255||name.find('/')!=std::string::npos||name.find('\\')!=std::string::npos){
        throw std::runtime_error("Invalid filename");
      }
      std::vector<uint8_t> id(TOX_FILE_ID_LENGTH);
      if(c.contains("fileId"))id=unhex(c.at("fileId"),TOX_FILE_ID_LENGTH);
      else randombytes_buf(id.data(),id.size());
      Transfer tr;
      tr.activity=nowMs();tr.path=p;tr.size=size;tr.name=name;tr.file_id=hex(id.data(),id.size());
      tr.io=std::make_unique<FileStream>(p,std::ios::in);
      Tox_Err_File_Send e;
      const auto no=tox_file_send(tox,f,TOX_FILE_KIND_DATA,size,id.data(),reinterpret_cast<const uint8_t*>(name.data()),name.size(),&e);
      if(e!=TOX_ERR_FILE_SEND_OK)throw std::runtime_error("Send file failed: "+std::to_string(e));
      const auto file_id=tr.file_id;
      files[{f,no}]=std::move(tr);
      return {{"number",no},{"name",name},{"size",size},{"fileId",file_id},{"sourceStamp",stamp}};
    }
    uint32_t no=c.at("number");
    auto it=files.find({f,no});
    if(it==files.end())throw std::runtime_error("Transfer no longer exists");
    Tox_Err_File_Control e;
    if(op=="acceptFile"){
      auto& tr=it->second;
      if(!tr.inbound||tr.accepted)throw std::runtime_error("Invalid transfer state");
      const auto final=fs::u8path(c.at("path").get<std::string>());
      auto part=final;part+=".part";
      const bool resume=c.value("resume",false);
      const bool verify=fs::exists(final);
      uint64_t offset=0;
      std::unique_ptr<FileStream> io;
      if(verify){
        if(!resume||!fs::is_regular_file(fs::symlink_status(final))||fs::file_size(final)!=tr.size){
          throw std::runtime_error("Destination exists");
        }
        offset=tr.size?tr.size-1:0;
        io=std::make_unique<FileStream>(final,std::ios::in);
        if(!io->stream.seekg(static_cast<std::streamoff>(offset)))throw std::runtime_error("Cannot verify received file");
      }else{
        fs::create_directories(final.parent_path());
        const bool partial=fs::exists(part);
        if(partial){
          if(!resume||!fs::is_regular_file(fs::symlink_status(part)))throw std::runtime_error("Partial file exists");
          offset=fs::file_size(part);
          if(offset>tr.size)throw std::runtime_error("Invalid partial file size");
          // Tox requires seek positions to be strictly before EOF.
          if(offset==tr.size&&offset>0){--offset;fs::resize_file(part,offset);}
        }
        io=std::make_unique<FileStream>(part,std::ios::out|(partial?std::ios::app:std::ios::trunc));
      }
      if(offset>0){
        Tox_Err_File_Seek seek_error;
        if(!tox_file_seek(tox,f,no,offset,&seek_error))throw std::runtime_error("Cannot seek to saved file position");
      }
      if(!tox_file_control(tox,f,no,TOX_FILE_CONTROL_RESUME,&e))throw std::runtime_error("Resume transfer failed");
      tr.path=verify?final:part;tr.io=std::move(io);tr.done=offset;
      tr.accepted=true;tr.verify_existing=verify;
      return {{"ok",true},{"offset",offset}};
    }
    if(op=="cancelFile"){if(!tox_file_control(tox,f,no,TOX_FILE_CONTROL_CANCEL,&e))throw std::runtime_error("暂时无法取消，请重试");files.erase(it);return {{"ok",true}};}
    throw std::runtime_error("Unknown operation");
  }
  void loop(){
    while(running){
      std::deque<std::shared_ptr<Task>> batch;{std::lock_guard<std::mutex> l(mutex);batch.swap(tasks);}
      for(auto& t:batch){try{t->response.set_value(execute(t->command));}catch(const std::exception& e){t->response.set_value({{"error",e.what()}});}}
      try{tox_iterate(tox,this);checkFiles();pumpTransfers();}catch(const std::exception& e){emit({{"type","error"},{"message",e.what()}});}
      const bool transferring=!uploads.empty()||!downloadsV2.empty()||std::chrono::steady_clock::now()-last_chunk<std::chrono::seconds(1);
      const auto interval=std::chrono::milliseconds(transferring?2u:tox_iteration_interval(tox));
      std::unique_lock<std::mutex> l(mutex);
      wake.wait_for(l,interval,[this]{return !running||!tasks.empty();});
    }
    for(auto& [k,r]:downloadsV2)try{checkpoint(r);}catch(...){}
    try{save();}catch(const std::exception& e){emit({{"type","error"},{"message",e.what()}});}
    std::lock_guard<std::mutex> l(mutex);for(auto& t:tasks)t->response.set_value({{"error","Node stopped"}});tasks.clear();
  }
};
void* tc_create(const char* config){try{if(sodium_init()<0)throw std::runtime_error("sodium_init failed");return new Node(json::parse(config));}catch(const std::exception& e){last_error=e.what();return nullptr;}}
const char* tc_last_error(){return last_error.c_str();}
char* tc_call(void* node,const char* command){try{auto n=(Node*)node;if(!n||!n->running)throw std::runtime_error("Node stopped");auto task=std::make_shared<Task>();task->command=json::parse(command);auto future=task->response.get_future();{std::lock_guard<std::mutex> l(n->mutex);n->tasks.push_back(task);}n->wake.notify_one();return result(future.get());}catch(const std::exception& e){return result({{"error",e.what()}});}}
char* tc_poll(void* node){auto n=(Node*)node;json events=json::array();std::lock_guard<std::mutex> l(n->mutex);while(!n->events.empty()&&events.size()<256){events.push_back(std::move(n->events.front()));n->events.pop_front();}return result(events);}
void tc_free(char* p){delete[] p;}
void tc_destroy(void* p){delete (Node*)p;}
