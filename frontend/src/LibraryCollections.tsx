import {useState} from 'react';
import {Folder, FolderPlus, WandSparkles} from 'lucide-react';
import {api, type Paper} from './api';

export type CollectionIndex={groups:{name:string;count:number}[];total:number;unfiled:number};
type Suggestion={id:string;title:string;name:string;reason:string};
type Props={index:CollectionIndex;filter:string;setFilter:(value:string)=>void;refresh:()=>Promise<void>;notify:(s:string)=>void};

export function LibraryCollections({index,filter,setFilter,refresh,notify}:Props){
  const [panel,setPanel]=useState('');
  const [name,setName]=useState('');
  const [old,setOld]=useState('');
  const [rows,setRows]=useState<Suggestion[]>([]);
  const [choices,setChoices]=useState<Record<string,string>>({});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function run(work:()=>Promise<void>){
    setError('');setBusy(true);
    try{await work();}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function manage(operation:string){
    await run(async()=>{
      await api('/library/collections','POST',{operation,name:operation==='create'?name:old,new_name:name});
      if(filter==='group:'+old && operation!=='create')setFilter(operation==='rename'?'group:'+name.trim():'');
      setOld('');setName('');await refresh();
    });
  }
  function chip(value:string,label:string,count:number){
    return <button key={value} aria-pressed={filter===value} onClick={()=>setFilter(value)}>{label}<small>{count}</small></button>;
  }
  return <section className="library-organizer" aria-label="论文分类">
    <div className="row spread wrap"><h3><Folder size={17}/>论文分类</h3><div className="row">
      <button disabled={busy} onClick={()=>{setError('');setPanel(panel==='manage'?'':'manage');}}><FolderPlus size={15}/>管理分类</button>
      <button disabled={busy} onClick={()=>run(async()=>{
        const suggestions=await api<Suggestion[]>('/library/collections/suggestions');
        setRows(suggestions);setChoices(Object.fromEntries(suggestions.map(s=>[s.id,s.name])));setPanel('auto');
      })}><WandSparkles size={15}/>自动整理</button></div></div>
    <div className="collection-chips">{chip('','全部论文',index.total)}{chip('unfiled','未分类',index.unfiled)}
      {index.groups.map(g=>chip('group:'+g.name,g.name,g.count))}</div>
    {error&&<p role="alert">{error}</p>}
    {panel==='manage'&&<form className="row wrap collection-editor" onSubmit={e=>{e.preventDefault();void manage(old?'rename':'create');}}>
      <select aria-label="要管理的分类" value={old} onChange={e=>{setOld(e.target.value);setName(e.target.value);}}>
        <option value="">新建分类</option>{index.groups.map(g=><option key={g.name}>{g.name}</option>)}</select>
      <input aria-label="分类名称" placeholder="分类名称" maxLength={80} value={name} onChange={e=>setName(e.target.value)}/>
      <button disabled={busy||!name.trim()}>{old?'保存名称':'创建分类'}</button>
      {old&&<button type="button" disabled={busy} onClick={()=>{if(window.confirm('移除分类「'+old+'」？其中的论文将保留在论文库。'))void manage('remove');}}>移除分类</button>}
    </form>}
    {panel==='auto'&&<div className="collection-review"><h4>未分类论文的整理建议</h4>
      {rows.length===0?<p>{index.unfiled?'暂无足够的主题信息，可手动分类。':'所有论文都已归类。'}</p>:
        <div className="filing-rows">{rows.map(s=><label key={s.id}><input type="checkbox" checked={!!choices[s.id]} onChange={e=>setChoices({...choices,[s.id]:e.target.checked?s.name:''})}/>
          <span>{s.title}<small>{s.reason}</small></span><b>{s.name}</b></label>)}</div>}
      <div className="row">{rows.length>0&&<button className="primary" disabled={busy||!Object.values(choices).some(Boolean)} onClick={()=>run(async()=>{
        const r=await api<{changed:number}>('/library/collections','POST',{operation:'apply',choices});await refresh();setPanel('');notify('已整理 '+r.changed+' 篇论文');
      })}>应用所选建议</button>}<button disabled={busy} onClick={()=>setPanel('')}>关闭</button></div>
    </div>}
  </section>;
}

export function PaperCollections({paper,index,assign,disabled}:{paper:Paper;index:CollectionIndex;assign:(name:string,included:boolean)=>void;disabled:boolean}){
  return <details className="paper-filing"><summary>整理分类{paper.collections?.length?' · '+paper.collections.join(' / '):''}</summary>
    {index.groups.length?<div className="collection-chips">{index.groups.map(g=><button key={g.name} disabled={disabled} aria-pressed={paper.collections?.includes(g.name)}
      onClick={()=>assign(g.name,!paper.collections?.includes(g.name))}>{g.name}</button>)}</div>:<small>在上方「管理分类」中新建分类，即可归入论文。</small>}
  </details>;
}
