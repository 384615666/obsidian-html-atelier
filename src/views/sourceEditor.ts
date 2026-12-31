import type {EditorView as CMEditorView,ViewUpdate} from '@codemirror/view';

// 源码编辑器(F19):宿主 CM6 实例(external,D0-06 实测可解析);
// 行号、软换行;变更经回调进入统一事务历史。查找替换走 RegExpSearchAdapter(Worker)。
// 宿主 CM 模块无编译期类型包:require 后以最小接口描述使用。

type CMUpdate=ViewUpdate;
interface CMViewModule {
 EditorView:new(cfg:{state:unknown; parent:HTMLElement})=>CMEditorView;
 lineNumbers?:()=>unknown;
}
interface CMStateModule {EditorState:{create(cfg:{doc:string; extensions:unknown[]}):unknown}}

export interface SourceEditorOptions {
 parent:HTMLElement;
 lineNumbers:boolean;
 lineWrapping:boolean;
 doc:string;
 onDocChanged:()=>void;
 onCompositionStart?:()=>void;
 onSelectionChanged?:((from:number,to:number)=>void)|null;
}

export class SourceEditor {
 view:CMEditorView|null=null;
 private opts:SourceEditorOptions;
 // CM 的位置以单个换行计数。保留原文中每一处 CRLF/CR,避免一处源码修改
 // 让三方合并把所有未改行都当作替换。纯 LF 文档不需要额外的表。
 private breaks:string[]|null=null;
 private newline='\n';
 private rememberBreaks(doc:string){
  this.breaks=doc.includes('\r')?doc.match(/\r\n?|\n/g):null;
  this.newline=this.breaks?.[0]??'\n';
 }
 private updateBreaks(u:CMUpdate){
  if(!this.breaks)return;
  let breaks=this.breaks;
  let delta=0;
  u.changes.iterChanges((from,to,_fromB,_toB,insert)=>{
   const first=u.startState.doc.lineAt(from).number-1;
   const removed=u.startState.doc.lineAt(to).number-1-first;
   const added=insert.lines-1;
   if(removed===added)return;
   const index=first+delta;
   breaks=breaks.slice(0,index).concat(Array<string>(added).fill(this.newline),breaks.slice(index+removed));
   delta+=added-removed;
  });
  this.breaks=breaks;
 }

 constructor(opts:SourceEditorOptions){this.opts=opts;this.mount();}

 private mount(){
  // Obsidian 渲染进程可直接 require 宿主内置的 CM 模块(报告 §12.6/D0-06 实测)
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- 宿主内置 CM 模块的运行时解析方式
  const viewMod=(require('@codemirror/view') as unknown) as CMViewModule & {EditorView:{lineWrapping?:unknown; updateListener?:{of(fn:(u:CMUpdate)=>void):unknown}}};
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- 同上
  const stateMod=(require('@codemirror/state') as unknown) as CMStateModule;
  const extensions:unknown[]=[];
  if(this.opts.lineNumbers&&viewMod.lineNumbers)extensions.push(viewMod.lineNumbers());
  if(this.opts.lineWrapping&&viewMod.EditorView.lineWrapping)extensions.push(viewMod.EditorView.lineWrapping);
  if(viewMod.EditorView.updateListener)extensions.push(viewMod.EditorView.updateListener.of((u:CMUpdate)=>{
   if(this.syncing)return;
   if(u.docChanged){this.updateBreaks(u);this.opts.onDocChanged();}
   else if(u.selectionSet&&this.opts.onSelectionChanged)this.opts.onSelectionChanged(u.state.selection.main.from,u.state.selection.main.to);
  }));
  this.rememberBreaks(this.opts.doc);
  const EV=viewMod.EditorView;
  this.view=new EV({state:stateMod.EditorState.create({doc:this.opts.doc,extensions}),parent:this.opts.parent});
  // 组合输入(中文输入法)期间 CM6 的 doc 里是拼音字母。此时回写等于把拼音写进
  // 会话/草稿/预览,所以对外暴露组合状态,由调用方推迟提交(F19 的防抖回写)。
  const dom=this.view.contentDOM;
  if(dom){
   // 捕获阶段先提交上一轮已确认的输入,不把它与本轮尚未选定的候选词混在一起。
   dom.addEventListener('compositionstart',()=>{
    this.opts.onCompositionStart?.();
    this.composing=true;
   },true);
   dom.addEventListener('compositionend',()=>{this.composing=false;});
  }
 }

 private composing=false;
 private syncing=false;
 // 正在输入法组合中(或编辑器自报组合中)
 isComposing():boolean{return this.composing||this.view?.composing===true;}

 setDoc(doc:string){
  if(!this.view)return;
  if(this.getDoc()===doc)return;
  this.rememberBreaks(doc);
  // 历史移动、可视化修改等是会话向编辑器的单向同步,不能再产生一轮源码输入。
  this.syncing=true;
  try{this.view.dispatch({changes:{from:0,to:this.view.state.doc.length,insert:doc}});}
  finally{this.syncing=false;}
 }

 getDoc():string{
  const doc=this.view?.state.doc.toString()??'';
  let i=0;
  return this.breaks?doc.replace(/\n/g,()=>this.breaks?.[i++]??this.newline):doc;
 }

 revealOffset(offset:number){
  if(!this.view)return;
  const len=this.view.state.doc.length;
  if(this.breaks)offset=this.getDoc().slice(0,offset).replace(/\r\n/g,'\n').length;
  const pos=Math.min(Math.max(0,offset),len);
  this.view.dispatch({selection:{anchor:pos,head:pos},scrollIntoView:true});
  this.view.focus();
 }

 getCursorOffset():number{return this.view?.state.selection.main.head??0;}

 destroy(){
  this.view?.destroy();
  this.view=null;
 }
}
