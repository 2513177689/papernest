import {useEffect, useRef, useState} from 'react';
import {BookOpen, ChevronLeft, ChevronRight, Highlighter, Scan, Upload} from 'lucide-react';
import {api} from './api';
import type {Note, Paper, Segment} from './api';
import PdfViewport, {noteSegments} from './PdfViewport';
import type {PdfView, Position} from './PdfViewport';

export type AnnotationDraft = {kind:'text'|'area'; quote:string; segments:Segment[]};
export type Arrival = ({note:Note} | {position:Position}) & {sequence:number};

export default function StudyDocument({paper, notes, active, arrival, initial, record, initialZoom, recordZoom, select, pick, previewSource, preview, reload, areaSelection}: {
  paper:Paper; notes:Note[]; active:string; arrival?:Arrival; initial?:Position;
  record:(position:Position)=>void; select:(draft:AnnotationDraft|null)=>void; pick:(ids:string[])=>void;
  initialZoom?:number; recordZoom:(zoom:number)=>void;
  previewSource?:Note; preview:(image:string)=>void; reload:()=>Promise<void>;
  areaSelection?:Segment;
}) {
  const doc = useRef<PdfView>(null);
  const position = useRef(initial ?? {page:paper.read_page || 1, offset:paper.read_offset || 0});
  const saved = useRef('');
  const timer = useRef(0);
  const lastArrival = useRef<number | undefined>(undefined);
  const [page, setPage] = useState(position.current.page);
  const [pageInput, setPageInput] = useState(String(position.current.page));
  const [count, setCount] = useState(paper.page_count ?? 0);
  const [ready, setReady] = useState(false);
  const [zoom, setZoom] = useState(initialZoom ?? 1);
  const [mode, setMode] = useState<'text'|'area'>('text');
  const [outline, setOutline] = useState<{title:string; page:number}[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function savePosition() {
    if (!paper.pdf_hash) return;
    const {page,offset} = position.current;
    const signature = page + ':' + Math.round(offset*1000);
    if (saved.current === signature) return;
    saved.current = signature;
    void api('/papers/'+paper.id,'PATCH',{read_page:page,read_offset:offset,file_hash:paper.pdf_hash})
      .catch(()=>{if(saved.current===signature) saved.current='';});
  }
  useEffect(()=>()=>{
    clearTimeout(timer.current);
    if (timer.current) savePosition();
  },[]);
  useEffect(()=>{setPageInput(String(page));},[page]);
  useEffect(()=>{
    if (!ready || !arrival || lastArrival.current===arrival.sequence) return;
    lastArrival.current=arrival.sequence;
    if ('position' in arrival) {
      const target=arrival.position;
      doc.current?.jump(target.page,target.offset,target.left);
      return;
    }
    const entry = arrival.note;
    if (entry.file_hash !== paper.pdf_hash) return;
    const segment=noteSegments(entry)[0];
    const region=segment?.rects[0];
    if(region) doc.current?.jumpRegion(segment.page,region);
    else if(entry.quote) doc.current?.jumpText(entry.page,entry.quote);
    else if(entry.page) doc.current?.jump(entry.page);
  },[ready,arrival,paper.pdf_hash]);

  useEffect(()=>{
    if(!ready || !previewSource || previewSource.file_hash!==paper.pdf_hash) return;
    const box=noteSegments(previewSource)[0]?.rects[0];
    if(!box) return;
    let current=true;
    void doc.current?.preview(previewSource.page,box).then(image=>{if(current) preview(image);}).catch(()=>{});
    return ()=>{current=false;};
  },[ready,previewSource?.id,paper.pdf_hash]);

  function jump(target:number) {
    if(Number.isFinite(target) && count) doc.current?.jump(Math.max(1, Math.min(count,Math.floor(target))),0);
  }
  function switchMode(next:'text'|'area') {
    if (mode===next) return;
    window.getSelection()?.removeAllRanges();
    select(null);
    setMode(next);
  }
  async function obtain(file?:File) {
    setBusy(true);
    setError('');
    try {
      if(file) {
        const body=new FormData();
        body.append('file',file);
        await api('/import/pdf?paper_id='+paper.id,'POST',body);
      } else await api('/papers/'+paper.id+'/download','POST');
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取 PDF 失败。');
    } finally {setBusy(false);}
  }
  if (!paper.pdf_file) return <div className="study-no-document">
    <BookOpen size={30}/>
    <h3>为这篇论文添加 PDF</h3>
    <p>{paper.title}</p>
    <div className="row wrap">
      {paper.pdf_url && <button type="button" className="primary" disabled={busy} onClick={()=>void obtain()}>获取开放 PDF</button>}
      <label className="button"><Upload size={15}/>上传 PDF<input hidden type="file" accept=".pdf"
        disabled={busy} onChange={e=>{const file=e.target.files?.[0];if(file) void obtain(file);}}/></label>
    </div>
    {busy && <p role="status">正在获取 PDF…</p>}
    {error && <p role="alert">{error}</p>}
  </div>;

  return <>
    <div className="study-document-toolbar">
      <div className="study-control-group">
        <button type="button" aria-label="上一页" disabled={page<=1} onClick={()=>jump(page-1)}><ChevronLeft size={17}/></button>
        <form className="study-pages" onSubmit={e=>{e.preventDefault();jump(Number(pageInput));}}>
          <input value={pageInput} aria-label="PDF 页码" inputMode="numeric" onChange={e=>setPageInput(e.target.value)}/>
          <span>/ {count || '—'}</span>
        </form>
        <button type="button" aria-label="下一页" disabled={!count||page>=count} onClick={()=>jump(page+1)}><ChevronRight size={17}/></button>
      </div>
      <select aria-label="PDF 缩放" value={zoom} onChange={e=>{const next=Number(e.target.value);setZoom(next);recordZoom(next);}}>
        <option value={.8}>80%</option><option value={1}>适应宽度</option><option value={1.25}>125%</option>
        <option value={1.5}>150%</option><option value={2}>200%</option><option value={2.5}>250%</option>
      </select>
      {outline.length>0 && <select aria-label="PDF 目录" value="" onChange={e=>{
        if(e.target.value!=='') jump(outline[Number(e.target.value)].page);
      }}><option value="">目录</option>{outline.map((entry,i)=><option key={i} value={i}>{entry.title}</option>)}</select>}
      <div className="study-control-group study-mark-tools" aria-label="摘录工具">
        <button type="button" aria-pressed={mode==='text'} onClick={()=>switchMode('text')} title="选择文字后摘录">
          <Highlighter size={15}/>划词
        </button>
        <button type="button" aria-pressed={mode==='area'} onClick={()=>switchMode('area')} title="拖动画框摘录图、表或公式">
          <Scan size={15}/>框选
        </button>
      </div>
    </div>
    <PdfViewport ref={doc} file={'/api/papers/'+paper.id+'/pdf'} initial={position.current}
      zoom={zoom} notes={notes} activeNote={active} areaMode={mode==='area'} areaSelection={areaSelection}
      onArea={segment=>select(segment?{kind:'area',quote:'',segments:[segment]}:null)}
      onPosition={next=>{
        position.current=next;
        record(next);
        setPage(next.page);
        clearTimeout(timer.current);
        timer.current=window.setTimeout(()=>{timer.current=0;savePosition();},400);
      }} onSelection={selection=>select(selection?{kind:'text',quote:selection.quote,segments:selection.segments}:null)}
      onPickNotes={pick} onOutline={setOutline} onCount={total=>{setCount(total);setReady(true);}} onScroll={()=>{}}/>
  </>;
}
