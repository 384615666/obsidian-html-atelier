import {ItemView, Notice, WorkspaceLeaf, setIcon} from 'obsidian';
import {DocumentSession} from '../core/session';
import {parseDocument,alignSegments} from '../model';
import {SourceIndex} from '../parsing/sourceIndex';
import {pickedFileRef} from '../services/saveAsPlan';
import {excerpt,findText,planReplacements,type SearchHit} from './search';
import {buildTextMap,replaceLogical,type SourceRange,TextContainer} from '../parsing/textMap';
import {planParagraphEdit,containerIndexForOffset,containerForOffset} from '../parsing/paragraphEdit';
import {escapeAttrValue,escapeText} from '../parsing/escape';
import {SelectionInfo} from './selectionTypes';
import {ViewToolbar,ToolbarTarget} from './toolbar';
import {debugLog} from '../services/debug';
import {collectPageLinks,anchorRangesForKey,firstSegmentIds,linkKeyOf} from '../services/linkIndex';
import type {ResolvedLink} from '../services/links';
import type {AtelierSettings} from '../settings/schema';
import {resolveLocale,type Translator} from '../i18n';

// HTML 专属侧栏(F08/F09/F10/F11/F17/F26,§4.2):
// 工具栏(后退/前进/模式/刷新/宽度/缩放/更多)→ 文件名 → 搜索 → 编辑/大纲/修改/资源
// → 内容 → 状态与保存。所有修改入口进入同一 DocumentSession。
// editor.toolbarPlacement='sidebar' 时,工具栏只在这里存在,作用于**当前活动的
// HTML 视图**(与面板的其它控件一致)。

export const HTML_PANEL='html-atelier-panel';

// 标签顺序是排版的一部分:滑动指示块的宽度等于 1/标签数,顺序/数量变了 CSS 也要跟着变
const TAB_KEYS=['edit','outline','changes','resources'] as const;
type PanelTab=typeof TAB_KEYS[number];
interface OutlineState {
 open:boolean;
 selected:{htmlId:string|null;tag:string;text:string;start:number;source:string}|null;
}
// 资源标签三个区块(反向链接/出链/引用资源)的折叠状态,按会话记忆
type SectionKey='backlinks'|'outgoing'|'resources';
type SectionState=Record<SectionKey,boolean>;

export interface PanelCallbacks {
 settings:()=>AtelierSettings;
 t:Translator;
 // 工具栏的作用对象:当前活动的 HTML 文件视图(没有时返回全禁用的空目标)
 toolbarTarget:()=>ToolbarTarget;
 getActiveSession():{session:DocumentSession; filePath:string; pendingSource:boolean}|null;
 activeFilePath():string|null;
 applyTextPatch(patch:import('../core/patch').TextPatch,origin?:'edit'|'restore'):void;
 applyPatches(patches:import('../core/patch').TextPatch[],kind:'text'|'attribute'|'image'|'structure'|'source',groupingKey:string|null,origin?:'edit'|'restore',silent?:boolean):boolean;
 locateInSource(offset:number):void;
 // 「修改」清单的定位:源码与预览都要到那处改动(F11)
   locateChange(offset:number,segmentId:string|null):void;
 locatePreview(segmentId:string):void;
 // 搜索命中:在预览里选中那段文字(视图选择、预览选中框、侧栏表单三者一致)
 selectInPreview(segmentId:string):void;
 // 无文字锚点(图片链接)的定位:预览文档里找同目标第 index 次出现,滚动+描边闪烁。
 // 返回 false 表示预览侧够不着(脚本模式跨源沙箱),调用方退回源码定位
 locatePreviewLink(key:string,index:number):boolean;
 // 返回是否真的定位到了:大纲点击需要据此决定要不要退回锚点/源码
 revealInPreview(containerIndex:number,lStart:number,lEnd:number):boolean;
 saveActive():void;
 undo():void;
 redo():void;
 openFileByPath(path:string):void;
 pickLibraryFile(filter:(f:{path:string; extension:string})=>boolean):Promise<string|null>;
 importImage():Promise<string|null>;
 copyPageLink():void;
 copySectionLink():void;
 conflictOpen():void;
 adoptRemote():void;
 exportDraftAsCopy():void;
 flushSource():boolean;
 revealMatch(ranges:SourceRange[]):void;
 clearMatch():void;
 // 链接区(资源标签,2026-10-31):反链来自 resolvedLinks 反演,出链用宿主同一解析器。
 // sourcePath 由面板显式传入:相对链接必须按**本会话文件**的目录解析,取活动视图
 // 会在多 HTML 视图时解析到别的文件下面(审计 round1)
 listBacklinks(path:string):{source:string; count:number}[];
 resolvePageLink(href:string,sourcePath:string):ResolvedLink;
 openResolvedLink(resolved:ResolvedLink):void;
}

export class HtmlPanelView extends ItemView {
 private fileLabel!:HTMLElement;
 private fileName!:HTMLElement;
 private fileFolder!:HTMLElement;
 private replaceToggle!:HTMLButtonElement;
 private replaceAllBtn!:HTMLButtonElement;
 private replaceWrap!:HTMLElement;
 private searchBox!:HTMLInputElement;
 private searchCase!:HTMLInputElement;
 private searchResults!:HTMLElement;
 private tabsEl!:HTMLElement;
 private content!:HTMLElement;
 private statusFile!:HTMLElement;
 private statusDraft!:HTMLElement;
 private saveBtn!:HTMLButtonElement;
 private undoBtn!:HTMLButtonElement;
 private redoBtn!:HTMLButtonElement;
 private tab:PanelTab='edit';
 // 整段表单里点「文字片段」置位,下一次 renderEditTab 消费:这一次强制片段表单
 private segmentOverride=false;
 private searchHits:SearchHit[]=[];private searchAt=-1;
 private replaceBox!:HTMLInputElement;
 private lastRenderedRev='';
 private lastRenderedSession:DocumentSession|null=null;
 private outlineStates=new WeakMap<DocumentSession,OutlineState>();
 private outlineOwner:DocumentSession|null=null;
 callbacks:PanelCallbacks;

 constructor(leaf:WorkspaceLeaf,callbacks:PanelCallbacks){
  super(leaf);
  this.callbacks=callbacks;
 }

 getViewType(){return HTML_PANEL;}
 getDisplayText(){return 'HTML Atelier';}
 getIcon(){return 'text-cursor-input';}

 async onOpen(){
  const t=this.callbacks.t;
  this.tab=this.callbacks.settings().sidebar.defaultTab;
  const root=this.contentEl;
  root.empty();
  root.lang=this.language();
  root.addClass('html-atelier-panel');
  this.fileLabel=root.createDiv({cls:'html-atelier-file'});
  const fileIcon=this.fileLabel.createSpan({cls:'html-atelier-fileicon',attr:{'aria-hidden':'true'}});setIcon(fileIcon,'file-code-2');
  const fileInfo=this.fileLabel.createDiv({cls:'html-atelier-fileinfo'});
  this.fileName=fileInfo.createDiv({cls:'html-atelier-filename'});
  this.fileFolder=fileInfo.createDiv({cls:'html-atelier-filefolder'});
  this.toolbarHost=root.createDiv({cls:'html-atelier-toolbarhost'});
  // 搜索与替换合成一张卡片:两块输入框各自描边、各自贴边会显得很碎
  const searchBlock=root.createDiv({cls:'html-atelier-searchblock'});
  const searchWrap=searchBlock.createDiv({cls:'html-atelier-searchwrap'});
  const searchIcon=searchWrap.createSpan({cls:'html-atelier-searchicon',attr:{'aria-hidden':'true'}});setIcon(searchIcon,'search');
  this.searchBox=searchWrap.createEl('input',{cls:'html-atelier-search',attr:{type:'search','aria-label':t('searchLabel'),placeholder:''}});
  // 大小写开关:此前是一个没有说明文字的裸复选框。改成 "Aa" 小标签,
  // 真正的 checkbox 铺满标签(透明),所以点击与键盘焦点都落在原生控件上。
  this.searchCase=searchWrap.createEl('input',{attr:{type:'checkbox','aria-label':t('searchCase')}});
  // Obsidian 会用 aria-label 显示提示,外层 label 的 title 会再弹出系统气泡。
  const caseLabel=searchWrap.createEl('label',{cls:'html-atelier-caselabel',text:'Aa'});
  caseLabel.prepend(this.searchCase);
  this.replaceToggle=searchWrap.createEl('button',{cls:'html-atelier-replacetoggle',attr:{type:'button','aria-label':t('panelToggleReplace'),'aria-expanded':'false'}});
  setIcon(this.replaceToggle,'replace');
  this.replaceToggle.addEventListener('click',()=>{
   this.replaceWrap.hidden=!this.replaceWrap.hidden;
   this.replaceToggle.setAttribute('aria-expanded',String(!this.replaceWrap.hidden));
   if(!this.replaceWrap.hidden)this.replaceBox.focus();
  });
  const syncCase=()=>caseLabel.toggleClass('html-atelier-caselabel-on',this.searchCase.checked);
  syncCase();
  this.searchBox.addEventListener('input',e=>{if(!(e as InputEvent).isComposing)this.runSearchDebounced();});
  this.searchBox.addEventListener('compositionend',()=>this.runSearchDebounced());
  this.searchBox.addEventListener('keydown',e=>{
   if(e.isComposing||this.composing)return;
   if(e.key==='Enter'){e.preventDefault();this.moveMatch(e.shiftKey?-1:1);}
   if(e.key==='Escape'){e.preventDefault();this.searchBox.value='';this.runSearch();}
  });
  this.searchCase.addEventListener('change',()=>{syncCase();this.runSearch();});
  // F13 查找替换:普通文本,全文正文范围;命中预览后一次事务替换
  const replaceWrap=searchBlock.createDiv({cls:'html-atelier-searchwrap html-atelier-replacewrap'});
  this.replaceWrap=replaceWrap;replaceWrap.hidden=true;
  this.replaceBox=replaceWrap.createEl('input',{cls:'html-atelier-search',attr:{type:'text','aria-label':t('searchReplace'),placeholder:''}});
  this.replaceBox.placeholder=t('searchReplace');
  const replaceAllBtn=replaceWrap.createEl('button',{cls:'html-atelier-btnrow',attr:{type:'button'},text:t('searchReplaceAll')});
  this.replaceAllBtn=replaceAllBtn;
  replaceAllBtn.addEventListener('click',()=>this.replaceAll());
  this.replaceBox.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();this.replaceAll();}});
  this.searchResults=root.createDiv({cls:'html-atelier-searchresults'});
  this.tabsEl=root.createDiv({cls:'html-atelier-tabs'});
  this.content=root.createDiv({cls:'html-atelier-panelcontent'});
  const statusbar=root.createDiv({cls:'html-atelier-statusbar'});
  const statusInfo=statusbar.createDiv({cls:'html-atelier-statusinfo'});
  this.statusFile=statusInfo.createDiv({cls:'html-atelier-statusfile',attr:{'aria-live':'polite'}});
  this.statusDraft=statusInfo.createDiv({cls:'html-atelier-statusdraft',attr:{'aria-live':'polite'}});
  const actions=statusbar.createDiv({cls:'html-atelier-statusactions'});
  this.undoBtn=actions.createEl('button',{attr:{'type':'button','aria-label':t('panelUndo')}});
  const undoIcon=this.undoBtn.createSpan();setIcon(undoIcon,'undo-2');
  this.undoBtn.addEventListener('click',()=>this.callbacks.undo());
  this.redoBtn=actions.createEl('button',{attr:{'type':'button','aria-label':t('panelRedo')}});
  const redoIcon=this.redoBtn.createSpan();setIcon(redoIcon,'redo-2');
  this.redoBtn.addEventListener('click',()=>this.callbacks.redo());
  this.saveBtn=actions.createEl('button',{cls:'html-atelier-savebtn',attr:{'type':'button'}});
  this.saveBtn.addEventListener('click',()=>this.callbacks.saveActive());
  this.buildTabs();
  this.syncToolbarPlacement();
  // 组合输入状态(冒泡到根:覆盖面板内所有输入控件)
  root.addEventListener('compositionstart',()=>{this.composing=true;});
  root.addEventListener('compositionend',()=>{this.composing=false;});
  // 失焦意味着组合已结束或被打断:兜底清标志,避免它卡住导致此后永不重绘
  root.addEventListener('focusout',()=>{this.composing=false;});
  this.refresh(true);
 }

 // ---- 工具栏(F16:editor.toolbarPlacement='sidebar' 时只在这里) ----
 // 保存按钮不重复:面板状态行已有;文件名与脏标记也用状态行与文件名标签呈现。
 syncToolbarPlacement(){
  if(!this.toolbarHost)return;
  const here=this.callbacks.settings().editor.toolbarPlacement==='sidebar';
  if(here&&!this.toolbar){
   this.toolbar=new ViewToolbar(this.toolbarHost,()=>this.callbacks.toolbarTarget(),this.callbacks.t,{showTitle:false,showSave:false});
  }else if(!here&&this.toolbar){
   this.toolbar.destroy();this.toolbar=null;
  }
  this.toolbarHost.toggleClass('html-atelier-hidden',!here);
  this.refreshToolbar();
 }

 // 首次源码输入便更新操作按钮,不等防抖,也不必重绘面板内容。
 refreshToolbar(active=this.callbacks.getActiveSession()){
  this.toolbar?.refresh();
  if(!this.saveBtn)return;
  const s=active?.session,pending=active?.pendingSource;
  const locked=!s||s.operation!=='idle'||s.contentState==='missing';
  this.undoBtn.disabled=locked||(!pending&&s.controller.undoDepth===0);
  this.redoBtn.disabled=locked||!!pending||s.controller.redoDepth===0;
  this.saveBtn.disabled=locked||(!s.dirty&&!pending)||s.contentState==='conflict';
 }

 // 语言热切:面板静态文案此前只在 onOpen 求值一次,切换语言后标签页与占位符
 // 会留在旧语言(工具栏更明显——它是现在唯一的模式入口)。
 private language(){
  return resolveLocale(this.callbacks.settings().ui.language,(window as {moment?:{locale:()=>string}}).moment?.locale()??null);
 }

 relabel(){
  if(!this.content)return;
  this.contentEl.lang=this.language();
  const t=this.callbacks.t;
  for(const [button,key] of [[this.undoBtn,'panelUndo'],[this.redoBtn,'panelRedo']] as const){
   button.setAttribute('aria-label',t(key));
  }
  this.searchBox.setAttribute('aria-label',t('searchLabel'));
  this.replaceBox.setAttribute('aria-label',t('searchReplace'));
  this.searchCase.setAttribute('aria-label',t('searchCase'));
  this.buildTabs();
  this.searchBox.placeholder=this.callbacks.t('searchPlaceholder');
  this.replaceBox.placeholder=this.callbacks.t('searchReplace');
  this.replaceToggle.setAttribute('aria-label',this.callbacks.t('panelToggleReplace'));
  this.replaceAllBtn.setText(this.callbacks.t('searchReplaceAll'));
  this.runSearch();
  this.toolbar?.relabel(this.callbacks.t);
  this.refresh(true);
 }

 private toolbar:ViewToolbar|null=null;
 private toolbarHost:HTMLElement|null=null;

 // 只建一次按钮;切换标签走 setTab()。此前每次点击都重建整条标签栏:
 // 指示块的过渡会被重新挂载(视觉上闪一下),外部持有的按钮引用也会失效。
 private buildTabs(){
  const t=this.callbacks.t;
  this.tabsEl.empty();
  for(const key of TAB_KEYS){
   const label={edit:t('tabEdit'),outline:t('tabOutline'),changes:t('tabChanges'),resources:t('tabResources')}[key];
   const b=this.tabsEl.createEl('button',{attr:{'type':'button','aria-label':label}});
   const icon=b.createSpan({attr:{'aria-hidden':'true'}});setIcon(icon,{edit:'sliders-horizontal',outline:'list-tree',changes:'git-compare-arrows',resources:'layers'}[key]);
   b.createSpan({cls:'html-atelier-tablabel',text:label});
   b.addEventListener('click',()=>this.setTab(key));
  }
  this.syncTabs();
 }

 // 切换当前标签(含指示块位置与入场动效)。段落表单/大纲的"回到编辑"入口也走这里,
 // 否则手工改 this.tab 后高亮会停在旧标签上。
 setTab(key:PanelTab){
  if(this.tab===key)return;
  this.tab=key;
  this.syncTabs();
  this.playEnter();
  this.refresh(true);
 }

 private syncTabs(){
  const index=Math.max(0,TAB_KEYS.indexOf(this.tab));
  [...this.tabsEl.children].forEach((el,i)=>{el.toggleClass('html-atelier-active',i===index);el.setAttribute('aria-pressed',String(i===index));});
  // 选中指示块由 CSS 变量定位(索引 × 自身宽度),位移交给 CSS 过渡 → 滑块滑过去
  this.tabsEl.style.setProperty('--html-atelier-tab',String(index));
 }

 // 切标签时的入场动画。同一个类不能连续触发两次动画(第二次不会重放),
 // 所以先摘掉、强制重排、再挂上。
 private playEnter(){
  const el=this.content;
  if(!el)return;
  el.toggleClass('html-atelier-enter',false);
  void el.offsetWidth;
  el.toggleClass('html-atelier-enter',true);
 }

 refresh(force=false){
  if(!this.content)return;
  // Read the live details state before replacing DOM; toggle events may still be queued.
  // 排除带 data-ha-section 的区块(资源标签的链接区自己抢救,别写进大纲状态)
  const details=this.content.querySelector<HTMLDetailsElement>('.html-atelier-textlistdetails:not([data-ha-section])');
  if(details&&this.outlineOwner)this.outlineState(this.outlineOwner).open=details.open;
  // 工具栏状态不随 revision 变化,必须放在下面的"内容未变就不重绘"早退之前
  const active=this.callbacks.getActiveSession();
  this.refreshToolbar(active);
  const t=this.callbacks.t;
  const file=this.callbacks.activeFilePath();
  const parts=file?.split('/')??[];
  this.fileName.setText(parts.pop()??t('panelNoActiveHtml'));
  this.fileFolder.setText(file?(parts.join('/')||'HTML'):'HTML Atelier');
  this.fileLabel.toggleClass('html-atelier-fileempty',!file);
  this.fileLabel.title=file??t('panelNoActiveHtml');
  const s=active?.session??null;
  if(s!==this.searchOwner||(s?.revision??-1)!==this.searchRevision||this.includeHidden!==this.callbacks.settings().search.includeHidden)this.runSearch();
  this.saveBtn.setText(t('tbSave'));
  // 状态栏:文件状态 + 草稿状态(§4.2)
  let fileStatus:string;
  if(!s)fileStatus=t('statusClean');
  else if(s.operation==='saving')fileStatus=t('statusSaving');
  else if(s.operation==='merging')fileStatus=t('statusMerging');
  else if(s.contentState==='conflict')fileStatus=t('statusConflict');
  // 文件已被删除/重命名时要区别于"没有打开 HTML":两者此前共用一句提示,
  // 用户无法判断是没打开还是文件没了(审计复检 §3.23 M9)
  else if(s.contentState==='missing')fileStatus=t('statusFileMissing');
  else if(s.dirty)fileStatus=t('statusDirty',{n:this.countChanges(s)});
  else fileStatus=t('statusClean');
  this.statusFile.setText(fileStatus);
  this.statusFile.toggleClass('html-atelier-statusdirty',!!s?.dirty);
  this.statusFile.toggleClass('html-atelier-conflict-text',s?.contentState==='conflict');
  // idle(干净且无草稿)与"没有会话"同样显示为空:干净文件不该出现误导性草稿文案
  this.statusDraft.setText(s?{idle:'',pending:t('statusDraftPending'),writing:t('statusDraftWriting'),saved:t('statusDraftSaved'),failed:t('statusDraftFailed'),disabled:t('statusDraftDisabled')}[s.draftStatus]:'');
  // 内容:revision 与保存基准都未变且非强制时不重绘(保持输入焦点)。
  // 基准必须进键:保存只前移 baseSource、不动 revision,键里没有它时保存后的非强制
  // 刷新一律早退,「修改」清单还列着已写回的条目(宣传片 05 镜头实测)
  const rev=s?`${s.revision}:${s.contentState}:${s.parsedRevision}:${s.baseHash}`:'';
  // 输入法组合中任何重绘都会打断候选词,一律推迟(见 composing 的说明)
  if(this.composing)return;
  if(!force&&s===this.lastRenderedSession&&rev===this.lastRenderedRev)return;
  // 面板里正在输入时也不重建:每次提交都会推进 revision,而这里重建 DOM 会把
  // 输入框换掉——焦点与插入点全丢,结果是"敲了一个字母就再也打不进去"
  // (用户反馈 2026-09-14)。值本身由用户自己的输入维持,只需要同步派生状态;
  // 切标签(setTab)与外部变化等路径是 force=true,不受此限制。
  if(!force&&s===this.lastRenderedSession&&this.isEditingInPane()){this.syncDerived();return;}
  this.lastRenderedRev=rev;
  this.lastRenderedSession=s;
  this.derivedSyncs=[];
  this.searchBox.placeholder=t('searchPlaceholder');
  if(!s){this.content.empty();this.content.createDiv({cls:'html-atelier-panelnote',text:t('formEmptyNoSelection')});return;}
  if(this.tab==='edit')this.renderEditTab(s);
  else if(this.tab==='outline')this.renderOutlineTab(s);
  else if(this.tab==='changes')this.renderChangesTab(s);
  else this.renderResourcesTab(s);
 }

 // 输入期间不重建面板 DOM,但表单里的**派生状态**(按钮禁用等)必须跟上,
 // 否则用户改完文字后「恢复此项」还是灰的、点不动(不重建的直接后果)
 private derivedSyncs:(()=>void)[]=[];
 private syncDerived(){for(const fn of this.derivedSyncs)fn();}

 // 面板内容区里是否有正在输入的控件(输入框/文本域/contenteditable)
 private isEditingInPane():boolean{
  const el=this.contentEl?.ownerDocument?.activeElement;
  if(!el||!this.content?.contains(el))return false;
  const tag=el.tagName;
  return tag==='INPUT'||tag==='TEXTAREA'||(el as HTMLElement).isContentEditable===true;
 }

 // 输入法组合(中文/日文)状态。composition 事件会冒泡,所以挂在根上即可覆盖
 // 面板内所有输入控件:组合期间的 input 事件带的是拼音,既不该提交进文档,
 // 也不该在此时重建 DOM。
 private composing=false;

 private countChanges(s:DocumentSession):number{
  // 按 alignSegments 对齐计数:按 id 对齐会在增删文字节点后把后续段落全算成"已修改"
  const base=parseDocument(s.baseSource).segments;
  const work=parseDocument(s.workingSource).segments;
  let n=0;
  for(const pr of alignSegments(base,work))if(!pr.base||!pr.work||pr.base.text!==pr.work.text)n++;
  if(s.workingSource!==s.baseSource&&!n)n=1;
  return n;
 }

 // ---- 编辑标签:按选择类型渲染表单(F08/F15/F20) ----
 private renderEditTab(s:DocumentSession){
  const t=this.callbacks.t;
  const sel=this.currentSelection();
  this.content.empty();
  // segmentFormOnce 必须在任何早退之前消费:整段表单里点「文字片段」后的一次性例外,
  // 若选择为空时未消费会泄漏到下一次文字选择(那一次会绕过默认整段设置)
  const segmentFormOnce=this.segmentOverride;
  this.segmentOverride=false;
  if(s.contentState==='conflict'){
   // 冲突操作条在编辑标签常显,不受选中对象影响(报告 §11.1)
   const bar=this.content.createDiv({cls:'html-atelier-conflictbar'});
   bar.createDiv({text:t('conflictTitle')});
   const b1=bar.createEl('button',{attr:{'type':'button'},text:t('menuConflict')});
   b1.addEventListener('click',()=>this.callbacks.conflictOpen());
   const b2=bar.createEl('button',{attr:{'type':'button'},text:t('conflictUseDiskVersion')});
   b2.addEventListener('click',()=>this.callbacks.adoptRemote());
   const b3=bar.createEl('button',{attr:{'type':'button'},text:t('panelExportDraft')});
   b3.addEventListener('click',()=>this.callbacks.exportDraftAsCopy());
  }
  if(!sel){
   this.content.createDiv({cls:'html-atelier-panelnote',text:this.callbacks.settings().editor.defaultMode==='preview'?t('formEmptyPreview'):t('formEmptyNoSelection')});
   return;
  }
  // editor.defaultTextMode==='paragraph' 时直接进整段表单(此前该设置无读取方)
  if(sel.kind==='text'&&sel.segmentId){
   if(this.callbacks.settings().editor.defaultTextMode==='paragraph'&&!segmentFormOnce){
    const {index,map}=this.rebuild();
    const model=parseDocument(s.workingSource);
    const seg=model.segments.find(x=>x.id===sel.segmentId);
    const node=seg?index.nodes.find(n=>n.kind==='text'&&n.start===seg.start):undefined;
    const ci=node&&node.kind==='text'?containerIndexForOffset(map,node.start,index):-1;
    if(ci>=0){this.renderParagraphForm(s,{...sel,kind:'paragraph',containerIndex:ci});return;}
   }
   this.renderTextForm(s,sel);
  }
  else if(sel.kind==='link')this.renderLinkForm(s,sel);
  else if(sel.kind==='image')this.renderImageForm(s,sel);
  else if(sel.kind==='paragraph')this.renderParagraphForm(s,sel);
 }

 private currentSelection():SelectionInfo|null{
  const ev=(window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection;
  return ev??null;
 }

 private renderTextForm(s:DocumentSession,sel:SelectionInfo){
  const t=this.callbacks.t;
  const model=parseDocument(s.workingSource);
  const seg=model.segments.find(x=>x.id===sel.segmentId);
  if(!seg){this.content.createDiv({cls:'html-atelier-panelnote',text:t('formEmptyNoSelection')});return;}
  const wrap=this.content.createDiv({cls:'html-atelier-form'});
  const head=wrap.createDiv({cls:'html-atelier-formhead'});
  head.createSpan({text:t('formTextLabel')});
  head.createSpan({cls:'html-atelier-muted',text:t(seg.kind==='标题'?'kindHeading':seg.kind==='段落'?'kindParagraph':seg.kind==='按钮'?'kindButton':seg.kind==='链接'?'changesKindLink':'changesKindText')});
  const ta=wrap.createEl('textarea',{cls:'html-atelier-textarea',attr:{rows:'5','aria-label':t('formTextLabel'),spellcheck:'false'}});
  ta.value=seg.text;
  const hint=wrap.createDiv({cls:'html-atelier-hint',text:t('formHintSegment')});
  const btnRow=wrap.createDiv({cls:'html-atelier-btnrow'});
  const paraBtn=btnRow.createEl('button',{attr:{'type':'button'},text:t('formParagraph')});
  paraBtn.addEventListener('click',()=>{
   const {index,map}=this.rebuild();
   // 按源偏移定位容器:两个内容相同的段落必须落到用户实际点的那一个(round4 BUG 9);
   // 缩进开头的节点由按节点回退兜住(paragraphEdit.ts 的说明)
   const node=index.nodes.find(n=>n.kind==='text'&&n.start===seg.start);
   let ci=node?containerIndexForOffset(map,node.start,index):-1;
   if(ci<0)ci=map.findIndex(c=>c.logical.includes(seg.text));
   if(ci>=0){(window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection={kind:'paragraph',containerIndex:ci};this.refresh(true);}
   else new Notice(this.callbacks.t('noticeParagraphUnavailable'));
  });
  const restore=btnRow.createEl('button',{attr:{'type':'button'},text:t('formRestore')});
  // 快照会过期:输入期间面板不再逐键重建表单,所以"基准段/当前段"都必须按 id
  // 现算,否则恢复会用过期偏移替换,或按钮禁用状态停在旧值(用户改完文字后还是灰的)
  const liveSeg=()=>parseDocument(s.workingSource).segments.find(x=>x.id===seg.id)??null;
  // 基准段按对齐取:id 跨解析不稳定,错位后"恢复此项"会用错文本(与 restoreItem 同理)
  const baseAt=()=>alignSegments(parseDocument(s.baseSource).segments,parseDocument(s.workingSource).segments)
   .find(pr=>pr.work?.id===seg.id)?.base??null;
  const syncRestore=()=>{
   const live=liveSeg();const base=baseAt();
   restore.disabled=!base||!live||base.text===live.text;
  };
  syncRestore();
  this.derivedSyncs.push(syncRestore);
  restore.addEventListener('click',()=>{
   if(this.callbacks.getActiveSession()?.session!==s)return;
   const base=baseAt();const live=liveSeg();
   if(!base||!live)return;
   // 直接按源偏移恢复:live 就是当前工作稿里该文字节点的区间(与 commit 同理,
   // 不走逻辑映射 —— 逻辑文本规范化空白后 indexOf 会失配,恢复被静默丢弃)
   this.callbacks.applyTextPatch({start:live.start,end:live.end,
    expected:s.workingSource.slice(live.start,live.end),
    replacement:escapeText(base.text)},'restore');
  });
  void hint;
  let committed=ta.value;
  const commit=()=>{
   const value=ta.value;
   if(value===committed)return;
   committed=value;
   // 旧文本由 commitSegmentEdit 从当前工作稿现取(同上:不能用构建时快照)
   this.commitSegmentEdit(s,seg.id,value);
  };
  // 输入法组合期间的 input 事件带的是拼音,不是用户确认的文字:直接提交会把
  // "wo" 这样的字母写进文档(用户反馈只进了一个字母,就是这一条)。组合结束后
  // 再提交一次,把确认的文字写进去。
  let composing=false;
  ta.addEventListener('compositionstart',()=>{composing=true;});
  ta.addEventListener('compositionend',()=>{composing=false;commit();});
  ta.addEventListener('input',(e)=>{
   if(composing||(e as InputEvent).isComposing)return;
   commit();
  });
  this.content.append(wrap);
 }

 private commitSegmentEdit(s:DocumentSession,segmentId:string,newText:string){
  if(this.callbacks.getActiveSession()?.session!==s)return;
  // 旧文本必须从**当前工作稿**现取,不能用表单构建时的快照:输入期间面板不逐键
  // 重建表单,快照会过期,按过期前缀替换会在末尾留下尾巴(实测会复制出字符)
  const live=parseDocument(s.workingSource).segments.find(x=>x.id===segmentId);
  if(!live)return;
  // 首选:**按源偏移直接替换该文字节点**。段落的原始源码文本常带换行/缩进
  // (「</p> 前的格式化空白」),而 TextMap 的逻辑文本会规范化空白 —— 走
  // indexOf(live.text) 定位必然 -1,编辑被**静默丢弃**(用户实测
  // "文字编辑没有效果",2026-09-16)。live.start/end 就是这个文字节点的源码
  // 区间,文字内容表单编辑的永远只是这一个节点,直接补丁即可,无需逻辑映射。
  const direct={start:live.start,end:live.end,
   expected:s.workingSource.slice(live.start,live.end),
   replacement:escapeText(newText)};
  if(this.callbacks.applyPatches([direct],'text',`seg:${segmentId}`))return;
  // 回退:直接补丁不适用时才走逻辑映射(跨内联分布,F20 结构保留)
  const {index,map}=this.rebuild();
  // 先按该 segment 的源偏移定位(内容相同的段落必须区分开),再退回内容匹配
  const container=containerForOffset(map,live.start,index)
   ??map.find(c=>c.logical===live.text)??map.find(c=>c.logical.includes(live.text));
  if(!container)return;
  const at=container.logical===live.text?0:container.logical.indexOf(live.text);
  if(at<0)return;
  const res=replaceLogical(index,container,at,at+live.text.length,newText);
  if(res.ok)this.callbacks.applyTextPatch(res.patch);
  else{
   // 跨节点:分布到各命中节点(按节点文本占比,F20 结构保留)
   this.commitCrossNode(index,container,at,at+live.text.length,newText);
  }
 }

 private commitCrossNode(index:SourceIndex,container:TextContainer,lStart:number,lEnd:number,replacement:string){
  debugLog(`commitCrossNode l=${lStart}-${lEnd} old=${container.logical.slice(0,20)} new=${replacement.slice(0,20)}`);
  // 补丁规划在 src/parsing/paragraphEdit.ts(纯函数):单元测试与审计探针都直接调用
  // 同一实现。内嵌版本只能被"忠实转写"的探针复制,修复因此无法被观察(round4 BUG 1/BUG 11)。
  const patches=planParagraphEdit(index,container,lStart,lEnd,replacement);
  if(!patches.length)return;
  debugLog(`patches ${patches.length}`);
  this.callbacks.applyPatches(patches,'text',`para:${lStart}`);
 }

 private renderParagraphForm(s:DocumentSession,sel:SelectionInfo){
  const t=this.callbacks.t;
  const {index,map}=this.rebuild();
  const ci=sel.containerIndex??0;
  const c=map[ci];
  this.content.empty();
  if(!c){this.content.createDiv({cls:'html-atelier-panelnote',text:t('formEmptyNoSelection')});return;}
  const wrap=this.content.createDiv({cls:'html-atelier-form'});
  wrap.createDiv({cls:'html-atelier-formhead'}).createSpan({text:t('formParagraph')});
  const ta=wrap.createEl('textarea',{cls:'html-atelier-textarea',attr:{rows:'6','aria-label':t('formParagraph')}});
  ta.value=c.logical;
  wrap.createDiv({cls:'html-atelier-hint',text:t('formParagraphHint')});
  ta.addEventListener('change',()=>{
   if(this.callbacks.getActiveSession()?.session!==s)return;
   const oldLogical=c.logical;
   const newLogical=ta.value;
   if(oldLogical===newLogical)return;
   this.commitCrossNode(index,c,0,oldLogical.length,newLogical);
  });
  const seg=wrap.createDiv({cls:'html-atelier-btnrow'});
  const segBtn=seg.createEl('button',{attr:{'type':'button'},text:t('formSegment')});
  // 「文字片段」= 退出整段模式回到片段表单。此前只是 setTab('edit'),而段落表单
  // 本来就在编辑标签上,setTab 同键早退,按钮点了永远没反应(用户反馈 2026-09-16)。
  // 改为选中该段落里第一个非空片段;容器已查不到(结构化编辑改掉了)就清空选择,
  // 面板回到待点选状态。rebuild() 在点击时现取:textarea 的 change 先于 click
  // 触发,渲染期快照可能已过期。segmentOverride 配合 renderEditTab,保证
  // editor.defaultTextMode==='paragraph' 时这一次不会被弹回整段表单。
  segBtn.addEventListener('click',()=>{
   const {index,map}=this.rebuild();
   const container=map[ci];
   const model=parseDocument(s.workingSource);
   let next:string|null=null;
   if(container)for(const m of container.map){
    const node=index.nodes[m.nodeId];
    if(!node||node.kind!=='text')continue;
    const seg2=model.segments.find(x=>x.start>=node.start&&x.start<node.end);
    if(seg2&&seg2.text.trim()){next=seg2.id;break;}
   }
   this.segmentOverride=true;
   (window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection=next?{kind:'text',segmentId:next}:null;
   this.refresh(true);
  });
  this.content.append(wrap);
 }

 private rebuild(){const index=new SourceIndex(this.callbacks.getActiveSession()?.session.workingSource??'');return {index,map:buildTextMap(index).containers};}

 private renderLinkForm(s:DocumentSession,sel:SelectionInfo){
  const t=this.callbacks.t;
  const index=new SourceIndex(s.workingSource);
  const el=index.nodes.find(n=>n.kind==='element'&&n.id===sel.nodeId);
  if(!el||el.kind!=='element'){this.content.createDiv({cls:'html-atelier-panelnote',text:t('formEmptyNoSelection')});return;}
  const href=el.attrs.find(a=>a.name==='href');
  const wrap=this.content.createDiv({cls:'html-atelier-form'});
  wrap.createDiv({cls:'html-atelier-formhead'}).createSpan({text:t('formLinkHref')});
  const hrefInput=wrap.createEl('input',{cls:'html-atelier-input',attr:{type:'text','aria-label':t('formLinkHref'),spellcheck:'false'}});
  hrefInput.value=href?.value??'';
  const resolvedWrap=wrap.createDiv({cls:'html-atelier-hint'});
  const updateResolved=()=>{
   const v=hrefInput.value.trim();
   resolvedWrap.setText(v?this.describeLink(v,s):'');
  };
  updateResolved();
  hrefInput.addEventListener('input',updateResolved);
  const commitHref=()=>{
   this.commitAttr(s,el.id,'href',hrefInput.value);
   updateResolved();
  };
  hrefInput.addEventListener('change',commitHref);
  const btnRow=wrap.createDiv({cls:'html-atelier-btnrow'});
  const pick=btnRow.createEl('button',{attr:{'type':'button'},text:t('formLinkBrowse')});
  pick.addEventListener('click',()=>{void (async()=>{
   const path=await this.callbacks.pickLibraryFile(f=>['html','htm'].includes(f.extension.toLowerCase()));
   if(path){hrefInput.value=pickedFileRef(s.filePath,path);commitHref();}
  })();});
  const test=btnRow.createEl('button',{attr:{'type':'button'},text:t('formLinkOpenTest')});
  test.addEventListener('click',()=>{
   if(this.callbacks.getActiveSession()?.session!==s)return;
   this.callbacks.openResolvedLink(this.callbacks.resolvePageLink(hrefInput.value,s.filePath));
  });
  // 链接文字(单节点内)
  const textSeg=this.linkTextSegment(s,el.start,el.end);
  if(textSeg){
   wrap.createDiv({cls:'html-atelier-formhead'}).createSpan({text:t('formLinkText')});
   const ta=wrap.createEl('textarea',{cls:'html-atelier-textarea',attr:{rows:'2','aria-label':t('formLinkText')}});
   ta.value=textSeg.text;
   ta.addEventListener('change',()=>{
    if(this.callbacks.getActiveSession()?.session!==s)return;
    const idx2=new SourceIndex(s.workingSource);
    const link=idx2.nodes[el.id];
    if(link?.kind!=='element'||link.tag!=='a')return;
    const current=this.linkTextSegment(s,link.start,link.end);
    const cur=idx2.nodes.find((n):n is TextNodeInfo=>n.kind==='text'&&n.start===current?.start);
    if(cur&&cur.raw!==ta.value)this.callbacks.applyTextPatch({start:cur.start,end:cur.end,expected:cur.raw,replacement:escapeText(ta.value)});
   });
  }
  void sel;
  this.content.append(wrap);
 }

 private linkTextSegment(s:DocumentSession,elStart:number,elEnd:number){
  const model=parseDocument(s.workingSource);
  return model.segments.find(seg=>seg.start>elStart&&seg.end<elEnd)??null;
 }

 private describeLink(href:string,s:DocumentSession):string{
  const resolved=this.describeLinkResolved(href,s);
  return resolved;
 }

 private describeLinkResolved(href:string,_s:DocumentSession):string{
  void _s;
  if(!href)return '';
  if(/^https?:\/\//i.test(href))return href;
  if(/^#/i.test(href))return `#${href.slice(1)}`;
  const active=this.callbacks.activeFilePath()??'';
  const dir=active.includes('/')?active.slice(0,active.lastIndexOf('/')+1):'';
  const clean=href.split('#')[0].split('?')[0];
  const norm=normJoinDir(dir,clean);
  return norm+(href.includes('#')?'#'+href.split('#')[1]:'');
 }

 private renderImageForm(s:DocumentSession,sel:SelectionInfo){
  const t=this.callbacks.t;
  const index=new SourceIndex(s.workingSource);
  const el=index.nodes.find(n=>n.kind==='element'&&n.id===sel.nodeId);
  if(!el||el.kind!=='element'){this.content.createDiv({cls:'html-atelier-panelnote',text:t('formEmptyNoSelection')});return;}
  const src=el.attrs.find(a=>a.name==='src');
  const alt=el.attrs.find(a=>a.name==='alt');
  const wrap=this.content.createDiv({cls:'html-atelier-form'});
  wrap.createDiv({cls:'html-atelier-formhead'}).createSpan({text:t('formImageSrc')});
  const srcInput=wrap.createEl('input',{cls:'html-atelier-input',attr:{type:'text','aria-label':t('formImageSrc'),spellcheck:'false'}});
  srcInput.value=src?.value??'';
  srcInput.addEventListener('change',()=>this.commitAttr(s,el.id,'src',srcInput.value));
  const altWrap=wrap.createDiv({cls:'html-atelier-formhead'});
  altWrap.createSpan({text:t('formImageAlt')});
  const altInput=wrap.createEl('input',{cls:'html-atelier-input',attr:{type:'text','aria-label':t('formImageAlt')}});
  altInput.value=alt?.value??'';
  altInput.addEventListener('change',()=>this.commitAttr(s,el.id,'alt',altInput.value));
  const btnRow=wrap.createDiv({cls:'html-atelier-btnrow'});
  const pick=btnRow.createEl('button',{attr:{'type':'button'},text:t('formImagePick')});
  pick.addEventListener('click',()=>{void (async()=>{
   const path=await this.callbacks.pickLibraryFile(f=>['png','jpg','jpeg','webp','gif','svg','bmp','avif'].includes(f.extension.toLowerCase()));
   if(path){srcInput.value=pickedFileRef(s.filePath,path);this.commitAttr(s,el.id,'src',srcInput.value);}
  })();});
  const imp=btnRow.createEl('button',{attr:{'type':'button'},text:t('formImageImport')});
  imp.addEventListener('click',()=>{void (async()=>{
   const path=await this.callbacks.importImage();
   if(path){srcInput.value=pickedFileRef(s.filePath,path);this.commitAttr(s,el.id,'src',srcInput.value);}
  })();});
  // picture/srcset 提示(F15)
  const inPicture=index.nodes.some(n=>n.kind==='element'&&n.tag==='picture'&&n.childIds.includes(el.id));
  const srcset=el.attrs.find(a=>a.name==='srcset');
  if(inPicture||srcset){
   const warn=wrap.createDiv({cls:'html-atelier-hint html-atelier-warn',text:t('formImageResponsive')});
   void warn;
   const single=wrap.createEl('button',{attr:{'type':'button'},text:t('formImageReplaceSingle')});
   single.addEventListener('click',()=>{
    if(this.callbacks.getActiveSession()?.session!==s)return;
    const src2=s.workingSource;
    if(index.source!==src2){this.refresh(true);new Notice(t('noticePatchRejected'));return;}
    const patches:import('../core/patch').TextPatch[]=[];
    // 删除整个属性的区间计算在 panelHelpers.planSrcsetRemoval(纯函数):
    // 探针与单测直接调用同一实现,否则"忠实转写"只会复刻旧算法(round4 BUG 12)
    if(srcset){
     const removal=planSrcsetRemoval(src2,srcset);
     if(removal)patches.push(removal);
    }
    if(src)patches.push({start:src.valueStart,end:src.valueEnd,expected:src2.slice(src.valueStart,src.valueEnd),replacement:escapeAttrValue(srcInput.value,src.quote===''?'':src.quote)});
    this.callbacks.applyPatches(patches,'image','img-replace');
   });
  }
  this.content.append(wrap);
 }

 private commitAttr(s:DocumentSession,elId:number,attrName:'src'|'alt'|'href',value:string){
  if(this.callbacks.getActiveSession()?.session!==s||!this.callbacks.flushSource())return;
  // 上一次更改可能已经移动了其他属性的偏移。按元素重新定位,按源切片校验实体。
  const el=new SourceIndex(s.source).nodes[elId];
  if(el?.kind!=='element'||el.tag!==(attrName==='href'?'a':'img'))return;
  const attr=el.attrs.find(a=>a.name===attrName);
  const apply=(patch:import('../core/patch').TextPatch)=>this.callbacks.applyPatches([patch],attrName==='href'?'attribute':'image',null);
  if(attr&&attr.hasEqual){
   if(attr.value===value)return;
   apply({start:attr.valueStart,end:attr.valueEnd,expected:s.source.slice(attr.valueStart,attr.valueEnd),
    replacement:escapeAttrValue(value,attr.quote===''?'':attr.quote)});
  }else if(attr){
   // 无值属性(<img alt>):在属性名之后补值。此前这一支什么都不做,输入被静默丢弃
   apply({start:attr.end,end:attr.end,expected:'',
    replacement:`="${escapeAttrValue(value,'"')}"`});
  }else{
   // 属性名必须来自调用方:此前恒用 attrNameOf(tag)(img 恒为 "src"),
   // 于是在 alt 字段输入会写出第二个 src,图片被写坏且 alt 依然缺失(审计 round4 BUG 18)
   const insert=el.startTagStart+1+el.tag.length;
   apply({start:insert,end:insert,expected:'',replacement:` ${attrName}="${escapeAttrValue(value,'"')}"`});
  }
 }

 // ---- 大纲/文案列表(F10) ----
 private outlineState(s:DocumentSession):OutlineState{
  let state=this.outlineStates.get(s);
  if(!state){state={open:false,selected:null};this.outlineStates.set(s,state);}
  return state;
 }

 private renderOutlineTab(s:DocumentSession){
  const t=this.callbacks.t;
  const index=new SourceIndex(s.workingSource);
  const containers=buildTextMap(index).containers;
  this.content.empty();
  this.outlineOwner=s;
  const state=this.outlineState(s);
  const wrap=this.content.createDiv({cls:'html-atelier-outline'});
    // 标题
  const outlineHead=wrap.createDiv({cls:'html-atelier-listhead',text:t('outlineTabOutline')});
  const list=wrap.createDiv({cls:'html-atelier-list'});
  const byContainer=new Map(containers.map(c=>[c.nodeId,c.logical] as const));
  const containerAt=new Map(containers.map((c,i)=>[c.nodeId,i] as const));
  const headingsList=index.nodes.filter((n):n is Extract<SourceNode2,{kind:'element'}>=>n.kind==='element'&&/^h[1-6]$/.test(n.tag));
  const selected=state.selected;
  const candidates=selected?headingsList.filter(h=>{
   if(selected.htmlId)return h.attrs.some(a=>a.name==='id'&&a.value===selected.htmlId);
   if(selected.source===s.workingSource)return h.start===selected.start&&h.tag===selected.tag;
   return h.tag===selected.tag&&(byContainer.get(h.id)??'')===selected.text;
  }):[];
  const selectedHeading=candidates.length===1?candidates[0]:null;
  if(selectedHeading&&selected)state.selected={...selected,start:selectedHeading.start,text:byContainer.get(selectedHeading.id)??'',source:s.workingSource};
  else if(selected)state.selected=null;
  outlineHead.createSpan({cls:'html-atelier-count',text:String(headingsList.length)});
  if(!headingsList.length&&!containers.length){list.createDiv({cls:'html-atelier-panelnote',text:t('outlineEmpty')});}
  for(const h of headingsList){
   const id=h.attrs.find(a=>a.name==='id');
   // 标题文字取该标题容器的**完整逻辑文本**:只看 childIds[0] 时,标题以元素开头
   // (<h2><a href="#s">T</a></h2>、<h2><em>T</em></h2>)或内联元素后还有文字时,
   // 都会退化成裸标签名,同一面板下方的段落列表却显示正确(审计 round4 缺陷 45)。
   const logical=byContainer.get(h.id)??'';
   const label=logical.trim()||h.tag;
   const row=list.createEl('button',{cls:`html-atelier-row html-atelier-outlinerow html-atelier-h${h.tag.slice(1)}`,attr:{type:'button',title:label}});
   row.createSpan({cls:'html-atelier-headinglevel',text:h.tag.toUpperCase(),attr:{'aria-hidden':'true'}});
   row.createSpan({cls:'html-atelier-rowlabel',text:label});
   if(h===selectedHeading){row.classList.add('html-atelier-selected');row.setAttribute('aria-current','location');}
   row.addEventListener('click',()=>{
    state.selected={htmlId:id?.value??null,tag:h.tag,text:logical,start:h.start,source:s.workingSource};
    for(const other of list.children){other.classList.remove('html-atelier-selected');other.removeAttribute('aria-current');}
    row.classList.add('html-atelier-selected');row.setAttribute('aria-current','location');
    // 标题优先跳**预览**,按容器定位而不是按锚点:库里 HTML 的标题大多没有 id,
    // 走锚点只会落到源码/分栏,预览一动不动,用户看到的就是"点了没反应"
    // (用户反馈 2026-09-14)。定位失败时才退回锚点/源码,不让点击静默失效。
    const ci=containerAt.get(h.id);
    if(ci!==undefined&&this.callbacks.revealInPreview(ci,0,logical.length))return;
    if(id)this.callbacks.locatePreview(`#${id.value}`);
    else this.callbacks.locateInSource(h.start);
   });
  }
  const texts=wrap.createEl('details',{cls:'html-atelier-textlistdetails'});
  texts.open=state.open;
  texts.addEventListener('toggle',()=>{if(texts.isConnected)state.open=texts.open;});
  const summary=texts.createEl('summary',{cls:'html-atelier-listhead',text:t('outlineTabTexts')});
  summary.createSpan({cls:'html-atelier-count',text:String(containers.length)});
  const textList=texts.createDiv({cls:'html-atelier-list'});
  for(const [ci,c] of containers.entries()){
   const blank=!c.logical.trim();
   const row=textList.createEl('button',{cls:`html-atelier-row html-atelier-textrow${blank?' html-atelier-muted':''}`,attr:{type:'button'}});
   // 空段落也要列出来:此前直接 continue,段落被清空后就从列表里彻底消失,
   // 用户再也找不回它(审计复检 §3.23 M8)。
   row.setText(blank?t('outlineBlankRow'):excerpt(c.logical,0,80));
   row.addEventListener('click',()=>{
    if(blank){
     // 空容器没有文字节点可定位:直接打开整段表单,让用户把内容写回去
     (window as unknown as {htmlAtelierSelection?:SelectionInfo|null}).htmlAtelierSelection={kind:'paragraph',containerIndex:ci};
     this.setTab('edit');
     return;
    }
    this.callbacks.revealInPreview(ci,0,c.logical.length);
   });
  }
 }

 // ---- 修改清单(F11) ----
 private renderChangesTab(s:DocumentSession){
  const t=this.callbacks.t;
  const base=parseDocument(s.baseSource).segments;
  const work=parseDocument(s.workingSource).segments;
  this.content.empty();
  const wrap=this.content.createDiv({cls:'html-atelier-changes'});
  const items:{kind:string; id:string; before:string; after:string; start:number; end:number; raw:string; locateId:string|null}[]=[];
  // 段 id 是文档顺序流水号,跨"基准/工作稿"两次解析不稳定:清空/新增文字节点后
  // 后续 id 全部错位,按 id 配对会出成串幻影条目(实测 2026-09-16:清空一段,
  // 之后每段都显示"已修改")。改为按 alignSegments(前后缀+LCS)对齐;
  // 修改/新增登记 work 侧 id 与偏移,删除登记 base 侧。
  // locateId 只传 work 侧段 id:删除项的 base 侧 id 会在工作稿里撞上别的片段,
  // 定位会滚到错误位置 —— 删除/源码项传 null,由 locateChange 降级到分栏滚源码。
  for(const {base:b,work:w} of alignSegments(base,work)){
   if(b&&w){
    if(b.text!==w.text)items.push({kind:'text',id:w.id,before:b.text,after:w.text,start:w.start,end:w.end,raw:w.text,locateId:w.id});
   }else if(w)items.push({kind:'text',id:w.id,before:t('changesAdded'),after:w.text,start:w.start,end:w.end,raw:w.text,locateId:w.id});
   else if(b)items.push({kind:'text',id:b.id,before:b.text,after:t('changesRemoved'),start:b.start,end:b.end,raw:b.text,locateId:null});
  }
  if(s.workingSource!==s.baseSource&&!items.length)items.push({kind:'source',id:'src',before:excerpt(s.baseSource,0,200),after:excerpt(s.workingSource,0,200),start:0,end:s.workingSource.length,raw:s.workingSource,locateId:null});
  if(!items.length){wrap.createDiv({cls:'html-atelier-panelnote',text:t('changesEmpty')});return;}
  const head=wrap.createDiv({cls:'html-atelier-btnrow'});
  const revision=s.revision;
  const restoreAll=head.createEl('button',{attr:{'type':'button'},text:t('changesRestoreAll')});
  restoreAll.addEventListener('click',()=>{
   if(this.callbacks.getActiveSession()?.session!==s||!this.callbacks.flushSource()||s.revision!==revision)return;
   if(!window.confirm(t('changesConfirmAll',{n:String(items.length)})))return;
   this.callbacks.applyPatches([{start:0,end:s.source.length,expected:s.source,replacement:s.baseSource}],'source',null,'restore');
  });
  for(const item of items){
   const row=wrap.createDiv({cls:'html-atelier-change'});
   const rowHead=row.createDiv({cls:'html-atelier-changehead'});
   rowHead.createSpan({cls:'html-atelier-muted',text:t(item.kind==='source'?'changesKindSource':'changesKindText')});
   const btns=rowHead.createDiv({cls:'html-atelier-btnrow'});
   const loc=btns.createEl('button',{attr:{'type':'button'},text:t('changesLocation')});
   loc.addEventListener('click',()=>this.callbacks.locateChange(item.start,item.locateId));
   const restore=btns.createEl('button',{attr:{'type':'button'},text:t('changesRestoreOne')});
   // 删除/源码类条目(locateId===null)没有可写回的工作稿节点:恢复是静默无操作,
   // 与其让按钮点了没反应,不如置灰(2026-09-16)
   restore.disabled=s.operation!=='idle'||item.locateId===null;
   restore.addEventListener('click',()=>this.restoreItem(s,item));
   const diff=row.createDiv({cls:'html-atelier-diff'});
   diff.createDiv({cls:'html-atelier-diffline html-atelier-diffold',text:item.before});
   diff.createDiv({cls:'html-atelier-diffline html-atelier-diffnew',text:item.after});
  }
 }

 private restoreItem(s:DocumentSession,item:{id:string; before:string; after:string; start:number; end:number; raw:string}){
  if(this.callbacks.getActiveSession()?.session!==s)return;
  const idx=new SourceIndex(s.workingSource);
  const node=idx.nodes.find((n):n is TextNodeInfo=>n.kind==='text'&&n.start===item.start&&n.raw===item.raw);
  // 基准段必须按对齐取(id 跨解析不稳定,错位后会把别的段落的原文写进本段落)
  const baseSeg=alignSegments(parseDocument(s.baseSource).segments,parseDocument(s.workingSource).segments)
   .find(pr=>pr.work?.id===item.id)?.base??null;
  if(node&&baseSeg){
   this.callbacks.applyTextPatch({start:node.start,end:node.end,expected:node.raw,replacement:escapeText(baseSeg.text)},'restore');
  }else if(baseSeg){
   const {index,map}=this.rebuild();
   const c=map.find(cc=>cc.logical===item.raw);
   if(c){const at=c.logical.indexOf(item.raw);const r=replaceLogical(index,c,at,at+item.raw.length,baseSeg.text);if(r.ok)this.callbacks.applyTextPatch(r.patch,'restore');}
  }
 }

 // ---- 资源(F17)+ 链接(2026-10-31) ----
 // 反链索引变化不体现在会话 revision 里(改的是别的笔记),refresh() 的早退挡住它;
 // 索引事件走这里轻量重绘。清单只读、无输入控件,重建不打断任何交互。
 refreshLinks(){
  if(!this.content||this.tab!=='resources')return;
  const s=this.callbacks.getActiveSession()?.session??null;
  if(!s)return;
  this.renderResourcesTab(s);
 }

 private sectionStates=new WeakMap<DocumentSession,SectionState>();
 // 当前 DOM 里的链接区块属于哪个会话:折叠状态必须归还给它真正的主人,
 // 否则 A 文件收起的区块会在切到 B 时"串门"(与大纲 outlineOwner 同一范式)
 private sectionsOwner:DocumentSession|null=null;
 private sectionState(s:DocumentSession):SectionState{
  let st=this.sectionStates.get(s);
  if(!st){st={backlinks:true,outgoing:true,resources:true};this.sectionStates.set(s,st);}
  return st;
 }

 // 出链"定位"的进度标记(key→命中序号),按会话记忆。必须存下来:selectInPreview
 // 会触发 onSelectChanged → refreshPanels(true) 重建整块面板,只改按钮文本会在
 // 重建时被冲掉 —— 用户实测按钮永远停在"定位"、看不到 1/N(2026-10-31)。
 private locateMarks=new WeakMap<DocumentSession,Map<string,number>>();
 private locateMark(s:DocumentSession):Map<string,number>{
  let m=this.locateMarks.get(s);
  if(!m){m=new Map();this.locateMarks.set(s,m);}
  return m;
 }

 private renderResourcesTab(s:DocumentSession){
  const t=this.callbacks.t;
  const index=new SourceIndex(s.workingSource);
  // 本会话文件路径是链接区的唯一基准:反链目标、资源判存、相对链接解析都用它,
  // 不走活动视图(多 HTML 视图时活动视图可能是另一个文件)
  const filePath=this.callbacks.getActiveSession()?.filePath??'';
  const exists=(p:string)=>!!this.appFileExists(p);
  const allow=this.callbacks.settings().preview.allowNetworkAssets;
  const list=collectResourcesIndexed(index,filePath,exists,allow);
  const backlinks=filePath?this.callbacks.listBacklinks(filePath):[];
  const outgoing=collectPageLinks(index,raw=>this.callbacks.resolvePageLink(raw,filePath));
  // 折叠状态:重建前先从现存 DOM 抢救 —— 但只归还给 DOM 真正归属的会话,
  // 否则 A 文件收起的区块会写进 B 的记忆、来回切换后各文件状态趋同(审计 round1)
  if(this.sectionsOwner){
   const ownerState=this.sectionState(this.sectionsOwner);
   for(const d of this.content.querySelectorAll('details[data-ha-section]')){
    const key=d.getAttribute('data-ha-section') as SectionKey|null;
    if(key==='backlinks'||key==='outgoing'||key==='resources')ownerState[key]=(d as HTMLDetailsElement).open;
   }
  }
  this.sectionsOwner=s;
  const state=this.sectionState(s);
  this.content.empty();
  const wrap=this.content.createDiv({cls:'html-atelier-resources'});
  // 手动重载常驻顶栏:放进区块 summary 的话区块一收起按钮就没了(审计 round1)
  const head=wrap.createDiv({cls:'html-atelier-btnrow'});
  head.createEl('button',{attr:{'type':'button'},text:t('resourcesRefresh')})
   .addEventListener('click',()=>this.refresh(true));
  // 三段共用的区块骨架:<details> 折叠 + summary 标题/计数
  const section=(key:SectionKey,title:string,count:number)=>{
   const d=wrap.createEl('details',{cls:'html-atelier-textlistdetails',attr:{'data-ha-section':key}});
   d.open=state[key];
   d.addEventListener('toggle',()=>{if(d.isConnected)state[key]=d.open;});
   const summary=d.createEl('summary',{cls:'html-atelier-listhead',text:title});
   summary.createSpan({cls:'html-atelier-count',text:String(count)});
   return {summary,body:d.createDiv({cls:'html-atelier-list'})};
  };
  // 三段共用的行卡片:[类别标签(可省)][主文本][×计数][动作按钮]。
  // 行本身可点,补 role/tabindex + Enter/Space:纯 div+click 键盘与读屏都够不着
  // (反链行没有任何内嵌按钮,否则键盘用户无法打开反链)(审计 round1)。
  const card=(parent:HTMLElement,opts:{label?:string; text:string; title?:string; count?:number})=>{
   const r=parent.createDiv({cls:'html-atelier-row html-atelier-resource',attr:{role:'button',tabindex:'0'}});
   if(opts.label)r.createSpan({cls:'html-atelier-muted',text:opts.label});
   r.createSpan({text:opts.text,attr:opts.title?{title:opts.title}:undefined});
   if(opts.count&&opts.count>1)r.createSpan({cls:'html-atelier-count',text:`×${opts.count}`});
   r.addEventListener('keydown',ev=>{
    if(ev.target===r&&(ev.key==='Enter'||ev.key===' ')){ev.preventDefault();r.click();}
   });
   return r;
  };
  // ---- 反向链接:点击卡片打开来源笔记 ----
  const bl=section('backlinks',t('linksBacklinks'),backlinks.length);
  if(!backlinks.length){
   bl.body.createDiv({cls:'html-atelier-panelnote',text:t('linksBacklinkEmpty')});
   bl.body.createDiv({cls:'html-atelier-hint',text:t('linksHint')});
  }
  for(const b of backlinks){
   const r=card(bl.body,{text:b.source,count:b.count});
   r.addEventListener('click',()=>this.callbacks.openFileByPath(b.source));
  }
  // ---- 出链:点击卡片跳转目标;「定位」在预览里循环高亮该目标的各次出现 ----
  const ol=section('outgoing',t('linksOutgoing'),outgoing.length);
  if(!outgoing.length)ol.body.createDiv({cls:'html-atelier-panelnote',text:t('linksOutgoingEmpty')});
  for(const e of outgoing){
   const broken=e.resolved.kind==='unsupported';
   // 各次出现文字不同时明确说"等 N 处"(同目标不同写法的链接一眼读成一条);
   // 后缀拼在截断之后才不会被切掉,且显示了后缀就不再画 ×N 徽标(双计数)。
   // 首次现无文字(图片链接)时用后面出现收到的文字,而不是直接退到路径。
   const distinct=e.texts.length>1;
   const base=excerpt(e.text||e.texts[0]||e.resolved.file?.path||e.resolved.target,0,60);
   const mainText=distinct?`${base}${t('linksMore',{n:String(e.count)})}`:base;
   const r=card(ol.body,{label:linkKindLabel(e.resolved,t),
    text:mainText,title:e.raw,count:distinct?undefined:e.count});
   r.toggleClass('html-atelier-muted',broken);
   // 「定位」:在预览里选中并高亮(selectText 的实线框)。同目标出现多次(×N)时
   // 逐条循环、到尾回头。游标 = 会话级进度标记(marks):首次点击落在第一处,
   // 之后逐条推进 —— 源码可能已被编辑,每次点击都在当前源码里重扫(anchorRangesForKey)。
   // 进度标记持久化 + 重建时恢复显示;同一时刻只标记一行。
   // 不能从"视图当前选中"反推起点(旧实现):图片/图标链接没有文字段,定位走
   // locateInSource、不改变选中,游标永远回 0、循环卡死在 1/N;锚点内多个文字段时
   // 用户选中非首段也会跳回第一处(审计 round1 MAJOR)。
   const key=linkKeyOf(e.resolved);
   const marks=this.locateMark(s);
   const marked=marks.get(key);
   const progressText=(i:number,n:number)=>`${i+1}/${n}`;
   const showProgress=marked!==undefined&&marked<e.count&&e.count>1;
   const locate=r.createEl('button',{attr:{'type':'button',
    'aria-label':showProgress?`${t('linksLocate')} ${progressText(marked,e.count)}`:t('linksLocate')},
    text:showProgress?progressText(marked,e.count):t('linksLocate')});
   const cycleLocate=()=>{
    const source=s.workingSource;
    const ranges=anchorRangesForKey(new SourceIndex(source),
     raw=>this.callbacks.resolvePageLink(raw,filePath),key);
    if(!ranges.length){this.callbacks.locateInSource(e.offset);return;}
    const at=marks.get(key)??-1;
    const next=(at+1)%ranges.length;
    // 无论单条/多条都标记当前行并清掉其它行:点单命中行也要解除上一行的进度显示
    for(const k of marks.keys())if(k!==key)marks.delete(k);
    marks.set(key,next);
    // 只有一条就不占按钮宽度显示 1/1;多条时按钮兼作进度指示
    if(ranges.length>1){
     locate.setText(progressText(next,ranges.length));
     locate.setAttribute('aria-label',`${t('linksLocate')} ${progressText(next,ranges.length)}`);
    }
    const segId=firstSegmentIds(ranges,parseDocument(source).segments)[next];
    if(segId)this.callbacks.selectInPreview(segId);
    // 无文字锚点(图片链接):预览里滚动+闪烁;够不着才退回源码定位
    else if(!this.callbacks.locatePreviewLink(key,next))this.callbacks.locateInSource(ranges[next].start);
   };
   r.addEventListener('click',()=>{
    // 未解析的库内链接没有可跳转的目标:定位到链接处(通常是想改地址)
    if(broken){cycleLocate();return;}
    this.callbacks.openResolvedLink(e.resolved);
   });
   locate.addEventListener('click',ev=>{ev.stopPropagation();cycleLocate();});
  }
  // ---- 引用资源:点击卡片定位到引用处(源码) ----
  const res=section('resources',t('linksAssets'),list.length);
  if(!list.length)res.body.createDiv({cls:'html-atelier-panelnote',text:t('resourcesEmpty')});
  for(const r0 of list){
   const r=card(res.body,{label:r0.tag,text:excerpt(r0.raw,0,60),title:r0.raw});
   // 文案按 status 取,不要按 local/remote 二选一:那样 'blocked'(按设置拦截的网络资源)
   // 会显示成"远程",用户看不出资源为什么加载不了(审计 round4 缺陷 36)。
   r.createSpan({cls:`html-atelier-badge html-atelier-badge-${r0.status}`,
    text:resourceStatusText(r0.status,k=>t(k as never))});
   r.addEventListener('click',()=>this.callbacks.locateInSource(r0.offset));
   const jump=r.createEl('button',{attr:{'type':'button'},text:t('resourcesJumpSource')});
   jump.addEventListener('click',ev=>{ev.stopPropagation();this.callbacks.locateInSource(r0.offset);});
  }
 }

 private appFileExists(path:string):boolean{
  const w=window as unknown as {htmlAtelierExists?(p:string):boolean};
  return w.htmlAtelierExists?.(path)??false;
 }

 // ---- 搜索(F09) ----
 private searchDebounceTimer:number|null=null;
 private searchOwner:DocumentSession|null=null;
 private searchRevision=-1;
 private includeHidden=false;

 private cancelSearchTimer(){
  if(this.searchDebounceTimer!==null)window.clearTimeout(this.searchDebounceTimer);
  this.searchDebounceTimer=null;
 }

 async onClose(){this.cancelSearchTimer();}

 private runSearchDebounced(){
  this.cancelSearchTimer();
  this.searchResults.empty();
  this.searchHits=[];
  this.searchAt=-1;
  this.callbacks.clearMatch();
  if(this.searchBox.value)this.searchDebounceTimer=window.setTimeout(()=>this.runSearch(),150);
 }

 private runSearch(){
  this.cancelSearchTimer();
  const q=this.searchBox.value;
  const s=this.callbacks.getActiveSession()?.session??null;
  this.searchOwner=s;
  this.searchRevision=s?.revision??-1;
  this.includeHidden=this.callbacks.settings().search.includeHidden;
  this.searchResults.empty();
  this.searchResults.scrollTop=0;
  this.searchHits=[];
  this.searchAt=-1;
  this.callbacks.clearMatch();
  if(!q||!s)return;
  this.searchHits=findText(s.source,q,this.searchCase.checked,this.includeHidden);
  this.renderHits();
 }

 private renderHits(first=0){
  const t=this.callbacks.t;
  const hits=this.searchHits;
  this.searchResults.empty();
  if(!hits.length){this.searchResults.createDiv({cls:'html-atelier-hint',text:t('searchNoResults')});return;}
  const head=this.searchResults.createDiv({cls:'html-atelier-searchsummary'});
  head.createSpan({attr:{role:'status'},text:t('searchTotal',{n:hits.length})});
  for(const step of [-1,1]){
   const b=head.createEl('button',{attr:{type:'button','aria-label':t(step<0?'searchPrev':'searchNext')}});
   setIcon(b,step<0?'chevron-up':'chevron-down');
   b.addEventListener('click',()=>this.moveMatch(step));
  }
  const append=(from:number)=>{
   const end=Math.min(from+50,hits.length);
   for(let i=from;i<end;i++){
    const hit=hits[i];
    const row=this.searchResults.createEl('button',{cls:'html-atelier-row html-atelier-searchhit',attr:{type:'button'}});
    row.dataset.hitIndex=String(i);
    row.append(hit.before);
    row.createEl('mark',{text:hit.match});
    row.append(hit.after);
    if(hit.hidden)row.createSpan({cls:'html-atelier-muted',text:t('outlineHiddenMark')});
    row.addEventListener('click',()=>{if(hits===this.searchHits)this.showMatch(i);});
   }
   if(end<hits.length){
    const more=this.searchResults.createEl('button',{cls:'html-atelier-searchmore',attr:{type:'button'},text:t('searchMore')});
    more.addEventListener('click',()=>{more.remove();append(end);});
   }
  };
  append(first);
 }

 private moveMatch(step:number){
  if(this.searchDebounceTimer!==null)this.runSearch();
  const n=this.searchHits.length;
  if(n)this.showMatch(this.searchAt<0?(step>0?0:n-1):(this.searchAt+step+n)%n);
 }

 private showMatch(i:number){
  const owner=this.searchOwner,previousHits=this.searchHits;
  if(!owner||!this.callbacks.flushSource()||previousHits!==this.searchHits)return;
  if(owner!==this.callbacks.getActiveSession()?.session||owner.revision!==this.searchRevision){this.runSearch();return;}
  const hit=this.searchHits[i];
  if(!hit)return;
  this.searchAt=i;
  this.searchResults.querySelector('[aria-current]')?.removeAttribute('aria-current');
  const selector='[data-hit-index="'+i+'"]';
  let row=this.searchResults.querySelector<HTMLElement>(selector);
  if(!row){
   this.renderHits(Math.floor(i/50)*50);
   row=this.searchResults.querySelector<HTMLElement>(selector);
  }
  if(row){
   row.setAttribute('aria-current','true');
   const list=this.searchResults,rect=row.getBoundingClientRect(),frame=list.getBoundingClientRect();
   const top=frame.top+(list.firstElementChild?.clientHeight??0);
   if(rect.top<top)list.scrollTop+=rect.top-top;
   else if(rect.bottom>frame.bottom)list.scrollTop+=rect.bottom-frame.bottom;
  }
  this.searchResults.querySelector('[role=status]')?.setText(this.callbacks.t('searchCount',{i:i+1,n:this.searchHits.length}));
  if(hit.hidden){this.callbacks.clearMatch();this.callbacks.locateInSource(hit.ranges[0].srcStart);}
  else this.callbacks.revealMatch(hit.ranges);
 }

 private replaceAll(){
  if(this.composing||!this.searchBox.value||!this.callbacks.flushSource())return;
  // 绝不把上次输入或另一个标签的命中坐标用于当前文档。
  this.runSearch();
  const session=this.searchOwner;
  if(!session||!this.searchHits.length)return;
  const {patches,skipped}=planReplacements(session.source,this.searchHits,this.replaceBox.value);
  if(skipped)new Notice(this.callbacks.t('searchSkipped',{n:skipped}));
  if(!patches.length)return;
  // 整段替空会改变预览标记编号。重建结构,避免后面的文本被填回前面的段落。
  this.callbacks.applyPatches(patches,this.replaceBox.value.trim()?'text':'structure',null);
 }
}

// boundaryOffset / graphemes 已移到 src/parsing/paragraphEdit.ts,与补丁规划同处一地,
// 便于单元测试与审计探针直接调用产品实现(而不是各自转写一份)。

import {type SourceNode as SourceNode2,TextNodeInfo} from '../parsing/sourceIndex';

// 出链行的类别徽标:库内三类 + 未解析,其余(http/mailto/obsidian)归外部
function linkKindLabel(resolved:ResolvedLink,t:Translator):string{
 switch(resolved.kind){
  case 'library-html':return t('linksKindPage');
  case 'markdown':return t('linksKindNote');
  case 'library-file':return t('linksKindFile');
  case 'unsupported':return t('linksKindBroken');
  default:return t('linksKindExternal');
 }
}
import {normJoinDir,collectResourcesIndexed,resourceStatusText,planSrcsetRemoval} from './panelHelpers';
