import {useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {PointerEvent as ReactPointerEvent} from 'react';
import {Check, ChevronDown, ChevronRight, Focus, GitBranch, LayoutGrid, Hand, ListTree, Maximize2, Minus, Palette, Pencil, Plus, Star} from 'lucide-react';
import type {Note} from './api';
import StudyNodeAppearance from './StudyNodeAppearance';
import type {StudyNodeStyle} from './StudyNodeAppearance';
import {useStudyCardDrag} from './useStudyCardDrag';
import type {CardDrop} from './useStudyCardDrag';

export type StudyCard = {id:string; parent:string|null; title:string; body:string; links?:string[]; note_id?:string; source?:Note|null; style?:StudyNodeStyle};
export type StudyFocus = {id:string;sequence:number;ifOutside?:boolean};
export type {CardDrop} from './useStudyCardDrag';
type Point = {x:number; y:number};
type Camera = Point & {scale:number};
type PlacedCard = Point & {id:string; card?:StudyCard; children:number};
const CARD_WIDTH = 208;
const CARD_HEIGHT = 94;
const COLUMN = 270;
const ROW = 123;

function places(cards: StudyCard[], folded: Set<string>) {
  const children = new Map<string, StudyCard[]>();
  for (const card of cards) {
    const key = card.parent ?? '';
    const list = children.get(key) ?? [];
    list.push(card);
    children.set(key, list);
  }
  const nodes: PlacedCard[] = [];
  const edges: {from:PlacedCard; to:PlacedCard}[] = [];
  let row = 0;
  function walk(id: string, level: number, card?: StudyCard): PlacedCard {
    const list = children.get(id) ?? [];
    const descendants = folded.has(id) ? [] : list.map(child => walk(child.id, level + 1, child));
    const y = descendants.length ? (descendants[0].y + descendants.at(-1)!.y) / 2 : row++ * ROW;
    const node = {id, card, x:level * COLUMN, y, children:list.length};
    nodes.push(node);
    for (const descendant of descendants) edges.push({from:node,to:descendant});
    return node;
  }
  walk('', 0);
  const visible = new Map(nodes.map(node=>[node.id,node]));
  const links = nodes.flatMap(from=>(from.card?.links ?? []).flatMap(id=>{
    const to=visible.get(id);
    return to?[{from,to}]:[];
  }));
  return {nodes, edges, links};
}

function pinch(points: Map<number, Point>) {
  const [a,b] = [...points.values()];
  return {x:(a.x+b.x)/2, y:(a.y+b.y)/2, distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))};
}

export default function StudyMap({name, cards, rootStyle, selected, focus, choose, revealCard, add, edit, thumbnail, moveCard, missDrop, saveStyle, movingBlocked, foldKey, moveFeedback}: {
  name:string; cards:StudyCard[]; selected:string; focus:StudyFocus|null;
  revealCard:(id:string)=>void; choose:(id:string)=>void; add:(parent:string)=>void; edit:(id:string)=>void; thumbnail:(note:Note)=>string|undefined;
  moveCard:(id:string,target:CardDrop)=>void; movingBlocked:boolean;
  missDrop:()=>void;
  rootStyle?:StudyNodeStyle; saveStyle:(id:string,style:StudyNodeStyle,done:()=>void)=>void;
  foldKey:string; moveFeedback?:{message:string; cardId?:string; pending?:boolean; failed?:boolean};
}) {
  const surface = useRef<HTMLDivElement>(null);
  const labelPrefix = useId();
  const layer = useRef<HTMLDivElement>(null);
  const camera = useRef<Camera>({x:36,y:40,scale:1});
  const pointers = useRef(new Map<number, Point>());
  const [percent, setPercent] = useState(100);
  const [dragging, setDragging] = useState(false);
  const [folded, setFolded] = useState(()=>{
    try {
      const stored:unknown=JSON.parse(localStorage.getItem(foldKey) ?? '[]');
      return new Set<string>(Array.isArray(stored)?stored.filter(id=>typeof id==='string'):[]);
    } catch {return new Set<string>();}
  });
  useEffect(()=>{
    try {localStorage.setItem(foldKey,JSON.stringify([...folded]));} catch { /* The map can still fold in this session. */ }
  },[folded,foldKey]);
  const [appearance,setAppearance]=useState<{id:string;title:string;anchor:HTMLButtonElement;draft:StudyNodeStyle}|null>(null);
  function appearanceOf(id:string,card?:StudyCard) {
    return appearance?.id===id ? appearance.draft : (card ? card.style : rootStyle);
  }
  const lastFocus = useRef<number | undefined>(undefined);
  const fitted = useRef(false);
  const {nodes, edges, links} = useMemo(() => places(cards,folded), [cards,folded]);
  const groups = useMemo(()=>{
    const result=new Map<string,StudyCard[]>();
    for(const card of cards){
      const key=card.parent ?? '';
      if(!result.has(key)) result.set(key,[]);
      result.get(key)!.push(card);
    }
    return result;
  },[cards]);
  const branches=groups.get('') ?? [];
  const [route,setRoute]=useState(()=>{
    try {const saved=localStorage.getItem(foldKey+':view'); if(saved) return saved;} catch {}
    return cards.length>=12?'overview':'canvas';
  });
  const branch=branches.find(card=>route==='branch/'+card.id);
  const canvas=route==='canvas'||!cards.length;
  const overview=!canvas&&!branch;
  const reader=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    try {localStorage.setItem(foldKey+':view',route);} catch {}
  },[route,foldKey]);
  useLayoutEffect(()=>{
    if(reader.current) reader.current.scrollTop=0;
    fitted.current=false;
  },[route]);
  function navigate(next:string){
    setAppearance(null);
    setRoute(next);
  }
  function routeTo(id:string){
    let top=cards.find(card=>card.id===id);
    while(top?.parent) top=cards.find(card=>card.id===top!.parent);
    return top?'branch/'+top.id:'overview';
  }
  const cardDrag = useStudyCardDrag({surface,cards,blocked:movingBlocked,onDrop:moveCard,onMiss:missDrop,
    pan:(dx,dy)=>!canvas?reader.current?.scrollBy(-dx,-dy):paint({...camera.current,x:camera.current.x+dx,y:camera.current.y+dy})});

  function paint(next: Camera, smooth = false) {
    camera.current = next;
    if (layer.current) {
      layer.current.style.transition = smooth ? 'transform 200ms cubic-bezier(.2,.65,.3,1)' : 'none';
      layer.current.style.transform = `translate(${next.x}px,${next.y}px) scale(${next.scale})`;
    }
    setPercent(Math.round(next.scale * 100));
  }
  function zoom(factor: number, from?: Point, to?: Point) {
    const view = surface.current;
    if (!view) return;
    const current = camera.current;
    const scale = Math.min(2.5, Math.max(.12,current.scale * factor));
    const anchor = from ?? {x:view.clientWidth / 2,y:view.clientHeight / 2};
    const end = to ?? anchor;
    paint({x:end.x-(anchor.x-current.x)*scale/current.scale,
      y:end.y-(anchor.y-current.y)*scale/current.scale,scale});
  }
  function fit(initial = false) {
    const view = surface.current;
    if (!view?.clientWidth || !view.clientHeight) return;
    const width = Math.max(...nodes.map(node=>node.x)) + CARD_WIDTH;
    const height = Math.max(...nodes.map(node=>node.y)) + CARD_HEIGHT;
    const scale = Math.max(.12,Math.min(1,(view.clientWidth-64)/width,(view.clientHeight-54)/height));
    if(initial&&scale<.4) {
      const root=nodes.find(node=>!node.id)!;
      const readable=.64;
      paint({x:24,y:view.clientHeight/2-(root.y+CARD_HEIGHT/2)*readable,scale:readable});
      return;
    }
    paint({x:Math.max(24,(view.clientWidth-width*scale)/2),y:Math.max(24,(view.clientHeight-height*scale)/2),scale},true);
  }
  function center(node: PlacedCard) {
    const view = surface.current;
    if (!view?.clientWidth || !view.clientHeight) return false;
    const scale = Math.max(.72, camera.current.scale);
    paint({x:view.clientWidth/2-(node.x+CARD_WIDTH/2)*scale,
      y:view.clientHeight/2-(node.y+CARD_HEIGHT/2)*scale,scale},true);
    return true;
  }
  function follow(node: PlacedCard) {
    if(focus?.ifOutside) {
      const view=surface.current?.getBoundingClientRect();
      const card=layer.current?.querySelector(`[data-study-target="${CSS.escape(node.id)}"]`)?.getBoundingClientRect();
      if(view?.width && card && card.left>=view.left && card.right<=view.right &&
          card.top>=view.top && card.bottom<=view.bottom) return true;
    }
    return center(node);
  }

  useLayoutEffect(() => {
    const view = surface.current;
    if (!view || !canvas) return;
    const observer = new ResizeObserver(() => {
      if (!fitted.current && view.clientWidth && view.clientHeight) {fitted.current=true; fit(true);}
      if (focus && lastFocus.current !== focus.sequence) {
        const node = nodes.find(item=>item.id===focus.id);
        if (node && follow(node)) lastFocus.current=focus.sequence;
      }
    });
    observer.observe(view);
    return () => observer.disconnect();
  }, [nodes,focus,canvas]);

  useLayoutEffect(() => {
    if (!focus || lastFocus.current === focus.sequence) return;
    if(!canvas){
      const next=routeTo(focus.id);
      if(route!==next){navigate(next);return;}
      const el=reader.current?.querySelector<HTMLElement>(`[data-study-target="${CSS.escape(focus.id)}"]`);
      if(el){
        el.scrollIntoView({block:'nearest',inline:'nearest'});
        lastFocus.current=focus.sequence;
        return;
      }
    }
    const node = nodes.find(item=>item.id===focus.id);
    if (canvas && node) {
      if (follow(node)) lastFocus.current=focus.sequence;
      return;
    }
    const byId = new Map(cards.map(card=>[card.id,card]));
    const visible = new Set(folded);
    for (let ancestor = byId.get(focus.id)?.parent; ancestor; ancestor=byId.get(ancestor)?.parent) {
      visible.delete(ancestor);
    }
    if (visible.size !== folded.size) setFolded(visible);
  }, [focus,nodes,cards,folded,canvas,route]);

  useEffect(() => {
    const view=surface.current;
    if (!view || !canvas) return;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      setAppearance(null);
      if (e.ctrlKey || e.metaKey) {
        const rect=view!.getBoundingClientRect();
        zoom(Math.exp(-e.deltaY * .008),{x:e.clientX-rect.left,y:e.clientY-rect.top});
      } else {
        const rate=e.deltaMode===1?16:1;
        paint({...camera.current,x:camera.current.x-(e.deltaX+(e.shiftKey?e.deltaY:0))*rate,
          y:camera.current.y-(e.shiftKey?0:e.deltaY)*rate});
      }
    }
    view.addEventListener('wheel',wheel,{passive:false});
    return () => view.removeEventListener('wheel',wheel);
  }, [canvas]);

  function local(e: ReactPointerEvent<HTMLDivElement>) {
    const rect=e.currentTarget.getBoundingClientRect();
    return {x:e.clientX-rect.left,y:e.clientY-rect.top};
  }
  function begin(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || cardDrag.isTracking() || (e.target as HTMLElement).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId,local(e));
    setDragging(true);
  }
  function move(e: ReactPointerEvent<HTMLDivElement>) {
    const previous = pointers.current.get(e.pointerId);
    if (!previous) return;
    const point=local(e);
    const before=pointers.current.size>=2?pinch(pointers.current):null;
    pointers.current.set(e.pointerId,point);
    if (before) {
      const after=pinch(pointers.current);
      zoom(after.distance/before.distance,before,after);
    } else paint({...camera.current,x:camera.current.x+point.x-previous.x,y:camera.current.y+point.y-previous.y});
  }
  function end(e: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(e.pointerId);
    if (!pointers.current.size) setDragging(false);
  }

  function renderNode({id,card,x,y,children}:PlacedCard){
          const style=appearanceOf(id,card);
          const title=card?.source?.kind==='area'&&card.title===`第 ${card.source.page} 页框选`
            ? '框选截图' : card?.title || name;
          const note=card?.body || card?.source?.text || card?.source?.quote;
          const image=card?.source ? thumbnail(card.source) : undefined;
          return <div key={id} className="study-node-position" data-study-target={id}
          data-drop={cardDrag.hover?.id===id?cardDrag.hover.placement:undefined}
          data-dragged={cardDrag.dragged?.id===id?true:undefined}
          data-placed={moveFeedback?.cardId===id&&!moveFeedback.pending&&!moveFeedback.failed||undefined}
          style={canvas?{left:x,top:y,width:CARD_WIDTH,height:CARD_HEIGHT}:undefined}>
          <button type="button" className={'study-node'+(!card?' study-root':'')+(selected===id?' is-selected':'')}
            aria-pressed={selected===id} data-color={card?.source?.color} title={title}
            data-node-tone={style?.color} data-node-shape={style?.shape} data-node-emphasis={style?.emphasis}
            data-branch={card?.parent===null || undefined}
            aria-keyshortcuts={card?'Alt+ArrowUp Alt+ArrowDown':undefined}
            onPointerDown={card?e=>{if(!pointers.current.size) cardDrag.start(e,card);}:undefined}
            onPointerMove={cardDrag.move}
            onPointerUp={e=>cardDrag.end(e,true)}
            onPointerCancel={cardDrag.end}
            onLostPointerCapture={cardDrag.end}
            onContextMenu={card?e=>{if(cardDrag.isTracking()) e.preventDefault();}:undefined}
            onKeyDown={e=>{
              if(!card || movingBlocked || !e.altKey || (e.key!=='ArrowUp' && e.key!=='ArrowDown')) return;
              e.preventDefault();
              const siblings=cards.filter(item=>item.parent===card.parent);
              const previous=e.key==='ArrowUp';
              const target=siblings[siblings.indexOf(card)+(previous?-1:1)];
              if(target) moveCard(id,{id:target.id,placement:previous?'before':'after'});
            }}
            onClick={e=>{if(!cardDrag.consumeClick(id,e.detail)) choose(id);}}>
            <span className="study-node-content">
              <span className="study-node-title">
                {style?.emphasis==='key'&&<Star className="study-node-star" size={13} aria-label="重点"/>}
                <strong id={labelPrefix+id}>{title}</strong>
              </span>
              {note&&<small className="study-node-note">{note.replace(/\*\*([^*]+)\*\*/g,'$1')}</small>}
              {!card&&<small>{cards.length} 张卡片</small>}
            </span>
            {image&&<img key={image} className="study-node-image" src={image} alt="" loading="lazy" decoding="async"
              onError={e=>{e.currentTarget.hidden=true;}}/>}
          </button>
          {card&&<button type="button" className="study-node-edit" disabled={movingBlocked} aria-label="编辑此卡片"
            aria-describedby={labelPrefix+id} title="编辑此卡片" aria-haspopup="dialog"
            onClick={()=>edit(id)}><Pencil size={14}/></button>}
          <button type="button" className="study-node-palette" disabled={movingBlocked}
            aria-label="更改节点样式" aria-describedby={labelPrefix+id} title="更改节点样式"
            aria-haspopup="dialog" aria-expanded={appearance?.id===id}
            onClick={e=>setAppearance({id,title,anchor:e.currentTarget,draft:style??{}})}><Palette size={14}/></button>
          <button type="button" className="study-node-add" disabled={movingBlocked}
            aria-label="添加子节点" title={'为「'+(card?.title || name)+'」添加子节点'}
            onClick={()=>add(id)}><Plus size={15}/></button>
          {card && children>0 && <button type="button" className="study-fold" aria-label={(folded.has(id)?'展开 ':'折叠 ')+card.title}
            aria-expanded={!folded.has(id)} onClick={()=>setFolded(previous=>{
              const next=new Set(previous);
              if(next.has(id)) next.delete(id); else next.add(id);
              return next;
            })}>{folded.has(id)?<ChevronRight size={13}/>:<ChevronDown size={13}/>}</button>}
        </div>;
  }
  function readingCard(card:StudyCard){
    return renderNode({id:card.id,card,x:0,y:0,children:(groups.get(card.id)??[]).length});
  }
  function readingGroup(card:StudyCard):React.ReactElement {
    const items=folded.has(card.id)?[]:(groups.get(card.id)??[]);
    const related=selected===card.id?cards.filter(item=>card.links?.includes(item.id)||item.links?.includes(card.id)):[];
    return <section className="study-reading-group" key={card.id}>
      {readingCard(card)}
      {related.length>0&&<div className="study-reading-related"><span>关联卡片</span>{related.map(item=>
        <button key={item.id} onClick={()=>revealCard(item.id)}>{item.title}</button>)}</div>}
      {items.length>0&&<div className="study-reading-grid">{items.map(readingGroup)}</div>}
    </section>;
  }
  return <>
    <nav className="study-view-nav" aria-label="导图视图">
      <button disabled={!cards.length} aria-current={overview?'page':undefined} onClick={()=>navigate('overview')}><LayoutGrid size={15}/>专题总览</button>
      {branch&&!canvas&&<span><ChevronRight size={14}/>{branch.title}</span>}
      <button aria-current={canvas?'page':undefined} onClick={()=>navigate('canvas')}><GitBranch size={15}/>自由导图</button>
    </nav>
    <div ref={surface} data-reading={!canvas||undefined} className={'study-map-surface'+(dragging?' is-dragging':'')+(cardDrag.dragged?' is-card-dragging':'')} tabIndex={0}
      role="region" aria-label="专题导图画布" onPointerDown={canvas?begin:undefined} onPointerMove={move} onPointerUp={end} onLostPointerCapture={end}
      onKeyDown={e=>{
        if(e.key==='Escape'&&cardDrag.isTracking()) {cardDrag.cancel();return;}
        if(!canvas||e.target!==e.currentTarget) return;
        const direction:Record<string,Point>={ArrowLeft:{x:80,y:0},ArrowRight:{x:-80,y:0},ArrowUp:{x:0,y:80},ArrowDown:{x:0,y:-80}};
        const delta=direction[e.key];
        if(delta) {e.preventDefault();paint({...camera.current,x:camera.current.x+delta.x,y:camera.current.y+delta.y});}
        if(e.key==='+'||e.key==='=') zoom(1.2);
        if(e.key==='-') zoom(1/1.2);
        if(e.key==='0') fit();
      }}>
      {!canvas&&<div className="study-reading" ref={reader}>
        {overview?<><header className="study-reading-header"><h2>{name}</h2>
          <p>{branches.length} 个主干 · {cards.length} 张卡片</p></header>
          <div className="study-overview-grid" style={{gridTemplateRows:`repeat(${Math.ceil(branches.length/2)},auto)`}}>{branches.map(item=>{
            const sub=groups.get(item.id)??[];
            return <button key={item.id} data-node-tone={item.style?.color} className="study-overview-item"
              onClick={()=>navigate('branch/'+item.id)}>
              <strong>{item.title}</strong><ChevronRight size={16}/>
              {sub.length?<ul>{sub.slice(0,3).map(child=><li key={child.id}>{child.title}</li>)}</ul>:<small>{item.body}</small>}
            </button>;
          })}</div></>:branch&&<>{readingGroup(branch)}</>}
      </div>}
      {canvas&&<div className="study-map-layer" ref={layer} style={{transform:'translate(36px,40px)'}}>
        <svg className="study-map-edges" aria-hidden="true">{edges.map(({from,to})=>{
          const x=from.x+CARD_WIDTH, a=from.y+CARD_HEIGHT/2, b=to.y+CARD_HEIGHT/2, mid=(x+to.x)/2;
          return <path key={to.id} data-node-tone={appearanceOf(to.id,to.card)?.color}
            d={`M${x},${a} C${mid},${a} ${mid},${b} ${to.x},${b}`}/>;
        })}{links.filter(({from,to})=>from.id===selected||to.id===selected).map(({from,to})=>{
          const x=from.x+CARD_WIDTH, y=from.y+CARD_HEIGHT/2, a=to.x+CARD_WIDTH, b=to.y+CARD_HEIGHT/2;
          const control=Math.max(x,a)+40;
          return <path key={from.id+'-'+to.id} className="study-related-edge" d={`M${x},${y} C${control},${y} ${control},${b} ${a},${b}`}/>;
        })}</svg>
        {nodes.map(renderNode)}
      </div>}
      <div ref={cardDrag.ghost} className="study-drag-ghost" hidden={!cardDrag.dragged} aria-hidden="true">
        <strong>{cardDrag.dragged?.title}</strong>
        <span>{cardDrag.hover
          ? {before:'放到前面：',after:'放到后面：',child:'加入分支：'}[cardDrag.hover.placement]+
            (cardDrag.hover.id?cards.find(card=>card.id===cardDrag.hover?.id)?.title:name)
          : '拖到目标卡片，松开确认'}</span>
      </div>
      <div role="status" className="study-drop-feedback" data-failed={moveFeedback?.failed||undefined} hidden={!moveFeedback}>
        {moveFeedback&&!moveFeedback.pending&&!moveFeedback.failed&&<Check size={15}/>}
        {moveFeedback?.message}
      </div>
    </div>
    {appearance&&<StudyNodeAppearance key={appearance.id} title={appearance.title} anchor={appearance.anchor}
      value={appearance.draft} busy={movingBlocked} close={()=>setAppearance(null)}
      setValue={draft=>setAppearance({...appearance,draft})}
      save={()=>saveStyle(appearance.id,appearance.draft,()=>{
        setAppearance(current=>current===appearance?null:current);
        if(appearance.anchor.isConnected) appearance.anchor.focus({preventScroll:true});
      })}/>}
    <div className="study-map-controls">
      {canvas&&<span className="study-map-hint" title="拖动卡片可调整顺序或层级。触屏上先长按卡片。"><Hand size={14}/>拖动卡片调整</span>}
      {canvas&&<div className="study-control-group">
        <button type="button" aria-label="缩小导图" onClick={()=>zoom(1/1.2)}><Minus size={16}/></button>
        <output aria-label="导图缩放比例">{percent}%</output>
        <button type="button" aria-label="放大导图" onClick={()=>zoom(1.2)}><Plus size={16}/></button>
        <button type="button" aria-label="适应导图" title="适应画布" onClick={()=>fit()}><Maximize2 size={15}/></button>
        <button type="button" aria-label="定位当前卡片" title="定位当前卡片" onClick={()=>{const node=nodes.find(item=>item.id===selected);if(node) center(node);}}><Focus size={15}/></button>
        <button type="button" aria-label="展开全部分支" title="展开全部分支" disabled={!folded.size} onClick={()=>setFolded(new Set())}><ListTree size={15}/></button>
      </div>}
      <button type="button" className="study-add-card" onClick={()=>add(overview?'':branch&&routeTo(selected)!==route?branch.id:selected)}><Plus size={15}/>{overview?'添加主干':selected||branch?'添加子卡片':'添加卡片'}</button>
    </div>
  </>;
}
