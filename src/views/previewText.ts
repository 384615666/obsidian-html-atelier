import type {DocumentSession} from '../core/session';
import {parseDocument,type Segment} from '../model';

// parseDocument 按顺序生成唯一 id (t0,t1,...)。即使传入重复 id,也与原先 find 一样取首个。
export function segmentTextById(segments:readonly Segment[]):ReadonlyMap<string,string>{
 const text=new Map<string,string>();
 for(const seg of segments)if(!text.has(seg.id))text.set(seg.id,seg.text);
 return text;
}

type SourceKey='workingSource'|'baseSource';
interface Snapshot {source:string; text:ReadonlyMap<string,string>}
const snapshots=new WeakMap<DocumentSession,Partial<Record<SourceKey,Snapshot>>>();

// 预览同步和修改高亮共用文字索引,不缓存 DOM 或跨版本复用偏移。
// 每会话只留工作稿和基准稿各一份。保存可能不改 revision,故用原文精确匹配。
export function previewText(session:DocumentSession,key:SourceKey):ReadonlyMap<string,string>{
 let pair=snapshots.get(session);
 if(!pair){pair={};snapshots.set(session,pair);}
 const source=session[key];
 const current=pair[key];
 if(current?.source===source)return current.text;
 const other=pair[key==='workingSource'?'baseSource':'workingSource'];
 const next=other?.source===source?other:{source,text:segmentTextById(parseDocument(source).segments)};
 pair[key]=next;
 return next.text;
}
