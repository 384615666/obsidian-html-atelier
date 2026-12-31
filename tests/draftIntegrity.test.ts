import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import type {TFile} from 'obsidian';
import type HtmlAtelier from '../src/main';
import type {DocumentSession} from '../src/core/session';
import {DraftStore} from '../src/drafts/store';
import {fingerprint} from '../src/core/fingerprint';
import {createTranslator} from '../src/i18n';

// 使用真实插件入口和已有的 Obsidian 桩,而不是在测试里重新实现保存/恢复适配器。
const mock=resolve('tests/obsidian-mock.ts');
const script=buildSync({
 stdin:{contents:"export {default as Plugin} from './src/main';export {TFile} from 'obsidian';",resolveDir:process.cwd()},
 bundle:true,write:false,format:'iife',globalName:'Atelier',alias:{obsidian:mock,electron:mock},
}).outputFiles[0].text;
const base='<p>heading</p>\n<p>separator</p>\n<p>body</p>\n';

async function host(t:TestContext){
 const {window:w}=new JSDOM('',{url:'https://example.test',runScripts:'outside-only'});
 t.after(()=>w.close());
 const files=new Map<string,string>();
 const adapter={
  async read(p:string){if(!files.has(p))throw new Error('ENOENT');return files.get(p)!;},
  async write(p:string,text:string){files.set(p,text);},
  async remove(p:string){files.delete(p);},
  async exists(p:string){return files.has(p);},
  async list(){return [...files.keys()];},
 };
 const disk={text:base,reads:0,writes:0};
 let onRename!:(f:TFile,oldPath:string)=>void;
 const vault={adapter,configDir:'.obsidian',
  on(name:string,handler:typeof onRename){if(name==='rename')onRename=handler;},
  async read(){disk.reads++;return disk.text;},
  async process(_:TFile,decide:(current:string)=>string){disk.text=decide(disk.text);disk.writes++;},
  getAbstractFileByPath:()=>null,
 };
 const notices:string[]=[];
 const workspace={on(){},onLayoutReady(){},getActiveViewOfType:()=>null,getActiveFile:()=>null,getLeavesOfType:()=>[]};
 Object.assign(w,{notices,testApp:{vault,workspace,metadataCache:{on(){}}},moment:{locale:()=>'en'},TextEncoder});
 w.localStorage.setItem('html-atelier-device-id','test');
 const api=w.eval(script+'\nAtelier') as {Plugin:new()=>HtmlAtelier;TFile:new(path:string)=>TFile};
 const plugin=new api.Plugin();
 await plugin.onload();
 const file=new api.TFile('a.html');
 const rename=(path:string)=>{const old=file.path;file.path=path;onRename(file,old);};
 const session=await plugin.getSession(file);
 return {w,disk,vault,notices,files,adapter,file,rename,session,plugin,drafts:plugin.drafts,store:plugin.drafts.storeRef};
}

function edit(s:DocumentSession,prefix:string){
 s.applyEdit([{start:0,end:0,expected:'',replacement:prefix}]);
}

// 人工延迟一个具体 I/O,不依赖计时器猜测写入完成顺序。
function gate(){
 let enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(r=>{enter=r;});
 const held=new Promise<void>(r=>{release=r;});
 return {entered,release,async wait(){enter();await held;}};
}

test('恢复冲突草稿保留共同基准:三方合并、保存后本地与磁盘的不相交修改都在',async t=>{
 const {plugin,disk,file,session,drafts,store}=await host(t);
 session.applyEdit([{start:3,end:10,expected:'heading',replacement:'local'}]);
 await drafts.flush(session);
 plugin.sessions.clear();
 disk.text=base.replace('body','remote');
 const restored=await plugin.getSession(file);
 assert.equal(disk.reads,2,'每次打开只取一次 Remote');
 assert.equal(restored.contentState,'conflict');
 assert.equal(restored.baseSource,base);
 assert.equal(restored.baseHash,fingerprint(base));
 assert.equal(restored.revision,session.revision);
 const state=plugin.merge.openState(restored,disk.text);
 const result=plugin.merge.merge(state.baseAtOpen,restored.workingSource,state.remoteSnapshot);
 assert.equal(result.conflictCount,0);
 const merged=plugin.merge.assemble(result.chunks,()=>assert.fail('不应需要手工解决'));
 assert.equal(await plugin.merge.apply(file,restored,state,merged),'applied');
 assert.equal(await plugin.saveFile(file,restored),true);
 assert.equal(disk.text,base.replace('heading','local').replace('body','remote'));
 assert.equal(disk.writes,1);
 assert.equal(await store.loadDraft(file.path),null);
});

test('vault.process 仅识别专属冲突,不写盘、不删草稿,同名真实异常仍是 I/O 错误',async t=>{
 const {w,plugin,vault,disk,file,session,drafts,notices,store}=await host(t);
 edit(session,'local');
 await drafts.flush(session);
 const process=vault.process;
 vault.process=async()=>{throw new w.Error('html-atelier-conflict');};
 assert.equal(await plugin.saveFile(file,session),false);
 assert.equal(session.lastError?.message,'html-atelier-conflict');
 assert.equal(session.contentState,'dirty');
 assert.equal(notices.pop(),createTranslator('en')('noticeSaveFailed'));
 vault.process=process;
 disk.text='remote';
 assert.equal(await plugin.saveFile(file,session),false);
 assert.equal(session.contentState,'conflict');
 assert.equal(session.lastError,null);
 assert.equal(notices.pop(),createTranslator('en')('noticeExternalConflict'));
 assert.equal(disk.writes,0);
 assert.equal(disk.text,'remote');
 assert.equal((await store.loadDraft(file.path))?.workingSource,session.source);
});

test('草稿按路径排队:慢写不回退 revision、不提前显示已备份,不同路径不互锁',async t=>{
 const {session,drafts,store,adapter,file}=await host(t);
 const first=gate(),second=gate();
 const write=adapter.write;
 adapter.write=async(p,text)=>{
  const r=JSON.parse(text);
  if(p.endsWith('.json')&&r.filePath===file.path)await (r.revision===1?first:second).wait();
  await write(p,text);
 };
 edit(session,'1');
 const one=drafts.flush(session);
 await first.entered;
 edit(session,'2');
 const two=drafts.flush(session);
 await store.saveDraft({schemaVersion:2,filePath:'b.html',deviceId:'test',baseSource:base,baseHash:fingerprint(base),
  workingSource:'b',revision:1,updatedAt:1});
 assert.ok(await store.loadDraft('b.html'));
 first.release();
 await one;
 await second.entered;
 assert.equal(session.draftStatus,'writing');
 second.release();
 await two;
 assert.equal(session.draftStatus,'saved');
 const latest=await store.loadDraft(file.path);
 assert.equal(latest?.revision,2);
 assert.equal(latest?.workingSource,session.source);
});

test('保存清理在两次旧写之后执行,等待删除期间输入的新稿仍会备份',async t=>{
 const {plugin,session,drafts,store,adapter,file,disk}=await host(t);
 const clearing=gate();
 const remove=adapter.remove;
 adapter.remove=async p=>{if(p.endsWith('.json'))await clearing.wait();await remove(p);};
 edit(session,'1');
 const one=drafts.flush(session);
 edit(session,'2');
 const two=drafts.flush(session);
 const saving=plugin.saveFile(file,session);
 await clearing.entered;
 await Promise.all([one,two]);
 edit(session,'3');
 const fresh=drafts.flush(session);
 clearing.release();
 assert.equal(await saving,true);
 await fresh;
 const latest=await store.loadDraft(file.path);
 assert.equal(latest?.baseSource,disk.text);
 assert.equal(latest?.workingSource,'321'+base);
 assert.equal(session.draftStatus,'saved');
});

test('改名 A→B→A 排在旧写之后,旧清理不删新稿;目标写失败时保留原备份',async t=>{
 const {session,drafts,store,adapter,rename}=await host(t);
 const first=gate(),write=adapter.write;
 adapter.write=async(p,text)=>{if(p.endsWith('.json'))await first.wait();await write(p,text);};
 edit(session,'1');
 const one=drafts.flush(session);
 await first.entered;
 edit(session,'2');
 drafts.scheduleSave(session);
 rename('b.html');
 edit(session,'3');
 rename('a.html');
 first.release();
 await one;
 assert.equal((await store.loadDraft('a.html'))?.workingSource,session.source);
 assert.equal(await store.loadDraft('b.html'),null);
 adapter.write=async()=>{throw new Error('read only');};
 rename('b.html');
 assert.equal(await store.loadDraft('b.html'),null);
 assert.equal((await store.loadDraft('a.html'))?.workingSource,session.source);
 assert.equal(session.draftStatus,'failed');
});

test('删除失败不谎报成功:权限错误、静默失败和仅剩临时文件;重试不被旧错误阻断',async t=>{
 const {plugin,session,drafts,store,file,adapter,files}=await host(t);
 edit(session,'1');
 await drafts.flush(session);
 const remove=adapter.remove;
 adapter.remove=async()=>{throw Object.assign(new Error('read only'),{code:'EACCES'});};
 assert.equal(await plugin.saveFile(file,session),true,'HTML 写入和草稿清理是两件事');
 assert.equal(session.draftStatus,'failed');
 const {ok,failed}=await drafts.discardMany([file.path,'absent.html']);
 assert.deepEqual([...ok],['absent.html']);
 assert.deepEqual([...failed],[file.path]);
 const [path,text]=[...files][0];
 files.delete(path);files.set(path+'.tmp',text);
 await assert.rejects(store.removeDraft(file.path),/read only/);
 adapter.remove=async()=>{};
 await assert.rejects(store.removeDraft(file.path),/仍存在/);
 assert.ok(await store.loadDraft(file.path));
 adapter.remove=remove;
 assert.equal((await drafts.discardMany([file.path])).ok.length,1);
 assert.equal(session.draftStatus,'idle');
 assert.equal(await store.loadDraft(file.path),null);
});

test('无 exists 的适配器只忽略明确的文件不存在',async()=>{
 const adapter={async read(){return '';},async write(){},async remove(){throw new Error('File not found');}};
 const store=new DraftStore(adapter,'drafts','dev');
 await store.removeDraft('a.html');
 adapter.remove=async()=>{throw Object.assign(new Error('not found'),{code:'EIO'});};
 await assert.rejects(store.removeDraft('a.html'),{code:'EIO'});
});

test('过时的写入失败不覆盖新编辑的 pending;批量丢弃取消定时备份',async t=>{
 const {w,session,drafts,store,adapter,file}=await host(t);
 let lateTimer!:()=>void;
 Object.assign(w,{setTimeout:(fn:()=>void)=>{lateTimer=fn;return 1;}});
 const slow=gate();
 const write=adapter.write;
 adapter.write=async(p,text)=>{
  if(p.endsWith('.json')){await slow.wait();throw new Error('read only');}
  await write(p,text);
 };
 edit(session,'1');
 const one=drafts.flush(session);
 await slow.entered;
 edit(session,'2');
 drafts.scheduleSave(session);
 slow.release();
 await one;
 assert.equal(session.draftStatus,'pending');
 assert.equal((await drafts.discardMany([file.path])).ok.length,1);
 assert.equal(session.draftStatus,'idle');
 lateTimer(); // 模拟已经排进事件队列的旧回调
 assert.equal(await store.loadDraft(file.path),null);
});

test('草稿管理器显示实际丢弃/失败数量,未删除的记录仍然可见',async t=>{
 const {w,plugin,session,drafts,adapter,notices}=await host(t);
 edit(session,'1');
 await drafts.flush(session);
 adapter.remove=async()=>{throw new Error('read only');};
 w.confirm=()=>true;
 const commands=(plugin as unknown as {commands:{id:string;callback:()=>void}[]}).commands;
 commands.find(c=>c.id==='draft-manager')!.callback();
 await new Promise<void>(r=>setImmediate(r));
 const selector='.html-atelier-draftrow input[type=checkbox]';
 w.document.querySelector<HTMLInputElement>(selector)!.checked=true;
 w.document.querySelector<HTMLButtonElement>('.html-atelier-btnrow button')!.click();
 await new Promise<void>(r=>setImmediate(r));
 assert.equal(notices.pop(),createTranslator('en')('draftManagerDiscardResult',{ok:0,failed:1}));
 assert.equal(w.document.querySelectorAll(selector).length,1);
});

test('草稿管理器:同一路径的其他设备草稿只读,打开和丢弃仅作用于本机',async t=>{
 const {w,plugin,vault,adapter,file,session,drafts,store,disk}=await host(t);
 const other=new DraftStore(adapter,'.obsidian/plugins/html-atelier/drafts','other');
 await other.saveDraft({schemaVersion:2,deviceId:'other',filePath:file.path,baseSource:base,
  baseHash:fingerprint(base),workingSource:'A'+base,revision:1,updatedAt:1});
 edit(session,'B');
 await drafts.flush(session);
 plugin.sessions.clear();
 Object.assign(vault,{getAbstractFileByPath:()=>file,cachedRead:vault.read});
 const opened:string[]=[],confirmed:string[]=[];
 plugin.app.workspace.openLinkText=async path=>{
  assert.equal(path,file.path);
  opened.push((await plugin.getSession(file)).workingSource);
 };
 w.confirm=message=>{confirmed.push(String(message));return true;};
 const tick=()=>new Promise<void>(r=>setImmediate(r));
 const commands=(plugin as unknown as {commands:{id:string;callback:()=>void}[]}).commands;
 const show=async()=>{
  commands.find(c=>c.id==='draft-manager')!.callback();
  await tick();
  const rows=[...w.document.querySelectorAll('.html-atelier-draftrow')];
  assert.equal(rows.length,2);
  // 按内存 adapter 的插入顺序:其他设备先写,本机后写。两者路径、长度都一样。
  const controls=rows.map(row=>({check:row.querySelector('input')!,open:row.querySelector('button')!}));
  return {foreign:controls[0],local:controls[1],discard:w.document.querySelector<HTMLButtonElement>('.html-atelier-btnrow button')!};
 };
 const {foreign,local,discard}=await show();
 assert.ok(foreign.open.disabled&&foreign.check.disabled);
 assert.ok(!local.open.disabled&&!local.check.disabled);
 assert.match(w.document.querySelector('.html-atelier-draftrow')!.textContent!,/other device.*read.only/i);
 foreign.open.dispatchEvent(new w.MouseEvent('click'));
 foreign.check.checked=true; // 即使禁用项被程序勾选,也不能进入待删除的路径列表
 discard.click();
 await tick();
 assert.deepEqual(opened,[]);
 assert.deepEqual(confirmed,[]);
 assert.equal((await store.loadDraft(file.path))?.workingSource,'B'+base);
 assert.equal((await other.loadDraft(file.path))?.workingSource,'A'+base);
 local.open.click();
 await tick();
 assert.deepEqual(opened,['B'+base]);
 const again=await show();
 again.foreign.check.checked=again.local.check.checked=true;
 again.discard.click();
 await tick();
 assert.deepEqual(confirmed,[createTranslator('en')('draftManagerConfirmDiscard',{n:1})]);
 assert.equal(await store.loadDraft(file.path),null);
 assert.equal((await other.loadDraft(file.path))?.workingSource,'A'+base);
 assert.equal(disk.writes,0);
});

test('切换文件中即使两份磁盘文本相同,旧会话也不能写入新文件',async t=>{
 const {plugin,session,disk,file}=await host(t);
 edit(session,'A only');
 const target={...file,path:'b.html'} as TFile;
 assert.equal(await plugin.saveFile(target,session),false);
 assert.equal(disk.writes,0);
 assert.equal(disk.text,base);
});

test('改名发生在读取期间:不复用旧路径挂起的会话,按新路径重新恢复',async t=>{
 const {plugin,vault,file,rename}=await host(t);
 plugin.sessions.clear();
 const read=gate();
 let first=true;
 vault.read=async()=>{if(first){first=false;await read.wait();return 'stale';}return 'fresh';};
 const loading=plugin.getSession(file);
 rename('new.html');
 read.release();
 const loaded=await loading;
 assert.equal(loaded.source,'fresh');
 assert.equal(loaded.filePath,'new.html');
 const old=await plugin.getSession({...file,path:'a.html'} as TFile);
 assert.equal(old.filePath,'a.html');
 assert.notEqual(old,loaded);
});

test('读草稿遇到 I/O 错误不能假装没有草稿或覆盖未读取的备份',async t=>{
 const {plugin,session,adapter,drafts,file,files}=await host(t);
 edit(session,'unsaved');
 await drafts.flush(session);
 plugin.sessions.clear();
 const before=[...files];
 adapter.read=async()=>{throw Object.assign(new Error('read failed'),{code:'EIO'});};
 await assert.rejects(plugin.getSession(file),/read failed/);
 edit(session,'new');
 await drafts.flush(session);
 assert.equal(session.draftStatus,'failed');
 assert.deepEqual([...files],before);
});

test('磁盘已经等于草稿时重开不制造冲突,后续草稿仍可写',async t=>{
 const {plugin,session,drafts,disk,file,store}=await host(t);
 edit(session,'saved');
 await drafts.flush(session);
 disk.text=session.source;
 plugin.sessions.clear();
 const restored=await plugin.getSession(file);
 assert.equal(restored.contentState,'clean');
 assert.equal(restored.dirty,false);
 edit(restored,'second');
 await drafts.flush(restored);
 assert.equal((await store.loadDraft(file.path))?.workingSource,restored.source);
});

test('管理器丢弃本机备份后卸载不能复活,新编辑仍可备份',async t=>{
 const {plugin,session,drafts,file,store}=await host(t);
 edit(session,'unsaved');
 await drafts.flush(session);
 await drafts.discardMany([file.path]);
 plugin.onunload();
 assert.equal(await store.loadDraft(file.path),null);
 assert.equal(session.source,'unsaved'+base);
 edit(session,'again');
 await drafts.flush(session);
 assert.equal((await store.loadDraft(file.path))?.workingSource,session.source);
});

test('读盘检查期间有新输入或原会话已失效,过期合并不能改变工作稿与基准',async t=>{
 const {plugin,session,file,disk,vault}=await host(t);
 edit(session,'local');
 disk.text='remote';
 session.externalChange(disk.text);
 const state=plugin.merge.openState(session,disk.text);
 const pause=gate();
 vault.read=async()=>{await pause.wait();return disk.text;};
 const applying=plugin.merge.apply(file,session,state,'stale');
 await pause.entered;
 edit(session,'late');
 pause.release();
 assert.equal(await applying,'expired');
 const current=plugin.merge.openState(session,disk.text);
 assert.equal(await plugin.merge.apply(file,session,current,'wrong session',()=>false),'expired');
 assert.equal(session.workingSource,'latelocal'+base);
 assert.equal(session.baseSource,base);
 assert.equal(session.contentState,'conflict');
 assert.equal(disk.writes,0);
});
