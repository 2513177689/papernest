import {useEffect, useRef, useState} from 'react';
import {BookOpen, Languages} from 'lucide-react';
import {api} from './api';
import type {Summary} from './api';
import type {AnnotationDraft} from './StudyDocument';
import ReadingMarkdown from './ReadingMarkdown';

const labels = {translate:'中文译文', explain:'术语解释'};
type Action = keyof typeof labels;

export default function StudySelectionTools({paperId, fileHash, draft, autoTranslate, attached, attach}:{
  paperId:string; fileHash:string; draft:AnnotationDraft; autoTranslate:boolean; attached:string; attach:(text:string)=>void;
}) {
  const [action,setAction]=useState<Action>();
  const [responses,setResponses]=useState<Partial<Record<Action,Summary>>>({});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const started=useRef(false);
  const result=action?responses[action]:undefined;
  const addition=result&&action?`**${labels[action]}**\n\n${result.text}`:'';

  async function read(next:Action) {
    setAction(next);
    setError('');
    if(responses[next]) return;
    setBusy(true);
    try {
      const pages=draft.segments.map(segment=>segment.page);
      const answer=await api<Summary>('/papers/'+paperId+'/ask','POST',{
        action:next,text:draft.quote,page:pages[0],pages,file_hash:fileHash,
      });
      setResponses(previous=>({...previous,[next]:answer}));
    } catch(err) {
      setError(err instanceof Error ? err.message : '处理选文失败，请重试。');
    } finally {setBusy(false);}
  }
  useEffect(()=>{
    if(!autoTranslate || started.current) return;
    started.current=true;
    void read('translate');
  },[autoTranslate]);

  return <div className="study-selection-tools">
    <div className="row">
      <button type="button" disabled={busy} aria-pressed={action==='translate'} onClick={()=>void read('translate')}><Languages size={14}/>翻译</button>
      <button type="button" disabled={busy} aria-pressed={action==='explain'} onClick={()=>void read('explain')}><BookOpen size={14}/>术语解释</button>
    </div>
    {busy&&<small role="status">正在生成{action&&labels[action]}…</small>}
    {error&&<small role="alert">{error}</small>}
    {result&&<div className="study-selection-result">
      <ReadingMarkdown text={result.text}/>
      {result.basis&&<small>{result.basis}</small>}
      <label><input type="checkbox" checked={attached===addition}
        onChange={e=>attach(e.target.checked?addition:'')}/>将{action&&labels[action]}随摘录保存</label>
    </div>}
  </div>;
}
