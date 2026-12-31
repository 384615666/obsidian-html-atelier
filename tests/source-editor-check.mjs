import assert from 'node:assert/strict';

// 与 browser-check 共用宿主桩,但使用真正的 CodeMirror 和独立页面状态。
// 输入和下一次操作放在同一轮事件循环,保证测到的是防抖窗口而不是定时器提交。
export async function checkSourceEditor(page){
 await page.reload();
 await page.waitForFunction(()=>window.ready);
 const mounted=await page.evaluate(async()=>{
  const h=window.harness,p=h.plugin;
  const result=[];
  for(const mode of ['split','source']){
   p.settings.editor.defaultMode=mode;
   const file=new window.TFileCtor('demo/'+mode+'.html');
   h.files.set(file.path,'<p>'+mode+'</p>');
   const leaf={app:p.app,el:document.createElement('div')};
   document.body.append(leaf.el);
   h.leaves.push(leaf);
   const view=leaf.view=p.factories.get('html-atelier-preview')(leaf);
   await view.onOpen();
   view.file=file;
   await view.onLoadFile(file);
   result.push([view.mode,view.contentEl.querySelectorAll('.cm-editor').length,view.sourceEditor?.getDoc()]);
   h.emit('active-leaf-change',leaf);
   h.emit('file-open',file);
  }
  h.emit('active-leaf-change',h.right);
  return result;
 });
 assert.deepEqual(mounted,[['split',1,'<p>split</p>'],['source',1,'<p>source</p>']]);
 const path='demo/source.html',original='<p>source</p>';
 assert.equal(await page.evaluate(()=>window.harness.right.view.callbacks.getActiveSession()?.filePath),path);
 const switched=await page.evaluate(()=>{
  const h=window.harness,v=h.leaves.at(-1).view,editor=v.sourceEditor;
  editor.view.dispatch({changes:{from:0,insert:'A'}});
  const undo=h.plugin.commands.find(c=>c.id==='undo');
  const canUndo=undo.checkCallback(true);
  const canSave=!document.querySelector('#sidebar .html-atelier-savebtn').disabled;
  const before=v.session.workingSource;
  document.querySelector('#sidebar .html-atelier-modes [aria-label="分栏"]').click();
  return {canUndo,canSave,before,mode:v.mode,doc:editor.getDoc(),source:v.session.workingSource};
 });
 assert.deepEqual(switched,{canUndo:true,canSave:true,before:original,mode:'split',doc:'A'+original,source:'A'+original});

 const saved=await page.evaluate(async()=>{
  const h=window.harness,v=h.leaves.at(-1).view;
  v.sourceEditor.view.dispatch({changes:{from:0,insert:'B'}});
  h.plugin.commands.find(c=>c.id==='save-html').checkCallback(false);
  await new Promise(resolve=>setTimeout(resolve,0));
  return [h.files.get(v.file.path),v.session.dirty,h.files.get(h.file.path)===h.source];
 });
 assert.deepEqual(saved,['BA'+original,false,true],'立即保存应写入当前文档,而不是后台标签或旧快照');

 const history=await page.evaluate(()=>{
  const h=window.harness,v=h.leaves.at(-1).view,editor=v.sourceEditor;
  const snapshot=()=>[editor.getDoc(),v.session.workingSource,v.hasPendingSource()];
  editor.view.dispatch({changes:{from:0,insert:'C'}});
  document.querySelector('#sidebar [aria-label="撤销"]').click();
  const undone=snapshot();
  h.plugin.commands.find(c=>c.id==='redo').checkCallback(false);
  const redone=snapshot();
  h.plugin.commands.find(c=>c.id==='undo').checkCallback(false);
  editor.view.dispatch({changes:{from:0,insert:'D'}});
  h.plugin.commands.find(c=>c.id==='save-as').checkCallback(false);
  return [undone,redone,snapshot()];
 });
 const savedDoc='BA'+original;
 assert.deepEqual(history,[[savedDoc,savedDoc,false],['C'+savedDoc,'C'+savedDoc,false],['D'+savedDoc,'D'+savedDoc,false]]);
 await page.locator('.html-atelier-btnrow .html-atelier-savebtn').click();
 await page.waitForFunction(()=>window.harness.files.has('source-副本.html'));
 assert.equal(await page.evaluate(()=>window.harness.files.get('source-副本.html')),'D'+savedDoc);

 const browser=await page.evaluate(()=>{
  const h=window.harness,v=h.leaves.at(-1).view,calls=[];
  const process=h.plugin.app.vault.process;
  h.plugin.app.vault.process=(...args)=>{calls.push('save');return process(...args);};
  v.callbacks.router.openHtmlInBrowser=async link=>{calls.push(link.file.path);};
  h.plugin.settings.links.unsavedBrowserAction='saved';
  h.plugin.commands.find(c=>c.id==='open-browser').checkCallback(false);
  h.plugin.app.vault.process=process;
  return [calls,h.files.get(v.file.path),v.session.dirty];
 });
 assert.deepEqual(browser,[[path],savedDoc,true],'只打开已保存版本不能改写文件');

 const ime=await page.evaluate(async()=>{
  const h=window.harness,v=h.leaves.at(-1).view,cm=v.sourceEditor.view;
  const run=id=>h.plugin.commands.find(c=>c.id===id).checkCallback(false);
  cm.contentDOM.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
  cm.dispatch({changes:{from:0,insert:'pin'}});
  run('save-html');
  run('save-as');
  v.setMode('preview');
  await new Promise(resolve=>setTimeout(resolve,h.plugin.settings.source.previewDelayMs+50));
  const during=[v.session.workingSource,h.files.get(v.file.path),v.mode,!!document.querySelector('.html-atelier-btnrow .html-atelier-savebtn')];
  cm.dispatch({changes:{from:0,to:3,insert:'拼'}});
  cm.contentDOM.dispatchEvent(new CompositionEvent('compositionend',{data:'拼',bubbles:true}));
  document.querySelector('#sidebar .html-atelier-savebtn').click();
  await new Promise(resolve=>setTimeout(resolve,0));
  return [during,h.files.get(v.file.path),v.session.dirty];
 });
 assert.deepEqual(ime,[['D'+savedDoc,savedDoc,'split',false],'拼D'+savedDoc,false]);
 // 同一文件多开:先切换焦点时同步;模拟两端已经有各自未提交文本时不允许静默覆盖。
 const shared=await page.evaluate(async()=>{
  const h=window.harness,first=h.leaves.at(-1).view;
  const leaf={app:h.plugin.app,el:document.createElement('div')};
  document.body.append(leaf.el);
  h.leaves.push(leaf);
  const second=leaf.view=h.plugin.factories.get('html-atelier-preview')(leaf);
  await second.onOpen();
  second.file=first.file;
  await second.onLoadFile(first.file);
  const append=(v,insert)=>v.sourceEditor.view.dispatch({changes:{from:0,insert}});
  append(first,'E');
  h.emit('active-leaf-change',leaf);
  const synced=second.sourceEditor.getDoc();
  append(first,'F');
  append(second,'G');
  const ok=await h.plugin.saveFile(second.file,second.session);
  return [synced,ok,first.sourceEditor.getDoc(),second.sourceForCopy(),h.files.get(first.file.path)];
 });
 const last='拼D'+savedDoc;
 assert.deepEqual(shared,['E'+last,false,'FE'+last,'GE'+last,last]);
 // 普通 modify 与保存后补发的 modify 必须共用同一道保护。
 await page.reload();
 await page.waitForFunction(()=>window.ready);
 const external=await page.evaluate(async()=>{
  const h=window.harness,v=h.main.view;
  v.setMode('source');
  v.sourceEditor.view.dispatch({changes:{from:0,insert:'local'}});
  h.files.set(v.file.path,'remote');
  h.emit('modify',v.file);
  await new Promise(resolve=>setTimeout(resolve,0));
  return [v.session.contentState,v.session.baseSource===h.source,v.session.workingSource==='local'+h.source,h.files.get(v.file.path)];
 });
 assert.deepEqual(external,['conflict',true,true,'remote']);

 await page.reload();
 await page.waitForFunction(()=>window.ready);
 const queued=await page.evaluate(async()=>{
  const h=window.harness,v=h.main.view;
  v.setMode('source');
  const cm=v.sourceEditor.view;
  cm.dispatch({changes:{from:0,insert:'saved'}});
  let release;
  h.plugin.app.vault.process=async(file,decide)=>{
   const next=decide(h.files.get(file.path));
   h.files.set(file.path,next);
   // 本地写入之后、保存 Promise 完成之前,其他程序又改了文件。
   h.files.set(file.path,'remote');
   h.emit('modify',file);
   await new Promise(resolve=>{release=resolve;});
   return next;
  };
  const saving=h.plugin.saveFile(v.file,v.session);
  await new Promise(resolve=>setTimeout(resolve,0));
  const wasQueued=v.session.hasQueuedExternal;
  cm.contentDOM.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
  cm.dispatch({changes:{from:0,insert:'pin'}});
  release();
  await saving;
  const base='saved'+h.source;
  const during=[wasQueued,v.session.contentState,v.session.workingSource===base,v.sourceEditor.getDoc()==='pin'+base];
  cm.dispatch({changes:{from:0,to:3,insert:'拼'}});
  cm.contentDOM.dispatchEvent(new CompositionEvent('compositionend',{data:'拼',bubbles:true}));
  v.setMode('split');
  return [during,v.session.baseSource===base,v.session.workingSource==='拼'+base,h.files.get(v.file.path)];
 });
 assert.deepEqual(queued,[[true,'conflict',true,true],true,true,'remote']);

 await page.reload();
 await page.waitForFunction(()=>window.ready);
 const lines=await page.evaluate(async()=>{
  const h=window.harness,v=h.main.view,src='<p>甲</p>\r\n<p>middle</p>\n<p>end</p>\r\n';
  const f=new window.TFileCtor('demo/eol.html');
  h.files.set(f.path,src);v.file=f;await v.onLoadFile(f);
  v.setMode('split');
  const cm=v.sourceEditor.view;
  cm.dispatch({changes:{from:0,insert:'<h2>新标题</h2>\n'}});
  await h.plugin.saveFile(f,v.session);
  return [h.files.get(f.path),v.sourceEditor.getDoc(),v.session.baseSource];
 });
 assert.deepEqual(lines,Array(3).fill('<h2>新标题</h2>\r\n<p>甲</p>\r\n<p>middle</p>\n<p>end</p>\r\n'));
 const heading=()=>window.harness.main.view.visibleFrame?.contentDocument?.querySelector('h2')?.textContent;
 await page.waitForFunction(heading);
 await page.evaluate(()=>window.harness.plugin.moveHistory('undo'));
 await page.waitForFunction(()=>!window.harness.main.view.visibleFrame.contentDocument.querySelector('h2'));
 await page.evaluate(()=>window.harness.plugin.moveHistory('redo'));
 await page.waitForFunction(heading);

 // 慢保存中继续打字,随即切文件:第二笔输入留在原会话草稿,不能写入新目标。
 const unloading=await page.evaluate(async()=>{
  const h=window.harness,v=h.main.view,old=v.session,file=v.file;
  let release;
  const process=h.plugin.app.vault.process;
  h.plugin.app.vault.process=async(...args)=>{
   await new Promise(resolve=>{release=resolve;});
   return process(...args);
  };
  const type=insert=>v.sourceEditor.view.dispatch({changes:{from:0,insert}});
  type('first');
  const save=h.plugin.saveFile(file,old);
  type('second');
  const unload=v.onUnloadFile();
  release();
  await Promise.all([save,unload]);
  v.file=h.file;await v.onLoadFile(h.file);
  await h.plugin.drafts.flush(old);
  const record=await h.plugin.drafts.storeRef.loadDraft(file.path);
  return [h.files.get(file.path),old.workingSource,record?.workingSource,v.session.source===h.source];
 });
 assert.deepEqual(unloading,['first'+lines[0],'secondfirst'+lines[0],'secondfirst'+lines[0],true]);

 // 比较窗口仍打开时同一叶子切到了另一个脏文档,应用只提交原来的合并。
 await page.reload();
 await page.waitForFunction(()=>window.ready);
 const modal=await page.evaluate(async()=>{
  const h=window.harness,p=h.plugin,v=h.main.view;
  const load=async(path,source)=>{
   const f=new window.TFileCtor(path);h.files.set(path,source);v.file=f;
   await v.onLoadFile(f);v.setMode('source');return f;
  };
  const a=await load('demo/a.html','one\ntwo\nthree\n');
  const type=insert=>v.sourceEditor.view.dispatch({changes:{from:0,insert}});
  type('local-');v.flushSourceSync();
  h.files.set(a.path,'one\ntwo\nremote\n');
  await p.saveFile(a,v.session);
  const bar=!!document.querySelector('.html-atelier-conflictbar');
  const status=document.querySelector('.html-atelier-statusfile').textContent;
  p.openConflict();
  const b=await load('demo/b.html','B');
  type('new-');v.flushSourceSync();
  document.querySelector('.html-atelier-mergechunks + .html-atelier-btnrow .html-atelier-savebtn').click();
  await new Promise(resolve=>setTimeout(resolve,0));
  return [bar,status,h.files.get(a.path),h.files.get(b.path),v.session.source];
 });
 assert.deepEqual(modal,[true,'存在外部冲突','local-one\ntwo\nremote\n','B','new-B']);

 // 采用磁盘版本时 I/O 期间又有编辑:不能用过期决定放弃它。
 const adopted=await page.evaluate(async()=>{
  const h=window.harness,p=h.plugin,v=h.main.view;
  v.session.contentState='conflict';
  let release;
  p.app.vault.read=()=>new Promise(resolve=>{release=resolve;});
  const adopting=p.adoptDiskFor(v.file,v.session);
  v.sourceEditor.view.dispatch({changes:{from:0,insert:'late-'}});
  release('other');
  return [await adopting,v.session.source,v.sourceEditor.getDoc(),v.session.contentState];
 });
 assert.deepEqual(adopted,[false,'late-new-B','late-new-B','conflict']);
 console.log('Source editor checks passed: mode defaults, sidebar targeting, immediate save/save-as, undo/redo, saved-only browser, IME, shared files, external edits.');
}
