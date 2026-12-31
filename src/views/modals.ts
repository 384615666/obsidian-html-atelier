import {App, FuzzySuggestModal, Modal, Notice, TFile, TFolder, setIcon} from 'obsidian';
import {DocumentSession} from '../core/session';
import {MergeChunk} from '../services/merge/diff3';
import {MergeService,MergeSessionState} from '../services/mergeService';
import {SaveAsService} from '../services/saveService';
import {DraftsService} from '../services/draftsService';
import {utf8Bytes} from '../core/bytes';
import {AtelierSettings,DEFAULT_SETTINGS} from '../settings/schema';
import type {Translator} from '../i18n';

// 模态:F14 另存为、F22 三方合并、F23 草稿管理、F07 失效链接重选

// Electron 不支持 window.prompt。宽度和另存输入都使用宿主模态与可点击的原生标签。
export class WidthModal extends Modal {
 constructor(app:App,private t:Translator,private initial:number,private apply:(width:number)=>void){super(app);}
 onOpen(){
  const {contentEl:root,t}=this;
  root.addClass('html-atelier-dialog');
  root.createEl('h3',{text:t('widthTitle')});
  const label=root.createEl('label',{cls:'html-atelier-form',text:t('widthLabel')});
  const field=label.createEl('input',{cls:'html-atelier-input',attr:{type:'text',inputmode:'numeric'}});
  field.value=String(this.initial);
  const error=root.createDiv({cls:'html-atelier-warn',attr:{role:'alert'}});
  const actions=root.createDiv({cls:'html-atelier-btnrow'});
  actions.createEl('button',{text:t('actionCancel')}).addEventListener('click',()=>this.close());
  const apply=actions.createEl('button',{cls:'mod-cta',text:t('widthApply')});
  apply.addEventListener('click',()=>{
   const width=Number(field.value);
   if(!/^\d+$/.test(field.value.trim())||width<240||width>3840){
    error.setText(t('widthError'));field.focus();return;
   }
   this.apply(width);this.close();
  });
  field.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();apply.click();}});
  field.select();
 }
}

export class SaveAsModal extends Modal {
 constructor(private t:Translator,private file:TFile,private draftSource:string,
  private settings:()=>AtelierSettings,private service:SaveAsService,
  private onSaved:(file:TFile)=>void,app:App){super(app);}

 onOpen(){
  const {contentEl,t}=this;
  contentEl.empty();
  contentEl.addClass('html-atelier-dialog');
  contentEl.createEl('h3',{text:t('saveAsTitle')});
  contentEl.createDiv({cls:'html-atelier-hint',text:t('saveAsIsDraft')});
  const field=(text:string,value:string)=>{
   const label=contentEl.createEl('label',{cls:'html-atelier-form',text});
   const input=label.createEl('input',{cls:'html-atelier-input',attr:{type:'text',spellcheck:'false'}});
   input.value=value;
   return input;
  };
  const check=(text:string,checked:boolean)=>{
   const label=contentEl.createEl('label',{cls:'html-atelier-checkrow'});
   const input=label.createEl('input',{attr:{type:'checkbox'}});
   input.checked=checked;
   label.append(text);
   return input;
  };
  const nameInput=field(t('saveAsName'),this.file.basename+'-'+t('saveAsSuffix'));
  const folderInput=field(t('saveAsFolder'),this.service.defaultDir(this.file));
  const rebaseCheck=check(t('saveAsRebase'),this.settings().saveAs.rebaseRelativeUrls);
  const openCheck=check(t('saveAsOpen'),this.settings().saveAs.openCopy);
  const summary=contentEl.createDiv({cls:'html-atelier-warn',attr:{role:'alert'}});
  const buttons=contentEl.createDiv({cls:'html-atelier-btnrow'});
  const cancel=buttons.createEl('button',{attr:{'type':'button'},text:this.t('actionCancel')});
  cancel.addEventListener('click',()=>this.close());
  const save=buttons.createEl('button',{cls:'html-atelier-savebtn',attr:{'type':'button'},text:this.t('saveAsSave')});
  for(const input of [nameInput,folderInput])input.addEventListener('keydown',e=>{
   if(e.key==='Enter'&&!e.isComposing){e.preventDefault();save.click();}
  });
  save.addEventListener('click',()=>{void (async()=>{
   if(save.disabled)return;
   const name=nameInput.value.trim().replace(/\.html?$/i,'').trim();
   const dir=folderInput.value.trim().replace(/^\/+|\/+$/g,'');
   const invalid=(part:string)=>!part||/[\\/:*?"<>|]|[. ]$/.test(part);
   if(invalid(name)||(dir&&dir.split('/').some(invalid))){
    summary.setText(t('saveAsInvalid'));(invalid(name)?nameInput:folderInput).focus();return;
   }
   summary.empty();
   save.disabled=true;cancel.disabled=true;
   // planSaveAs 会因补丁校验失败抛错;异常若不在这里接住,会变成未处理的 Promise
   // 拒绝——弹窗不关也不报错,用户看到的是"点了没反应"(审计复检 §3.9/§3.15)。
   let plan:{content:string; rewritten:{from:string;to:string}[]; unresolved:string[]};
   try{
    plan=(await import('../services/saveService')).planSaveAs(this.draftSource,this.file.path,dir,rebaseCheck.checked);
   }catch(e){
    console.error(e);
    new Notice(this.t('noticeSaveAsFailed'),8000);
    return;
   }
   const target=this.service.uniquePath(dir,name);
   if(plan.unresolved.length)new Notice(this.t('saveAsUnresolved',{n:String(plan.unresolved.length)}),6000);
   const created=await this.service.save(plan.content,this.file.path,target);
   if(created){
    new Notice(`${this.t('noticeDraftExported',{path:created.path})}`);
    if(openCheck.checked)this.onSaved(created);
    this.close();
   }
  })().finally(()=>{save.disabled=false;cancel.disabled=false;});});
 }
}

export class ConflictModal extends Modal {
 private chunks:MergeChunk[]|null=null;
 private choices=new Map<number,string>(); // 保存实际结果，用户输入 local 或 remote 也是原文
 private state:MergeSessionState|null=null;

 // commit:把合并结果真正落盘(调用方负责先备份草稿并写 vault),返回写盘结果;
 // adopt:采用磁盘版本(调用方负责清掉被放弃的草稿)。两者都由宿主提供,避免弹窗
 // 自己"宣布已保存"而磁盘没变(审计 round4 BUG 4)。
 constructor(private t:Translator,private file:TFile,private session:DocumentSession,
  private merge:MergeService,private onApplied:()=>void,
  private commit:()=>Promise<'written'|'conflict'|'missing'|'io-error'>,
  private adopt:()=>Promise<boolean>,app:App,private stillCurrent:()=>boolean){super(app);}

 async onOpen(){
  const {contentEl}=this;
  contentEl.empty();
  contentEl.addClass('html-atelier-dialog');
  contentEl.createEl('h3',{text:this.t('conflictTitle')});
  const remote=await this.merge.readDisk(this.file);
  if(remote===null){contentEl.setText(this.t('linkTargetMissing'));return;}
  this.choices.clear();
  this.state=this.merge.openState(this.session,remote);
  this.render(remote);
 }

 private render(remote:string){
  const {contentEl}=this;
  contentEl.empty();
  contentEl.createEl('h3',{text:this.t('conflictTitle')});
  const result=this.merge.merge(this.session.baseSource,this.session.workingSource,remote);
  this.chunks=result.chunks;
  const summary=contentEl.createDiv({cls:'html-atelier-hint'});
  summary.setText(`${this.t('conflictCount',{n:String(result.conflictCount)})} · ${this.t('conflictSummary',{n:String(result.chunks.filter(c=>c.type==='local'||c.type==='remote').length)})}`);
  const expired=()=>{
   apply.disabled=true;adopt.disabled=true;
   if(contentEl.querySelector('.html-atelier-warn'))return;
   const warn=contentEl.createDiv({cls:'html-atelier-warn',attr:{role:'alert'},text:this.t('conflictExpired')});
   const re=warn.createEl('button',{attr:{type:'button'},text:this.t('conflictRecompare')});
   re.addEventListener('click',()=>void this.onOpen());
   re.focus();
  };
  const list=contentEl.createDiv({cls:'html-atelier-mergechunks'});
  this.chunks.forEach((chunk,i)=>{
   if(chunk.type==='same')return;
   const box=list.createDiv({cls:`html-atelier-mergechunk html-atelier-merge-${chunk.type}`});
   if(chunk.type==='conflict'){
    const local=chunk.localText??'',remoteText=chunk.remoteText??'';
    for(const [label,text] of [[this.t('conflictLocal'),local],[this.t('conflictRemote'),remoteText]]){
     box.createDiv({cls:'html-atelier-muted',text:label});
     box.createDiv({cls:'html-atelier-diffline',text});
    }
    const head=box.createDiv({cls:'html-atelier-btnrow'});
    const mine=head.createEl('button',{attr:{type:'button'},text:this.t('conflictKeepMine')});
    const disk=head.createEl('button',{attr:{type:'button'},text:this.t('conflictUseDisk')});
    const edit=head.createEl('button',{attr:{type:'button'},text:this.t('conflictEdit')});
    const label=box.createEl('label',{cls:'html-atelier-form',text:this.t('conflictResult')});
    const ta=label.createEl('textarea',{cls:'html-atelier-textarea',attr:{rows:'3'}});
    const choose=(button:HTMLButtonElement,text:string)=>{
     for(const b of [mine,disk,edit])b.setAttribute('aria-pressed',String(b===button));
     this.choices.set(i,text);
     if(button!==edit)ta.value=text;
    };
    choose(mine,local);
    mine.addEventListener('click',()=>choose(mine,local));
    disk.addEventListener('click',()=>choose(disk,remoteText));
    edit.addEventListener('click',()=>{choose(edit,ta.value);ta.focus();});
    ta.addEventListener('input',()=>choose(edit,ta.value));
   }else{
    box.createDiv({cls:'html-atelier-diffline',text:chunk.text});
   }
  });
  const buttons=contentEl.createDiv({cls:'html-atelier-btnrow'});
  const apply=buttons.createEl('button',{cls:'html-atelier-savebtn',attr:{type:'button'},text:this.t('conflictApply')});
  apply.disabled=this.merge.isExpired(this.session,this.state!);
  apply.addEventListener('click',()=>{void (async()=>{
   apply.disabled=adopt.disabled=cancel.disabled=true;
   const merged=this.chunks!.map((c,i)=>c.type==='conflict'?this.choices.get(i)??c.localText??'':c.text).join('');
   const outcome=await this.merge.apply(this.file,this.session,this.state!,merged,this.stillCurrent);
   cancel.disabled=false;
   if(outcome==='applied'){
    // 应用成功只是"进了会话内存"。必须真的写盘,并且如实报告结果;写盘前宿主会先落一份
    // 草稿,所以即使写盘失败/冲突,已解决的合并也不会丢(审计 round4 BUG 4 + BUG 5)。
    cancel.disabled=true;
    const written=await this.commit();
    cancel.disabled=false;
    this.onApplied();
    this.close();
    if(written==='written')new Notice(this.t('noticeSaved'));
    else if(written==='conflict')new Notice(this.t('noticeExternalConflict'),8000);
    else if(written==='missing')new Notice(this.t('noticeFileMissing'),8000);
    else new Notice(this.t('noticeMergeNotSaved'),8000);
   }
   else if(outcome==='expired')expired();
   else{
    apply.disabled=adopt.disabled=false;
    new Notice(this.t(outcome==='busy'?'noticeMergeBusy':'linkTargetMissing'),6000);
   }
  })();});
  const adopt=buttons.createEl('button',{attr:{'type':'button'},text:this.t('conflictUseDiskVersion')});
  adopt.addEventListener('click',()=>{void (async()=>{
   // 宿主侧负责 try/catch 与清草稿;这里只据结果决定是否关闭,避免未捕获异常把弹窗卡住
   if(!this.stillCurrent()||this.merge.isExpired(this.session,this.state!)){expired();return;}
   apply.disabled=adopt.disabled=cancel.disabled=true;
   if(await this.adopt())this.close();
   else apply.disabled=adopt.disabled=cancel.disabled=false;
  })();});
  const cancel=buttons.createEl('button',{attr:{type:'button'},text:this.t('conflictCancel')});
  cancel.addEventListener('click',()=>this.close());
 }

 onClose(){this.contentEl.empty();}
}

export class DraftManagerModal extends Modal {
 private filter='';
 // settings 用于 drafts.storageWarningMiB:草稿总量超过阈值时在管理器顶部提示
 // (此前该设置无读取方 —— 审计 round4 缺陷 38)
 constructor(private t:Translator,private drafts:DraftsService,
  private onOpenFile:(path:string)=>void,app:App,
  private settings:()=>AtelierSettings=()=>DEFAULT_SETTINGS){super(app);}

 async onOpen(){
  const {contentEl}=this;
  contentEl.empty();
  contentEl.addClass('html-atelier-dialog');
  contentEl.createEl('h3',{text:this.t('draftManagerTitle')});
  const search=contentEl.createEl('input',{cls:'html-atelier-input',attr:{type:'search',placeholder:''}});
  search.placeholder=this.t('draftManagerSearch');
  search.setAttribute('aria-label',search.placeholder);
  search.addEventListener('input',()=>{this.filter=search.value.toLowerCase();void this.render();});
  this.listEl=contentEl.createDiv({cls:'html-atelier-list html-atelier-drafts'});
  const buttons=contentEl.createDiv({cls:'html-atelier-btnrow'});
  const discard=buttons.createEl('button',{attr:{type:'button'},text:this.t('draftManagerDiscard')});
  discard.addEventListener('click',()=>{void (async()=>{
   const selected=[...this.listEl.querySelectorAll<HTMLInputElement>('input[type=checkbox]:enabled:checked')]
    .map(el=>el.value).filter(Boolean);
   if(!selected.length){new Notice(this.t('draftManagerSelect'));return;}
   if(!window.confirm(this.t('draftManagerConfirmDiscard',{n:String(selected.length)})))return;
   discard.disabled=true;
   const {ok,failed}=await this.drafts.discardMany(selected);
   discard.disabled=false;
   new Notice(this.t('draftManagerDiscardResult',{ok:String(ok.length),failed:String(failed.length)}));
   void this.render();
  })();});
  await this.render();
 }

 private listEl!:HTMLElement;
 private renderId=0;

 private async render(){
  const t=this.t;
  const token=++this.renderId;
  this.listEl.empty();
  const listed=await this.drafts.list().catch(()=>null);
  if(token!==this.renderId)return;
  if(!listed){this.listEl.setText(t('noticeDraftReloadFailed'));return;}
  const {records,broken}=listed;
  if(broken.length)this.listEl.createDiv({cls:'html-atelier-warn',text:t('noticeDraftReloadFailed')});
  this.renderStorageWarning(records);
  const shown=records.filter(r=>r.filePath.toLowerCase().includes(this.filter));
  if(!shown.length){
   if(records.length||!broken.length)this.listEl.createDiv({cls:'html-atelier-panelnote',text:t(this.filter?'draftManagerNoMatch':'draftManagerEmpty')});
   return;
  }
  for(const {filePath,record,origin} of shown){
   const local=origin==='local';
   const file=local?this.app.vault.getAbstractFileByPath(filePath):null;
   const canOpen=file instanceof TFile;
   let status:string;
   if(origin==='other-device')status=t('draftManagerOtherDevice');
   else if(origin==='copy')status=t('draftManagerCopy');
   else if(!canOpen)status=t('draftManagerStatusMissing');
   else{
    const disk=await this.app.vault.cachedRead(file).catch(()=>null);
    if(token!==this.renderId)return;
    status=disk===null?t('noticeDraftReloadFailed'):disk!==record.baseSource&&disk!==record.workingSource?t('draftManagerStatusConflict'):t('draftManagerStatusNormal');
   }
   const row=this.listEl.createDiv({cls:'html-atelier-row html-atelier-draftrow'});
   const label=row.createEl('label',{cls:'html-atelier-checkrow'});
   const check=label.createEl('input',{attr:{type:'checkbox','aria-label':local?filePath:`${filePath} · ${status}`}});
   check.disabled=!local;
   check.value=local?filePath:'';
   label.createSpan({text:`${filePath} · ${utf8Bytes(record.workingSource)} B`});
   row.createSpan({cls:'html-atelier-badge',text:status});
   const open=row.createEl('button',{attr:{type:'button'},text:t('draftManagerOpen')});
   open.disabled=!canOpen;
   if(canOpen)open.addEventListener('click',()=>{this.onOpenFile(filePath);this.close();});
  }
 }

 // 草稿总量提醒:只提示、不自动删(报告 §8.1)。按 UTF-8 字节统计,
 // 与草稿文件的实际占用一致(中文字符不是 1 字节)。
 private renderStorageWarning(records:{filePath:string;record:{baseSource:string;workingSource:string}}[]){
  const limit=this.settings().drafts.storageWarningMiB;
  if(!(limit>0))return;
  const bytes=records.reduce((n,r)=>n+utf8Bytes(r.record.baseSource)+utf8Bytes(r.record.workingSource),0);
  const total=bytes/1048576;
  if(total<=limit)return;
  this.listEl.createDiv({cls:'html-atelier-panelnote html-atelier-storagewarning',
   text:this.t('draftManagerStorageWarning',{total:total.toFixed(1),limit:String(limit)})});
 }

 onClose(){this.renderId++;this.contentEl.empty();}
}

export class RelinkModal extends FuzzySuggestModal<TFile> {
 constructor(app:App,private onPick:(file:TFile)=>void){super(app);}
 // app 由基类持有
 getItems():TFile[]{
  return this.app.vault.getFiles().filter(f=>['html','htm','md','pdf'].includes(f.extension.toLowerCase()));
 }
 getItemText(f:TFile){return f.path;}
 onChooseItem(f:TFile){this.onPick(f);}
}

export function filePickerModal(app:App,filter:(f:TFile)=>boolean,onPick:(path:string)=>void,onCancel?:()=>void){
 const files=app.vault.getFiles().filter(filter);
 class Picker extends FuzzySuggestModal<TFile>{
  getItems(){return files;}
  getItemText(f:TFile){return f.path;}
  onChooseItem(f:TFile){onPick(f.path);}
  // 宿主在选择前也会关闭弹窗,先让同步的选择回调完成。
  onClose(){super.onClose();if(onCancel)queueMicrotask(onCancel);}
 }
 new Picker(app).open();
}

export function pickFolderModal(app:App,onPick:(path:string)=>void){
 const folders=app.vault.getAllLoadedFiles().filter((f):f is TFolder=>f instanceof TFolder);
 class Picker extends FuzzySuggestModal<TFolder>{
  getItems(){return folders;}
  getItemText(f:TFolder){return f.path;}
  onChooseItem(f:TFolder){onPick(f.path);}
 }
 new Picker(app).open();
}

void setIcon;
