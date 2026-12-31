import {test} from 'node:test';
import assert from 'node:assert/strict';
import {findText,planReplacements,excerpt} from '../src/views/search';
import {DocumentSession} from '../src/core/session';
import {pickedFileRef} from '../src/services/saveAsPlan';

test('搜索预览只在真正截断时加省略号,标出每次出现的原文',()=>{
 const hits=findText('<p>我在茶馆等清晨的雾散去。</p><aside>清晨又是清晨。</aside>','清晨',false,false);
 assert.deepEqual(hits.map(h=>[h.before,h.match,h.after]),[
  ['我在茶馆等','清晨','的雾散去。'],['','清晨','又是清晨。'],['清晨又是','清晨','。'],
 ]);
 const near=findText('<p>'+'a'.repeat(20)+'😀字😀'+'x'.repeat(20)+'</p>','字',false,false)[0];
 assert.ok(near.before.startsWith('…')&&near.after.endsWith('…'));
 assert.equal(excerpt('a😀b',0,2),'a😀…');
 assert.equal(excerpt('a😀b',2,4),'…😀b');
});

test('字面搜索不执行正则,大小写折叠不改变 UTF-16 坐标',()=>{
 const src='<p>İAbA [a].*?</p>';
 const hits=findText(src,'a',false,false);
 assert.deepEqual(hits.map(h=>h.match),['A','A','a']);
 assert.equal(findText(src,'a',true,false).length,1);
 assert.equal(findText(src,'[a].*?',false,false)[0].match,'[a].*?');
 const s=new DocumentSession('t.html',src,src);
 s.applyEdit(planReplacements(src,hits,'X').patches);
 assert.equal(s.source,'<p>İXbX [X].*?</p>');
});

test('实体与折叠空白按原始位置替换,相邻变长命中一次撤销',()=>{
 const src='<p>清晨清晨 &#x1F600; &amp;    朋友</p>';
 const s=new DocumentSession('t.html',src,src);
 const hits=findText(src,'清晨',false,false);
 const {patches}=planReplacements(src,hits,'<早>');
 assert.equal(patches.length,1);
 s.applyEdit(patches);
 assert.equal(s.source,'<p>&lt;早&gt;&lt;早&gt; &#x1F600; &amp;    朋友</p>');
 s.undo();assert.equal(s.source,src);
 const emoji=planReplacements(src,findText(src,'😀 & 朋友',false,false),'朋友');
 assert.equal(emoji.skipped,0);
 s.applyEdit(emoji.patches);assert.equal(s.source,'<p>清晨清晨 朋友</p>');
});

test('跨格式与隐藏命中有独立策略,替换不破坏标签,同文不重写实体',()=>{
 const src='<p>早<b>晨</b></p><p>早晨</p><p hidden>早晨</p><p>&#38;</p>';
 const hits=findText(src,'早晨',false,false);
 assert.equal(hits.length,2);
 assert.equal(findText(src,'早晨',false,true).length,3);
 const {skipped,patches}=planReplacements(src,hits,'清晨');
 assert.equal(skipped,1);
 const s=new DocumentSession('t.html',src,src);
 s.applyEdit(patches);
 assert.equal(s.source,src.replace('<p>早晨','<p>清晨'));
 assert.deepEqual(planReplacements(src,findText(src,'&',false,false),'&').patches,[]);
});

test('选择库文件写回相对引用,保留中文,转义文件名中的路径分隔符号',()=>{
 assert.equal(pickedFileRef('目录/页.html','目录/同级.html'),'同级.html');
 assert.equal(pickedFileRef('目录/页.html','图片/一#二%.png'),'../图片/一%23二%25.png');
 assert.equal(pickedFileRef('页.html','图 1.svg'),'图 1.svg');
});
