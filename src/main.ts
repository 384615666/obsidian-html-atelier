import {type Command,MarkdownView, Notice, Plugin, TFile, WorkspaceLeaf} from 'obsidian';
import {CONFLICT_SENTINEL,DocumentSession,type SessionIO} from './core/session';
import {TextPatch} from './core/patch';
import {AtelierSettings,normalizeSettings} from './settings/schema';
import {AtelierSettingTab} from './settings/tab';
import {createTranslator,resolveLocale,Translator,type TranslationKey} from './i18n';
import {LinkRouter,electronBrowserLauncher,resolveLink,type ResolvedLink} from './services/links';
import {backlinksFor} from './services/linkIndex';
import {NavigationService} from './services/nav';
import {SidebarCoordinator} from './services/sidebar';
import {DraftsService,getDeviceId} from './services/draftsService';
import {MergeService} from './services/mergeService';
import {NoteReferenceService,embedCode} from './services/noteRef';
import {SaveAsService} from './services/saveService';
import {createAssetRefresher} from './services/assetRefresh';
import {isPageDependency} from './services/assets';
import {guardCommand} from './services/commands';
import {TaskHost,WorkerTransport} from './services/regexp/workerHost';
import {RegExpSearchAdapter} from './services/regexp/regexpSearch';
import {HtmlFileView,HTML_VIEW,SelectionInfo} from './views/htmlView';
import {HtmlPanelView,HTML_PANEL} from './views/panel';
import {disabledTarget} from './views/toolbar';
import {SaveAsModal,ConflictModal,DraftManagerModal,filePickerModal} from './views/modals';
import {EmbedRenderChild} from './embed/index';
import {migrateLegacyDrafts} from './drafts/migrate';
import {clearDebugLog} from './services/debug';

const WORKER_SRC='/*__HTML_ATELIER_WORKER_BUNDLE__*/';

interface PluginData {settings:unknown; retained?:Record<string,unknown>; nav?:unknown; migratedV1?:boolean}
interface LegacyStored {drafts:Record<string,{source:string; changes:[string,string][]}>}

export default class HtmlAtelier extends Plugin {
 private hostLang='';
 settings!:AtelierSettings;
 nav=new NavigationService();
 sidebar!:SidebarCoordinator;
 drafts!:DraftsService;
 merge=new MergeService(this.app);
 noteRef!:NoteReferenceService;
 saveAs!:SaveAsService;
 regexp!:RegExpSearchAdapter;
 sessions=new Map<string,DocumentSession>();
 active:HtmlFileView|null=null;
 retainedUnknown:Record<string,unknown>={};
 private translator:Translator=createTranslator('zh-CN');
 // 稳定的委派函数:所有服务/视图在构造时拿到的都是这一个引用,因此
 // ui.language 变更只需替换 translator 即可全场生效(此前 t 是快照,
 // 设置回调只存盘,切换语言必须重载插件 —— 审计 round4 缺陷 33)
 private t:Translator=(key,params)=>this.translator(key,params);
 private settingTab!:AtelierSettingTab;
 private router!:LinkRouter;
 private prevLeafWasHtml=false;
 // 卸载中:关闭视图不再弹确认框(应用退出/禁用插件时不该拦一个模态)
 private unloading=false;
 private assetRefresh!:ReturnType<typeof createAssetRefresher>;

 async onload(){
  const data=(await this.loadData().catch(()=>null)) as PluginData|null;
  const parsed=normalizeSettings(data?.settings===undefined?data:data.settings);
  this.settings=parsed.settings;
  this.retainedUnknown=parsed.retainedUnknown;
  const hostLang=(globalThis as {moment?:{locale:()=>string}}).moment?.locale()??'';
  this.translator=createTranslator(resolveLocale(this.settings.ui.language,hostLang));
  this.hostLang=hostLang;
  // 诊断数组挂在 window 上,不清空会跨插件重载累积(审计 round4 缺陷 32)
  clearDebugLog();
  // 全部服务先构造,再执行一次性迁移(迁移依赖 drafts;顺序错误会在有旧草稿的库中
  // 中断 onload,导致视图/命令全部未注册——实测教训)
  this.sidebar=new SidebarCoordinator(this.app,()=>this.settings,this.t);
  this.drafts=new DraftsService(this.app,()=>this.settings,getDeviceId(),path=>this.sessions.get(path));
  // 草稿状态多在防抖定时器里异步变化,面板必须被通知到,否则改字后一直显示"待备份"
  this.drafts.onStatusChange=()=>this.refreshPanels();
  this.noteRef=new NoteReferenceService(this.app,this.t);
  this.saveAs=new SaveAsService(this.app,this.t);
  this.assetRefresh=createAssetRefresher(()=>void this.refreshDependentViews());
  this.regexp=new RegExpSearchAdapter(new TaskHost(blobWorkerTransport(WORKER_SRC),{timeoutMs:1000}));
  this.routerInit();
  this.nav.fromJSON(data?.nav);
  if(!data?.migratedV1&&data&&(data as unknown as LegacyStored).drafts){
   try{await this.migrateV1Drafts((data as unknown as LegacyStored).drafts);}
   catch(e){console.error('v1 草稿迁移失败,保留原始数据',e);}
  }

  this.registerView(HTML_VIEW,(leaf:WorkspaceLeaf)=>new HtmlFileView(leaf,this.viewCallbacks()));
  this.registerView(HTML_PANEL,(leaf:WorkspaceLeaf)=>new HtmlPanelView(leaf,this.panelCallbacks()));
  for(const ext of ['html','htm']){
   try{this.registerExtensions([ext],HTML_VIEW);}
   catch{new Notice(this.t('noticeExtensionTakenOver',{ext}),10000);}
  }
  this.registerCommands();
  this.registerEvents();
  this.settingTab=new AtelierSettingTab(this.app,this,()=>this.settings,s=>this.applySettings(s));
  this.addSettingTab(this.settingTab);
  (window as unknown as {htmlAtelierExists?:(p:string)=>boolean}).htmlAtelierExists=(p:string)=>!!this.app.vault.getAbstractFileByPath(p);
  this.registerDomEvent(window,'html-atelier-cmd' as unknown as 'click',((e:CustomEvent)=>{const {name}=e.detail as {name:string};
   if(name==='save-as')this.openSaveAs();
   else if(name==='copy-page-link')this.commandCopyPageLink();
   else if(name==='copy-section-link')this.commandCopySectionLink();
   else if(name==='copy-embed'){const v=this.activeHtmlView();if(v?.file)void navigator.clipboard.writeText(embedCode(v.file.path,'auto','auto',null,true));}
   else if(name==='draft-manager')new DraftManagerModal(this.t,this.drafts,p=>{void this.app.workspace.openLinkText(p,'',false);},this.app,()=>this.settings).open();
   else if(name==='conflict')this.openConflict();
  }) as unknown as EventListener);
  this.app.workspace.onLayoutReady(()=>{
   const view=this.app.workspace.getActiveViewOfType(HtmlFileView);
   if(view){this.active=view;void this.showPanel(false);}
  });
 }

 // 卸载(禁用插件/退出应用):设计 §11.3 要求"卸载尽最大努力提交"。
 // 此前没有 onunload,于是最后一个防抖窗口的内容只留在内存里。
 onunload(){
  this.unloading=true;
  if(this.linksTimer!==null){window.clearTimeout(this.linksTimer);this.linksTimer=null;}
  for(const view of this.htmlViews())view.flushSourceSync(false);
  // 尽最大努力提交(设计 §11.3):不等待写盘,退出流程不因我们变慢
  for(const session of this.sessions.values())if(session.dirty)void this.drafts.flush(session);
 }

 private viewCallbacks(){
  return {
   getSession:(file:TFile)=>this.getSession(file),
   save:(file:TFile,session:DocumentSession)=>this.saveFile(file,session),
   onSessionEdited:(_file:TFile,session:DocumentSession,sourceEdit:boolean)=>{
    for(const v of this.htmlViews())if(v.session===session){
     // 源码可增删标签与样式,仅按文字 id 更新会把新文字填到旧元素。
     if(sourceEdit)v.renderFrame(true);
     else v.syncSourceFromSession();
    }
    this.drafts.scheduleSave(session);
    this.refreshPanels();
   },
   onSelectChanged:(sel:SelectionInfo|null,session:DocumentSession|null)=>{
    if(session&&this.activeHtmlView()?.session!==session)return;
    (window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection=sel;
    this.refreshPanels(true);
   },
   onHoverStatus:(text:string|null)=>{(window as unknown as {htmlAtelierHover?:string|null}).htmlAtelierHover=text;},
   nav:this.nav,
   settings:()=>this.settings,
   t:this.t,
   router:this.router,
   openLibraryFile:(file:TFile,newLeaf:boolean)=>{void this.app.workspace.openLinkText(file.path,'',newLeaf);},
   openMarkdown:(path:string,fragment:string,newLeaf:boolean)=>{void this.app.workspace.openLinkText(path,fragment,newLeaf);},
   sidebarSuppressed:()=>this.sidebar.isSuppressed()||this.sidebar.isManuallyCollapsed(this.sidebar.panelLeaves().length>0),
   isUnloading:()=>this.unloading,
   // 工具栏在侧栏承载时,视图内的状态变化(模式/视口/导航栈/加载)只能通过这里
   // 传到面板;只刷新面板工具栏,不走 refreshPanels,避免与面板刷新互相触发
   onViewStateChanged:()=>this.refreshPanelToolbars(),
  };
 }

 private panelCallbacks(){
  return {
   settings:()=>this.settings,
   t:this.t,
   toolbarTarget:()=>this.activeHtmlView()?.toolbarTarget()??disabledTarget(),
   getActiveSession:()=>{
    const view=this.activeHtmlView();
    if(!view?.session||!view.file)return null;
    return {session:view.session,filePath:view.file.path,pendingSource:view.hasPendingSource()};
   },
   activeFilePath:()=>this.activeHtmlView()?.file?.path??null,
   applyTextPatch:(patch:TextPatch,origin?:'edit'|'restore')=>this.activeHtmlView()?.applyTextPatch(patch,origin),
   applyPatches:(patches:TextPatch[],kind:'text'|'attribute'|'image'|'structure'|'source',groupingKey:string|null,origin?:'edit'|'restore',silent?:boolean)=>this.activeHtmlView()?.applyPatches(patches,kind,groupingKey,origin,silent)??false,
   locateInSource:(offset:number)=>this.activeHtmlView()?.locateInSource(offset),
   locateChange:(offset:number,segmentId:string|null)=>this.activeHtmlView()?.locateChange(offset,segmentId??undefined),
   locatePreview:(segmentId:string)=>{
    const v=this.activeHtmlView();
    if(!v)return;
    // 源码模式/预览模式都要先让预览可见,否则下面的滚动打在隐藏的 iframe 上
    v.prepareLocate();
    v.currentAnchor=segmentId.startsWith('#')?segmentId:`#${segmentId}`;
    v.scrollToAnchor(v.currentAnchor);
    v.syncTextNodes();
   },
   selectInPreview:(segmentId:string)=>this.activeHtmlView()?.selectText(segmentId),
   revealInPreview:(containerIndex:number,lStart:number,lEnd:number)=>{
    return this.activeHtmlView()?.locateLogical(containerIndex,lStart,lEnd)??false;
   },
   saveActive:()=>{const v=this.activeHtmlView();if(v?.file&&v.session)void this.saveFile(v.file,v.session);},
   undo:()=>this.moveHistory('undo'),
   redo:()=>this.moveHistory('redo'),
   openFileByPath:(path:string)=>{void this.app.workspace.openLinkText(path,'',false);},
   pickLibraryFile:async(filter:(f:{path:string; extension:string})=>boolean)=>{
    return new Promise<string|null>(resolve=>{
     filePickerModal(this.app,f=>filter({path:f.path,extension:f.extension}),path=>resolve(path),()=>resolve(null));
    });
   },
   importImage:async()=>{
    const view=this.activeHtmlView(),session=view?.session;
    if(!view||!session)return null;
    const input=createEl('input');
    input.type='file';
    input.accept='image/*';
    const picked=await new Promise<File|null>(r=>{input.addEventListener('change',()=>r(input.files?.[0]??null));input.addEventListener('cancel',()=>r(null));input.click();});
    if(!picked||this.activeHtmlView()?.session!==session)return null;
    const dir=view?.file?.parent?.path&&view.file.parent.path!=='/'?view.file.parent.path:'';
    const ext=picked.name.match(/(\.[^.]+)$/)?.[1]??'';
    const stem=picked.name.replace(/(\.[^.]+)$/,'');
    let name=picked.name;let n=1;
    while(this.app.vault.getAbstractFileByPath(dir?`${dir}/${name}`:name))name=`${stem}-${n++}${ext}`;
    const path=dir?`${dir}/${name}`:name;
    const buf=await picked.arrayBuffer();
    await this.app.vault.createBinary(path,buf);
    new Notice(this.t('imageImportDone',{path}));
    return path;
   },
   copyPageLink:()=>this.commandCopyPageLink(),
   copySectionLink:()=>this.commandCopySectionLink(),
   conflictOpen:()=>this.openConflict(),
   adoptRemote:()=>void this.adoptRemote(),
   exportDraftAsCopy:()=>this.openSaveAs(),
   flushSource:()=>this.activeHtmlView()?.flushSourceSync()??false,
   revealMatch:(ranges:import('./parsing/textMap').SourceRange[])=>this.activeHtmlView()?.revealMatch(ranges),
   clearMatch:()=>this.activeHtmlView()?.clearMatch(),
   // 链接区(资源标签):反链反演自公开的 resolvedLinks;出链用与 LinkRouter 同一解析器。
   // 基路径由面板传本会话文件路径 —— 活动视图在多 HTML 视图时可能是另一个文件
   listBacklinks:(path:string)=>backlinksFor(this.app.metadataCache.resolvedLinks,path),
   resolvePageLink:(href:string,sourcePath:string)=>resolveLink(this.app,href,sourcePath),
   locatePreviewLink:(key:string,index:number)=>this.activeHtmlView()?.locatePreviewLink(key,index)??false,
   // newLeaf 交给 router:库内各类目标的 internalTarget 设置在 router 内统一生效
   openResolvedLink:(resolved:ResolvedLink)=>{void this.router.open(resolved,{newLeaf:false,inAppExternal:true});},
  };
 }

 private routerInit(){
  if(this.router)return this.router;
  this.router=new LinkRouter(this.app,()=>this.settings,this.t,electronBrowserLauncher(()=>this.settings),
   (path,fragment,newLeaf)=>{
    if(!path){this.activeHtmlView()?.scrollToAnchor(fragment);return;}
    if(fragment)(window as unknown as {htmlAtelierPendingAnchor?:string}).htmlAtelierPendingAnchor=fragment;
    void this.app.workspace.openLinkText(path,'',newLeaf);
   },
   (file,newLeaf)=>{void this.app.workspace.openLinkText(file.path,'',newLeaf);});
  return this.router;
 }

 // 只返回**真的**本插件视图实例。Obsidian 1.15 起工作区按需延迟创建视图:后台标签的
 // 叶子仍会被 getLeavesOfType 列出,但 leaf.view 是宿主的占位对象(有 getViewType,
 // 没有 refresh/refreshToolbar/relabel 等方法)。此前这里与所有"遍历同类视图并调用
 // 方法"的地方都是裸类型断言:占位对象被当成视图,调用即 TypeError。最典型的是
 // refreshPanels —— 它由 onLoadFile 的宿主通知进入,异常把已经加载好的预览整页换成
 // "无法读取 HTML 文件"(2026-11-13,宿主 1.15.1 实测)。统一过滤后顺带解决插件重载
 // 瞬间残留旧视图实例的同类问题(旧实例不是当前类的 instanceof)。
 private htmlViews():HtmlFileView[]{
  return this.app.workspace.getLeavesOfType(HTML_VIEW).map(l=>l.view)
   .filter((v):v is HtmlFileView=>v instanceof HtmlFileView);
 }
 private panelViews():HtmlPanelView[]{
  return this.app.workspace.getLeavesOfType(HTML_PANEL).map(l=>l.view)
   .filter((v):v is HtmlPanelView=>v instanceof HtmlPanelView);
 }

 private activeHtmlView():HtmlFileView|null{
  const view=this.app.workspace.getActiveViewOfType(HtmlFileView);
  if(view)return view.file&&view.session?.filePath===view.file.path?view:null;
  // 点击侧栏后,真正的文档由宿主保留。不能取第一个后台标签,否则在 B 的
  // 侧栏里点击保存/撤销可能修改 A。相同文件多开时优先最近激活的视图。
  const file=this.app.workspace.getActiveFile();
  if(!file)return null;
  const matches=this.htmlViews().filter(v=>v.file?.path===file.path&&v.session?.filePath===file.path);
  return this.active&&matches.includes(this.active)?this.active:matches[0]??null;
 }

 // ---- 会话与保存(§12.4/F26) ----
 private pendingSessions=new Map<string,Promise<DocumentSession>>();
 async getSession(file:TFile):Promise<DocumentSession>{
  const path=file.path;
  const existing=this.sessions.get(path);
  if(existing)return existing;
  const pending=this.pendingSessions.get(path);
  if(pending)return pending;
  const load=this.loadSession(file,path);
  this.pendingSessions.set(path,load);
  try{return await load;}finally{this.pendingSessions.delete(path);}
 }
 private async loadSession(file:TFile,path:string):Promise<DocumentSession>{
  const disk=await this.app.vault.read(file);
  if(file.path!==path)return this.getSession(file);
  // 磁盘快照是 Remote,不是草稿的共同基准。否则重开后合并会把磁盘独有的改动当成本地删除。
  const recovered=await this.drafts.recover(file,disk).catch((e:unknown)=>{
   new Notice(this.t('noticeDraftReloadFailed'),8000);
   throw e;
  });
  if(file.path!==path)return this.getSession(file);
  const session=new DocumentSession(file.path,recovered?.baseSource??disk,recovered?.workingSource??disk,
   {maxEvents:this.settings.editor.historyLimit,maxBytes:32*1024*1024,mergeDelayMs:this.settings.editor.mergeDelayMs},
   // nowRevision 必须继承草稿里的 revision:草稿层按单调 revision 拒绝旧写入,新会话若从 0 开始,
   // 则重开后前 N 次编辑(N = 上次会话最终 revision)全部被拒、备份静默失效
   // (审计 round4 BUG 3:实测 39 次连续失败)。
   recovered?.revision??0);
  if(recovered)session.contentState=recovered.conflict?'conflict':session.dirty?'dirty':'clean';
  // 初始草稿状态:关闭备份 → disabled;恢复出草稿 → saved(记录确实存在);
  // 否则 idle(干净,不显示草稿文案)。此前恒为初始值 'disabled',一打开就谎报"备份已关闭"。
  session.draftStatus=this.settings.drafts.enabled?(recovered&&(session.dirty||recovered.conflict)?'saved':'idle'):'disabled';
  this.sessions.set(file.path,session);
  return session;
 }

 private flushSessionSources(session:DocumentSession):boolean{
  return this.htmlViews().every(v=>v.session!==session||v.flushSourceSync());
 }

 async saveFile(file:TFile,session:DocumentSession,quiet=false):Promise<boolean>{
  // FileView.file 可能已切到新文件,旧会话仍在卸载。相同的原文不能证明文件身份。
  if(file.path!==session.filePath||this.sessions.get(file.path)!==session)return false;
  const view=this.activeHtmlView();
  if(!this.flushSessionSources(session))return false;
  if(view?.session===session)view.saveFocus();
  const io:SessionIO={process:async decide=>{
   try{
    await this.app.vault.process(file,current=>{
     const next=decide(current);
     // 返回 current 也会触发一次写入。仅用专属哨兵中断事务,其余异常交给会话处理。
     if(next===null)throw CONFLICT_SENTINEL;
     return next;
    });
    return 'written';
   }catch(e){
    if(e===CONFLICT_SENTINEL)return 'conflict';
    throw e;
   }
  }};
  const outcome=await session.save(io);
  if(outcome.result==='written'){
   // 卸载中的编辑器可能刚在保存锁释放时补交了新内容,不能取消它的草稿。
   if(!session.dirty&&!await this.drafts.clearDraft(file.path,session))new Notice(this.t('noticeDraftCleanupFailed'),8000);
   // 保存写入的就是预览正在显示的 workingSource(session.save 只前移 baseSource,
   // 不改内容/revision),预览无需重建:原地清掉修改高亮即可。此前这里 renderFrame(true)
   // 先 empty 再等 srcdoc 异步构建,中间露出一帧空白(screencast 实测 40ms 处整帧白)。
   // 真正需要重绘的场景(外部修改、冲突合并、手动刷新)由各自路径调用 renderFrame。
   for(const v of this.htmlViews())if(v.session===session)v.applyChangeHighlights();
   if(view?.session===session)view.restoreFocusAfterSave();
   await this.drainQueuedExternal(file,session);
   this.refreshPanels();
   return true;
  }
  if(!quiet){
   if(outcome.result==='conflict')new Notice(this.t('noticeExternalConflict'),7000);
   else if(outcome.result==='io-error')new Notice(this.t('noticeSaveFailed'));
   else if(outcome.result==='missing')new Notice(this.t('noticeFileMissing'),7000);
   // 'blocked' 此前没有任何提示:正在保存/合并时点保存(工具栏按钮不随状态禁用)是
   // 静默无操作;本地冲突也走这条(审计 round4 BUG 6 的第二半)
   else if(outcome.result==='blocked')new Notice(this.t(session.contentState==='conflict'?'noticeExternalConflict':'noticeSaveBusy'),7000);
  }
  await this.drainQueuedExternal(file,session);
  this.refreshPanels();
  return false;
 }

 // 防抖期间会话可能仍然是 clean。先收取已确认的源码;若仍在选词或因
 // 多窗口分叉无法提交,按存在本地编辑处理,不能把新磁盘版本当作编辑基准。
 private applyExternalChange(session:DocumentSession,disk:string):boolean{
  const pendingLocal=session.operation==='idle'&&disk!==session.baseSource&&
   this.htmlViews().some(v=>v.session===session&&!v.flushSourceSync(false));
  return session.externalChange(disk,pendingLocal)!==null;
 }

 // 保存期间被排队的外部变化:保存一结束就读取磁盘补发,否则它会随标记一起被丢掉,
 // 会话自认干净而磁盘已是对方版本,下一次保存即覆盖(审计 round4 BUG 21)。
 private async drainQueuedExternal(file:TFile,session:DocumentSession):Promise<void>{
  if(!session.hasQueuedExternal||session.operation!=='idle')return;
  session.consumeQueuedExternal();
  const disk=await this.readOrNull(file);
  if(disk!==null&&this.applyExternalChange(session,disk)){
   for(const v of this.htmlViews())if(v.session===session)v.renderFrame(true);
  }
 }

 // 命令检查阶段只读取状态。真正撤销前先提交本轮输入,即使它是第一笔编辑。
 private moveHistory(direction:'undo'|'redo',checking=false):boolean{
  const view=this.activeHtmlView(),session=view?.session;
  if(!view||!session)return false;
  const pending=view.hasPendingSource();
  const canMove=direction==='undo'?pending||session.controller.undoDepth>0:!pending&&session.controller.redoDepth>0;
  if(!canMove)return false;
  if(checking)return true;
  if(!view.flushSourceSync())return false;
  try{
   const {event}=session[direction]();
   this.afterHistoryMove(session,event.steps.some(step=>step.kind!=='text'));
  }catch(e){new Notice(e instanceof Error?e.message:String(e));}
  return true;
 }

 // 撤销/重做后的草稿同步(2026-09-30 复查):此前撤销/重做不碰草稿层,撤销回已保存
 // 内容后磁盘残留撤销前的旧草稿(onunload 只 flush 脏会话,删不掉它),重启后被
 // recover 当成未保存修改复活。现在按普通编辑处理:变干净 → 立即删草稿回 idle;
 // 仍有未保存修改 → 重新排队备份。
 private afterHistoryMove(session:DocumentSession,sourceEdit:boolean){
  for(const v of this.htmlViews())if(v.session===session){
   if(sourceEdit){v.renderFrame(true);continue;}
   v.syncSourceFromSession();
   v.syncTextNodes();
   v.applyChangeHighlights();
  }
  if(!session.dirty&&session.contentState!=='conflict')void this.drafts.clearDraft(session.filePath,session);
  else this.drafts.scheduleSave(session);
  this.refreshPanels();
 }

 // 设置变更的统一入口(设置页回调)。三级要求:
 // 1) 必须**快照**入参:设置页传进来的就是它自己那份可变副本,直接存引用会让
 //    this.settings 与 next 变成同一个对象 —— 下一次变更时 prev 和 next 是同一个引用,
 //    所有 *Changed 判定恒为 false,于是"改第二项设置不再生效"(语言选了英文但界面不变、
 //    开关拨了预览不重绘)。用户反馈设置页问题时暴露(2026-09-15)。
 // 2) ui.language 必须立即生效 —— translator 是稳定委派函数,替换实现即可让所有已持有
 //    该引用的服务/视图改用新语言(此前设置回调只存盘,必须重载插件 —— 审计 round4 缺陷 33);
 // 3) 影响渲染的设置必须让已经渲染出来的内容跟上:网络资源开关影响 meta CSP,
 //    只能重绘 iframe 才生效(此前要手动刷新 —— 审计 round4 缺陷 38 的附带项)。
 private applySettings(incoming:AtelierSettings){
  const prev=this.settings;
  const next=JSON.parse(JSON.stringify(incoming)) as AtelierSettings;
  const langChanged=next.ui.language!==prev.ui.language;
  // 脚本开关与网络开关同样写进预览/嵌入的 CSP 与 sandbox,已渲染内容需重绘
  const networkChanged=next.preview.allowNetworkAssets!==prev.preview.allowNetworkAssets
   ||next.preview.allowScripts!==prev.preview.allowScripts;
  const highlightChanged=next.editor.showChangeHighlights!==prev.editor.showChangeHighlights;
  const sourceChanged=next.source.lineNumbers!==prev.source.lineNumbers||next.source.lineWrapping!==prev.source.lineWrapping;
  const toolbarMoved=next.editor.toolbarPlacement!==prev.editor.toolbarPlacement;
  const embeddingsChanged=next.embeds.enabled!==prev.embeds.enabled
   ||next.embeds.defaultHeight!==prev.embeds.defaultHeight
   ||next.embeds.autoHeightMax!==prev.embeds.autoHeightMax
   ||next.embeds.showDrafts!==prev.embeds.showDrafts
   ||next.embeds.showToolbar!==prev.embeds.showToolbar;
  const draftsToggled=next.drafts.enabled!==prev.drafts.enabled;
  this.settings=next;
  void this.saveData(this.buildPluginData());
  if(langChanged){
   this.translator=createTranslator(resolveLocale(next.ui.language,this.hostLang));
   for(const {command,prefix,key} of this.commandLabels)command.name=prefix+this.t(key);
   this.settingTab.display();
   this.refreshPanels(true);
   for(const v of this.htmlViews())v.relabelToolbar();
   // 面板承载工具栏时,它才是那段 aria-label 的所在地
   for(const v of this.panelViews())v.relabel();
  }
  // 工具栏换位必须立即生效,否则用户改了设置却还看着旧位置那一条
  if(toolbarMoved){
   for(const v of this.htmlViews())v.syncToolbarPlacement();
   for(const v of this.panelViews())v.syncToolbarPlacement();
   if(this.panelNeeded())void this.showPanel(false);
  }
  // 网络开关也写进嵌入的 CSP(此前嵌入写死放行,不受开关控制——README 曾以注记兜底,
  // 现已改为遵循设置);已渲染的嵌入随开关重绘
  if(networkChanged){this.rerenderFrames();this.refreshEmbedHosts();}
  if(next.search.includeHidden!==prev.search.includeHidden)this.refreshPanels();
  if(highlightChanged)for(const v of this.htmlViews())v.applyChangeHighlights();
  if(sourceChanged)for(const v of this.htmlViews())v.reconfigureSourceEditor();
  if(embeddingsChanged||langChanged)this.refreshEmbedHosts();
  // 开关拨动后存量会话的 draftStatus 不会自愈:关闭期间编辑过的会话停在 disabled,
  // 重新开启后面板继续谎报"备份已关闭",直到下一次编辑(审计 m4)。按新设置重算:
  // 开启时脏会话立即重排备份、干净会话清掉残留草稿回 idle;关闭时统一标 disabled。
  if(draftsToggled){
   for(const session of this.sessions.values()){
    if(!next.drafts.enabled){session.draftStatus='disabled';continue;}
    if(session.dirty||session.contentState==='conflict')this.drafts.scheduleSave(session);
    else void this.drafts.clearDraft(session.filePath,session);
   }
   this.refreshPanels();
  }
 }

 // 嵌入渲染参数改变后,已渲染的 Markdown 预览里仍是旧参数(乃至仍显示已关闭的嵌入)。
 // 代码块处理器只在 Markdown 重新渲染时被调用,所以这里主动让所有 Markdown 视图重绘。
 private refreshEmbedHosts(){
  for(const leaf of this.app.workspace.getLeavesOfType('markdown')){
   const v=leaf.view as unknown as {previewMode?:{rerender?:(full?:boolean)=>void}};
   try{v.previewMode?.rerender?.(true);}catch{/* 非阅读模式:忽略 */}
  }
 }

 // 当前文档是否还是 HTML。判据是宿主的 getActiveFile():它在活动叶子不是文档视图
 // (侧栏视图 view.navigation===false)时会退回到最近激活的导航视图,因此点侧栏页签
 // 不会改变它 —— 这正是"没有离开 HTML 文件"的语义判据。
 private htmlStillActive():boolean{
  const file=this.app.workspace.getActiveFile();
  if(!(file instanceof TFile))return false;
  const ext=file.extension.toLowerCase();
  return ext==='html'||ext==='htm';
 }

 // 活动叶子是否属于侧栏(左右侧栏都算,辅助判据)。三条信号都在真实 Obsidian 1.13.7
 // 实测过(probe/results/panel-tab-diag.json):
 //   我们的 HTML 视图:inSidedock=false inModRoot=true;getRoot()≠left/rightSplit
 //   文件列表(左):  inSidedock=true  inModLeft=true;getRoot()===leftSplit;parent 链 …=leftSplit
 //   反链(右):      inSidedock=true  inModRight=true;getRoot()===rightSplit
 //
 // **唯独不能用 getRoot().getType()**:宿主的 WorkspaceItem 根本没有 getType ——
 // obsidian.asar 里搜不到任何 getType 实现(但 getRoot() 本身存在且返回 sidedock),
 // 那种写法在真机上恒为 undefined,会被当成"主编辑区",面板照旧被关掉
 // (我上一版就是这样,用户实测问题依旧)。
 private isSidebarLeaf(leaf:WorkspaceLeaf|null):boolean{
  if(!leaf)return false;
  const ws=this.app.workspace as unknown as {leftSplit?:unknown;rightSplit?:unknown};
  // 1) DOM:View.containerEl(公开 API,0.9.7 起)的祖先里有 .mod-sidedock
  //    (宿主 WorkspaceSidedock 构造函数里 addClass("mod-sidedock")/("mod-"+side+"-split"))
  try{
   const host=(leaf as unknown as {view?:{containerEl?:HTMLElement}}).view?.containerEl;
   if(host?.closest?.('.mod-sidedock, .mod-left-split, .mod-right-split'))return true;
  }catch{/* 继续下一条 */}
  // 2) 模型:getRoot() 在侧栏叶子上就是 leftSplit/rightSplit(实测)
  try{
   const root=(leaf as unknown as {getRoot?:()=>unknown}).getRoot?.();
   if(root&&(root===ws.leftSplit||root===ws.rightSplit))return true;
  }catch{/* 继续下一条 */}
  // 3) parent 链最终指向 leftSplit/rightSplit
  try{
   let item:unknown=leaf;
   for(let i=0;i<8&&item;i++){
    if(item===ws.leftSplit||item===ws.rightSplit)return true;
    item=(item as {parent?:unknown}).parent;
   }
  }catch{/* 忽略 */}
  return false;
 }

 private refreshPanels(force=false){
  // 必须走过滤后的视图列表:1.15 的延迟占位视图没有 refresh/refreshToolbar,
  // 这里抛出的 TypeError 会顺着 onLoadFile 的宿主通知把预览毁成"无法读取文件"
  for(const v of this.panelViews())v.refresh(force);
  for(const v of this.htmlViews())v.refreshToolbar();
 }

 // 只要面板工具栏是模式切换的唯一入口,面板就属于必需而不是可选
 private panelNeeded():boolean{
  return this.settings.sidebar.autoShowHtml||this.settings.editor.toolbarPlacement==='sidebar';
 }

 private refreshPanelToolbars(){
  // 插件重载瞬间残留的面板叶子可能还挂着旧视图实例(不是当前类的 instanceof,
  // 已被 panelViews 滤掉);真机实测这里抛 TypeError 会把 HtmlFileView.onOpen 带崩
  for(const v of this.panelViews())v.refreshToolbar();
 }

 // 链接区刷新去抖:resolved 事件在索引重建期间连发,而反演是全量遍历 resolvedLinks,
 // 400ms 合并一轮足够(清单只读,没有需要即时性的焦点场景)。纯 trailing 会在事件
 // 流持续时被无限推迟(全库重索引/同步),2s 强制落地一次
 private linksTimer:number|null=null;
 private linksFirstAt=0;
 private queueLinksRefresh(){
  const now=Date.now();
  if(this.linksTimer===null)this.linksFirstAt=now;
  else if(now-this.linksFirstAt>=2000){this.flushLinksRefresh();return;}
  if(this.linksTimer!==null)window.clearTimeout(this.linksTimer);
  this.linksTimer=window.setTimeout(()=>this.flushLinksRefresh(),400);
 }
 private flushLinksRefresh(){
  this.linksTimer=null;this.linksFirstAt=0;
  for(const v of this.panelViews())v.refreshLinks();
 }

 private rerenderFrames(){
  for(const v of this.htmlViews()){
   // 不再跳过脏会话:renderFrame 从 session.workingSource 重建,不存在丢弃草稿的风险,
   // 而"正在改 HTML 同时调 CSS"恰恰是最需要自动刷新的场景(审计复检 §3.12)。
   if(v.session)v.renderFrame(true);
  }
 }

 // 资产变化 → 依赖判断 → 只刷新真正引用它的视图(设计 §7.4:依赖图有上限、有环检测)
 private pendingAssets=new Set<string>();
 private queueAssetRefresh(path:string){
  this.pendingAssets.add(path);
  this.assetRefresh();
 }

 private async refreshDependentViews(){
  if(!this.pendingAssets.size)return;
  // 先切换到下一批,避免异步读取 CSS 期间的新事件混进当前遍历。
  const paths=this.pendingAssets;
  this.pendingAssets=new Set<string>();
  const readCss=async(p:string):Promise<string|null>=>{
   const f=this.app.vault.getAbstractFileByPath(p);
   if(!(f instanceof TFile))return null;
   return this.app.vault.cachedRead(f).catch(()=>null);
  };
  for(const v of this.htmlViews()){
   const session=v.session;
   if(!session||!v.file)continue;
   const pagePath=v.file.path;
   try{
    const affected=await isPageDependency(paths,session.workingSource,pagePath,readCss);
    if(affected&&v.session===session&&v.file?.path===pagePath)v.renderFrame(true);
   }catch(e){console.error(e);}
  }
 }

 async showPanel(explicit=false){
  await this.sidebar.showPanel(leaf=>{
   // 叶子刚创建时视图可能仍是延迟占位对象;面板自己 onOpen 时会 refresh,
   // 这里只在真是本插件视图时补一次
   const view=leaf.view;
   if(view instanceof HtmlPanelView)view.refresh(true);
  },explicit);
 }

 // ---- 事件(F01/外部变化/F17) ----
 private registerEvents(){
  this.sidebar.observe();
  this.registerEvent(this.app.workspace.on('active-leaf-change',leaf=>{
   const view=leaf?.view instanceof HtmlFileView?leaf.view:null;
   if(view){
    // 同一文件多开时,切换到另一个编辑器之前同步已确认的输入。
    if(this.active&&this.active!==view&&this.active.session===view.session)this.active.flushSourceSync(false);
    this.active=view;
    (window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection=view.selected;
    if(this.panelNeeded()&&!this.sidebar.isSuppressed())void this.showPanel(false);
    this.refreshPanels();
    this.prevLeafWasHtml=true;
   }else if(leaf?.view.getViewType()!==HTML_PANEL){
    // 只有**当前文档不再是 HTML** 才算离开 HTML 文件。两条信号都从宿主自身取证:
    //
    // 1) 文档语义(主判据):宿主的 getActiveFile() 实现是
    //      `this.activeEditor?.file || this.getActiveFileView()?.file || null`,
    //    而 getActiveFileView() 在活动叶子 view.navigation===false(侧栏视图就是这种)时
    //    会退回"activeTime 最新的导航视图" —— 也就是用户真正在读的那个文档。
    //    所以点侧栏页签时它仍返回我们的 HTML 文件,不会误判成离开。
    // 2) 叶子位置(辅助):侧栏叶子的容器在 .mod-sidedock 内(宿主 WorkspaceSidedock
    //    构造函数加的类)。它只用来保留"切到关系图/空白标签也关面板"的老行为;
    //    即便这条判错,第 1 条也足以挡住"点侧栏页签被误判成离开"。
    if(!this.htmlStillActive()&&!this.isSidebarLeaf(leaf)){
     // 顺序很重要:先离开 HTML(此时记录里还是"进入 HTML 前那个面板"),再更新记录。
     // 反过来会用"用户刚切到的叶子"覆盖记录,于是 otherTarget='previous' 恢复出来的
     // 正是当前叶子本身(审计 round4 BUG 35)。
     if(this.prevLeafWasHtml){
      this.prevLeafWasHtml=false;
      void this.sidebar.closeOnLeave(this.app.workspace.getActiveFile());
     }
     this.active=null;
     this.refreshPanels();
    }
    if(leaf)this.sidebar.notePreviousLeaf(leaf);
   }
  }));
  this.registerEvent(this.app.workspace.on('file-open',file=>{
   const view=this.app.workspace.getActiveViewOfType(HtmlFileView);
   if(file instanceof TFile&&view){
    this.active=view;
    if(this.panelNeeded()&&!this.sidebar.isSuppressed())void this.showPanel(false);
    this.refreshPanels();
   }
  }));
  this.registerEvent(this.app.vault.on('modify',file=>{
   if(!(file instanceof TFile))return;
   const session=this.sessions.get(file.path);
   if(session){
    void (async()=>{
     // 只有会话真的因这次 modify 变化(采用磁盘版/进入冲突/丢失,或补发了排队变化)
     // 才重绘。自身保存触发的 modify 磁盘==baseSource,externalChange 返回 null:
     // saveFile 已经重绘过,这里再 renderFrame 会拆掉尚未加载完成的新帧,把保存前
     // 算好的滚动比例一起丢掉 —— 预览保存后跳回页顶的根因(设计 §11.4 F26)。
     let changed=false;
     const disk=await this.app.vault.read(file).catch(()=>null);
     if(disk===null){session.markMissing();changed=true;}
     else changed=this.applyExternalChange(session,disk);
     if(!changed&&session.hasQueuedExternal&&session.operation==='idle'){
      const disk2=await this.app.vault.read(file).catch(()=>null);
      if(disk2!==null)changed=this.applyExternalChange(session,disk2);
     }
     if(changed){
      for(const v of this.htmlViews())if(v.session===session)v.renderFrame(true);
      this.refreshPanels(true);
     }
    })();
   }
    if(this.settings.preview.autoRefreshAssets&&/\.(css|png|jpe?g|webp|gif|svg|avif|woff2?|ttf|otf|eot)$/i.test(file.path))
    this.queueAssetRefresh(file.path);
  }));
  this.registerEvent(this.app.vault.on('rename',(file,oldPath)=>{
   this.nav.rename(oldPath,file.path);
   // 链接区:改名会改变 resolvedLinks 的键(源路径与目标路径都可能是它)
   this.queueLinksRefresh();
   const session=this.sessions.get(oldPath);
   if(session&&file instanceof TFile){
    this.sessions.delete(oldPath);
    this.sessions.set(file.path,session);
    (session as {filePath:string}).filePath=file.path;
    void this.drafts.flush(session,oldPath);
   }
  }));
  this.registerEvent(this.app.vault.on('delete',file=>{
   if(!(file instanceof TFile))return;
   this.sessions.get(file.path)?.markMissing();
  }));
  // 链接区实时性(2026-10-31):任何笔记的链接增删都会改变 resolvedLinks,而面板的
  // 反向链接清单不走会话 revision 的刷新路径。用整批完成的 resolved(而非逐文件
  // resolve)事件,一次编辑只触发一轮;vault delete 也走 metadataCache 的 deleted。
  this.registerEvent(this.app.metadataCache.on('resolved',()=>this.queueLinksRefresh()));
  this.registerEvent(this.app.metadataCache.on('deleted',()=>this.queueLinksRefresh()));
  // F21 嵌入代码块
  this.registerMarkdownCodeBlockProcessor('html-atelier',(src,el,ctx)=>{
   // embeds.enabled 关闭时不渲染任何嵌入(此前该设置无读取方 —— 审计 round4 缺陷 38)
   if(!this.settings.embeds.enabled)return;
   const child=new EmbedRenderChild({vault:this.app.vault},el,src,ctx.sourcePath,
    {showDrafts:this.settings.embeds.showDrafts,defaultHeight:this.settings.embeds.defaultHeight,autoHeightMax:this.settings.embeds.autoHeightMax,
     showToolbar:this.settings.embeds.showToolbar,nonce:Math.random().toString(36).slice(2,8),allowNetwork:this.settings.preview.allowNetworkAssets,allowScripts:this.settings.preview.allowScripts},
    {getFileByPath:(p)=>{const f=this.app.vault.getAbstractFileByPath(p);return f instanceof TFile?f:null;},
     getResourcePath:(f)=>this.app.vault.getResourcePath(f),
     openHtml:(p)=>{void this.app.workspace.openLinkText(p,'',false);},
     t:this.t,isDirty:(p)=>this.sessions.get(p)?.dirty===true});
   ctx.addChild(child);
  });
 }

 // ---- 命令(F18 §8.2) ----
 private commandLabels:{command:Command;prefix:string;key:TranslationKey}[]=[];
 private registerCommands(){
  const needView=()=>this.activeHtmlView();
  const needSession=()=>{const v=needView();return v?.session&&v.file?{v,s:v.session,f:v.file}:null;};
  // 守卫的返回值必须**原样返回**:此前的助手恒 return true,Obsidian 于是在 check 阶段
  // 认为命令永远可用 —— 20 个命令里 0 个真正受限(审计 round4 缺陷 41)。
  // 约定:run(checking) 返回该命令当前是否可用;checking=true 时只判定不执行。
  // 守卫包装在 src/services/commands.ts(抽出以便测试/探针调用同一实现)
  const register=(key:TranslationKey,options:Omit<Command,'name'>)=>{
   const name=this.t(key);
   const command=this.addCommand({...options,name});
   // 保留宿主给命令加的插件名前缀和原 ID,切换语言不重新注册快捷键。
   if(command&&command.name.endsWith(name)){
    this.commandLabels.push({command,prefix:command.name.slice(0,-name.length),key});
   }
  };
  const cmd=(id:string,key:TranslationKey,run:(checking:boolean)=>boolean)=>{
   register(key,{id,checkCallback:guardCommand(run)});
  };
  cmd('save-html','cmdSaveHtml',c=>{const x=needSession();if(!x)return false;if(!c)void this.saveFile(x.f,x.s);return true;});
  cmd('save-as','menuSaveAs',c=>{const x=needSession();if(!x)return false;if(!c)this.openSaveAs();return true;});
  cmd('open-browser','menuOpenBrowserCurrent',c=>{const v=needSession()?needView():null;if(!v)return false;if(!c)v.openCurrentInBrowser();return true;});
  register('cmdShowPanel',{id:'show-panel',callback:()=>{void this.showPanel(true);}});
  cmd('toggle-mode','cmdToggleMode',c=>{const v=needView();if(!v)return false;if(!c)v.setMode(v.mode==='edit'?'preview':'edit');return true;});
  cmd('toggle-source','cmdToggleSource',c=>{const v=needView();if(!v)return false;if(!c)v.setMode(v.mode==='source'?'preview':'source');return true;});
  cmd('toggle-split','cmdToggleSplit',c=>{const v=needView();if(!v)return false;if(!c)v.setMode(v.mode==='split'?'preview':'split');return true;});
  cmd('refresh-preview','tbRefresh',c=>{const v=needView();if(!v)return false;if(!c)v.renderFrame(true);return true;});
  cmd('zoom-reset','tbZoomReset',c=>{const v=needView();if(!v)return false;if(!c){v.zoom=100;v.applyViewport();}return true;});
  cmd('nav-back','tbBack',c=>{const v=needView();if(!v||!this.nav.canBack(v))return false;if(!c)v.goBack();return true;});
  cmd('nav-forward','tbForward',c=>{const v=needView();if(!v||!this.nav.canForward(v))return false;if(!c)v.goForward();return true;});
  cmd('undo','panelUndo',c=>this.moveHistory('undo',c));
  cmd('redo','panelRedo',c=>this.moveHistory('redo',c));
  register('menuDraftManager',{id:'draft-manager',callback:()=>{new DraftManagerModal(this.t,this.drafts,path=>{void this.app.workspace.openLinkText(path,'',false);},this.app,()=>this.settings).open();}});
  cmd('conflict-manager','menuConflict',c=>{const x=needSession();if(!x||x.s.contentState!=='conflict')return false;if(!c)this.openConflict();return true;});
  cmd('copy-page-link','menuCopyPageLink',c=>{const x=needSession();if(!x)return false;if(!c)this.commandCopyPageLink();return true;});
  cmd('copy-section-link','menuCopySectionLink',c=>{const x=needSession();if(!x)return false;if(!c)this.commandCopySectionLink();return true;});
  cmd('insert-embed','commandInsertEmbed',c=>{const md=this.app.workspace.getActiveViewOfType(MarkdownView);if(!md)return false;if(!c)this.commandInsertEmbed();return true;});
  cmd('locate-source','sourceLocateSource',c=>{const sel=(window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection;const x=needSession();if(!x||sel?.offset===undefined)return false;if(!c)this.activeHtmlView()?.locateInSource(sel.offset);return true;});
  register('menuDisableSidebar',{id:'disable-sidebar-auto',callback:()=>{
   const patch=this.sidebar.disableAllActions();
   this.settings={...this.settings,...patch};
   void this.saveData(this.buildPluginData());
   new Notice(this.t('menuDisableSidebar'));
  }});
 }

 private commandCopyPageLink(){
  const file=this.activeHtmlView()?.file;
  if(file)void this.noteRef.copyPage(file,'md');
 }

 private commandCopySectionLink(){
  const v=this.activeHtmlView();
  const file=v?.file;
  if(!file)return;
  const anchor=v?.currentAnchor;
  // 没有锚点时什么都没复制,不能提示"已复制"(审计 round4 缺陷 40:文案与行为相反)
  if(!anchor){new Notice(this.t('noticeNoAnchor'));return;}
  void this.noteRef.copySection(file,anchor.replace(/^#/,''),'md');
 }

 private commandInsertEmbed(){
  const md=this.app.workspace.getActiveViewOfType(MarkdownView);
  filePickerModal(this.app,f=>['html','htm'].includes(f.extension.toLowerCase()),path=>{
   if(!md)return;
   md.editor.replaceSelection(`${embedCode(path,'auto','auto',null,true)}\n`);
  });
 }

 private openSaveAs(){
  const v=this.activeHtmlView();
  if(!v?.file||!v.session)return;
  const source=v.sourceForCopy();
  if(source===null)return;
  new SaveAsModal(this.t,v.file,source,()=>this.settings,this.saveAs,created=>{
   void this.app.workspace.openLinkText(created.path,'',false);
  },this.app).open();
 }

 private refreshSession(session:DocumentSession){
  for(const view of this.htmlViews())if(view.session===session)view.renderFrame(true);
  this.refreshPanels(true);
 }

 private openConflict(){
  const v=this.activeHtmlView();
  if(!v?.file||!v.session||v.session.contentState!=='conflict'||!this.flushSessionSources(v.session))return;
  // 对话框存活期间同一个 leaf 可以改开别的文件。始终绑定最初比较的文件与会话。
  const {file,session}=v;
  new ConflictModal(this.t,file,session,this.merge,()=>this.refreshSession(session),
   ()=>this.commitMerged(file,session),()=>this.adoptDiskFor(file,session),this.app,
   ()=>this.sessions.get(file.path)===session&&this.flushSessionSources(session)).open();
 }

 private async commitMerged(file:TFile,session:DocumentSession):Promise<'written'|'conflict'|'missing'|'io-error'>{
  // 选择全部磁盘内容时合并稿已经在盘上,不应再写一次或误报写入失败。
  if(!session.dirty){
   if(!await this.drafts.clearDraft(file.path,session))new Notice(this.t('noticeDraftCleanupFailed'),8000);
   return 'written';
  }
  // 同步所有编辑器后再等待异步备份,否则期间的输入会基于合并前的旧文本。
  this.refreshSession(session);
  const revision=session.revision;
  await this.drafts.flush(session);
  if(session.draftStatus==='failed')new Notice(this.t('noticeDraftPersistFailed'),8000);
  if(session.revision!==revision||this.htmlViews().some(v=>v.session===session&&v.hasPendingSource()))return 'io-error';
  if(await this.saveFile(file,session,true))return 'written';
  if(session.contentState==='conflict')return 'conflict';
  if(session.contentState==='missing')return 'missing';
  return 'io-error';
 }

 private async adoptDiskFor(file:TFile,session:DocumentSession):Promise<boolean>{
  if(!this.flushSessionSources(session))return false;
  const revision=session.revision;
  const disk=await this.readOrNull(file);
  if(disk===null){new Notice(this.t('conflictDiskMissing'),8000);return false;}
  if(!this.flushSessionSources(session)||session.revision!==revision||this.sessions.get(file.path)!==session){
   new Notice(this.t('conflictExpired'));
   return false;
  }
  try{session.adoptRemote(disk);}
  catch(e){new Notice(e instanceof Error?e.message:String(e),7000);return false;}
  this.refreshSession(session);
  if(!await this.drafts.clearDraft(file.path,session)){
   new Notice(this.t('noticeDraftCleanupFailed'),8000);
   return false;
  }
  if(!session.dirty)new Notice(this.t('statusClean'));
  return true;
 }

 // 读不到文件一律归一为 null:mock 与某些适配器会返回 undefined 而不是抛错,
// 直接与 null 比较会让"文件缺失"分支失效。
 private async readOrNull(file:TFile):Promise<string|null>{
  const raw=await this.app.vault.read(file).catch(()=>null);
  return raw===undefined?null:raw;
 }

 private adoptRemote(){
  const v=this.activeHtmlView();
  if(v?.file&&v.session)void this.adoptDiskFor(v.file,v.session);
 }

 private async migrateV1Drafts(legacy:LegacyStored['drafts']){
  let result;
  try{result=migrateLegacyDrafts({drafts:legacy},getDeviceId(),Date.now());}
  catch(e){console.error('v1 迁移解析失败',e);return;}
  for(const record of result.records){
   try{await this.drafts.storeRef.saveDraft(record);}catch{/* 失败保留原始数据,不阻塞加载(A33) */}
  }
  if(result.manual.length)new Notice(this.t('noticeDraftRestoredConflict'));
 }

 buildPluginData():PluginData{
  const retained=this.retainedUnknown;
  return {settings:{...this.settings},retained,nav:this.nav.toJSON(this.settings.preview.positionLimit),migratedV1:true};
 }
}

// Blob URL Worker 传输(D0-08 实测可用)
function blobWorkerTransport(src:string){
 return ():WorkerTransport=>{
  const blob=new Blob([src],{type:'text/javascript'});
  const url=URL.createObjectURL(blob);
  const w=new Worker(url);
  let onMsg:(m:unknown)=>void=()=>{};
  w.onmessage=e=>onMsg(e.data);
  return {
   post:(msg:unknown)=>w.postMessage(msg),
   terminate:()=>{w.terminate();URL.revokeObjectURL(url);},
   onMessage:(cb:(m:unknown)=>void)=>{onMsg=cb;},
  };
 };
}
