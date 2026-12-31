import {App, TFile} from 'obsidian';
import {DocumentSession} from '../core/session';
import {DraftStore} from '../drafts/store';
import type {AtelierSettings} from '../settings/schema';

// 草稿服务(F23/F25):DocumentSession 的内容变更 → v2 草稿记录
// 防抖写 drafts.debounceMs / 最长 maxWaitMs;保存成功/会话结束立即 flush。
// 设备 ID:localStorage(应用级,跨库共享同一设备标识,D0-05 实测可用)。

export function getDeviceId():string {
 try{
  let id=localStorage.getItem('html-atelier-device-id');
  if(!id){
   id='dev-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);
   localStorage.setItem('html-atelier-device-id',id);
  }
  return id;
 }catch{return 'dev-unknown';}
}

export class DraftsService {
 private store:DraftStore;
 // 管理器只丢弃备份,保留编辑中的内容。卸载不应重新创建刚丢弃的同一版本。
 private discarded=new WeakMap<DocumentSession,number>();
 private timers=new Map<string,{timer:number; firstAt:number}>();
 // 磁盘顺序由 DraftStore 保证。只有最后一次请求可以更新状态(保存清理不改变 revision)。
 private latest=new Map<string,Promise<void>>();
 // 状态栏跟随(2026-09-30 复查):flush/清除草稿多在防抖定时器里异步改 draftStatus,
 // 面板不会自己知道,改字后状态栏一直停在"待备份"。宿主注册此回调(接到 refreshPanels)。
 onStatusChange:(()=>void)|null=null;
 private emitStatus(){this.onStatusChange?.();}

 constructor(private app:App,private settings:()=>AtelierSettings,private deviceId:string,
  private sessionFor?:(path:string)=>DocumentSession|undefined){
  this.store=new DraftStore(this.app.vault.adapter,`${this.app.vault.configDir}/plugins/html-atelier/drafts`,deviceId);
 }

 get storeRef(){return this.store;}

 private cancelPending(filePath:string){
  this.latest.delete(filePath);
  const t=this.timers.get(filePath);
  if(t){window.clearTimeout(t.timer);this.timers.delete(filePath);}
 }

 // 会话内容变更后调用:内存即时,落盘防抖
 scheduleSave(session:DocumentSession){
  const st=this.settings().drafts;
  const {filePath}=session;
  const now=Date.now();
  const firstAt=this.timers.get(filePath)?.firstAt??now;
  this.cancelPending(filePath);
  if(!st.enabled){session.draftStatus='disabled';this.emitStatus();return;}
  if(now-firstAt>=st.maxWaitMs){void this.flush(session);return;}
  const timer=window.setTimeout(()=>{
   // 闭包不能用会随改名变化的 session.filePath 去取消新路径的定时器。
   if(this.timers.get(filePath)?.timer!==timer)return;
   this.timers.delete(filePath);
   if(session.filePath===filePath)void this.flush(session);
  },Math.max(50,st.debounceMs-(now-firstAt)));
  this.timers.set(filePath,{timer,firstAt});
  session.draftStatus='pending';this.emitStatus();
 }

 private async track(filePath:string,session:DocumentSession|undefined,task:Promise<void>,success:'saved'|'idle'){
  const revision=session?.revision;
  this.latest.set(filePath,task);
  if(session&&success==='saved'){session.draftStatus='writing';this.emitStatus();}
  let ok=true;
  try{await task;}catch{ok=false;}
  if(this.latest.get(filePath)===task){
   this.latest.delete(filePath);
   if(session&&session.filePath===filePath&&session.revision===revision){
    session.draftStatus=this.settings().drafts.enabled?(ok?success:'failed'):'disabled';
    this.emitStatus();
   }
  }
  return ok;
 }

 // 立即写草稿。改名必须取消旧防抖,且新快照成功落地后才能清理旧路径。
 async flush(session:DocumentSession,renamedFrom?:string){
  const {filePath}=session;
  if(renamedFrom)this.cancelPending(renamedFrom);
  this.cancelPending(filePath);
  if(!this.settings().drafts.enabled){session.draftStatus='disabled';this.emitStatus();return;}
  if(!renamedFrom&&this.discarded.get(session)===session.revision)return;
  if(!session.dirty&&session.contentState!=='conflict'){
   await this.track(filePath,session,this.store.removeDraft(filePath,renamedFrom),'idle');
   return;
  }
  const write=this.store.saveDraft({
   schemaVersion:2,deviceId:this.deviceId,filePath,
   baseSource:session.baseSource,baseHash:session.baseHash,
   workingSource:session.workingSource,revision:session.revision,updatedAt:Date.now(),
  },renamedFrom);
  await this.track(filePath,session,write,'saved');
 }

 // 恢复时沿用原始 Base 和单调 revision,并与宿主打开文件时的同一份磁盘快照比较。
 async recover(file:TFile,disk?:string){
  const record=await this.store.loadDraft(file.path);
  if(!record)return null;
  const {baseSource,workingSource,revision}=record;
  const remote=disk??await this.app.vault.read(file);
  // 保存完成但清理失败时留在磁盘上的同文备份,无需再次解决冲突。
  if(remote===workingSource)return {baseSource:remote,workingSource,conflict:false,revision};
  return {baseSource,workingSource,conflict:remote!==baseSource,revision};
 }

 // 同步入队,不在删除前另行 await:之后到来的新编辑应排在删除之后,不能被清理吞掉。
 clearDraft(filePath:string,session=this.sessionFor?.(filePath)){
  this.cancelPending(filePath);
  return this.track(filePath,session,this.store.removeDraft(filePath),'idle');
 }

 // F23:草稿清单
 async list(){return this.store.listDrafts();}

 // F23:批量丢弃(只删草稿,不删原文件)
 async discardMany(paths:string[]):Promise<{ok:string[]; failed:string[]}>{
  const deleted=await Promise.all(paths.map(async p=>{
   const session=this.sessionFor?.(p),revision=session?.revision;
   const ok=await this.clearDraft(p,session);
   if(ok&&session&&session.revision===revision)this.discarded.set(session,revision);
   return ok;
  }));
  return {ok:paths.filter((_,i)=>deleted[i]),failed:paths.filter((_,i)=>!deleted[i])};
 }
}
