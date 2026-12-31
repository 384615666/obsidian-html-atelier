import {DraftRecordV2,sealDraftRecord,verifyDraftRecord} from './record';
import {fingerprint} from '../core/fingerprint';

// DraftStore（报告 §12.5/D0-05）：
// - 目录后端是首选；adapter 能力（mkdir/exists/remove/list）可选，缺失时降级为直接写+读回校验；
// - 写入流程：临时文件 → 读回校验 checksum → 写正式文件；正式文件损坏(撕裂写)时
//   loadDraft 回退读取最近一份通过校验的 <final>.tmp——两份副本中取 revision 较新的有效者
//   （audit/drafts 2.1/2.2:不可让唯一好副本随正式写一起丢失）；
// - 旧 revision 拒绝写入：磁盘上已有更高 revision 时拒绝本次写入，
//   防止防抖快照与关闭时 flush 乱序落地(audit/drafts 2.6/F25)；
// - 设备命名空间：文件名含设备标识与路径哈希；记录内完整路径校验身份，检测哈希碰撞。
export interface DraftAdapter {
 exists?:(path:string)=>Promise<boolean>;
 mkdir?:(path:string)=>Promise<void>;
 read:(path:string)=>Promise<string>;
 write:(path:string,data:string)=>Promise<void>;
 remove?:(path:string)=>Promise<void>;
 list?:(path:string)=>Promise<string[]|{files:string[]; folders:string[]}>;
}

export interface DraftEntryMeta {filePath:string; record:DraftRecordV2; origin:'local'|'other-device'|'copy'}
export type DraftListResult={records:DraftEntryMeta[]; broken:string[]}

// 文件名只允许文件系统安全字符。fingerprint 的输出形如 "<8位hex><8位hex>:<长度>",
// 其中的 ':' 在 Windows 上是 NTFS 备用数据流分隔符:写入 success 但磁盘上只留下
// 0 字节的基名条目,于是 listDrafts 的 .json 过滤永远不命中、removeDraft 删不掉、
// 同一文件的不同 revision 还会共用同一条数据流。因此哈希段只保留十六进制字符;
// 双段固定宽度,去掉分隔符后仍可无损区分。
const encodeFileName=(filePath:string,deviceId:string):string=>{
 const hash=fingerprint(`${deviceId}\u0000${filePath}`).replace(/[^0-9a-f]/g,'');
 const safeDevice=deviceId.replace(/[^A-Za-z0-9_-]/g,'').slice(0,16)||'dev';
 return `${safeDevice}-${hash}.json`;
};

function isNotFound(error:unknown){
 if(!error||typeof error!=='object')return false;
 const {code,name,message}=error as {code?:unknown;name?:unknown;message?:unknown};
 if(typeof code==='string')return code==='ENOENT';
 return name==='NotFoundError'||typeof message==='string'&&/^(?:ENOENT|(?:file )?not found|no such file or directory)(?::|$)/i.test(message);
}

export class DraftStore {
 constructor(private adapter:DraftAdapter,private dir:string,private deviceId:string){}

 private fileName(filePath:string){return encodeFileName(filePath,this.deviceId);}
 private fullPath(fileName:string){return `${this.dir}/${fileName}`;}

 async ensureDir():Promise<void> {
  if(!this.adapter.mkdir)return;
  try{
   if(this.adapter.exists&&!await this.adapter.exists(this.dir))await this.adapter.mkdir(this.dir);
  }catch{ // 目录探测失败时仍尝试写入，由写入错误上报
  }
 }

 // 同一路径上的检查、临时写、正式写和删除必须作为整体串行;改名一次占住新旧两条队列,
 // 防止 A→B→A 时迟到的清理删掉新的 A。失败只传给本次调用者,不阻断后续重试。
 private tails=new Map<string,Promise<void>>();
 private async sequence<T>(paths:string[],run:()=>Promise<T>):Promise<T>{
  const next=Promise.all(paths.map(p=>this.tails.get(p)??Promise.resolve())).then(run);
  const tail=next.then(()=>{},()=>{});
  for(const p of paths)this.tails.set(p,tail);
  try{return await next;}
  finally{for(const p of paths)if(this.tails.get(p)===tail)this.tails.delete(p);}
 }

 private change(filePath:string,renamedFrom:string|undefined,update:()=>Promise<void>){
  const from=renamedFrom!==filePath?renamedFrom:undefined;
  return this.sequence(from?[filePath,from]:[filePath],async()=>{
   await update();
   if(from)await this.removeFiles(from); // 新路径写入失败时保留旧路径的可恢复副本
  });
 }

 async saveDraft(record:Omit<DraftRecordV2,'checksum'>,renamedFrom?:string):Promise<void> {
  const sealed=sealDraftRecord(record);
  if(sealed.deviceId!==this.deviceId)throw new Error('草稿 deviceId 与存储命名空间不一致');
  return this.change(sealed.filePath,renamedFrom,()=>this.writeDraft(sealed));
 }

 private async writeDraft(sealed:DraftRecordV2):Promise<void>{
  await this.ensureDir();
  const name=this.fileName(sealed.filePath);
  const final=this.fullPath(name);
  const temp=`${final}.tmp`;
  // 旧 revision 防护(audit/drafts 2.6):磁盘上已有更新 revision 时拒绝本次写入。
  const existing=await this.readNameBest(name,sealed.filePath,true);
  if(existing&&existing.revision>sealed.revision)
   throw new Error(`草稿写入被拒绝:磁盘上已有更新 revision(${existing.revision} > ${sealed.revision})`);
  const text=JSON.stringify(sealed);
  await this.adapter.write(temp,text);
  // 写临时 → 读回校验 → 更新正式文件
  let roundTrip:DraftRecordV2|null=null;
  try{roundTrip=verifyDraftRecord(JSON.parse(await this.adapter.read(temp)));}
  catch{roundTrip=null;}
  if(!roundTrip||roundTrip.checksum!==sealed.checksum)
   throw new Error('草稿临时文件校验失败，保留上一份有效快照');
  await this.adapter.write(final,text);
  // 适配器可能在写入不完整时仍返回成功。验证正式副本后才能删除唯一的好副本。
  if(await this.adapter.read(final)!==text)throw new Error('草稿正式文件校验失败,保留临时副本');
  if(this.adapter.remove)await this.adapter.remove(temp).catch(()=>{});
 }

 // 同一份草稿可能同时存在正式文件与 .tmp(写正式文件失败/中断的撕裂写)。
 // 模块注释承诺"两份副本中取 revision 较新的有效者",而 loadDraft 此前只读正式文件、
 // 失败才回退,与 listDrafts 的判定**相反** —— 于是管理器展示新草稿、打开文件却还原旧内容,
 // 用户最新一段工作被静默丢弃(审计报告 5 N1)。两条路径现在共用这一个读取器。
 private async readRecord(path:string){
  let text:string;
  try{text=await this.adapter.read(path);}
  catch(e){
   if(isNotFound(e))return null;
   throw e; // 权限或 I/O 失败不能作为“无草稿”继续写入
  }
  try{return verifyDraftRecord(JSON.parse(text));}
  catch{return null;} // 撕裂写仍可由另一份有效副本恢复
 }

 private async readNameBest(baseName:string,expectedFilePath?:string,mutating=false):Promise<DraftRecordV2|null> {
  const final=this.fullPath(baseName);
  let best:DraftRecordV2|null=null;
  for(const p of [final,`${final}.tmp`]){
   const r=await this.readRecord(p);
   if(!r)continue;
   if(expectedFilePath!==undefined&&(r.deviceId!==this.deviceId||r.filePath!==expectedFilePath)){
    // 同步工具可能把有效备份移到错误的名字。读取时忽略,写入或删除前拒绝整次操作。
    if(mutating)throw new Error('草稿设备或路径与目标不符');
    continue;
   }
   if(!best||r.revision>best.revision)best=r;
  }
  return best;
 }

 async loadDraft(filePath:string):Promise<DraftRecordV2|null> {
  return this.sequence([filePath],()=>this.readNameBest(this.fileName(filePath),filePath));
 }

 async listDrafts():Promise<DraftListResult> {
  const records:DraftEntryMeta[]=[];const broken:string[]=[];
  if(!this.adapter.list)return {records,broken};
  let names:string[]=[];
  try{
   const raw=await this.adapter.list(this.dir);
   const arr=Array.isArray(raw)?raw:(raw?.files??[]);
   // 真实 DataAdapter.list 返回完整路径;归一化为文件名(测试桩返回裸名)
   names=arr.map(p=>p.startsWith(`${this.dir}/`)?p.slice(this.dir.length+1):p);
  }catch(e){if(isNotFound(e))return {records,broken};throw e;}
  if(!names.length)return {records,broken};
  // 只有 <name>.json.tmp 的草稿此前完全不出现在清单里:撕裂写之后 loadDraft 会读它,
  // 清单却看不见、也删不掉(审计 round4 BUG 20)。按"草稿名"去重后走同一个 readNameBest,
  // 保证清单展示与恢复读取永远取同一份。
  const bases=new Set<string>();
  for(const name of names){
   if(name.endsWith('.json.tmp'))bases.add(name.slice(0,-4));
   else if(name.endsWith('.json'))bases.add(name);
  }
  for(const base of bases){
   const record=await this.readNameBest(base);
   if(!record){broken.push(base);continue;}
   // 打开和丢弃只按路径定位本机草稿。同步来的异机记录或改名副本可以列出,但不能代替本机原件。
   const origin=record.deviceId!==this.deviceId?'other-device':base===this.fileName(record.filePath)?'local':'copy';
   records.push({filePath:record.filePath,record,origin});
  }
  return {records,broken};
 }

 removeDraft(filePath:string,renamedFrom?:string):Promise<void> {
  return this.change(filePath,renamedFrom,()=>this.removeFiles(filePath));
 }

 private async removeFiles(filePath:string):Promise<void> {
  const name=this.fileName(filePath);
  await this.readNameBest(name,filePath,true);
  const final=this.fullPath(name);
  // 撕裂写留下的 <final>.tmp 也要删:loadDraft 会回退读它,只删正式文件会让
  // 已丢弃的草稿在下次打开时重新出现(A29 关闭即 flush 的语义要求彻底清除)。
  for(const p of [final,`${final}.tmp`]){
   if(this.adapter.exists&&!await this.adapter.exists(p))continue;
   if(!this.adapter.remove)throw new Error('当前适配器无法删除草稿');
   try{await this.adapter.remove(p);}
   catch(e){
    // 探测与删除之间也可能被移除。只有明确的文件不存在才等价于删除成功。
    if(!isNotFound(e))throw e;
   }
   if(await this.adapter.exists?.(p))throw new Error('草稿删除后仍存在');
  }
 }
}
