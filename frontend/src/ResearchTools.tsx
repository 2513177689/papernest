import {useEffect, useRef, useState} from 'react';
import {GitBranch, Network, Plus, RefreshCw, X} from 'lucide-react';
import {api, safeUrl} from './api';
import type {Paper} from './api';

type Node = {id:string; title:string; authors:string[]; abstract:string; published:string; url:string; local_id?:string; saved?:boolean};
type Edge = {from:string; to:string; kind:'references'|'cited_by'|'related'};
type Graph = {center:string; nodes:Node[]; edges:Edge[]; totals:Record<Edge['kind'],number>; fetched:string; stale?:boolean};
const labels = {references:'本文引用',cited_by:'引用本文',related:'主题相近'};
const message = (e: unknown) => e instanceof Error ? e.message : '操作失败。';

export function RelatedPapers({paper, close}: {paper:Paper; close:()=>void}) {
  const [graph, setGraph] = useState<Graph>();
  const [matches, setMatches] = useState<Node[]>();
  const [selected, setSelected] = useState('');
  const [similar, setSimilar] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [target, setTarget] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const queryID = useRef(0);

  async function load(id = '', refresh = false) {
    const request = ++queryID.current;
    setBusy(true);
    setError('');
    try {
      const result = await api<Graph | {candidates:Node[]}>('/papers/' + paper.id + '/relations?' +
        new URLSearchParams({target:id, refresh:String(refresh)}));
      if (request !== queryID.current) return;
      if ('candidates' in result) {setMatches(result.candidates); setGraph(undefined);} else {
        setGraph(result);
        setMatches(undefined);
        setSelected(result.center);
        setTarget(id);
      }
    } catch (e) {if (request === queryID.current) setError(message(e));}
    finally {if (request === queryID.current) setBusy(false);}
  }
  useEffect(() => {void load(); return () => {queryID.current++;};}, [paper.id]);
  useEffect(() => {
    const onKey=(event:KeyboardEvent)=>{if(event.key==='Escape')close();};
    document.addEventListener('keydown',onKey);
    return()=>document.removeEventListener('keydown',onKey);
  },[close]);

  const edges = graph?.edges.filter(e => similar || e.kind !== 'related') ?? [];
  const node = graph?.nodes.find(n => n.id === selected);
  const placements = new Map<string,{x:number;y:number;kind:string}>();
  if (graph) {
    placements.set(graph.center,{x:380,y:260,kind:'center'});
    const neighbors = graph.nodes.filter(n=>n.id!==graph.center && edges.some(e=>e.from===n.id||e.to===n.id));
    neighbors.forEach((n,i)=>{
      const angle=i*2.39996323-.8;
      const radius=Math.sqrt((i+.9)/neighbors.length);
      const kind=edges.find(e=>e.from===n.id||e.to===n.id)!.kind;
      placements.set(n.id,{x:380+Math.cos(angle)*(65+270*radius),y:260+Math.sin(angle)*(40+178*radius),kind});
    });
  }
  function center() {
    setZoom(1);
    scroll.current?.scrollTo({top:0,left:0});
  }
  return <div className="reader-overlay"><section className="research-dialog" role="dialog" aria-modal="true" aria-label="文献关联图谱">
    <header className="research-heading"><div><h2><Network size={22}/> 文献关联图谱</h2><p>{paper.title}</p></div><button className="icon-button" aria-label="关闭文献图谱" onClick={close}><X size={20}/></button></header>
    <div className="row research-controls">
      <label className="check"><input type="checkbox" checked={similar} onChange={e => {setSimilar(e.target.checked);if(graph)setSelected(graph.center);}}/>主题相近</label>
      <label>缩放 <input type="range" aria-label="图谱缩放" min=".6" max="1.4" step=".1" value={zoom} onChange={e => setZoom(Number(e.target.value))}/></label>
      <button onClick={center}>居中</button><button disabled={busy} onClick={() => load('', true)}><RefreshCw size={14}/>刷新来源</button>
      {target && <button disabled={busy} onClick={() => load()}>回到本文</button>}
      {graph && <small>{graph.stale ? '离线缓存 · ' : ''}更新于 {new Date(graph.fetched).toLocaleString()}</small>}
    </div>
    {busy && <p className="caption" role="status">正在查找出版记录…</p>}{error && <div className="alert" role="alert">{error}</div>}
    {matches && <div className="graph-details"><strong>{matches.length ? '请选择对应的 OpenAlex 记录' : 'OpenAlex 暂无可确认的记录'}</strong>
      {matches.map(n => <button key={n.id} disabled={busy} onClick={() => load(n.id)}>{n.title} · {n.published.slice(0,4)} · {n.authors[0]}</button>)}</div>}
    {graph && <div className="relation-layout">
      <div className="graph-scroll" ref={scroll} tabIndex={0} aria-label="图谱画布">
        <svg className="network-atlas" viewBox="0 0 760 520" style={{width:100*zoom+'%',height:100*zoom+'%'}} aria-label="论文关系网络">
          <g className="atlas-grid" aria-hidden="true">{[1,.72,.36].map(r=><ellipse key={r} cx="380" cy="260" rx={330*r} ry="214"/>)}
            {[-100,0,100].map(y=><ellipse key={y} cx="380" cy={260+y} rx={y?285:330} ry={y?34:48}/>)}</g>
          {edges.map(e=>{
            const a=placements.get(e.from),b=placements.get(e.to);
            if(!a||!b)return null;
            const focused=selected===graph.center || selected===e.from || selected===e.to;
            return <path key={e.kind+e.from+e.to} data-kind={e.kind} opacity={focused ? .78 : .12} className="atlas-link"
              d={`M ${a.x} ${a.y} Q ${(a.x+b.x)/2-(b.y-a.y)*.13} ${(a.y+b.y)/2+(b.x-a.x)*.13} ${b.x} ${b.y}`}/>;
          })}
          {graph.nodes.map(n=>{
            const at=placements.get(n.id);if(!at)return null;
            const root=n.id===graph.center;
            return <g key={n.id} className="atlas-dot" data-kind={at.kind} transform={`translate(${at.x} ${at.y})`} role="button" tabIndex={0} aria-label={n.title}
              onClick={()=>setSelected(n.id)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();setSelected(n.id);}}}>
              <title>{n.title}</title><circle r={root?20:14} fill="transparent"/>
              {n.id===selected && <circle className="atlas-halo" r={root?18:12}/>}
              <circle className="atlas-core" r={root?9:5.5}/>
            </g>;
          })}
        </svg>
      </div>
      <div className="graph-details">
        <p className="graph-legend">{(Object.keys(labels) as Edge['kind'][]).map(key => <span key={key} className={key}>{labels[key]} {edges.filter(e=>e.kind===key).length}/{graph.totals[key]}</span>)}</p>
        {node && <><h3>{node.title}</h3><p className="muted">{node.authors.slice(0,6).join('、')}</p>
          <p>{edges.filter(e => e.from === node.id || e.to === node.id).map(e => labels[e.kind]).filter((v,i,a)=>a.indexOf(v)===i).join(' / ')}</p>
          <p>{node.abstract || '暂无摘要。'}</p>
          <div className="row">
            {node.url && <a className="button" href={safeUrl(node.url)} target="_blank" rel="noreferrer">原始来源 ↗</a>}
            {node.id!==graph.center && <button disabled={busy} onClick={() => load(node.id)}>展开邻域</button>}
            {node.local_id && <button disabled={node.saved} onClick={async () => {
              try {await api('/papers/' + node.local_id, 'PATCH', {saved:true});setGraph(old => old && {...old,nodes:old.nodes.map(n=>n.id===node.id?{...n,saved:true}:n)});}
              catch(e){setError(message(e));}
            }}>{node.saved?'已收藏':'收藏'}</button>}
          </div></>}
        <small>关系来源为 OpenAlex。选择圆点查看论文，展开邻域可继续探索。</small>
      </div>
    </div>}
  </section></div>;
}

type MapNode = {id:string;parent:string|null;title:string;detail:string;kind:'paper'|'personal'|'edited';evidence?:{page:number;quote:string};original?:{title:string;detail:string}};
type MapVersion = {id:string;revision:number;basis:string;file_hash:string;model:string;provider:string;pages:number[];created:string;nodes:MapNode[]};


export function MindMaps({paper, onPage}: {paper:Paper; onPage:(page:number,quote:string)=>void}) {
  const prefix = '/papers/' + paper.id + '/mindmaps';
  const [versions, setVersions] = useState<MapVersion[]>([]);
  const [version, setVersion] = useState('');
  const [selected, setSelected] = useState('');
  const [abstract, setAbstract] = useState(!paper.pdf_file || Boolean(paper.scanned));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [draft, setDraft] = useState<{operation:'edit'|'add';title:string;detail:string}>();
  const active = versions.find(v => v.id === version);
  const node = active?.nodes.find(n => n.id === selected) ?? active?.nodes[0];

  useEffect(() => {
    let current = true;
    api<MapVersion[]>(prefix).then(rows => {if (current) {setVersions(rows);setVersion(rows[0]?.id ?? '');}})
      .catch(e => {if (current) setError(message(e));});
    return () => {current = false;};
  }, [prefix]);
  async function generate() {
    setBusy(true);setError('');setSaved('');
    try {
      const generated = await api<MapVersion>(prefix,'POST',{abstract_only:abstract});
      setVersions(old=>[generated, ...old.filter(m => m.id!==generated.id)]);
      setVersion(generated.id);setSelected('');setDraft(undefined);setSaved('已保存为新版本');
    } catch(e) {setError(message(e));} finally {setBusy(false);}
  }
  async function save(close = true) {
    if (!active || !node || !draft || busy) return false;
    setBusy(true);setError('');setSaved('');
    try {
      const updated = await api<MapVersion>(prefix+'/'+active.id,'PATCH',{...draft,node_id:node.id,revision:active.revision});
      setVersions(old=>old.map(m=>m.id===updated.id?updated:m));
      if (draft.operation === 'add') setSelected(updated.nodes[updated.nodes.length-1].id);
      if (close) setDraft(undefined);
      setSaved('已保存');
      return true;
    } catch(e) {setError(message(e));return false;} finally {setBusy(false);}
  }
  useEffect(() => {
    if (draft?.operation!=='edit' || !node || !draft.title.trim() || busy || error
      || (draft.title===node.title && draft.detail===node.detail)) return;
    const timer=window.setTimeout(()=>void save(false),700);
    return ()=>clearTimeout(timer);
  }, [draft, node, active?.revision, busy, error]);
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{
    if(!expanded)return;
    const close=(e:KeyboardEvent)=>{if(e.key==='Escape')setExpanded(false);};
    window.addEventListener('keydown',close);return ()=>window.removeEventListener('keydown',close);
  },[expanded]);
  async function pick(n:MapNode) {
    if(draft?.operation==='edit'&&node&&(draft.title!==node.title||draft.detail!==node.detail)&&!await save())return;
    setSelected(n.id);setDraft(undefined);setSaved('');
  }
  const root=active?.nodes.find(n=>!n.parent);
  function mapDiagram() {
    if(!root||!active)return null;
    const children=(id:string)=>active.nodes.filter(n=>n.parent===id);
    const branches=children(root.id);
    const points:{n:MapNode;x:number;y:number;tone:number}[]=[];
    const links:{from:number;to:number}[]=[];
    const cursors=[0,0];
    function place(n:MapNode, depth:number, side:number, tone:number):number {
      const index=points.length;
      const point={n,x:(side?1:-1)*depth*195,y:0,tone};
      points.push(point);
      const subs=children(n.id);
      if(subs.length){
        const ys=subs.map(child=>{const i=place(child,depth+1,side,tone);links.push({from:index,to:i});return points[i].y;});
        point.y=(ys[0]+ys[ys.length-1])/2;
      }else{point.y=cursors[side];cursors[side]+=86;}
      return index;
    }
    branches.forEach((n,i)=>{links.push({from:-1,to:place(n,1,i%2,i%5)});});
    points.forEach(p=>{p.y-=Math.max(0,cursors[p.x>0?1:0]-86)/2;});
    const origin={n:root,x:0,y:0,tone:5};
    const all=[origin,...points];
    const left=Math.min(...all.map(p=>p.x))-96, top=Math.min(...all.map(p=>p.y))-47;
    const width=Math.max(...all.map(p=>p.x))-left+96,height=Math.max(...all.map(p=>p.y))-top+47;
    return <div className="map-sheet"><svg viewBox={`${left} ${top} ${width} ${height}`} style={{minWidth:width,minHeight:height}} aria-label="论文思维导图">
      {links.map(({from,to})=>{const a=from<0?origin:points[from],b=points[to],mid=(a.x+b.x)/2;
        return <path key={b.n.id} className={'branch-line tone-'+b.tone} d={`M ${a.x} ${a.y} C ${mid} ${a.y} ${mid} ${b.y} ${b.x} ${b.y}`}/>;})}
      {all.map(p=><foreignObject key={p.n.id} x={p.x-82} y={p.y-33} width="164" height="66"><button className={'canvas-topic tone-'+p.tone} aria-pressed={p.n.id===node?.id} title={p.n.title} onClick={()=>pick(p.n)}>{p.n.title}</button></foreignObject>)}
    </svg></div>;
  }
  return <div className={'mindmap-view'+(expanded?' expanded-map':'')} role={expanded?'dialog':undefined} aria-label={expanded?'完整思维导图':undefined}>
    <div className="row wrap"><button className="primary" disabled={busy} onClick={generate}><GitBranch size={15}/>{busy?'处理中…':active?'生成新版本':'生成思维导图'}</button>
      <label className="check"><input type="checkbox" checked={abstract} disabled={!paper.pdf_file || paper.scanned} onChange={e=>setAbstract(e.target.checked)}/>仅用摘要</label></div>
    {error && <div className="alert" role="alert">{error}</div>}{saved && <p role="status">{saved}</p>}
    {active && <><label className="field">导图版本<select value={version} onChange={e=>{setVersion(e.target.value);setSelected('');setDraft(undefined);}}>
      {versions.map(v=><option key={v.id} value={v.id}>{v.basis} · {new Date(v.created).toLocaleString()}</option>)}</select></label>
      <small>{active.basis} · {active.model} {active.pages.length>0?' · '+active.pages.length+' 页':''}</small>
      <div className="map-preview"><strong>{root?.title}</strong>
        {!expanded && <div>{active.nodes.filter(n=>n.parent===root?.id || n.id===selected && n.id!==root?.id).map((n,i)=>
          <button key={n.id} className={'branch-preview tone-'+i%5} onClick={()=>pick(n)}>{n.title}</button>)}</div>}
        <button onClick={()=>setExpanded(!expanded)}>{expanded?'收起大图':'展开完整导图'}</button></div>
      {expanded && mapDiagram()}
      {node && <div className="map-detail"><h3>{node.title}</h3><p>{node.detail}</p>
        {node.evidence && <><blockquote>{node.evidence.quote}</blockquote>
          {active.file_hash === paper.pdf_hash
            ? <button onClick={()=>{setExpanded(false);onPage(node.evidence!.page,node.evidence!.quote);}}>第 {node.evidence.page} 页 ↗</button>
            : <p className="muted">依据来自此前的 PDF 版本。</p>}</>}
        {node.original && <details><summary>查看原始节点</summary><p>{node.original.title} · {node.original.detail}</p></details>}
        <div className="row wrap">
          <button onClick={()=>setDraft({operation:'edit',title:node.title,detail:node.detail})}>编辑节点</button>
          <button onClick={()=>setDraft({operation:'add',title:'',detail:''})}><Plus size={14}/>新增个人分支</button>
        </div>
        {draft && <form onSubmit={e=>{e.preventDefault();void save();}}>
          <label className="field">标题<input disabled={busy} value={draft.title} maxLength={160} onChange={e=>{setError('');setDraft({...draft,title:e.target.value});}}/></label>
          <label className="field">说明<textarea disabled={busy} value={draft.detail} maxLength={800} onChange={e=>{setError('');setDraft({...draft,detail:e.target.value});}}/></label>
          <button className="primary" disabled={!draft.title.trim()||busy}>保存节点</button>
        </form>}
      </div>}
    </>}
  </div>;
}
