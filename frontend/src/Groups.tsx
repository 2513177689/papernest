import PdfViewport,{type PdfView} from './PdfViewport';
import {useEffect,useRef,useState} from 'react';
import {api,safeUrl,type Paper,apiBase} from './api';

type Group={id:string;name:string};
type Anchor={page:number;quote:string;hash:string};
type Work={id:string;title:string;abstract:string;authors:string[];url:string;category:string;versions:Record<string,string>;latest:string};
type Post={id:number;body:string;author_id:string;author:string;created:string;work?:string;file?:string;filename?:string;parent?:number;anchor?:Anchor;pinned:boolean};
type Detail={name:string;owner:boolean;owner_id:string;invite:string;members:Group[];works:Work[];posts:Post[]};
export function SharePaper({paper,anchor,initialBody='',close}:{paper:Paper;anchor?:Anchor;initialBody?:string;close:()=>void}){
  const [groups,setGroups]=useState<Group[]>([]);
  const [group,setGroup]=useState('');
  const [pdf,setPdf]=useState(!!anchor);
  const [body,setBody]=useState(initialBody);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  useEffect(()=>{api<Group[]>('/groups').then(rows=>{setGroups(rows);setGroup(rows[0]?.id||'');}).catch(e=>setError(e.message));},[]);
  return <div className="reader-overlay"><form className="share-sheet" role="dialog" aria-label="分享到科研小组" onSubmit={async e=>{
    e.preventDefault();setBusy(true);try{await api('/groups/'+group+'/share','POST',{paper_id:paper.id,include_pdf:pdf,body,anchor});close();}
    catch(err){setError((err as Error).message);}finally{setBusy(false);}
  }}><h2>{anchor?'讨论选中段落':'分享到科研小组'}</h2><strong>{paper.title}</strong>
    {anchor&&<blockquote>第 {anchor.page} 页 · {anchor.quote}</blockquote>}
    <label>科研小组<select required value={group} onChange={e=>setGroup(e.target.value)}>{!groups.length&&<option value="">请先创建或加入小组</option>}{groups.map(g=><option value={g.id} key={g.id}>{g.name}</option>)}</select></label>
    <label>讨论内容<textarea value={body} maxLength={12000} onChange={e=>setBody(e.target.value)} placeholder="分享阅读理由或提出问题"/></label>
    {paper.pdf_file&&<label className="check"><input type="checkbox" checked={pdf} disabled={!!anchor} onChange={e=>setPdf(e.target.checked)}/>向组员共享此版本 PDF</label>}
    {error&&<p role="alert">{error}</p>}<div className="row"><button className="primary" disabled={!group||busy}>发布到小组</button><button type="button" onClick={close}>取消</button></div>
  </form></div>;
}

export default function Groups({uid,open,target}:{target?:{group:string};uid:string;open:(id:string,anchor?:Anchor)=>void}){
  const [groups,setGroups]=useState<Group[]>([]);
  const [gid,setGid]=useState(target?.group||'');
  const [info,setInfo]=useState<Detail>();
  const [tab,setTab]=useState('讨论');
  const [thread,setThread]=useState('');
  const [parent,setParent]=useState<Post>();
  const [draft,setDraft]=useState('');
  const [preview,setPreview]=useState<{w:Work;anchor?:Anchor}>();
  const pdfView=useRef<PdfView>(null);
  const [create,setCreate]=useState('');
  const [invite,setInvite]=useState(new URLSearchParams(location.search).get('invite')||'');
  const [search,setSearch]=useState('');
  const [category,setCategory]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [connected,setConnected]=useState(false);
  const [online,setOnline]=useState(0);
  const feed=useRef<HTMLDivElement>(null);
  const follow=useRef(true);
  const revision=useRef(0);
  const active=useRef('');active.current=gid;
  const file=useRef<HTMLInputElement>(null);
  async function list(){const rows=await api<Group[]>('/groups');setGroups(rows);return rows;}
  async function refresh(id:string){const seq=++revision.current;const result=await api<Detail>('/groups/'+id);if(active.current===id && seq===revision.current)setInfo(result);}
  useEffect(()=>{void list().then(rows=>setGid(current=>current||rows[0]?.id||'')).catch(e=>setError(e.message));},[]);
  useEffect(()=>{
    setInfo(undefined);setPreview(undefined);setParent(undefined);setThread('');setDraft('');setSearch('');setCategory('');setTab('讨论');
    setConnected(false);setOnline(0);follow.current=true;
    if(!gid)return;
    let live=true;
    const source=new EventSource(apiBase()+'/groups/'+gid+'/events');
    async function sync(){
      try{await refresh(gid);}catch(e){if(live){setInfo(undefined);setError((e as Error).message);void list();}}
    }
    source.onmessage=e=>{
      if(!live)return;
      setConnected(true);setOnline(JSON.parse(e.data).online);void sync();
    };
    source.onerror=()=>{if(live){setConnected(false);void sync();}};
    source.addEventListener('revoked',()=>{source.close();setInfo(undefined);setConnected(false);void list().then(rows=>setGid(rows[0]?.id||''));});
    void sync();
    return ()=>{live=false;source.close();};
  },[gid]);
  useEffect(()=>{
    if(!target)return;
    setGid(target.group);setTab('讨论');setThread('');setPreview(undefined);setParent(undefined);
    follow.current=true;
    requestAnimationFrame(()=>{if(feed.current)feed.current.scrollTop=feed.current.scrollHeight;});
  },[target]);
  async function run(fn:()=>Promise<void>){setBusy(true);setError('');setNotice('');try{await fn();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  const path='/groups/'+gid;
  async function mutate(route:string,body:unknown={}){await api(path+route,'POST',body);await refresh(gid);}
  async function selectGroup(route:string,body:unknown){
    const g=await api<Group>(route,'POST',body);await list();setGid(g.id);setCreate('');setInvite('');
    if(location.search)history.replaceState(null,'',location.pathname);
  }
  function discussion(wid:string){setThread(wid);setTab('讨论');setParent(undefined);}
  async function saveWork(w:Work,anchor?:Anchor,read=false){
    const result=await api(path+'/works/'+w.id+'/save','POST',{version:anchor?.hash});
    if(read)open(result.id,anchor);else setNotice('已保存到我的论文库');
  }
  useEffect(()=>{follow.current=true;const el=feed.current;if(el)el.scrollTop=el.scrollHeight;},[tab,thread,gid]);
  useEffect(()=>{const el=feed.current;if(el&&follow.current)el.scrollTop=el.scrollHeight;},[info?.posts.length]);
  const work=info?.works.find(w=>w.id===thread);
  const posts=(info?.posts||[]).filter(p=>!thread||p.work===thread);
  return <section className="team-space"><h1>科研小组</h1>
    <div className="team-setup"><form onSubmit={e=>{e.preventDefault();void run(()=>selectGroup('/groups',{name:create}));}}>
      <input aria-label="新小组名称" placeholder="小组名称" required maxLength={80} value={create} onChange={e=>setCreate(e.target.value)}/><button disabled={busy}>创建小组</button></form>
    <form onSubmit={e=>{e.preventDefault();void run(async()=>{let code=invite.trim();if(code.includes('?'))code=new URL(code).searchParams.get('invite')||'';await selectGroup('/groups/join',{invite:code});});}}>
      <input aria-label="邀请链接或邀请码" placeholder="邀请链接或邀请码" required value={invite} onChange={e=>setInvite(e.target.value)}/><button disabled={busy}>加入小组</button></form></div>
    {error&&<p className="alert" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {groups.length>0&&<label className="field">当前小组<select value={gid} onChange={e=>setGid(e.target.value)}>{groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></label>}
    {info&&<><div className="tabs">{['讨论','小组论文库','文件','成员'].map(t=><button key={t} className={tab===t?'active':''} onClick={()=>setTab(t)}>{t}</button>)}</div>
    {tab==='讨论'&&<section className="chat-window"><header className="chat-heading"><div><h3>{work?.title||info.name}</h3><small>{connected?online+' 人在线':'连接中…'}</small></div>{work&&<button onClick={()=>discussion('')}>查看全部讨论</button>}</header>
      <div className="team-feed" role="log" aria-label="群聊记录" ref={feed} onScroll={e=>{const el=e.currentTarget;follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<75;}}>{!posts.length&&<p>还没有讨论，可以发消息或从个人论文库分享论文。</p>}{posts.map(p=>{
        const w=info.works.find(item=>item.id===p.work);
        return <article id={'post-'+p.id} key={p.id} className={'chat-message'+(p.author_id===uid?' outgoing':'')}><span className="chat-avatar" aria-hidden="true">{Array.from(p.author)[0]}</span><div className="chat-copy"><small>{p.author} · {new Date(p.created).toLocaleString()}{p.pinned?' · 已置顶':''}</small><div className="chat-bubble">
          {p.parent&&<blockquote>回复 {info.posts.find(item=>item.id===p.parent)?.body.slice(0,140)||'小组消息'}</blockquote>}
          {w&&<button className="text-button" onClick={()=>discussion(w.id)}>{w.title}</button>}
          {w&&p.anchor&&<button className="team-quote" onClick={()=>setPreview({w,anchor:p.anchor})}>第 {p.anchor.page} 页 ↗　{p.anchor.quote}</button>}
          {p.body&&<p>{p.body}</p>}{p.file&&<a href={pathForFile(gid,p.file)}>{p.filename} ↓</a>}
          </div><div className="row chat-actions"><button className="text-button" onClick={()=>setParent(p)}>回复</button>{info.owner&&<button disabled={busy} className="text-button" onClick={()=>run(()=>mutate('/pin/'+p.id))}>{p.pinned?'取消置顶':'置顶'}</button>}</div>
        </div></article>;})}</div>
      <form className="team-compose" onSubmit={e=>{e.preventDefault();if(busy||!draft.trim())return;follow.current=true;void run(async()=>{await mutate('/messages',{body:draft,work:parent?.work||thread,parent:parent?.id});setDraft('');setParent(undefined);});}}>
        {parent&&<button type="button" onClick={()=>setParent(undefined)}>回复 {parent.author} · 取消</button>}
        <textarea aria-label="小组消息" value={draft} maxLength={12000} onChange={e=>setDraft(e.target.value)} placeholder="输入消息，Enter 发送，Shift + Enter 换行" onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/>
        <div className="row spread"><button type="button" disabled={busy} onClick={()=>file.current?.click()}>上传文件</button><button className="primary" disabled={busy||!draft.trim()}>发送消息</button></div></form></section>}
    {tab==='小组论文库'&&<><input aria-label="搜索小组论文" placeholder="搜索标题、分类或分享人" value={search} onChange={e=>setSearch(e.target.value)}/>
      {info.works.filter(w=>[w.title,w.category,...info.posts.filter(p=>p.work===w.id).map(p=>p.author)].join(' ').toLowerCase().includes(search.toLowerCase())).map(w=><article className="team-paper" key={w.id}>
        <small>{w.category||'未分类'} · {info.posts.filter(p=>p.work===w.id).length} 条讨论</small><h3>{w.title}</h3><p>{w.authors?.join(' · ')}</p>
        <div className="row wrap"><button onClick={()=>discussion(w.id)}>查看讨论</button><button disabled={busy} onClick={()=>run(()=>saveWork(w))}>收藏到我的论文库</button>
        {w.latest&&<button onClick={()=>setPreview({w})}>阅读共享 PDF</button>}{w.latest&&<button disabled={busy} onClick={()=>run(()=>saveWork(w,undefined,true))}>保存并阅读 PDF</button>}{w.url&&<a href={safeUrl(w.url)} target="_blank" rel="noreferrer">论文来源 ↗</a>}
        <button onClick={()=>setCategory(w.id)}>修改分类</button></div>
        {category===w.id&&<form onSubmit={e=>{e.preventDefault();const name=new FormData(e.currentTarget).get('name');void run(async()=>{await mutate('/works/'+w.id+'/category',{name});setCategory('');});}}>
          <input name="name" aria-label="小组分类" defaultValue={w.category} maxLength={80}/><button disabled={busy}>保存分类</button></form>}
      </article>)}{!info.works.length&&<p>从个人论文卡片点击「分享到小组」，即可加入这里。</p>}</>}
    {tab==='文件'&&info.posts.filter(p=>p.file).map(p=><article key={p.id} className="team-paper"><a href={pathForFile(gid,p.file!)}>{p.filename} ↓</a> · {p.author}
      <button className="text-button" onClick={()=>{discussion('');requestAnimationFrame(()=>document.getElementById('post-'+p.id)?.scrollIntoView({block:'center'}));}}>回到消息</button></article>)}
    {(tab==='文件'||tab==='讨论')&&<><input hidden ref={file} type="file" onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void run(async()=>{const data=new FormData();data.append('file',f);await mutate('/files',data);setNotice('文件已发布到小组讨论');});}}/>{tab==='文件'&&<button disabled={busy} onClick={()=>file.current?.click()}>上传小组文件</button>}</>}
    {tab==='成员'&&<>{info.owner&&<div className="team-paper"><label>邀请链接<input readOnly value={location.origin+location.pathname+'?invite='+info.invite} onFocus={e=>e.target.select()}/></label>
      <button disabled={busy} onClick={()=>run(()=>mutate('/membership',{action:'rotate'}))}>更换邀请链接</button></div>}
      {info.members.map(m=><div key={m.id} className="row spread team-paper"><b>{m.name} · {m.id===info.owner_id?'组长':'成员'}</b>
        {m.id!==info.owner_id&&(info.owner||m.id===uid)&&<button disabled={busy} onClick={()=>run(async()=>{
          if(!confirm(m.id===uid?'退出这个科研小组？':'将该成员移出小组？'))return;
          await api(path+'/membership','POST',{action:'remove',id:m.id});
          if(m.id===uid){const rows=await list();setGid(rows[0]?.id||'');}else await refresh(gid);
        })}>{m.id===uid?'退出小组':'移出小组'}</button>}</div>)}</>}
    </>}
    {info&&preview&&<div className="reader-overlay"><section className="team-reader" role="dialog" aria-label="小组共享 PDF">
      <div className="row spread"><strong>{preview.w.title}</strong><button onClick={()=>setPreview(undefined)}>关闭阅读</button></div>
      {preview.anchor&&<small>第 {preview.anchor.page} 页 · {preview.anchor.quote.slice(0,180)}</small>}
      <PdfViewport ref={pdfView} file={pathForFile(gid,preview.w.versions[preview.anchor?.hash||preview.w.latest])} initial={{page:preview.anchor?.page||1,offset:0}}
        zoom={1} notes={[]} activeNote="" onCount={()=>{if(preview.anchor)pdfView.current?.jumpText(preview.anchor.page,preview.anchor.quote);}}
        onOutline={()=>{}} onPosition={()=>{}} onSelection={()=>{}} onPickNotes={()=>{}} onScroll={()=>{}}/>
    </section></div>}
  </section>;
}
function pathForFile(group:string,file:string){return apiBase()+'/groups/'+group+'/files/'+file;}
