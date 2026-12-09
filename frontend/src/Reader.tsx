import {SharePaper} from './Groups';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {ArrowLeft, BookOpen, ChevronLeft, ChevronRight, Download, GitBranch, Highlighter, Languages, LoaderCircle, Maximize2, Minimize2, NotebookPen, PanelRight, PanelRightClose, PanelRightOpen, X} from 'lucide-react';
import {api, safeUrl,apiBase,hasFeature} from './api';
import type {Note, Paper, Summary} from './api';
import PdfViewport, {noteSegments} from './PdfViewport';
import type {PdfView, Position, SelectedText} from './PdfViewport';
import ReadingMarkdown from './ReadingMarkdown';
import {MindMaps, RelatedPapers} from './ResearchTools';

type Props = {id:string; directionId:string; initialNote?:string; initialAnchor?:{page:number;quote:string;hash:string}; autoTranslate?:boolean; back:()=>void; notify:(text:string)=>void; courses:(query:string)=>void; openStudy:(paper:Paper)=>void};
const colors = {mint:'薄荷绿', sky:'雾蓝', lavender:'淡紫', rose:'蔷薇粉', amber:'杏黄'};
function Palette({value, change}:{value:string; change:(v:string)=>void}) {
  return <div className="ink-palette" aria-label="标注颜色">{Object.entries(colors).map(([key,label]) =>
    <button type="button" key={key} data-color={key} aria-label={label} title={label} aria-pressed={key===value} onClick={()=>change(key)}/>)}</div>;
}
const preferredTab = () => localStorage.getItem('papernest-reader-tab') === 'notes' ? 'notes' : 'summary';
const PANEL_MIN = 260;
const savedPanel = () => Math.max(PANEL_MIN, Number(localStorage.getItem('papernest-reader-panel')) || 380);
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。';

export default function Reader({id, directionId, initialNote, initialAnchor, autoTranslate = true, back, notify, courses, openStudy}: Props) {
  const [paper, setPaper] = useState<Paper>();
  const [notes, setNotes] = useState<Note[]>([]);
  const [tab, setTab] = useState(initialNote ? 'notes' : preferredTab);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [count, setCount] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [textMode, setTextMode] = useState(false);
  const [outline, setOutline] = useState<{title:string; page:number}[]>([]);
  const [find, setFind] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [ink,setInk] = useState('mint');
  const [editing,setEditing] = useState('');
  const [composing,setComposing] = useState(false);
  const [editText,setEditText] = useState('');
  const [editInk,setEditInk] = useState('mint');
  const [activeNote, setActiveNote] = useState('');
  const [overlapping, setOverlapping] = useState<string[]>([]);
  const [panelOpen, setPanelOpen] = useState(Boolean(initialNote));
  const [panelWidth, setPanelWidth] = useState(savedPanel);
  const [panelHidden, setPanelHidden] = useState(() => localStorage.getItem('papernest-reader-panel-hidden') === '1');
  const [fullscreen, setFullscreen] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  /** 拖动分隔条调整侧栏宽度：PDF 区域最少留 28%，侧栏最少 260px */
  function resizePanel(clientX: number) {
    const box = grid.current?.getBoundingClientRect();
    if (!box) return;
    setPanelWidth(Math.round(Math.min(box.width * .72, Math.max(PANEL_MIN, box.right - clientX))));
  }
  useEffect(() => {localStorage.setItem('papernest-reader-panel', String(panelWidth));}, [panelWidth]);
  useEffect(() => {localStorage.setItem('papernest-reader-panel-hidden', panelHidden ? '1' : '0');}, [panelHidden]);
  useEffect(() => {
    const change = () => setFullscreen(document.fullscreenElement === shell.current);
    document.addEventListener('fullscreenchange', change);
    return () => document.removeEventListener('fullscreenchange', change);
  }, []);
  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void shell.current?.requestFullscreen?.().catch(() => setError('浏览器不允许全屏，可以按 F11。'));
  }
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<Summary>();
  const [relations, setRelations] = useState(false);
  const [openedMap, setOpenedMap] = useState(false);
  const [selection, setSelection] = useState<SelectedText | null>(null);
  const [translation, setTranslation] = useState<{key:string; text?:string; error?:string}>();
  const [floatAt, setFloatAt] = useState<{left:number; top:number}>();

  const [shareBody,setShareBody]=useState('');
  const [shareAnchor,setShareAnchor]=useState<{page:number;quote:string;hash:string}>();
  const pendingAnchor=useRef(initialAnchor);
  const viewer = useRef<PdfView>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const noteEditor = useRef<HTMLTextAreaElement>(null);
  const nextNote = useRef(initialNote || '');
  const flash = useRef(0);
  const saveTimer = useRef(0);
  const scrollPosition = useRef<Position>({page:1, offset:0});
  const savedPosition = useRef('');
  const requests = useRef(new Map<string, Promise<Summary>>());
  const requestVersion = useRef(0);
  const floatSelection = useRef<SelectedText | null>(null);
  const documentHash = useRef('');

  async function refresh() {
    const [article, entries] = await Promise.all([api<Paper>('/papers/' + id), api<Note[]>('/notes?paper_id=' + id)]);
    if (documentHash.current !== (article.pdf_hash || '-')) {
      documentHash.current = article.pdf_hash || '-';
      scrollPosition.current = {page:article.read_page || 1, offset:article.read_offset || 0};
      savedPosition.current = '';
      setPage(scrollPosition.current.page);
      setPageInput(String(scrollPosition.current.page));
      setCount(article.page_count || 0);
      setOutline([]);
      setTextMode(false);
      updateSelection(null);
    }
    setPaper(article);
    setNotes(entries);
  }
  useEffect(() => {
    void refresh().catch(e => setError(errorText(e)));
    return () => {
      clearTimeout(flash.current);
      clearTimeout(saveTimer.current);
      if (documentHash.current && documentHash.current !== '-') flushPosition();
      requestVersion.current++;
    };
  }, [id]);
  useEffect(() => {setPageInput(String(page));}, [page]);

  function flushPosition() {
    const position = scrollPosition.current;
    const rounded = Math.round(position.offset * 1000) / 1000;
    const signature = position.page + ':' + rounded;
    if (signature === savedPosition.current) return;
    savedPosition.current = signature;
    void api('/papers/' + id, 'PATCH', {read_page:position.page, read_offset:rounded, file_hash:documentHash.current})
      .catch(() => {if (savedPosition.current===signature) savedPosition.current = '';});
  }
  function markPosition(position: Position) {
    scrollPosition.current = position;
    setPage(position.page);
    clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(flushPosition,350);
  }
  function navigate(target: number, offset = 0) {
    if (!count || !Number.isFinite(target)) return;
    viewer.current?.jump(Math.max(1, Math.min(Math.floor(target), count)), offset);
  }
  function chooseTab(name: string) {
    setTab(name);
    if (name === 'mindmap') setOpenedMap(true);
    setPanelOpen(true);
    if (name === 'summary' || name === 'notes') localStorage.setItem('papernest-reader-tab', name);
  }
  function selectNote(entry: Note, jump: boolean) {
    setActiveNote(entry.id);
    setOverlapping([]);
    chooseTab('notes');
    if (jump && entry.file_hash === paper?.pdf_hash) {
      const segment = noteSegments(entry)[0];
      if (segment) navigate(segment.page, Math.max(0, (segment.rects[0]?.y ?? 0) - .14));
    }
    clearTimeout(flash.current);
    flash.current = window.setTimeout(() => setActiveNote(''), 1800);
  }
  useLayoutEffect(() => {
    if (tab !== 'notes' || !activeNote) return;
    const content = side.current;
    const entry = document.getElementById('note-' + activeNote);
    if (content && entry) {
      content.scrollTop += entry.getBoundingClientRect().top - content.getBoundingClientRect().top - 12;
    }
  }, [tab, activeNote, panelOpen]);
  function ready(n: number) {
    setCount(n);
    if(pendingAnchor.current && pendingAnchor.current.hash===paper?.pdf_hash){const a=pendingAnchor.current;pendingAnchor.current=undefined;viewer.current?.jumpText(a.page,a.quote);}
    if (nextNote.current) {
      const entry = notes.find(value => value.id === nextNote.current);
      nextNote.current = '';
      if (entry) {
        chooseTab('notes');
        setActiveNote(entry.id);
        if (entry.file_hash === paper?.pdf_hash) {
          const segment = noteSegments(entry)[0];
          if (segment) viewer.current?.jump(segment.page, Math.max(0, (segment.rects[0]?.y ?? 0) - .14));
        }
      }
    }
  }

  async function action(name: string, execute: () => Promise<void>) {
    if (busy) return;
    setBusy(name);
    setError('');
    try {await execute();} catch (err) {setError(errorText(err));} finally {setBusy('');}
  }
  function positionFloat() {
    const selected = floatSelection.current;
    const rect = selected ? viewer.current?.anchor(selected.anchor) : null;
    if (!rect) {setFloatAt(undefined); return;}
    const maxWidth = Math.min(380, window.innerWidth - 20);
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - maxWidth - 10));
    const height = toolbar.current?.offsetHeight ?? 140;
    const top = rect.bottom + height + 15 <= window.innerHeight
      ? rect.bottom + 8 : Math.max(8, rect.top - height - 8);
    setFloatAt(saved => saved?.top === top && saved.left === left ? saved : {left, top});
  }
  const selectionKey = (item: SelectedText) => [documentHash.current, item.segments.map(s => s.page).join(','), item.quote].join(':');

  async function translate(item: SelectedText, retry = false) {
    const key = selectionKey(item);
    const version = ++requestVersion.current;
    setTranslation({key});
    try {
      if (retry) requests.current.delete(key);
      const pending = requests.current.get(key) ?? api<Summary>('/papers/' + id + '/ask', 'POST', {
        action:'translate', text:item.quote, page:item.segments[0].page, pages:item.segments.map(s => s.page),
        file_hash:documentHash.current,
      });
      requests.current.set(key, pending);
      const result = await pending;
      if (requests.current.size > 50) requests.current.delete(requests.current.keys().next().value!);
      if (version === requestVersion.current) setTranslation({key, text:result.text});
    } catch (err) {
      requests.current.delete(key);
      if (version === requestVersion.current) setTranslation({key, error:errorText(err)});
    }
  }
  function updateSelection(item: SelectedText | null) {
    const previous = floatSelection.current;
    floatSelection.current = item;
    setSelection(item);
    positionFloat();
    if (!item || !previous || selectionKey(item) !== selectionKey(previous)) {
      requestVersion.current++;
      setTranslation(undefined);
      if (item && autoTranslate) void translate(item);
    }
  }
  useLayoutEffect(() => {if (selection) positionFloat();}, [selection, translation]);
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {if (e.key === 'Escape') updateSelection(null);};
    window.addEventListener('keydown', keydown);
    window.addEventListener('resize', positionFloat);
    return () => {window.removeEventListener('keydown', keydown); window.removeEventListener('resize', positionFloat);};
  }, []);

  async function ask(actionName: string, text: string) {
    await action(actionName, async () => {
      const result = await api<Summary>('/papers/' + id + '/ask', 'POST', {action:actionName, text, page});
      setAnswer(result);
      chooseTab('chat');
    });
  }
  async function saveNote(highlight: boolean) {
    const selected = selection;
    await action('note', async () => {
      const entry = await api<Note>('/notes', 'POST', {
        paper_id:id, color:ink, text:highlight ? '' : note, quote:selected?.quote || '',
        page:selected?.segments[0].page ?? page, segments:selected?.segments.map(segment=>textMode?{...segment,rects:[]}:segment) ?? [],
        file_hash:paper?.pdf_hash || '',
      });
      if (!highlight) {setNote('');setComposing(false);}
      updateSelection(null);
      window.getSelection()?.removeAllRanges();
      await refresh();
      selectNote(entry, false);
      notify(highlight ? '已保存高亮' : '已保存笔记');
    });
  }
  function summary(result: Summary) {
    return <><div className="meta"><span className="pill">{result.basis}</span><span>{result.provider} · {result.model}</span></div>
      <ReadingMarkdown text={result.text} pageCount={count} onPage={navigate}/></>;
  }

  if (!paper) return <div className="empty">{error || '正在打开论文…'}</div>;
  const findPages = find.trim() ? (paper.pages ?? []).filter(p => p.text.toLowerCase().includes(find.trim().toLowerCase())) : [];
  const matchingNotes = notes.filter(n => n.file_hash === paper.pdf_hash);
  const sortedNotes = [...notes].sort((a, b) => a.page - b.page || (noteSegments(a)[0]?.rects[0]?.y ?? 0) - (noteSegments(b)[0]?.rects[0]?.y ?? 0));
  const shownTranslation = selection && translation?.key === selectionKey(selection) ? translation : undefined;
  return <div className="reader" ref={shell}>
    <header className="reader-heading">
      <button className="icon-button" onClick={back} aria-label="返回"><ArrowLeft size={19}/></button>
      <div><h2 title={paper.title}>{paper.title}</h2></div>
      <button onClick={() => action('save', async () => {await api('/papers/' + id, 'PATCH', {saved:!paper.saved}); await refresh();})}>{paper.saved ? '已收藏' : '收藏论文'}</button>
    </header>
    <div className="reader-bar">
      <div className="row">
        <button className="icon-button" disabled={page <= 1} onClick={() => navigate(page - 1)} aria-label="上一页"><ChevronLeft size={16}/></button>
        <form className="page-number" onSubmit={e => {e.preventDefault(); navigate(Number(pageInput));}}>
          <input aria-label="跳转页码" value={pageInput} onChange={e => setPageInput(e.target.value)} inputMode="numeric"/>
          <span>/ {count || '—'}</span>
        </form>
        <button className="icon-button" disabled={!count || page >= count} onClick={() => navigate(page + 1)} aria-label="下一页"><ChevronRight size={16}/></button>
        <select aria-label="缩放比例" value={zoom} onChange={e => setZoom(Number(e.target.value))}>
          <option value={1}>适应宽度</option><option value={.8}>80%</option><option value={1.25}>125%</option><option value={1.5}>150%</option>
          <option value={1.75}>175%</option><option value={2}>200%</option>
        </select>
        <button onClick={() => {setTextMode(!textMode); updateSelection(null);}}>{textMode ? 'PDF 原文' : '文字阅读'}</button>
        <button className="mobile-panel" onClick={() => {setPanelOpen(!panelOpen); updateSelection(null);}}><PanelRight size={15}/>阅读侧栏</button>
        <button className="desktop-panel" aria-pressed={panelHidden} onClick={() => setPanelHidden(!panelHidden)} title={panelHidden ? '显示 AI 解读、问答和笔记' : '收起侧栏，PDF 占满宽度'}>
          {panelHidden ? <PanelRightOpen size={15}/> : <PanelRightClose size={15}/>}{panelHidden ? '展开侧栏' : '收起侧栏'}</button>
        <button onClick={toggleFullscreen} title={fullscreen ? '退出全屏（Esc）' : '全屏阅读'}>{fullscreen ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}{fullscreen ? '退出全屏' : '全屏'}</button>
      </div>
      <div className="row">
        <select aria-label="阅读状态" value={paper.status} onChange={e => action('status', async () => {
          await api('/papers/' + id, 'PATCH', {status:e.target.value, saved:true}); await refresh();
        })}>{['未读', '稍后读', '正在读', '已读'].map(value => <option key={value}>{value}</option>)}</select>
        {paper.pdf_file && <a className="button" href={apiBase()+'/papers/' + id + '/pdf'} target="_blank" rel="noreferrer"><Download size={15}/>另存 PDF</a>}
        <button onClick={() => openStudy(paper)}><GitBranch size={15}/>专题导图</button>
        <button onClick={() => setRelations(true)}>文献图谱</button>
      </div>
    </div>
    {error && <div className="alert" role="alert">{error}<button className="icon-button" onClick={() => setError('')} aria-label="关闭提示"><X size={16}/></button></div>}
    <div ref={grid} className={'reading-grid' + (panelHidden ? ' panel-hidden' : '')} style={{'--reader-panel-width':panelWidth + 'px'} as React.CSSProperties}>
      <section className="document-pane">
        <div className="row pdf-search">
          <input placeholder="搜索全文关键词" aria-label="搜索全文关键词" value={find} onChange={e => setFind(e.target.value)}/>
          {find.trim() && <select aria-label="搜索结果页" value="" onChange={e => navigate(Number(e.target.value))}><option value="">命中 {findPages.length} 页</option>{findPages.map(p => <option key={p.page} value={p.page}>第 {p.page} 页</option>)}</select>}
          {outline.length > 0 && <select aria-label="论文目录" value="" onChange={e => {if (e.target.value) navigate(outline[Number(e.target.value)].page);}}><option value="">章节目录</option>{outline.map((item, i) => <option key={i} value={i}>{item.title}</option>)}</select>}
        </div>
        {!paper.pdf_file
          ? <div className="empty"><BookOpen size={36}/><h3>保存全文，开始阅读</h3><div className="row">
            <button className="primary" disabled={!!busy || !paper.pdf_url} onClick={() => action('download', async () => {await api('/papers/' + id + '/download', 'POST'); await refresh();})}>{busy === 'download' ? '下载中…' : '获取开放 PDF'}</button>
            <label className="button">上传 PDF<input type="file" accept=".pdf" hidden onChange={e => {
              const file = e.target.files?.[0];
              if (file) void action('upload', async () => {const form = new FormData(); form.append('file', file); await api('/import/pdf?paper_id=' + id, 'POST', form); await refresh();});
            }}/></label>
            {paper.url && <a href={safeUrl(paper.url)} target="_blank" rel="noreferrer">论文来源 ↗</a>}
          </div></div>
          : <PdfViewport key={paper.pdf_hash} ref={viewer} file={apiBase()+'/papers/' + id + '/pdf'} initial={scrollPosition.current}
            zoom={zoom} extracted={textMode ? paper.pages : undefined} notes={matchingNotes} activeNote={activeNote}
            onPosition={markPosition} onSelection={updateSelection} onOutline={setOutline} onCount={ready}
            onPickNotes={ids => {
              if (ids.length > 1) {chooseTab('notes'); setOverlapping(ids); return;}
              const entry = notes.find(n => n.id === ids[0]);
              if (entry) selectNote(entry, false);
            }} onScroll={positionFloat}/>}
        {paper.scanned && <div className="caption muted">此文件缺少可选文字，需要先 OCR。</div>}
        {paper.pdf_version && paper.version !== paper.pdf_version && <div className="caption muted">本地 PDF 与最新元数据版本不同。</div>}
      </section>
      <div className="reader-divider" role="separator" aria-orientation="vertical" aria-label="拖动调整 PDF 和侧栏的宽度，双击恢复默认" tabIndex={0}
        aria-valuenow={panelWidth} aria-valuemin={PANEL_MIN} title="拖动调整宽度，双击恢复默认"
        onPointerDown={e => {if (e.button === 0) {e.currentTarget.setPointerCapture(e.pointerId); e.currentTarget.classList.add('dragging');}}}
        onPointerMove={e => {if (e.currentTarget.hasPointerCapture(e.pointerId)) resizePanel(e.clientX);}}
        onPointerUp={e => e.currentTarget.classList.remove('dragging')} onLostPointerCapture={e => e.currentTarget.classList.remove('dragging')}
        onDoubleClick={() => setPanelWidth(380)}
        onKeyDown={e => {if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {e.preventDefault();
          const box = grid.current?.getBoundingClientRect();
          setPanelWidth(width => Math.round(Math.min((box?.width ?? 1200) * .72, Math.max(PANEL_MIN, width + (e.key === 'ArrowLeft' ? 32 : -32)))));}}}/>
      <aside className={'assistant-pane' + (panelOpen ? ' mobile-open' : '')} aria-label="阅读侧栏">
        <div className="panel-toolbar">
          <div className="tabs">{[['summary','AI 解读'],['chat','问答'],['notes','笔记 ' + notes.length],['mindmap','思维导图']].map(([key,label]) =>
            <button key={key} className={tab === key ? 'active' : ''} onClick={() => chooseTab(key)}>{label}</button>)}</div>
          <button className="icon-button mobile-panel" aria-label="关闭阅读侧栏" onClick={() => setPanelOpen(false)}><X size={16}/></button>
        </div>
        <div className="assistant-content" ref={side} tabIndex={0} aria-label="阅读侧栏内容">
          {busy && <div className="busy"><LoaderCircle className="spin" size={16}/>正在处理，请稍候…</div>}
          {tab === 'summary' && <>
            <div className="row"><button className="primary" disabled={!!busy} onClick={() => action('summary', async () => {await api('/papers/' + id + '/summary', 'POST', {direction_id:directionId}); await refresh();})}>生成概览</button>
              <button disabled={!!busy || !paper.pdf_file} onClick={() => action('deep', async () => {await api('/papers/' + id + '/summary', 'POST', {deep:true, direction_id:directionId}); await refresh();})}>深入解读</button></div>
            {paper.deep_summary || paper.summary ? summary((paper.deep_summary ?? paper.summary)!) :
              <div className="assistant-empty"><h3>作者摘要</h3><div className="abstract">{paper.abstract || paper.curation || '暂无摘要。'}</div></div>}
            <div className="prerequisites"><h3>前置知识</h3><div className="tags">{paper.tags.slice(0,6).map(tag => <button key={tag} onClick={() => courses(tag)}>{tag} ↗</button>)}</div>
              <button className="text-button" disabled={!!busy} onClick={() => ask('concepts','这篇论文需要哪些前置知识？')}>让 AI 梳理前置知识</button></div>
          </>}
          {tab === 'chat' && <>
            {answer && summary(answer)}
            <form onSubmit={e => {e.preventDefault(); void ask('question', question);}}>
              <textarea value={question} onChange={e => setQuestion(e.target.value)} placeholder="对第几页有什么疑问？" aria-label="论文问题"/>
              <button className="primary" disabled={!!busy || !question.trim()}>发送问题</button>
            </form>
          </>}
          {tab === 'notes' && <>
            {overlapping.length > 0 && <div className="note-choices"><strong>选择重叠的笔记</strong>{overlapping.map(id => {
              const entry = notes.find(n => n.id === id);
              return entry && <button key={id} onClick={() => selectNote(entry, false)}>{(entry.text || entry.quote || '第 '+entry.page+' 页框选').slice(0, 85)}</button>;
            })}</div>}
            {composing ? <div className="note-compose">
              {selection && <blockquote className="note-excerpt">{selection.quote}</blockquote>}
              <textarea ref={noteEditor} value={note} onChange={e=>setNote(e.target.value)} placeholder="写下你的想法…" aria-label="阅读笔记"/>
              <Palette value={ink} change={setInk}/>
              <div className="row"><button className="primary" disabled={!!busy || !note.trim()} onClick={()=>saveNote(false)}>保存笔记</button><button onClick={()=>setComposing(false)}>收起</button></div>
            </div> : <button className="text-button" onClick={()=>setComposing(true)}><NotebookPen size={15}/>写笔记</button>}
            <div className="note-list">{sortedNotes.map(entry => <article id={'note-'+entry.id} data-color={entry.color || 'mint'} className={'compact-note'+(entry.id===activeNote?' note-active':'')} key={entry.id}>
              {editing===entry.id ? <div className="note-compose">
                <textarea aria-label="编辑笔记正文" value={editText} onChange={e=>setEditText(e.target.value)}/>
                <Palette value={editInk} change={setEditInk}/>
                <div className="row"><button disabled={!!busy} onClick={()=>action('edit-note',async()=>{
                  await api('/notes/'+entry.id,'PATCH',{text:editText,color:editInk});await refresh();setEditing('');
                })}>保存修改</button><button onClick={()=>setEditing('')}>取消</button>
                <button className="text-button danger" onClick={()=>action('delete-note',async()=>{await api('/notes/'+entry.id,'DELETE');await refresh();setEditing('');})}>删除</button></div>
              </div> : <>
                <button className="note-jump" onClick={()=>selectNote(entry,true)}>
                  <small>{entry.file_hash && entry.file_hash!==paper.pdf_hash?'其他版本':entry.page?'第 '+entry.page+' 页 ↗':'自由笔记'}</small>
                  {entry.text && <b>{entry.text}</b>}{entry.quote && <span className="note-excerpt">{entry.quote}</span>}
                  {entry.kind==='area' && <span className="note-excerpt">框选区域</span>}
                </button>
                {hasFeature('groups')&&entry.quote&&entry.file_hash===paper.pdf_hash&&<button className="text-button" onClick={()=>{setShareBody(entry.text);setShareAnchor({page:entry.page,hash:entry.file_hash,quote:entry.quote});}}>分享这条笔记</button>}
                <button className="note-edit"  aria-label="编辑笔记" onClick={()=>{setEditing(entry.id);setEditText(entry.text);setEditInk(entry.color || 'mint');}}>编辑</button>
              </>}
            </article>)}</div>
          </>}
          {openedMap && <div hidden={tab !== 'mindmap'}><MindMaps paper={paper} onPage={(target,quote) => {
            viewer.current?.jumpText(target,quote);
            setPanelOpen(false);
          }}/></div>}
        </div>
      </aside>
    </div>
    {shareAnchor && <SharePaper paper={paper} anchor={shareAnchor} initialBody={shareBody} close={()=>setShareAnchor(undefined)}/>}
    {relations && <RelatedPapers paper={paper} close={() => setRelations(false)}/>}
    {selection && floatAt && !relations && <div className="selection-float" ref={toolbar} style={floatAt} aria-label="选区翻译" onPointerDown={e => e.preventDefault()}>
      <div className="row spread"><strong><Languages size={14}/> 中文译文</strong><button className="icon-button" onClick={() => updateSelection(null)} aria-label="关闭划词翻译"><X size={15}/></button></div>
      {shownTranslation && <div className="translation-output" role="status">
        {shownTranslation.text ? <ReadingMarkdown text={shownTranslation.text}/> : shownTranslation.error || '正在翻译…'}
      </div>}
      <Palette value={ink} change={setInk}/>
      <div className="row">
        {(!shownTranslation || shownTranslation.error) && <button onClick={() => translate(selection, Boolean(shownTranslation?.error))}>{shownTranslation?.error ? '重试' : '翻译'}</button>}
        <button disabled={!!busy} onClick={() => saveNote(true)}><Highlighter size={15}/>高亮保存</button>
        <button onClick={() => {setComposing(true);chooseTab('notes'); requestAnimationFrame(() => noteEditor.current?.focus({preventScroll:true}));}}><NotebookPen size={15}/>记笔记</button>
        {hasFeature('groups')&&<button onClick={()=>{setShareBody('');setShareAnchor({hash:paper.pdf_hash,page:selection.segments[0].page,quote:selection.quote});updateSelection(null);}}>小组讨论</button>}
        <button disabled={!!busy} onClick={() => {void ask('explain', selection.quote);updateSelection(null);}}>术语解释</button>
      </div>
    </div>}
  </div>;
}
