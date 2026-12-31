import assert from 'node:assert/strict';

// 真实 DOM + CodeMirror,宿主用现有桩。覆盖同一面板在换文件、改设置及弹窗后的状态。
export async function checkWorkbench(page){
 await page.reload();
 await page.waitForFunction(()=>window.ready);
 const load=async(path,source)=>{
  await page.evaluate(async({path,source})=>{
   const h=window.harness,v=h.main.view,f=new window.TFileCtor(path);
   h.files.set(path,source);v.file=f;await v.onLoadFile(f);h.emit('active-leaf-change',h.main);
  },{path,source});
  await page.waitForFunction(()=>window.harness.main.view.visibleFrame?.contentDocument?.body);
 };
 const query=page.locator('.html-atelier-search[type=search]');
 const hit=page.locator('.html-atelier-searchhit');
 const source=()=>page.evaluate(()=>window.harness.main.view.session.source);
 const activeMatch=()=>page.evaluate(()=>window.harness.main.view.matchRanges.map(r=>r.toString()).join(''));
 const a='<p>我在茶馆等清晨的雾散去。</p><aside>这份草稿只有 .tmp。打开时应看到“清晨的雾”。</aside>';
 await load('demo/morning.html',a);
 await query.fill('清晨');await query.press('Enter');
 assert.deepEqual(await hit.allTextContents(),['我在茶馆等清晨的雾散去。','这份草稿只有 .tmp。打开时应看到“清晨的雾”。']);
 assert.deepEqual(await hit.locator('mark').allTextContents(),['清晨','清晨']);
 assert.equal(await activeMatch(),'清晨');
 await query.press('Shift+Enter');
 assert.equal(await hit.nth(1).getAttribute('aria-current'),'true');
 assert.equal(await activeMatch(),'清晨');
 assert.equal(await page.evaluate(()=>window.harness.main.view.matchRanges[0].startContainer.parentElement.tagName),'ASIDE');
 await query.press('Escape');assert.equal(await activeMatch(),'');
 await query.fill('清晨');await hit.first().waitFor();
 const b='<p>从这里开始写一封信。</p><aside>不要覆盖我的内容。</aside>';
 await load('demo/other.html',b);
 assert.equal(await hit.count(),0);
 await page.locator('.html-atelier-replacetoggle').click();
 const replacement=page.locator('.html-atelier-replacewrap input');
 await replacement.fill('错位');await replacement.press('Enter');
 assert.equal(await source(),b);
 // 搜索防抖未到期,直接全部替换也必须用新查询。
 await page.evaluate(()=>{
  const panel=window.harness.right.view;
  panel.searchBox.value='开始';panel.searchBox.dispatchEvent(new Event('input',{bubbles:true}));
  panel.replaceBox.value='重新开始';panel.replaceAllBtn.click();
 });
 assert.equal(await source(),b.replace('开始','重新开始'));
 await page.evaluate(()=>window.harness.plugin.moveHistory('undo'));
 assert.equal(await source(),b);
 await query.fill('茶馆');
 await page.evaluate(()=>{
  const v=window.harness.main.view,panel=window.harness.right.view;
  v.setMode('source');v.sourceEditor.view.dispatch({changes:{from:3,insert:'茶馆'}});
  panel.replaceBox.value='书店';panel.replaceAllBtn.click();
 });
 assert.equal(await source(),b.replace('从这里','书店从这里'));
 await query.fill('清晨');
 await load('demo/inline.html','<p>清<em>晨</em></p><p>清晨清晨</p>');
 await hit.first().click();assert.equal(await activeMatch(),'清晨');
 await replacement.fill('午');await replacement.press('Enter');
 assert.equal(await source(),'<p>清<em>晨</em></p><p>午午</p>');
 assert.equal(await hit.count(),1);
 await page.evaluate(()=>window.harness.plugin.moveHistory('undo'));
 assert.equal(await hit.count(),3);
 await load('demo/long.html','<p>清晨</p>'.repeat(103));
 await query.press('Shift+Enter');
 assert.equal(await page.locator('.html-atelier-searchhit[aria-current]').getAttribute('data-hit-index'),'102');
 await query.press('Enter');
 assert.equal(await hit.first().getAttribute('aria-current'),'true');
 await query.press('Escape');

 // 预览右键在宿主坐标弹出菜单。选择第二条失效链接不得覆盖第一条。
 const broken='<p><a href="first.html">first</a></p><a href="lost.html#s">lost</a>';
 await load('demo/nested/page.html',broken);
 const menu=await page.evaluate(()=>{
  const v=window.harness.main.view;v.setMode('edit');v.zoom=125;v.applyViewport();
  const f=v.visibleFrame,doc=f.contentDocument,a=doc.querySelectorAll('a')[1];
  a.dispatchEvent(new f.contentWindow.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:36,clientY:52}));
  const m=window.__menus.at(-1),r=f.getBoundingClientRect();
  m.items.find(i=>i.title.includes('重新链接')).onClick();
  return [m.shownAt.x,m.shownAt.y,r.left+36*r.width/f.clientWidth,r.top+52*r.height/f.clientHeight];
 });
 assert.deepEqual(menu.slice(0,2),menu.slice(2));
 await page.waitForFunction(()=>!!window.lastPicker);
 await page.evaluate(()=>window.lastPicker.onChooseItem(new window.TFileCtor('demo/new.html')));
 assert.equal(await source(),broken.replace('lost.html','../new.html'));
 await page.evaluate(()=>window.harness.plugin.moveHistory('undo'));
 assert.equal(await source(),broken);
 await page.evaluate(()=>window.harness.right.view.setTab('changes'));
 const commit=await page.evaluate(()=>{
  const v=window.harness.main.view;
  v.applyPatches([{start:0,end:0,expected:'',replacement:'<p>结构变化</p>'}],'source',null);
  const confirm=window.confirm;window.confirm=()=>true;
  document.querySelector('.html-atelier-changes .html-atelier-btnrow button').click();
  window.confirm=confirm;
  return v.session.source;
 });
 assert.equal(commit,broken);
 // 宽度选项在 Electron 里不能靠 window.prompt。
 await page.evaluate(()=>{const v=window.harness.main.view;v.showWidthMenu(v.contentEl);window.__menus.at(-1).items.at(-1).onClick();});
 const dialog=page.locator('.html-atelier-dialog');
 const field=dialog.locator('input').first();
 await field.fill('7');await field.press('Enter');
 assert.ok(await dialog.locator('[role=alert]').innerText());
 await field.fill('680');await field.press('Enter');
 assert.equal(await page.evaluate(()=>window.harness.main.view.width),680);
 await page.evaluate(()=>window.harness.plugin.openSaveAs());
 const checkbox=dialog.locator('input[type=checkbox]').first();
 const before=await checkbox.isChecked();
 await dialog.locator('.html-atelier-checkrow').first().click();
 assert.notEqual(await checkbox.isChecked(),before);
 await field.fill('../unsafe');await field.press('Enter');
 assert.ok(await dialog.locator('[role=alert]').innerText());
 await dialog.getByText('取消',{exact:true}).click();
 const settings=page.locator('.html-atelier-settings');
 await page.evaluate(()=>{const tab=window.harness.plugin.settingTab;document.body.prepend(tab.containerEl);tab.display();});
 assert.equal(await settings.locator('.html-atelier-setting').count(),45);
 const control=key=>settings.locator('[aria-labelledby="ha-setting-'+key+'"]');
 const width=control('preview-defaultWidth');
 await width.fill('820');await width.press('Enter');
 assert.equal(await page.evaluate(()=>window.savedPluginData.settings.preview.defaultWidth),820);
 await width.fill('oops');await width.blur();assert.equal(await width.inputValue(),'820');
 await control('preview-defaultZoom').fill('400');await control('preview-defaultZoom').blur();
 assert.equal(await control('preview-defaultZoom').inputValue(),'200');
 await control('drafts-enabled').uncheck();
 assert.equal(await control('drafts-closeBehavior').inputValue(),'ask');
 assert.equal(await control('drafts-closeBehavior').isDisabled(),true);
 await control('ui-language').selectOption('en');
 assert.equal(await query.getAttribute('aria-label'),'Search text');
 const commands=await page.evaluate(()=>window.harness.plugin.commands.map(c=>c.name));
 assert.equal(commands.length,20);
 assert.ok(commands.every(name=>name&&!/\p{Script=Han}/u.test(name)),commands.join(', '));
 assert.equal(await settings.locator('.html-atelier-setting').count(),45);
 console.log('Workbench checks passed: exact match ranges, paging, fresh replace, source/undo, width, save-as and settings.');
}
