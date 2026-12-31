import {buildTextMap,rangesForLogical,type SourceRange} from '../parsing/textMap';
import {SourceIndex} from '../parsing/sourceIndex';
import {escapeText} from '../parsing/escape';
import type {TextPatch} from '../core/patch';

export interface SearchHit {
 before:string; match:string; after:string; hidden:boolean; ranges:SourceRange[];
}

// UTF-16 截断不能留下半个 emoji。省略号只表示确实没显示的文字。
export function excerpt(text:string,start:number,end:number){
 let left=Math.max(0,start),right=Math.min(text.length,end);
 if(left>0&&/[\uDC00-\uDFFF]/.test(text.charAt(left)))left--;
 if(/[\uDC00-\uDFFF]/.test(text.charAt(right)))right++;
 return (left?'…':'')+text.slice(left,right)+(right<text.length?'…':'');
}

export function findText(source:string,query:string,caseSensitive:boolean,includeHidden:boolean):SearchHit[]{
 if(!query)return [];
 // 在原文上匹配转义后的字面量。先转小写会改变 İ 等字符的长度,导致后续命中错位。
 const pattern=new RegExp(query.replace(/[.*+?^${}|[\]\\]/g,'\\$&'),caseSensitive?'gu':'giu');
 const hits:SearchHit[]=[];
 const index=new SourceIndex(source);
 for(const c of buildTextMap(index).containers){
  if(c.hidden&&!includeHidden)continue;
  for(const m of c.logical.matchAll(pattern)){
   const start=m.index,end=start+m[0].length;
   const ranges=rangesForLogical(c,start,end);
   if(!ranges.length)continue;
   hits.push({
    before:excerpt(c.logical.slice(0,start),start-20,start),match:m[0],
    after:excerpt(c.logical.slice(end),0,20),ranges,hidden:c.hidden,
   });
  }
 }
 return hits;
}

// 相邻变长替换合并为一个补丁,在同一份快照上校验、写入、撤销。跨标签命中不改动。
export function planReplacements(source:string,hits:SearchHit[],value:string){
 const replacement=escapeText(value);
 const patches:TextPatch[]=[];
 let skipped=0;
 for(const hit of hits){
  if(hit.ranges.length!==1){skipped++;continue;}
  const {srcStart:start,srcEnd:end}=hit.ranges[0];
  const expected=source.slice(start,end);
  if(expected===replacement||hit.match===value)continue;
  patches.push({start,end,expected,replacement});
 }
 const merged:TextPatch[]=[];
 for(const patch of patches.sort((a,b)=>a.start-b.start)){
  const last=merged[merged.length-1];
  if(last&&last.end===patch.start){
   last.end=patch.end;last.expected+=patch.expected;last.replacement+=patch.replacement;
  }else merged.push(patch);
 }
 return {patches:merged,skipped};
}
