import {useLayoutEffect, useRef} from 'react';
import {Check, Star, X} from 'lucide-react';

const colors = {jade:'青绿',blue:'蓝色',violet:'紫色',amber:'琥珀',rose:'玫红',slate:'灰蓝'} as const;
const shapes = {square:'直角',rounded:'圆角',pill:'胶囊'} as const;
const emphases = {standard:'普通',filled:'色块',key:'重点'} as const;
type Options = {color:typeof colors; shape:typeof shapes; emphasis:typeof emphases};
export type StudyNodeStyle = {[K in keyof Options]?: keyof Options[K]};

export default function StudyNodeAppearance({title, anchor, value, setValue, close, save, busy}:{
  title:string; anchor:HTMLButtonElement; value:StudyNodeStyle; busy:boolean;
  setValue:(value:StudyNodeStyle)=>void; close:()=>void; save:()=>void;
}) {
  const panel=useRef<HTMLFormElement>(null);
  useLayoutEffect(()=>{
    const form=panel.current;
    if(!form) return;
    function position() {
      const target=anchor.getBoundingClientRect();
      const bounds=form!.getBoundingClientRect();
      const right=target.right+10;
      const left=right+bounds.width+12<=window.innerWidth ? right : target.left-bounds.width-10;
      form!.style.left=Math.max(8,Math.min(left,window.innerWidth-bounds.width-8))+'px';
      form!.style.top=Math.max(8,Math.min(target.top,window.innerHeight-bounds.height-8))+'px';
    }
    form.showPopover();
    position();
    window.addEventListener('resize',position);
    return ()=>window.removeEventListener('resize',position);
  },[anchor]);

  function closeAndFocus() {
    close();
    anchor.focus({preventScroll:true});
  }
  return <form ref={panel} popover="auto" className="study-appearance" role="dialog" aria-label="节点样式"
    onToggle={e=>{if(e.newState==='closed') close();}}
    onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();closeAndFocus();}}}
    onSubmit={e=>{e.preventDefault();save();}}>
    <header><div><strong>节点样式</strong><small title={title}>{title}</small></div>
      <button type="button" aria-label="关闭样式" onClick={closeAndFocus}><X size={16}/></button>
    </header>
    <fieldset disabled={busy}>
      <legend>颜色</legend>
      <div className="study-appearance-colors">
        <button type="button" className="study-auto-color" aria-pressed={!value.color}
          onClick={()=>{const {color,...rest}=value;setValue(rest);}}>自动</button>
        {(Object.keys(colors) as (keyof typeof colors)[]).map(color=><button type="button" key={color}
          className="study-swatch" data-node-tone={color} title={colors[color]} aria-label={colors[color]}
          aria-pressed={value.color===color} onClick={()=>setValue({...value,color})}>
          {value.color===color&&<Check size={13}/>}
        </button>)}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>形状</legend>
      <div className="study-appearance-options">
        {(Object.keys(shapes) as (keyof typeof shapes)[]).map(shape=><button type="button" key={shape}
          aria-pressed={(value.shape??'rounded')===shape} onClick={()=>setValue({...value,shape})}>{shapes[shape]}</button>)}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>强调</legend>
      <div className="study-appearance-options">
        {(Object.keys(emphases) as (keyof typeof emphases)[]).map(emphasis=><button type="button" key={emphasis}
          aria-pressed={(value.emphasis??'standard')===emphasis} onClick={()=>setValue({...value,emphasis})}>
          {emphasis==='key'&&<Star size={13}/>} {emphases[emphasis]}
        </button>)}
      </div>
    </fieldset>
    <footer>
      <button type="button" disabled={busy} onClick={()=>setValue({})}>恢复默认</button>
      <button type="submit" className="primary" disabled={busy}>{busy?'保存中…':'应用'}</button>
    </footer>
  </form>;
}
