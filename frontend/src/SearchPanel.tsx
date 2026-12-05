import {useEffect, useRef, useState} from 'react';
import type {ReactNode} from 'react';
import {Bookmark, Search as SearchIcon, SlidersHorizontal, Sparkles} from 'lucide-react';
import {api} from './api';
import type {Paper} from './api';

export const sources = [
  ['arxiv','arXiv'], ['openalex','OpenAlex'], ['cvf','CVF'], ['openreview','OpenReview'],
  ['neurips','NeurIPS Proceedings'], ['pmlr','PMLR'], ['hf','Hugging Face Daily Papers'],
  ['dblp','DBLP'], ['pubmed','PubMed'], ['exa','Exa'],
] as const;
type Criteria = {query:string; scope:string; field:string; sort:string; lower:string; upper:string; must:string;
  either:string; exclude:string; author:string; venue:string; sources:string[]; has_pdf:boolean; kind:string;
  publication_status:string; downloaded:boolean; saved:boolean; reading_status:string; direction_id:string};
type Results = {id:string;total:number;papers:Paper[];next:number|null;warnings:string[];
  sources:{id:string;label:string;count:number;total:number;bad:boolean}[]};
type Subscription = {id:string;query:Criteria;enabled:boolean;added:string[];updated?:string;error?:string};
const initial: Criteria = {query:'',scope:'online',field:'any',sort:'relevance',lower:'',upper:'',must:'',either:'',
  exclude:'',author:'',venue:'',sources:['arxiv','openalex'],has_pdf:false,kind:'',publication_status:'',
  downloaded:false,saved:false,reading_status:'',direction_id:''};
const problem = (e: unknown) => e instanceof Error ? e.message : '搜索失败，请重试。';

export default function SearchPanel({directionId, renderPaper}: {directionId:string;renderPaper:(paper:Paper)=>ReactNode}) {
  const [form,setForm]=useState(initial);
  const [results,setResults]=useState<{search?:Results;recent?:Results}>({});
  const [saved,setSaved]=useState<Subscription[]>([]);
  const [tab,setTab]=useState<'search'|'saved'|'recent'>('search');
  const result=tab==='recent'?results.recent:results.search;
  const [activity,setActivity]=useState('');
  const [error,setError]=useState('');
  const [subscriptionPapers,setSubscriptionPapers]=useState<Paper[]>();
  const serial=useRef(0);
  const set=(key:keyof Criteria,value:string|string[]|boolean)=>setForm(old=>({...old,[key]:value}));

  async function refreshSaved() {
    setSaved(await api<Subscription[]>('/subscriptions'));
  }
  useEffect(()=>{void refreshSaved().catch(e=>setError(problem(e)));},[]);

  async function perform(criteria=form) {
    const request=++serial.current;
    const kind=criteria.scope==='recent'?'recent':'search';
    setActivity('search');setError('');setResults(old=>({...old,[kind]:undefined}));setSubscriptionPapers(undefined);
    try {
      const found=await api<Results>('/search','POST',criteria);
      if (serial.current===request) setResults(old=>({...old,[kind]:found}));
    } catch(e) {if(serial.current===request)setError(problem(e));}
    finally {if(serial.current===request)setActivity('');}
  }
  async function next() {
    if (!result||result.next===null) return;
    const request=serial.current;
    setActivity('next');
    try {
      const page=await api<Results>('/search/'+result.id+'?offset='+result.next);
      if (serial.current===request) setResults(old=>({...old,[tab]:{...page,papers:[...result.papers,...page.papers]}}));
    } catch(e) {if(serial.current===request)setError(problem(e));}
    finally {if(serial.current===request)setActivity('');}
  }
  async function save(enabled:boolean) {
    if (!result) return;
    setActivity('save');setError('');
    try {await api('/subscriptions','POST',{search_id:result.id,enabled});await refreshSaved();setTab('saved');}
    catch(e){setError(problem(e));}finally{setActivity('');}
  }
  async function expand() {
    setActivity('expand');setError('');
    try {
      const criteria=await api<Partial<Criteria>>('/search-expand','POST',{description:form.query});
      setForm(old=>({...old,...criteria}));
    } catch(e){setError(problem(e));}finally{setActivity('');}
  }
  const field=(key:keyof Criteria,label:string,type='text')=><label className="field">{label}<input type={type}
    min={type==='number'?1900:undefined} value={String(form[key])} onChange={e=>set(key,e.target.value)}/></label>;
  return <section className="paper-search-view">
    <div className="page-heading"><div><h1>搜论文</h1><p>输入题名、作者、关键词、DOI 或 arXiv 编号。</p></div></div>
    <div className="tabs"><button className={tab==='search'?'active':''} onClick={()=>setTab('search')}>主动检索</button>
      <button className={tab==='saved'?'active':''} onClick={()=>{setTab('saved');void refreshSaved().catch(e=>setError(problem(e)));}}>我的订阅</button>
      <button className={tab==='recent'?'active':''} onClick={()=>{setTab('recent');void perform({...initial,scope:'recent',sort:'newest'});}}>最近收录</button></div>
    {error&&<div className="alert" role="alert">{error}</div>}
    {tab==='search'&&<form className="search-form" onSubmit={e=>{e.preventDefault();void perform();}}>
      <div className="row search-query"><input value={form.query} onChange={e=>set('query',e.target.value)} aria-label="论文检索词" placeholder={'例如 "composed image retrieval"'} />
        <button className="primary" disabled={activity==='search'}><SearchIcon size={16}/>搜索</button>
        <button type="button" disabled={!!activity||!form.query.trim()||form.scope!=='online'} onClick={expand}><Sparkles size={14}/>AI 建议检索式</button></div>
      <div className="search-filters">
        <label className="field">范围<select aria-label="检索范围" value={form.scope} onChange={e=>setForm(old=>({...old,scope:e.target.value,field:'any',saved:false,downloaded:false,reading_status:''}))}><option value="online">在线来源</option><option value="local">个人库、正文和笔记</option></select></label>
        <label className="field">检索字段<select aria-label="检索字段" value={form.field} onChange={e=>set('field',e.target.value)}>
          <option value="any">{form.scope==='local'?'全部字段':'标题与摘要'}</option><option value="title">标题</option><option value="author">作者</option>
          {form.scope==='local'&&<><option value="body">正文</option><option value="notes">笔记</option></>}</select></label>
        {field('lower','起始年份','number')}{field('upper','结束年份','number')}{field('venue','会议或期刊')}
        <label className="field">排序<select value={form.sort} onChange={e=>set('sort',e.target.value)}>
          <option value="relevance">相关性</option><option value="newest">最新发表</option><option value="citations">被引次数</option></select></label>
      </div>
      <div className="row wrap">
        <label className="check"><input type="checkbox" checked={form.has_pdf} onChange={e=>set('has_pdf',e.target.checked)}/>有 PDF 链接</label>
        {form.scope==='local'&&<><label className="check"><input type="checkbox" checked={form.downloaded} onChange={e=>set('downloaded',e.target.checked)}/>本机已下载</label>
          <label className="check"><input type="checkbox" checked={form.saved} onChange={e=>set('saved',e.target.checked)}/>已收藏</label></>}
      </div>
      {form.scope==='online'&&<fieldset className="search-sources"><legend>论文来源</legend>{sources.map(([id,label])=><label key={id}>
        <input type="checkbox" checked={form.sources.includes(id)} onChange={e=>set('sources',e.target.checked?[...form.sources,id]:form.sources.filter(s=>s!==id))}/>{label}
      </label>)}</fieldset>}
      <details><summary><SlidersHorizontal size={14}/> 高级条件</summary><div className="search-filters">
        {field('must','必须包含')}{field('either','任一包含')}{field('exclude','排除词')}{field('author','作者')}{field('kind','文献类型')}
        <label className="field">发表状态<select value={form.publication_status} onChange={e=>set('publication_status',e.target.value)}>
          {['','预印本','已录用','状态未知'].map(v=><option key={v} value={v}>{v||'全部'}</option>)}</select></label>
        {form.scope==='local'&&<label className="field">阅读状态<select value={form.reading_status} onChange={e=>set('reading_status',e.target.value)}>
          {['','未读','正在读','稍后读','已读'].map(v=><option key={v} value={v}>{v||'全部'}</option>)}</select></label>}
      </div>{directionId&&<label className="check"><input type="checkbox" checked={!!form.direction_id} onChange={e=>set('direction_id',e.target.checked?directionId:'')}/>按当前研究画像辅助重排</label>}</details>
    </form>}
    {activity==='search'&&<div className="loading-line" role="status">正在检索所选来源…</div>}
    {tab!=='saved'&&result&&<>
      <div className="list-toolbar"><strong>命中 {result.total} 篇</strong>{tab==='search'&&<div className="row">
        <button disabled={!!activity} onClick={()=>save(false)}><Bookmark size={14}/>保存检索式</button>
        <button disabled={!!activity} className="primary" onClick={()=>save(true)}>订阅这个搜索</button></div>}</div>
      {result.sources.length>0&&<div className="tags">{result.sources.map(s=><span key={s.id}>{s.label} · {s.bad?'未完成':s.count+' 篇'}</span>)}</div>}
      {result.warnings.length>0&&<details className="search-notices"><summary>来源范围与提示</summary><ul>{result.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul></details>}
      {result.papers.map(renderPaper)}
      {!result.papers.length&&<div className="empty">{result.sources.length&&result.sources.every(s=>s.bad)?'所选来源暂时不可用。':'没有命中，试试减少筛选条件。'}</div>}
      {result.next!==null&&<button disabled={!!activity} onClick={next}>{activity==='next'?'正在加载…':'继续加载'}</button>}
    </>}
    {tab==='saved'&&<div className="saved-searches">{!saved.length&&<div className="empty">还没有保存检索式。</div>}
      {saved.map(s=><article className="settings-section" key={s.id}>
        <div className="row spread"><strong>{s.query.query || s.query.author || '本地查询'}</strong>
          <label className="check"><input type="checkbox" checked={s.enabled} onChange={async e=>{
            try {await api('/subscriptions/'+s.id,'PATCH',{enabled:e.target.checked});await refreshSaved();}
            catch(err){setError(problem(err));}
          }}/>每日订阅</label></div>
        <p className="muted">本次新增 {s.added.length} 篇 {s.updated?' · '+s.updated.slice(0,10):''}</p>
        {s.error&&<p className="muted">{s.error}</p>}
        <div className="row"><button onClick={()=>{setForm({...initial,...s.query});setTab('search');void perform(s.query);}}>重新运行</button>
          <button disabled={!s.added.length} onClick={async()=>{try{setSubscriptionPapers(await api<Paper[]>('/subscriptions/'+s.id+'/papers'));}catch(e){setError(problem(e));}}}>查看新增</button></div>
      </article>)}
      {subscriptionPapers?.map(renderPaper)}
    </div>}
  </section>;
}
