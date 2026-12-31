import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DocumentSession} from '../src/core/session';
import {parseDocument} from '../src/model';
import {previewText,segmentTextById} from '../src/views/previewText';

test('预览文字:重复 id 仍取首次命中,按 id 而不是节点顺序同步',()=>{
 const [a,b]=parseDocument('<p>A &amp; B</p><p>乙</p>').segments;
 const text=segmentTextById([b,a,{...a,text:'后来的值'}]);
 assert.equal(text.get('t0'),'A & B');
 assert.equal(text.get('t1'),'乙');
 assert.equal(text.get('t2'),undefined);
});

test('预览文字:重复读取复用索引,编辑、撤销、重做和保存不会沿用旧文字',async()=>{
 const src='<p>A</p>';
 const s=new DocumentSession('a.html',src,src);
 const work=()=>previewText(s,'workingSource');
 const base=()=>previewText(s,'baseSource');
 const original=base();
 assert.equal(work(),original);
 s.applyEdit([{start:3,end:4,expected:'A',replacement:'B'}]);
 assert.equal(work().get('t0'),'B');
 assert.equal(work(),work());
 assert.equal(base(),original);
 s.undo();
 assert.equal(work(),original);
 s.redo();
 const edited=work();
 assert.equal(edited.get('t0'),'B');
 const revision=s.revision;
 const saved=await s.save({process:async decide=>decide(src)===null?'conflict':'written'});
 assert.equal(saved.result,'written');
 assert.equal(s.revision,revision);
 assert.equal(base(),edited);
 assert.equal(work(),edited);
 s.undo();
 assert.equal(work().get('t0'),'A');
 assert.equal(base().get('t0'),'B');
});

test('预览文字:同路径换会话、外部加载与合并的工作稿/基准稿独立失效',()=>{
 const src='<p>A</p>';
 const a=new DocumentSession('a.html',src,src);
 const b=new DocumentSession('a.html','<p>B</p>','<p>B</p>');
 assert.equal(previewText(a,'workingSource').get('t0'),'A');
 assert.equal(previewText(b,'workingSource').get('t0'),'B');
 a.externalChange('<p>C</p>');
 assert.equal(previewText(a,'workingSource').get('t0'),'C');
 assert.equal(previewText(a,'baseSource').get('t0'),'C');
 a.applyMergeResult('<p>D</p><p>本地</p>','<p>E</p>');
 assert.deepEqual([...previewText(a,'workingSource').values()],['D','本地']);
 assert.deepEqual([...previewText(a,'baseSource').values()],['E']);
 // 测试宿主可能直接替换源码,没有同步更新 revision 或 baseHash。
 a.workingSource='<p>F</p>';
 a.baseSource='<p>G</p>';
 assert.deepEqual([...previewText(a,'workingSource').values()],['F']);
 assert.deepEqual([...previewText(a,'baseSource').values()],['G']);
});
