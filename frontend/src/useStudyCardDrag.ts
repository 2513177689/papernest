import {useEffect, useMemo, useRef, useState} from 'react';
import type {PointerEvent as ReactPointerEvent, RefObject} from 'react';

export type CardDrop = {id:string; placement:'before'|'after'|'child'};
type Card = {id:string; parent:string|null; title:string};
type Point = {x:number; y:number};
type Gesture = {
  card:Card; pointer:number; origin:Point; point:Point; holding:boolean; active:boolean;
};

const HOLD_MS=320;
const SLOP=8;
const EDGE=32;
const edgeSpeed=(position:number,length:number)=>position<EDGE
  ? Math.min(13,(EDGE-position)*.36) : position>length-EDGE ? -Math.min(13,(position-length+EDGE)*.36) : 0;

export function useStudyCardDrag({surface,cards,blocked,pan,onDrop,onMiss}:{
  surface:RefObject<HTMLDivElement|null>; cards:Card[]; blocked:boolean;
  pan:(dx:number,dy:number)=>void; onDrop:(id:string,drop:CardDrop)=>void; onMiss:()=>void;
}) {
  const ghost=useRef<HTMLDivElement>(null);
  const gesture=useRef<Gesture|null>(null);
  const timeout=useRef(0);
  const frame=useRef(0);
  const suppression=useRef('');
  const currentDrop=useRef<CardDrop|null>(null);
  const [dragged,setDragged]=useState<Card|null>(null);
  const [hover,setHover]=useState<CardDrop|null>(null);
  const parents=useMemo(()=>new Map(cards.map(card=>[card.id,card.parent])),[cards]);

  useEffect(()=>()=>{window.clearTimeout(timeout.current);cancelAnimationFrame(frame.current);},[]);

  function candidate(point:Point,source:Card):CardDrop|null {
    const target=document.elementFromPoint(point.x,point.y)?.closest<HTMLElement>('[data-study-target]');
    if(!target || !surface.current?.contains(target)) return null;
    const id=target.dataset.studyTarget!;
    for(let parent: string|null=id;parent;parent=parents.get(parent) ?? null) {
      if(parent===source.id) return null;
    }
    const bounds=target.getBoundingClientRect();
    const y=(point.y-bounds.top)/bounds.height;
    return {id,placement:!id?'child':y<.27?'before':y>.73?'after':'child'};
  }
  function tick() {
    const press=gesture.current;
    const view=surface.current;
    if(!press?.active || !view) return;
    const rect=view.getBoundingClientRect();
    const x=press.point.x-rect.left,y=press.point.y-rect.top;
    if(ghost.current) {
      const left=Math.max(0,Math.min(x+12,rect.width-ghost.current.offsetWidth-6));
      const top=Math.max(0,Math.min(y+16,rect.height-ghost.current.offsetHeight-6));
      ghost.current.style.transform=`translate(${left}px,${top}px)`;
    }
    const inside=x>=0&&x<rect.width&&y>=0&&y<rect.height;
    const next=inside?candidate(press.point,press.card):null;
    if(next?.id!==currentDrop.current?.id || next?.placement!==currentDrop.current?.placement) {
      currentDrop.current=next;
      setHover(next);
    }
    if(inside) {
      const dx=edgeSpeed(x,rect.width),dy=edgeSpeed(y,rect.height);
      if(dx||dy) pan(dx,dy);
    }
    frame.current=requestAnimationFrame(tick);
  }
  function start(e:ReactPointerEvent<HTMLButtonElement>,card:Card) {
    if(e.button!==0 || !e.isPrimary || gesture.current) return;
    suppression.current='';
    if(blocked) return;
    const point={x:e.clientX,y:e.clientY};
    const press={card,pointer:e.pointerId,origin:point,point,holding:true,active:false};
    gesture.current=press;
    e.currentTarget.setPointerCapture(e.pointerId);
    timeout.current=window.setTimeout(()=>{
      if(gesture.current!==press || !press.holding) return;
      activate(press);
    },HOLD_MS);
  }
  function activate(press:Gesture) {
    press.active=true;
    suppression.current=press.card.id;
    setDragged(press.card);
    frame.current=requestAnimationFrame(tick);
  }
  function move(e:ReactPointerEvent<HTMLButtonElement>) {
    const press=gesture.current;
    if(!press || press.pointer!==e.pointerId) return;
    press.point={x:e.clientX,y:e.clientY};
    if(!press.active && press.holding && Math.hypot(e.clientX-press.origin.x,e.clientY-press.origin.y)>SLOP) {
      press.holding=false;
      suppression.current=press.card.id;
      window.clearTimeout(timeout.current);
      if(e.pointerType==='mouse') activate(press);
    }
  }
  function cancel() {
    const press=gesture.current;
    if(!press) return;
    window.clearTimeout(timeout.current);
    cancelAnimationFrame(frame.current);
    gesture.current=null;
    currentDrop.current=null;
    if(press.active) {
      setDragged(null);
      setHover(null);
    }
  }
  function end(e:ReactPointerEvent<HTMLButtonElement>,commit=false) {
    const press=gesture.current;
    if(!press || press.pointer!==e.pointerId) return;
    const target=press.active&&commit?candidate({x:e.clientX,y:e.clientY},press.card):null;
    cancel();
    if(target) onDrop(press.card.id,target);
    else if(press.active&&commit) onMiss();
  }
  function consumeClick(id:string,detail:number) {
    if(!detail || suppression.current!==id) return false;
    suppression.current='';
    return true;
  }

  return {ghost,dragged,hover,start,move,end,cancel,consumeClick,isTracking:()=>Boolean(gesture.current)};
}
