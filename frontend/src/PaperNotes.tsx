import {apiBase} from './api';
import {ArrowUpRight, ChevronRight, NotebookPen} from 'lucide-react';
import type {Note} from './api';

export default function PaperNotes({notes,open}:{notes:Note[];open:(note:Note)=>void}) {
  const groups=new Map<string,Note[]>();
  for (const note of notes) {
    const group=groups.get(note.paper_id);
    if (group) group.push(note);
    else groups.set(note.paper_id,[note]);
  }
  return <>
    <div className="page-heading"><div><h1>阅读笔记</h1><p>{groups.size} 篇论文 · {notes.length} 条笔记</p></div>
      <a className="button" href={apiBase()+'/export/notes'}>导出 Markdown</a></div>
    {Array.from(groups,([paperId,entries])=><details key={paperId} className="paper-notebook">
      <summary><ChevronRight size={17}/><strong>{entries[0].paper_title || '未命名论文'}</strong><span>{entries.length} 条笔记</span></summary>
      <ul>{entries.map(n=><li key={n.id}><button onClick={()=>open(n)} data-color={n.color || 'mint'}>
        <small>{n.page>0?'第 '+n.page+' 页':'自由笔记'} · {n.created.slice(0,10)} <ArrowUpRight size={13}/></small>
        {n.text&&<b>{n.text}</b>}{n.quote&&<q>{n.quote}</q>}{n.kind==='area'&&<span>框选区域</span>}
      </button></li>)}</ul>
    </details>)}
    {!notes.length&&<div className="empty"><NotebookPen size={32}/><h3>还没有阅读笔记</h3><p>阅读时选中文字，保存高亮或记下笔记。</p></div>}
  </>;
}
