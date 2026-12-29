// Included inside Node. All state belongs to the tox worker thread.
// Private reliable packets: 0xa2, type, UUID (16 bytes), optional payload.
// DATA adds a big-endian chunk index, leaving 480 bytes before tox fragments.
using Bytes = std::vector<uint8_t>;
using Millis = int64_t;
static Millis nowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
}
static constexpr int block = 480, maxGroupBytes = 5*1024*1024, windowLimit = 384;
enum Wire : uint8_t { probe=1, capable, offer, dataFrame, report, complete, resetFile };
static void put16(Bytes& v,int n){v.push_back(n>>8);v.push_back(n&255);}
static int get16(const uint8_t* b){return int(b[0])*256+b[1];}
static Bytes frame(Wire t,const std::string& id) {
  std::string compact;
  for(char c:id)if(c!='-')compact+=c;
  auto v=unhex(compact,16);
  v.insert(v.begin(),{0xa2,static_cast<uint8_t>(t)});
  return v;
}
static std::string uuid(const uint8_t* b) {
  auto s=hex(b,16);
  for(auto& c:s)if(c>='A'&&c<='F')c+='a'-'A';
  return s.substr(0,8)+"-"+s.substr(8,4)+"-"+s.substr(12,4)+"-"+s.substr(16,4)+"-"+s.substr(20);
}
static std::string digest(const Bytes& bytes) {
  uint8_t sum[crypto_hash_sha256_BYTES];
  crypto_hash_sha256(sum,bytes.data(),bytes.size());
  return hex(sum,sizeof(sum));
}
static Bytes readGroup(const fs::path& file,size_t size) {
  if(!size||size>maxGroupBytes||!fs::is_regular_file(fs::symlink_status(file))||fs::file_size(file)!=size)
    throw std::runtime_error("群文件缺失或长度不符");
  Bytes bytes(size);
  if(!std::ifstream(file,std::ios::binary).read((char*)bytes.data(),size))throw std::runtime_error("群文件读取失败");
  return bytes;
}
struct Destination {
  bool capable=false,finished=false,ready=false;
  int base=0,window=64,link=0;
  Millis last=0,hello=0;
  std::map<int,Millis> inFlight;
  std::set<int> received;
};
struct Sending {
  std::string group,id,name,hash;
  Bytes bytes;
  std::map<std::string,Destination> peers;
  bool negotiated=false;
  Millis probeSince=0,updated=0,notice=0;
  int retries=0,pressure=0;
  size_t cursor=0;
};
struct Receiving {
  std::string group,id,member,name,hash,local,nick;
  fs::path part,mapFile,final;
  std::fstream io;
  Bytes bits;
  int size=0,base=0,count=0,dirty=0,link=0;
  Millis last=0,ack=0,saved=0,notice=0;
};
std::map<std::string,Sending> uploads;
std::map<std::string,Receiving> downloadsV2;
std::map<std::string,std::map<std::string,uint32_t>> groupPeers;

void joined(uint32_t g,uint32_t p) {
  const auto group=chatId(g),m=member(g,p);
  groupPeers[group][m]=p;
  emit({{"type","groupJoin"},{"group",group},{"member",m},{"nick",nick(g,p)},{"pid",p}});
}
void departed(uint32_t g,uint32_t p) {
  auto group=chatId(g);
  auto& peers=groupPeers[group];
  for(auto i=peers.begin();i!=peers.end();){
    if(i->second!=p){++i;continue;}
    for(auto& [key,s]:uploads)if(s.group==group&&s.peers.count(i->first)){
      auto& d=s.peers.at(i->first);d.ready=false;d.hello=0;d.link=0;d.inFlight.clear();
    }
    i=peers.erase(i);
  }
  emit({{"type","groupExit"},{"group",group},{"pid",p}});
}
bool transmit(uint32_t g,uint32_t p,const Bytes& v) {
  return v.size()<=500 && tox_group_send_custom_private_packet(tox,g,p,true,v.data(),v.size(),nullptr);
}
void startGroup(const json& c) {
  const auto id=c.at("id").get<std::string>(),group=c.at("group").get<std::string>();
  groupNo(group);
  if(uploads.count(id))return;
  if(uploads.size()>=4)throw std::runtime_error("群文件发送队列已满");
  Sending s;
  s.id=id;s.group=group;s.name=c.at("name");s.updated=nowMs();
  if(s.name.empty()||s.name.size()>255||id.size()!=36)throw std::runtime_error("群文件元数据错误");
  frame(probe,id);
  s.bytes=readGroup(fs::u8path(c.at("path").get<std::string>()),c.at("size").get<size_t>());
  s.hash=digest(s.bytes);
  s.negotiated=c.value("v2",false);
  for(const auto& m:c.at("recipients"))s.peers[m.get<std::string>()].capable=s.negotiated;
  for(const auto& m:c.at("confirmed"))if(s.peers.count(m.get<std::string>()))s.peers.at(m.get<std::string>()).finished=true;
  if(s.peers.empty())throw std::runtime_error("没有接收成员");
  uploads.emplace(id,std::move(s));
}
static void checkpoint(Receiving& r) {
  if(!r.dirty)return;
  r.io.flush();
  if(!r.io)throw std::runtime_error("群文件写入失败");
  // A partial bitmap is ignored on restart. Final SHA-256 protects against a torn write.
  std::ofstream out(r.mapFile,std::ios::binary|std::ios::trunc);
  out<<r.hash;
  out.write((const char*)r.bits.data(),r.bits.size());out.close();
  if(!out)throw std::runtime_error("群文件断点保存失败");
  r.saved=nowMs();r.dirty=0;
}
void acknowledge(Receiving& r,uint32_t g,uint32_t p) {
  auto v=frame(report,r.id);put16(v,r.base);
  for(int i=r.base;i<(int)r.bits.size()&&i<r.base+windowLimit;i+=8){
    uint8_t mask=0;
    for(int j=0;j<8&&i+j<(int)r.bits.size();j++)mask|=r.bits[i+j]<<j;
    v.push_back(mask);
  }
  if(transmit(g,p,v))r.ack=nowMs();
}
void incomingNotice(Receiving& r,bool done) {
  r.notice=nowMs();
  emit({{"type",done?"groupReady":"groupReceiving"},{"group",r.group},{"member",r.member},
        {"nick",r.nick},{"id",r.id},{"local",r.local},{"name",r.name},{"path",r.final.u8string()},
        {"size",r.size},{"done",std::min(r.size,r.count*block)},{"connection",r.link}});
}
void receiveOffer(const json& c) {
  const auto group=c.at("group").get<std::string>(),m=c.at("member").get<std::string>(),id=c.at("id").get<std::string>();
  const auto g=groupNo(group);
  if(!groupPeers[group].count(m))return;
  const auto p=groupPeers.at(group).at(m);
  if(member(g,p)!=m)return;
  const auto key=group+m+id;
  if(c.value("have",false)){
    transmit(g,p,frame(complete,id));
    downloadsV2.erase(key);
    return;
  }
  if(downloadsV2.count(key)){
    auto& existing=downloadsV2.at(key);
    if(c.at("hash")==existing.hash&&c.at("size")==existing.size&&c.at("name")==existing.name){
      existing.link=tox_group_peer_get_connection_status(tox,g,p,nullptr);
      acknowledge(existing,g,p);
    }
    return;
  }
  if(downloadsV2.size()>=4)return;
  Receiving r;
  r.group=group;r.member=m;r.nick=nick(g,p);r.id=id;r.local=c.at("local");r.name=c.at("name");
  r.hash=c.at("hash");r.size=c.at("size");
  if(r.size<=0||r.size>maxGroupBytes||r.hash.size()!=64)return;
  r.final=fs::u8path(c.at("path").get<std::string>());
  r.part=r.final;r.part+=".part";r.mapFile=r.part;r.mapFile+=".map";
  r.bits.resize((r.size+block-1)/block);
  r.last=r.saved=nowMs();r.link=tox_group_peer_get_connection_status(tox,g,p,nullptr);
  if(fs::exists(r.final)){
    if(digest(readGroup(r.final,r.size))==r.hash){r.count=(int)r.bits.size();incomingNotice(r,true);}
    return;
  }
  if(fs::is_symlink(fs::symlink_status(r.part))||fs::is_symlink(fs::symlink_status(r.mapFile)))return;
  if(fs::exists(r.part)&&fs::exists(r.mapFile)&&fs::file_size(r.mapFile)==64+r.bits.size()){
    auto saved=readGroup(r.mapFile,64+r.bits.size());
    if(std::string(saved.begin(),saved.begin()+64)==r.hash){
      for(size_t i=0;i<r.bits.size();++i)if(saved[64+i]==1){r.bits[i]=1;r.count++;}
      while(r.base<(int)r.bits.size()&&r.bits[r.base])r.base++;
    }
  }
  if(r.count&&fs::file_size(r.part)>size_t(r.size)){
    std::fill(r.bits.begin(),r.bits.end(),0);r.count=r.base=0;
  }
  if(r.base==(int)r.bits.size()){r.bits.back()=0;r.base--;r.count--;}
  if(!r.count){std::ofstream init(r.part,std::ios::binary|std::ios::trunc);}
  r.io.open(r.part,std::ios::binary|std::ios::in|std::ios::out);
  if(!r.io)throw std::runtime_error("无法创建群文件");
  auto& file=downloadsV2.emplace(key,std::move(r)).first->second;
  incomingNotice(file,false);acknowledge(file,g,p);
}
void receiveData(Receiving& r,uint32_t g,uint32_t p,int i,const uint8_t* d,int n) {
  if(i>=(int)r.bits.size()||n!=std::min(block,r.size-i*block)||i>=r.base+windowLimit)return;
  r.last=nowMs();
  if(r.bits[i]){if(r.last-r.ack>=100)acknowledge(r,g,p);return;}
  if(r.io.tellp()!=std::streampos(i*block))r.io.seekp(i*block);
  r.io.write((const char*)d,n);
  if(!r.io)throw std::runtime_error("群文件写入失败");
  r.bits[i]=1;r.count++;r.dirty++;
  while(r.base<(int)r.bits.size()&&r.bits[r.base])r.base++;
  if(r.count==(int)r.bits.size()){
    r.io.close();
    if(!r.io||digest(readGroup(r.part,r.size))!=r.hash){
      fs::remove(r.mapFile);fs::remove(r.part);transmit(g,p,frame(resetFile,r.id));
      throw std::runtime_error("群文件校验失败，重新请求");
    }
    if(fs::exists(r.final))throw std::runtime_error("群文件已存在");
    fs::rename(r.part,r.final);
    std::error_code ec;fs::remove(r.mapFile,ec);
    incomingNotice(r,true);return;
  }
  if(r.dirty>=512||r.last-r.saved>=750)checkpoint(r);
  if(r.count%32==0||r.last-r.ack>=50)acknowledge(r,g,p);
  if(r.last-r.notice>=500)incomingNotice(r,false);
}
void privatePacket(uint32_t g,uint32_t p,const uint8_t* b,size_t n) {
  if(n<18||n>500||b[0]!=0xa2)return;
  const auto group=chatId(g),m=member(g,p),id=uuid(b+2);
  if(!groupPeers[group].count(m)||groupPeers[group].at(m)!=p)return;
  const auto type=b[1];const auto now=nowMs();
  if(type==probe){transmit(g,p,frame(capable,id));return;}
  if(type==offer){
    if(n<=54||n>309)return;
    const int size=get16(b+18)*65536u+get16(b+20);
    if(size<=0||size>maxGroupBytes)return;
    emit({{"type","groupOffer"},{"id",id},{"group",group},{"member",m},{"nick",nick(g,p)},
          {"hash",hex(b+22,32)},{"size",size},{"name",std::string((const char*)b+54,n-54)}});
    return;
  }
  if(type==dataFrame&&n>20){
    auto i=downloadsV2.find(group+m+id);
    if(i==downloadsV2.end())return;
    try{
      auto& r=i->second;
      receiveData(r,g,p,get16(b+18),b+20,(int)n-20);
      if(r.count==(int)r.bits.size())downloadsV2.erase(i);
    }catch(...){downloadsV2.erase(i);throw;}
    return;
  }
  auto it=uploads.find(id);
  if(it==uploads.end()||it->second.group!=group)return;
  auto& s=it->second;
  if(!s.peers.count(m))return;
  auto& a=s.peers.at(m);
  if(a.finished)return;
  if(type==capable){a.capable=true;return;}
  if(!s.negotiated||!a.hello)return;
  if(type==complete){
    a.finished=true;a.inFlight.clear();s.notice=0;s.updated=now;return;
  }
  if(type==resetFile){
    a=Destination{};a.capable=true;s.retries++;return;
  }
  if(type!=report||n<20||n>20+windowLimit/8)return;
  const int base=get16(b+18),total=(int(s.bytes.size())+block-1)/block;
  if(base>=total||n!=20u+(std::min(windowLimit,total-base)+7)/8)return;
  const bool advanced=base>a.base;
  const auto oldCount=a.base+a.received.size();
  if(!a.ready||advanced)s.updated=now;
  a.ready=true;a.last=now;a.base=base;a.received.clear();
  for(int i=0;i<std::min(windowLimit,total-base);i++)
    if(b[20+i/8]&(1<<(i%8)))a.received.insert(base+i);
  for(auto j=a.inFlight.begin();j!=a.inFlight.end();)
    if(j->first<base||a.received.count(j->first))j=a.inFlight.erase(j);else ++j;
  if(a.base+a.received.size()>oldCount)s.updated=now;
  if(advanced)a.window=std::min(windowLimit,a.window+12);
}
void sendWindow(Sending& s,Destination& a,uint32_t g,uint32_t p,Millis now,int& budget) {
  if(!a.ready||now-a.last>=3000){
    if(now-a.hello<1500)return;
    auto v=frame(offer,s.id);put16(v,int(s.bytes.size())>>16);put16(v,int(s.bytes.size()));
    auto hash=unhex(s.hash,32);
    v.insert(v.end(),hash.begin(),hash.end());v.insert(v.end(),s.name.begin(),s.name.end());
    if(transmit(g,p,v)){a.hello=now;a.link=tox_group_peer_get_connection_status(tox,g,p,nullptr);}
    return;
  }
  const int total=(int(s.bytes.size())+block-1)/block;
  int burst=std::min(budget,16);
  for(int i=a.base;i<std::min(total,a.base+a.window)&&burst>0;i++){
    if(a.received.count(i))continue;
    auto last=a.inFlight.find(i);
    if(last!=a.inFlight.end()&&now-last->second<1500)continue;
    auto v=frame(dataFrame,s.id);put16(v,i);
    auto begin=s.bytes.begin()+i*block;
    v.insert(v.end(),begin,begin+std::min(block,int(s.bytes.size())-i*block));
    if(!transmit(g,p,v)){
      a.window=std::max(16,a.window/2);s.pressure++;break;
    }
    if(last!=a.inFlight.end()){
      a.window=std::max(16,a.window/2);s.retries++;
    }
    a.inFlight[i]=now;
    --burst;--budget;
  }
}
bool pumpUpload(Sending& s,Millis now,int& budget) {
  const auto g=groupNo(s.group);
  auto& online=groupPeers[s.group];
  bool all=true;
  for(auto& [m,a]:s.peers){
    if(s.negotiated||a.finished||a.capable)continue;
    all=false;
    if(!online.count(m)||now-a.hello<800)continue;
    auto p=online.at(m);
    if(member(g,p)==m&&transmit(g,p,frame(probe,s.id))){
      if(!s.probeSince)s.probeSince=now;
      a.hello=now;
    }
  }
  if(!all&&s.probeSince&&now-s.probeSince>4000){
    // Use V2 for the known recipients if only disconnected peers are pending.
    // Never switch a negotiated job back to a whole-file broadcast.
    all=std::none_of(s.peers.begin(),s.peers.end(),[&](const auto& entry){
      return !entry.second.capable&&online.count(entry.first);
    });
  }
  if(!s.negotiated&&all){
    s.negotiated=true;s.notice=0;
    for(auto& [m,a]:s.peers)a.hello=0;
  }
  // A departing recipient must not force the remaining members onto broadcast.
  if(!s.negotiated&&s.probeSince&&now-s.probeSince>4000&&
     std::any_of(s.peers.begin(),s.peers.end(),[&](const auto& entry){
       return !entry.second.capable&&entry.second.hello&&online.count(entry.first);
     })){
    emit({{"type","groupLegacy"},{"group",s.group},{"id",s.id}});return true;
  }
  if(s.negotiated){
    auto it=s.peers.begin();
    std::advance(it,s.cursor%s.peers.size());
    for(size_t n=0;n<s.peers.size()&&budget>0;n++){
      const auto& m=it->first;
      if(!it->second.finished&&online.count(m)&&member(g,online.at(m))==m)
        sendWindow(s,it->second,g,online.at(m),now,budget);
      if(++it==s.peers.end())it=s.peers.begin();
      s.cursor=(s.cursor+1)%s.peers.size();
    }
  }
  if(now-s.notice<500&&now-s.updated<=600000)return false;
  json confirmed=json::array(),details=json::array();
  int64_t sum=0;
  for(auto& [m,a]:s.peers){
    const bool connected=online.count(m)&&member(g,online.at(m))==m;
    if(a.finished)confirmed.push_back(m);

    const int done=a.finished?int(s.bytes.size()):std::min(int(s.bytes.size())-1,(a.base+int(a.received.size()))*block);
    sum+=done;
    if(now-s.notice>=500||a.finished){
      if(connected)a.link=tox_group_peer_get_connection_status(tox,g,online.at(m),nullptr);
      details.push_back({{"member",m},{"done",done},{"connection",connected?a.link:0},{"received",a.finished}});
    }
  }
  const bool finished=confirmed.size()==s.peers.size(),expired=now-s.updated>600000;
  if(finished||expired||now-s.notice>=500){
    s.notice=now;
    emit({{"type","groupUpload"},{"id",s.id},{"group",s.group},{"confirmed",confirmed},{"v2",s.negotiated},
          {"retries",s.retries},{"pressure",s.pressure},{"members",details},{"done",sum/s.peers.size()},
          {"status",finished?"complete":expired?(confirmed.empty()?"interrupted":"group-partial"):"transferring"}});
  }
  return finished||expired;
}
Millis lastPump=0;
void pumpTransfers() {
  const auto now=nowMs();
  if(now-lastPump<4)return;
  lastPump=now;
  const int share=uploads.empty()?0:std::max(12,48/int(uploads.size()));
  for(auto i=uploads.begin();i!=uploads.end();){
    try{
      int budget=share;
      if(pumpUpload(i->second,now,budget))i=uploads.erase(i);else ++i;
    }catch(const std::exception& e){
      emit({{"type","groupUpload"},{"id",i->first},{"group",i->second.group},{"status","interrupted"},
            {"confirmed",json::array()},{"members",json::array()},{"done",0}});
      i=uploads.erase(i);
    }
  }
  for(auto i=downloadsV2.begin();i!=downloadsV2.end();){
    auto& r=i->second;
    try{
      if(r.dirty&&now-r.last>=300)checkpoint(r);
      if(now-r.last>120000){i=downloadsV2.erase(i);continue;}
      if(now-r.ack>=120&&now-r.last<3000&&groupPeers[r.group].count(r.member)){
        auto g=groupNo(r.group),p=groupPeers[r.group].at(r.member);
        if(member(g,p)==r.member)acknowledge(r,g,p);
      }
      ++i;
    }catch(const std::exception& e){emit({{"type","error"},{"message",e.what()}});i=downloadsV2.erase(i);}
  }
}
void stopGroup(const std::string& group,const std::string& id) {
  for(auto i=uploads.begin();i!=uploads.end();)
    if(i->second.group==group&&(id.empty()||i->first==id))i=uploads.erase(i);else ++i;
  if(id.empty()){
    groupPeers.erase(group);
    for(auto i=downloadsV2.begin();i!=downloadsV2.end();){
      if(i->second.group!=group){++i;continue;}
      auto& r=i->second;r.io.close();std::error_code ec;
      fs::remove(r.part,ec);fs::remove(r.mapFile,ec);i=downloadsV2.erase(i);
    }
  }
}
