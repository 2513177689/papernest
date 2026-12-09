import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {ChartScatter, GitBranch, List, Network, Plus, RefreshCw, Workflow, X} from 'lucide-react';
import {api, safeUrl} from './api';
import type {Paper} from './api';

type Node = {id:string; title:string; authors:string[]; abstract:string; published:string; url:string; doi?:string; venue?:string;
  citations?:number; year?:number; local_id?:string; saved?:boolean};
type Kind = 'references'|'cited_by'|'related';
type Edge = {from:string; to:string; kind:Kind|'links'};
type Graph = {center:string; nodes:Node[]; edges:Edge[]; totals:Record<Kind,number>; fetched:string; stale?:boolean};
const labels: Record<Kind,string> = {references:'本文引用', cited_by:'引用本文', related:'主题相近'};
const hints: Record<Kind,string> = {references:'这篇论文的参考文献：理解它的来路', cited_by:'后来引用它的工作：看它被怎样发展', related:'OpenAlex 判断主题相近的论文'};
const message = (e: unknown) => e instanceof Error ? e.message : '操作失败。';
const W = 920, H = 540, PAD = {left:58, right:26, top:26, bottom:42};
const surname = (n: Node) => (n.authors[0] || '佚名').split(/\s+/).pop() + (n.authors.length > 1 ? ' 等' : '');
const yearOf = (n: Node) => n.year || Number((n.published || '').slice(0, 4)) || 0;
const fraction = (n: Node) => yearOf(n) + (Number((n.published || '').slice(5, 7)) || 6) / 12 - 1 / 24;

/** 每个节点只归一类（与本文的关系），参考文献优先于引用和主题相近 */
function kinds(graph: Graph) {
  const kind = new Map<string, Kind>();
  for (const k of ['references', 'cited_by', 'related'] as Kind[]) {
    for (const e of graph.edges) {
      if (e.kind !== k) continue;
      const other = e.from === graph.center ? e.to : e.from;
      if (!kind.has(other)) kind.set(other, k);
    }
  }
  return kind;
}

/** 横轴按年份分栏：本文那一年为界，左半边是更早的年份（多是参考文献），右半边是之后的年份（多是引用本文的工作），
    两边各自等宽排开，近几年不会挤成一团；纵轴是被引次数（对数）；重叠的圆点轻轻推开 */
function layout(nodes: Node[], center: string) {
  const years = [...new Set(nodes.map(yearOf).filter(Boolean))].sort((a, b) => a - b);
  const pivot = yearOf(nodes.find(n => n.id === center) ?? nodes[0]) || years[Math.floor(years.length / 2)] || 0;
  const early = years.filter(t => t <= pivot), late = years.filter(t => t > pivot);
  const width = W - PAD.left - PAD.right;
  const leftWidth = !late.length ? width : !early.length ? 0 : width * .5;
  const slotOf = (t: number) => t <= pivot ? leftWidth / Math.max(1, early.length) : (width - leftWidth) / Math.max(1, late.length);
  const start = (t: number) => t <= pivot ? PAD.left + Math.max(0, early.indexOf(t)) * slotOf(t) : PAD.left + leftWidth + Math.max(0, late.indexOf(t)) * slotOf(t);
  const slot = Math.min(...years.map(slotOf), width);
  const top = Math.max(1, ...nodes.map(n => n.citations || 0));
  const month = (n: Node) => fraction(n) - yearOf(n);
  const x = (n: Node) => start(yearOf(n)) + (.2 + .6 * month(n)) * slotOf(yearOf(n));
  const y = (n: Node) => PAD.top + (1 - Math.log10((n.citations || 0) + 1) / Math.log10(top + 1)) * (H - PAD.top - PAD.bottom);
  const radius = (n: Node) => n.id === center ? 10 : 3.5 + 1.8 * Math.log10((n.citations || 0) + 1);
  const at = nodes.map(n => ({id:n.id, x:yearOf(n) ? x(n) : PAD.left + 6, y:y(n), r:radius(n), home:yearOf(n) ? x(n) : PAD.left + 6}));
  for (let round = 0; round < 80; round++) {
    let moved = false;
    for (let i = 0; i < at.length; i++) for (let j = i + 1; j < at.length; j++) {
      const a = at[i], b = at[j], dx = b.x - a.x, dy = b.y - a.y, gap = a.r + b.r + 2, d = Math.hypot(dx, dy) || .01;
      if (d < gap) {
        const push = (gap - d) / 2, ux = dx / d, uy = dy / d;
        a.x -= ux * push * .6; a.y -= uy * push; b.x += ux * push * .6; b.y += uy * push; moved = true;
      }
    }
    for (const p of at) {  // 不离开自己那一年的栏太远
      const room = Math.max(slot, 14) * .45;
      p.x = Math.min(p.home + room, Math.max(p.home - room, p.x));
      p.x = Math.min(W - PAD.right, Math.max(PAD.left, p.x)); p.y = Math.min(H - PAD.bottom, Math.max(PAD.top, p.y));
    }
    if (!moved) break;
  }
  const thin = (list: number[], most: number) => {const every = Math.max(1, Math.ceil(list.length / most)); return list.filter((_, i) => i % every === 0 || i === list.length - 1);};
  const ticks = [...thin(early, late.length ? 6 : 12), ...thin(late, early.length ? 6 : 12)];
  const cites = [0, 10, 100, 1000, 10000, 100000].filter(c => c <= top * 1.2);
  return {points:new Map(at.map(p => [p.id, p])), slot, pivotX:late.length && early.length ? PAD.left + leftWidth : 0, xYear:(t: number) => start(t) + .5 * slotOf(t),
    yCite:(c: number) => PAD.top + (1 - Math.log10(c + 1) / Math.log10(top + 1)) * (H - PAD.top - PAD.bottom), ticks, cites};
}

/** 标签按优先级放，和已放的标签重叠就不放（悬停或点选时总会显示） */
function placeLabels(order: string[], points: Map<string, {x:number; y:number; r:number}>, text: (id: string) => string) {
  const boxes: {x:number; y:number; w:number; h:number}[] = [];
  const shown = new Set<string>();
  for (const id of order) {
    const p = points.get(id);
    if (!p || shown.has(id)) continue;
    const box = {x:p.x + p.r + 3, y:p.y - 8, w:text(id).length * 6.6 + 6, h:15};
    if (box.x + box.w > W) box.x = p.x - p.r - 3 - box.w;
    const clash = boxes.some(b => b.x < box.x + box.w && box.x < b.x + b.w && b.y < box.y + box.h && box.y < b.y + b.h);
    if (clash && shown.size > 0 && order.indexOf(id) > 2) continue;
    boxes.push(box); shown.add(id);
  }
  return shown;
}

const short = (n?: number) => !n ? '0' : n >= 10000 ? (n / 10000).toFixed(n >= 100000 ? 0 : 1) + ' 万' : String(n);
const FLOW_LIMIT = 10;

/**
 * 脉络图：中间是这篇论文，左边是它引用的论文（它的基础），右边是后来引用它的论文（它的影响），
 * 每篇都是能直接读到标题的卡片，按被引次数排序，用连线连到中间；主题相近的放在下面。
 * 鼠标移到一篇上，和它互相引用的论文会标出来。
 */
function FlowView({graph, kindOf, shown, selected, select}: {
  graph: Graph; kindOf: Map<string, Kind>; shown: Record<Kind, boolean>; selected: string; select: (id: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<string, HTMLButtonElement>());
  const [hover, setHover] = useState('');
  const [more, setMore] = useState<Partial<Record<Kind, boolean>>>({});
  const [lines, setLines] = useState<{id: string; kind: Kind; d: string}[]>([]);
  const sorted = (k: Kind) => shown[k] ? graph.nodes.filter(n => kindOf.get(n.id) === k).sort((a, b) => (b.citations || 0) - (a.citations || 0)) : [];
  const refs = sorted('references'), cites = sorted('cited_by'), related = sorted('related');
  const left = more.references ? refs : refs.slice(0, FLOW_LIMIT);
  const right = more.cited_by ? cites : cites.slice(0, FLOW_LIMIT);
  const center = graph.nodes.find(n => n.id === graph.center)!;
  const linked = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const e of graph.edges) if (e.kind === 'links') {
      if (!map.has(e.from)) map.set(e.from, new Set());
      if (!map.has(e.to)) map.set(e.to, new Set());
      map.get(e.from)!.add(e.to); map.get(e.to)!.add(e.from);
    }
    return map;
  }, [graph]);
  const visibleIds = [...left, ...right].map(n => n.id).join(',');
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const draw = () => {
      const base = el.getBoundingClientRect(), mid = cards.current.get(center.id)?.getBoundingClientRect();
      if (!mid || window.matchMedia('(max-width: 900px)').matches) {setLines([]); return;}
      const y = (r: DOMRect) => r.top + r.height / 2 - base.top;
      const out: {id: string; kind: Kind; d: string}[] = [];
      for (const n of left) {
        const r = cards.current.get(n.id)?.getBoundingClientRect(); if (!r) continue;
        const x1 = r.right - base.left, x2 = mid.left - base.left, m = (x1 + x2) / 2;
        out.push({id: n.id, kind: 'references', d: `M${x1} ${y(r)} C${m} ${y(r)} ${m} ${y(mid)} ${x2} ${y(mid)}`});
      }
      for (const n of right) {
        const r = cards.current.get(n.id)?.getBoundingClientRect(); if (!r) continue;
        const x1 = mid.right - base.left, x2 = r.left - base.left, m = (x1 + x2) / 2;
        out.push({id: n.id, kind: 'cited_by', d: `M${x1} ${y(mid)} C${m} ${y(mid)} ${m} ${y(r)} ${x2} ${y(r)}`});
      }
      setLines(out);
    };
    draw();
    const watcher = new ResizeObserver(draw);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [graph, visibleIds]);
  const focus = hover || selected;
  const near = focus && focus !== center.id ? linked.get(focus) ?? new Set<string>() : new Set<string>();
  const card = (n: Node, kind: Kind | 'center') => <button type="button" key={n.id}
    ref={el => {if (el) cards.current.set(n.id, el); else cards.current.delete(n.id);}}
    className={'flow-card ' + kind + (n.id === selected ? ' on' : '') + (near.has(n.id) ? ' near' : '')}
    onClick={() => select(n.id)} onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover('')}>
    <strong>{n.title}</strong>
    <small>{surname(n)} · {yearOf(n) || '年份不详'} · 被引 {short(n.citations)}{n.local_id ? ' · 已在论文库' : ''}</small>
    {near.has(n.id) && <em>{hover ? '和鼠标指着的那篇有引用关系' : '和右侧正在看的那篇有引用关系'}</em>}
  </button>;
  const column = (k: Kind, list: Node[], all: Node[], title: string, hint: string) => <section className={'flow-col ' + k}>
    <h4><i/>{title}<small>{hint} · {all.length} 篇{graph.totals[k] > all.length ? `（共 ${graph.totals[k]} 篇，显示被引最多的）` : ''}</small></h4>
    {list.map(n => card(n, k))}
    {all.length > FLOW_LIMIT && <button type="button" className="flow-more" onClick={() => setMore(m => ({...m, [k]: !m[k]}))}>
      {more[k] ? '收起' : `再显示 ${all.length - FLOW_LIMIT} 篇`}</button>}
    {!all.length && <p className="flow-empty">{shown[k] ? '没有找到记录' : '已隐藏'}</p>}
  </section>;
  return <div className="flow" ref={box}>
    <svg className="flow-lines" aria-hidden="true">{lines.map(l =>
      <path key={l.kind + l.id} d={l.d} className={'flow-line ' + l.kind + (focus === l.id || near.has(l.id) ? ' lit' : '')}/>)}</svg>
    {column('references', left, refs, '它引用的', '这篇论文的基础')}
    <section className="flow-center">
      <span className="flow-center-label">本文</span>
      {card(center, 'center')}
      <p>← 左边：它站在哪些工作的肩膀上<br/>右边：后来谁沿着它继续做 →</p>
    </section>
    {column('cited_by', right, cites, '引用它的', '它带来的影响')}
    {related.length > 0 && <section className="flow-related"><h4><i/>主题相近<small>OpenAlex 判断研究主题接近，不一定互相引用</small></h4>
      <div>{related.map(n => card(n, 'related'))}</div></section>}
  </div>;
}

export function RelatedPapers({paper, close}: {paper:Paper; close:()=>void}) {
  const [graph, setGraph] = useState<Graph>();
  const [matches, setMatches] = useState<Node[]>();
  const [selected, setSelected] = useState('');
  const [hover, setHover] = useState('');
  const [shown, setShown] = useState<Record<Kind, boolean>>({references:true, cited_by:true, related:true});
  const [mode, setMode] = useState<'flow'|'map'|'list'>('flow');
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [adding, setAdding] = useState('');
  const [target, setTarget] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const queryID = useRef(0);

  async function load(id = '', refresh = false, remember = true) {
    const request = ++queryID.current;
    setBusy(true);
    setError('');
    try {
      const result = await api<Graph | {candidates:Node[]}>('/papers/' + paper.id + '/relations?' +
        new URLSearchParams({target:id, refresh:String(refresh)}));
      if (request !== queryID.current) return;
      if ('candidates' in result) {setMatches(result.candidates); setGraph(undefined);} else {
        if (remember && graph && id !== target) setHistory(h => [...h, target]);
        setGraph(result); setMatches(undefined); setSelected(result.center); setTarget(id);
      }
    } catch (e) {if (request === queryID.current) setError(message(e));}
    finally {if (request === queryID.current) setBusy(false);}
  }
  useEffect(() => {void load(); return () => {queryID.current++;};}, [paper.id]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {if (event.key === 'Escape') close();};
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);

  const kindOf = useMemo(() => graph ? kinds(graph) : new Map<string, Kind>(), [graph]);
  const visible = useMemo(() => graph ? graph.nodes.filter(n => n.id === graph.center || shown[kindOf.get(n.id) as Kind]) : [], [graph, shown, kindOf]);
  const plot = useMemo(() => graph ? layout(visible, graph.center) : undefined, [visible, graph]);
  const ids = new Set(visible.map(n => n.id));
  const focus = hover || selected;
  const neighbors = new Set(graph ? graph.edges.filter(e => e.from === focus || e.to === focus).flatMap(e => [e.from, e.to]) : []);
  const labelText = (id: string) => {const n = graph?.nodes.find(x => x.id === id); return !n ? '' : id === graph?.center ? '本文' : surname(n) + ' ' + (yearOf(n) || '');};
  const labelled = graph && plot ? placeLabels([graph.center, hover, selected, ...[...visible].sort((a, b) => (b.citations || 0) - (a.citations || 0)).slice(0, 24).map(n => n.id)].filter(Boolean),
    plot.points, labelText) : new Set<string>();
  const node = graph?.nodes.find(n => n.id === selected);
  const counts = (k: Kind) => graph ? graph.nodes.filter(n => kindOf.get(n.id) === k).length : 0;

  async function addToLibrary(n: Node) {
    setAdding(n.id); setError('');
    try {
      if (n.local_id) await api('/papers/' + n.local_id, 'PATCH', {saved:true});
      else {
        const added = await api<Paper>('/import/link', 'POST', {url:n.doi});
        n = {...n, local_id:added.id};
      }
      const id = n.id, local = n.local_id;
      setGraph(old => old && {...old, nodes:old.nodes.map(x => x.id === id ? {...x, local_id:local, saved:true} : x)});
    } catch (e) {setError(message(e));}
    finally {setAdding('');}
  }

  return <div className="reader-overlay"><section className="research-dialog lit-dialog" role="dialog" aria-modal="true" aria-label="文献图谱">
    <header className="research-heading"><div><h2><Network size={22}/> 文献图谱</h2><p>{target && graph ? '以这篇为中心：' + (graph.nodes.find(n => n.id === graph.center)?.title || '') : paper.title}</p></div>
      <button className="icon-button" aria-label="关闭文献图谱" onClick={close}><X size={20}/></button></header>
    <div className="lit-toolbar">
      <div className="lit-filters" role="group" aria-label="显示哪些关系">{(Object.keys(labels) as Kind[]).map(k =>
        <button key={k} type="button" className={'lit-chip ' + k} aria-pressed={shown[k]} title={hints[k]}
          onClick={() => setShown(s => ({...s, [k]:!s[k]}))}><i/>{labels[k]} <b>{counts(k)}</b>{graph && graph.totals[k] > counts(k) ? <small>/ {graph.totals[k]}</small> : null}</button>)}</div>
      <div className="row">
        <div className="lit-seg" role="group" aria-label="显示方式">
          <button type="button" aria-pressed={mode === 'flow'} onClick={() => setMode('flow')} title="左边是它引用的，右边是引用它的"><Workflow size={14}/>脉络</button>
          <button type="button" aria-pressed={mode === 'map'} onClick={() => setMode('map')} title="横轴发表年份，纵轴被引次数"><ChartScatter size={14}/>时间线</button>
          <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}><List size={14}/>列表</button>
        </div>
        {mode === 'map' && <label className="lit-zoom">缩放 <input type="range" aria-label="图谱缩放" min="1" max="2.4" step=".2" value={zoom} onChange={e => setZoom(Number(e.target.value))}/></label>}
        {history.length > 0 && <button type="button" disabled={busy} onClick={() => {const prev = history[history.length - 1]; setHistory(h => h.slice(0, -1)); void load(prev, false, false);}}>返回上一篇</button>}
        {target && <button type="button" disabled={busy} onClick={() => {setHistory([]); void load('', false, false);}}>回到本文</button>}
        <button type="button" disabled={busy} onClick={() => load(target, true, false)}><RefreshCw size={14}/>刷新</button>
      </div>
    </div>
    {busy && <p className="caption" role="status">正在从 OpenAlex 查找引用关系…</p>}
    {error && <div className="alert" role="alert">{error}</div>}
    {matches && <div className="graph-details"><strong>{matches.length ? '找到几条可能对应的出版记录，请选一条：' : 'OpenAlex 暂无可确认的记录'}</strong>
      {matches.map(n => <button key={n.id} disabled={busy} onClick={() => load(n.id)}>{n.title} · {n.published.slice(0, 4)} · {n.authors[0]}</button>)}</div>}
    {graph && plot && <div className="lit-layout">
      {mode === 'flow' ? <div className="lit-flow-wrap"><FlowView graph={graph} kindOf={kindOf} shown={shown} selected={selected} select={setSelected}/></div>
      : mode === 'map' ? <div className="lit-canvas" tabIndex={0} aria-label="图谱画布：横轴发表年份，纵轴被引次数">
        <svg viewBox={`0 0 ${W} ${H}`} style={{width:100 * zoom + '%'}} role="img" aria-label="文献关系图">
          <g className="lit-axis">
            {plot.ticks.filter((t, i, all) => i === 0 || plot.xYear(t) - plot.xYear(all[i - 1]) >= 34 || i === all.length - 1).map(t => <g key={t}><line x1={plot.xYear(t)} x2={plot.xYear(t)} y1={PAD.top} y2={H - PAD.bottom}/><text x={plot.xYear(t)} y={H - PAD.bottom + 18} textAnchor="middle">{t}</text></g>)}
            {plot.cites.map(c => <g key={c}><line x1={PAD.left} x2={W - PAD.right} y1={plot.yCite(c)} y2={plot.yCite(c)}/><text x={PAD.left - 8} y={plot.yCite(c) + 4} textAnchor="end">{c >= 1000 ? c / 1000 + 'k' : c}</text></g>)}
            {plot.pivotX > 0 && <><line className="lit-pivot" x1={plot.pivotX} x2={plot.pivotX} y1={PAD.top} y2={H - PAD.bottom}/>
              <text className="lit-axis-title" x={plot.pivotX - 6} y={H - 6} textAnchor="end">← 更早（本文参考的）</text>
              <text className="lit-axis-title" x={plot.pivotX + 6} y={H - 6}>之后（引用本文的）→</text></>}
            {!plot.pivotX && <text className="lit-axis-title" x={W - PAD.right} y={H - 6} textAnchor="end">发表年份 →</text>}
            <text className="lit-axis-title" x={14} y={PAD.top - 8}>被引次数 ↑</text>
          </g>
          <g className="lit-edges">{graph.edges.map(e => {
            if (!ids.has(e.from) || !ids.has(e.to)) return null;
            const a = plot.points.get(e.from)!, b = plot.points.get(e.to)!;
            const lit = focus === e.from || focus === e.to;
            if (e.kind === 'links' && !lit) return null;
            const kind = e.kind === 'links' ? 'links' : kindOf.get(e.from === graph.center ? e.to : e.from);
            return <line key={e.kind + e.from + e.to} className={'lit-edge ' + kind + (lit ? ' lit' : '')} x1={a.x} y1={a.y} x2={b.x} y2={b.y}/>;
          })}</g>
          <g>{visible.map(n => {
            const p = plot.points.get(n.id)!;
            const root = n.id === graph.center;
            const dim = !!focus && focus !== graph.center && !neighbors.has(n.id) && n.id !== focus;
            return <g key={n.id} className={'lit-node ' + (root ? 'center' : kindOf.get(n.id)) + (n.id === selected ? ' selected' : '') + (dim ? ' dim' : '') + (n.local_id ? ' local' : '')}
              transform={`translate(${p.x} ${p.y})`} role="button" tabIndex={0} aria-label={`${n.title}，${yearOf(n) || '年份不详'}，被引 ${n.citations ?? 0}`}
              onClick={() => setSelected(n.id)} onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover('')}
              onKeyDown={e => {if (e.key === 'Enter' || e.key === ' ') {e.preventDefault(); setSelected(n.id);}}}>
              <title>{n.title}</title>
              <circle r={p.r}/>{n.local_id && <circle className="lit-ring" r={p.r + 3}/>}
              {labelled.has(n.id) && <text x={p.x + p.r + 3 + labelText(n.id).length * 6.6 + 6 > W ? -(p.r + 4) : p.r + 4} y={4}
                textAnchor={p.x + p.r + 3 + labelText(n.id).length * 6.6 + 6 > W ? 'end' : 'start'}>{labelText(n.id)}</text>}
            </g>;
          })}</g>
        </svg>
        <p className="lit-legend">圆越大被引越多 · 带外圈的已在你的论文库 · 点圆点看详情，悬停看它和谁有引用关系</p>
      </div> : <div className="lit-list">{(Object.keys(labels) as Kind[]).filter(k => shown[k]).map(k => {
        const rows = visible.filter(n => kindOf.get(n.id) === k).sort((a, b) => (b.citations || 0) - (a.citations || 0));
        return rows.length > 0 && <section key={k}><h3 className={'lit-list-head ' + k}><i/>{labels[k]} <small>{hints[k]}</small></h3>
          {rows.map(n => <button key={n.id} type="button" className={'lit-row' + (n.id === selected ? ' on' : '')} onClick={() => setSelected(n.id)}>
            <span className="lit-row-title">{n.title}</span><span className="lit-row-meta">{surname(n)} · {yearOf(n) || '—'} · 被引 {n.citations ?? 0}{n.local_id ? ' · 已在论文库' : ''}</span></button>)}
        </section>;
      })}</div>}
      <aside className="graph-details lit-details">
        {node ? <>
          <span className={'lit-tag ' + (node.id === graph.center ? 'center' : kindOf.get(node.id))}>{node.id === graph.center ? '本文' : labels[kindOf.get(node.id) as Kind]}</span>
          <h3>{node.title}</h3>
          <p className="muted">{node.authors.slice(0, 6).join('、')}{node.authors.length > 6 ? ' 等' : ''}</p>
          <p className="lit-facts">{[yearOf(node) || '', node.venue, '被引 ' + (node.citations ?? 0)].filter(Boolean).join(' · ')}</p>
          <p className="lit-abstract">{node.abstract || '来源没有提供摘要。'}</p>
          <div className="row">
            {node.url && <a className="button" href={safeUrl(node.url)} target="_blank" rel="noreferrer">原始来源 ↗</a>}
            {node.id !== graph.center && <button disabled={busy} onClick={() => load(node.id)}><GitBranch size={14}/>以它为中心</button>}
            {node.id !== graph.center && (node.saved ? <button disabled>已在论文库</button> :
              <button disabled={!!adding || (!node.local_id && !node.doi)} title={!node.local_id && !node.doi ? '没有 DOI，暂时不能直接导入' : ''}
                onClick={() => void addToLibrary(node)}><Plus size={14}/>{adding === node.id ? '加入中…' : '加入论文库'}</button>)}
          </div></> : <p className="muted">点一个圆点或列表里的一行，查看这篇论文。</p>}
        <small>{graph.stale ? '离线缓存 · ' : ''}关系来自 OpenAlex，更新于 {new Date(graph.fetched).toLocaleString()}</small>
      </aside>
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
