import {useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {PointerEvent as ReactPointerEvent} from 'react';
import {ChevronDown, ChevronRight, Focus, Hand, Highlighter, Maximize2, Minus, Palette, Plus, Scan, Star} from 'lucide-react';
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
const CARD_HEIGHT = 84;
const COLUMN = 270;
const ROW = 113;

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

export default function StudyMap({name, cards, rootStyle, selected, focus, choose, add, sourceLabel, moveCard, saveStyle, movingBlocked, initialCollapsed}: {
  name:string; cards:StudyCard[]; selected:string; focus:StudyFocus|null;
  choose:(id:string)=>void; add:(parent:string)=>void; sourceLabel:(note:Note)=>string;
  moveCard:(id:string,target:CardDrop)=>void; movingBlocked:boolean;
  rootStyle?:StudyNodeStyle; saveStyle:(id:string,style:StudyNodeStyle,done:()=>void)=>void;
  initialCollapsed?:string[];
}) {
  const surface = useRef<HTMLDivElement>(null);
  const labelPrefix = useId();
  const layer = useRef<HTMLDivElement>(null);
  const camera = useRef<Camera>({x:36,y:40,scale:1});
  const pointers = useRef(new Map<number, Point>());
  const [percent, setPercent] = useState(100);
  const [dragging, setDragging] = useState(false);
  const [folded, setFolded] = useState(()=>new Set(initialCollapsed));
  const [appearance,setAppearance]=useState<{id:string;title:string;anchor:HTMLButtonElement;draft:StudyNodeStyle}|null>(null);
  function appearanceOf(id:string,card?:StudyCard) {
    return appearance?.id===id ? appearance.draft : (card ? card.style : rootStyle);
  }
  const lastFocus = useRef<number | undefined>(undefined);
  const fitted = useRef(false);
  const {nodes, edges, links} = useMemo(() => places(cards,folded), [cards,folded]);
  const cardDrag = useStudyCardDrag({surface,cards,blocked:movingBlocked,onDrop:moveCard,
    pan:(dx,dy)=>paint({...camera.current,x:camera.current.x+dx,y:camera.current.y+dy})});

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
    const scale = Math.min(2.5, Math.max(.25,current.scale * factor));
    const anchor = from ?? {x:view.clientWidth / 2,y:view.clientHeight / 2};
    const end = to ?? anchor;
    paint({x:end.x-(anchor.x-current.x)*scale/current.scale,
      y:end.y-(anchor.y-current.y)*scale/current.scale,scale});
  }
  function fit() {
    const view = surface.current;
    if (!view?.clientWidth || !view.clientHeight) return;
    const width = Math.max(...nodes.map(node=>node.x)) + CARD_WIDTH;
    const height = Math.max(...nodes.map(node=>node.y)) + CARD_HEIGHT;
    const scale = Math.max(.25,Math.min(1,(view.clientWidth-64)/width,(view.clientHeight-54)/height));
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
    if (!view) return;
    const observer = new ResizeObserver(() => {
      if (!fitted.current && view.clientWidth && view.clientHeight) {fitted.current=true; fit();}
      if (focus && lastFocus.current !== focus.sequence) {
        const node = nodes.find(item=>item.id===focus.id);
        if (node && follow(node)) lastFocus.current=focus.sequence;
      }
    });
    observer.observe(view);
    return () => observer.disconnect();
  }, [nodes,focus]);

  useLayoutEffect(() => {
    if (!focus || lastFocus.current === focus.sequence) return;
    const node = nodes.find(item=>item.id===focus.id);
    if (node) {
      if (follow(node)) lastFocus.current=focus.sequence;
      return;
    }
    const byId = new Map(cards.map(card=>[card.id,card]));
    const visible = new Set(folded);
    for (let ancestor = byId.get(focus.id)?.parent; ancestor; ancestor=byId.get(ancestor)?.parent) {
      visible.delete(ancestor);
    }
    if (visible.size !== folded.size) setFolded(visible);
  }, [focus,nodes,cards,folded]);

  useEffect(() => {
    const view=surface.current;
    if (!view) return;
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
  }, []);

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

  return <>
    <div ref={surface} className={'study-map-surface'+(dragging?' is-dragging':'')+(cardDrag.dragged?' is-card-dragging':'')} tabIndex={0}
      role="region" aria-label="专题导图画布" onPointerDown={begin} onPointerMove={move} onPointerUp={end} onLostPointerCapture={end}
      onKeyDown={e=>{
        if(e.key==='Escape'&&cardDrag.isTracking()) {cardDrag.cancel();return;}
        if(e.target!==e.currentTarget) return;
        const direction:Record<string,Point>={ArrowLeft:{x:80,y:0},ArrowRight:{x:-80,y:0},ArrowUp:{x:0,y:80},ArrowDown:{x:0,y:-80}};
        const delta=direction[e.key];
        if(delta) {e.preventDefault();paint({...camera.current,x:camera.current.x+delta.x,y:camera.current.y+delta.y});}
        if(e.key==='+'||e.key==='=') zoom(1.2);
        if(e.key==='-') zoom(1/1.2);
        if(e.key==='0') fit();
      }}>
      <div className="study-map-layer" ref={layer} style={{transform:'translate(36px,40px)'}}>
        <svg className="study-map-edges" aria-hidden="true">{edges.map(({from,to})=>{
          const x=from.x+CARD_WIDTH, a=from.y+CARD_HEIGHT/2, b=to.y+CARD_HEIGHT/2, mid=(x+to.x)/2;
          return <path key={to.id} data-node-tone={appearanceOf(to.id,to.card)?.color}
            d={`M${x},${a} C${mid},${a} ${mid},${b} ${to.x},${b}`}/>;
        })}{links.map(({from,to})=>{
          const x=from.x+CARD_WIDTH, y=from.y+CARD_HEIGHT/2, a=to.x+CARD_WIDTH, b=to.y+CARD_HEIGHT/2;
          const control=Math.max(x,a)+40;
          return <path key={from.id+'-'+to.id} className="study-related-edge" d={`M${x},${y} C${control},${y} ${control},${b} ${a},${b}`}/>;
        })}</svg>
        {nodes.map(({id,card,x,y,children})=>{
          const style=appearanceOf(id,card);
          const title=card?.title || name;
          return <div key={id} className="study-node-position" data-study-target={id}
          data-drop={cardDrag.hover?.id===id?cardDrag.hover.placement:undefined}
          data-dragged={cardDrag.dragged?.id===id?true:undefined}
          style={{left:x,top:y,width:CARD_WIDTH,height:CARD_HEIGHT}}>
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
            <span className="study-node-title">
              {style?.emphasis==='key'&&<Star className="study-node-star" size={13} aria-label="重点"/>}
              <strong id={labelPrefix+id}>{title}</strong>
            </span>
            {card?.source ? <small className="study-node-source">{card.source.kind==='area'?<Scan size={12}/>:<Highlighter size={12}/>}
              <span>{sourceLabel(card.source)}</span><b>第 {card.source.page} 页</b></small> : card?.note_id ? <small>原标注已删除</small> :
              <small>{card ? '笔记' : `${cards.length} 张卡片`}</small>}
          </button>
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
        </div>;})}
      </div>
      <div ref={cardDrag.ghost} className="study-drag-ghost" hidden={!cardDrag.dragged} aria-hidden="true">
        <strong>{cardDrag.dragged?.title}</strong>
        <span>{cardDrag.hover
          ? {before:'移到此卡片之前',after:'移到此卡片之后',child:'成为此卡片的子节点'}[cardDrag.hover.placement]
          : '拖到目标卡片'}</span>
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
      <span className="study-map-hint" title="拖动画布平移。长按卡片后拖动可调整顺序或层级。"><Hand size={14}/>长按卡片调整</span>
      <div className="study-control-group">
        <button type="button" aria-label="缩小导图" onClick={()=>zoom(1/1.2)}><Minus size={16}/></button>
        <output aria-label="导图缩放比例">{percent}%</output>
        <button type="button" aria-label="放大导图" onClick={()=>zoom(1.2)}><Plus size={16}/></button>
        <button type="button" aria-label="适应导图" title="适应画布" onClick={fit}><Maximize2 size={15}/></button>
        <button type="button" aria-label="定位当前卡片" title="定位当前卡片" onClick={()=>{const node=nodes.find(item=>item.id===selected);if(node) center(node);}}><Focus size={15}/></button>
      </div>
      <button type="button" className="study-add-card" onClick={()=>add(selected)}><Plus size={15}/>{selected?'添加子卡片':'添加卡片'}</button>
    </div>
  </>;
}
