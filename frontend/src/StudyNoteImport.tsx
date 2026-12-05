import {useState} from 'react';
import type {Note} from './api';
import type {StudyCard} from './StudyMap';

export default function StudyNoteImport({notes, linked, cards, initialParent, fileHash, busy, error, submit}:{
  notes:Note[]; linked:Set<string>; cards:StudyCard[]; initialParent:string; fileHash:string;
  busy:boolean; error:string; submit:(ids:string[],parent:string)=>void;
}) {
  const [picked,setPicked]=useState<string[]>([]);
  const [parent,setParent]=useState(initialParent);
  const available=notes.filter(note=>!linked.has(note.id));
  return <form className="study-editor" onSubmit={e=>{e.preventDefault();submit(picked,parent);}}>
    <label>加入分支<select value={parent} onChange={e=>setParent(e.target.value)}>
      <option value="">专题根节点</option>
      {cards.map(card=><option key={card.id} value={card.id}>{card.title}</option>)}
    </select></label>
    <div className="study-import-tools">
      <span>已选 {picked.length} / {available.length}</span>
      <button type="button" disabled={busy||!available.length} onClick={()=>setPicked(
        picked.length===available.length?[]:available.map(note=>note.id)
      )}>{available.length>0&&picked.length===available.length?'清空选择':'全选可导入笔记'}</button>
    </div>
    <div className="study-import-notes">
      {!notes.length&&<p>这篇论文还没有阅读笔记。</p>}
      {notes.map(note=>{
        const exists=linked.has(note.id);
        return <label className="study-import-note" key={note.id}>
          <input type="checkbox" disabled={exists||busy} checked={exists||picked.includes(note.id)}
            onChange={e=>setPicked(current=>e.target.checked?[...current,note.id]:current.filter(id=>id!==note.id))}/>
          <span>
            <strong>{(note.text || note.quote || '框选区域').slice(0,220)}</strong>
            <small>{note.page?`第 ${note.page} 页`:'整篇笔记'}{note.page&&note.file_hash!==fileHash?' · 旧版 PDF':''}{exists?' · 已加入':''}</small>
          </span>
        </label>;
      })}
    </div>
    {error&&<p role="alert">{error}</p>}
    <button className="primary" disabled={busy||!picked.length}>导入所选笔记</button>
  </form>;
}
