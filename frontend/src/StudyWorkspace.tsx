import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {CSSProperties, ReactNode} from 'react';
import {ArrowLeft, BookOpen, ChevronRight, FileText, GitBranch, Highlighter, Link2, LoaderCircle, Maximize2, Minimize2, NotebookPen, Pencil, Plus, Scan, Search, SplitSquareHorizontal, Trash2, X} from 'lucide-react';
import {api,apiBase,safeUrl} from './api';
import type {Note, Paper} from './api';
import type {Position} from './PdfViewport';
import StudyDocument from './StudyDocument';
import type {AnnotationDraft, Arrival} from './StudyDocument';
import StudyMap from './StudyMap';
import type {CardDrop, StudyCard, StudyFocus} from './StudyMap';
import type {StudyNodeStyle} from './StudyNodeAppearance';
import StudyNoteImport from './StudyNoteImport';
import StudySelectionTools from './StudySelectionTools';
import ReadingMarkdown from './ReadingMarkdown';
import './study.css';

export type StudyEntry = {paper?:Paper; collection?:string};
type Overview = {id:string; name:string; paper_ids:string[]; updated:string};
type ListedBoard = Overview & {card_count:number; example?:string};
type StudyExample = {id:string; name:string; description:string; paper_count:number; card_count:number; installed:boolean};
type Missing = {id:string; label:string; title:string; url:string; reason?:string};
type Board = Overview & {papers:Pick<Paper,'id'|'title'|'pdf_hash'|'pdf_file'>[]; cards:StudyCard[]; root_style?:StudyNodeStyle; detached_note_ids?:string[]; selected?:string; example?:string; imported_count?:number; missing?:Missing[]};
type Doc = {paper:Paper; notes:Note[]};
type Location = {id:string; position:Position; hash:string};
type Layout = 'split'|'document'|'map';
const inks = [['mint','薄荷绿'],['sky','雾蓝'],['lavender','淡紫'],['rose','蔷薇粉'],['amber','杏黄']];
const errorText = (error:unknown) => error instanceof Error ? error.message : '操作失败，请重试。';
const boardApi = '/study-boards';
const updatedDate = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Hong_Kong',year:'numeric',month:'short',day:'numeric'});

/** 样例里有些原文出版方不让程序下载（如 ACM Digital Library）：列出来，学生在浏览器里下载后上传，或稍后重试。 */
function MissingPapers({example, missing, update}:{example:string; missing:Missing[]; update:(board:Board)=>void}) {
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  async function act(key:string, fn:()=>Promise<Board>) {
    setBusy(key); setError('');
    try {update(await fn());} catch (err) {setError(errorText(err));} finally {setBusy('');}
  }
  return <details className="study-missing">
    <summary>还有 {missing.length} 篇原文没能自动下载，点开补上</summary>
    <p>这些论文所在的出版方网站不允许程序直接下载。在浏览器里打开论文页面下载 PDF，再点“上传 PDF”；引用它的导图卡片会自动定位到原文。</p>
    <ul>{missing.map(item=><li key={item.id}>
      <span><b>{item.label}</b> {item.title}</span>
      <a href={safeUrl(item.url)} target="_blank" rel="noreferrer">论文页面 ↗</a>
      <label className="button">{busy===item.id?'上传中…':'上传 PDF'}<input hidden type="file" accept=".pdf" disabled={!!busy}
        onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file){const form=new FormData();form.append('file',file);
          void act(item.id,()=>api<Board>('/study-examples/'+example+'/papers/'+item.id,'POST',form));}}}/></label>
    </li>)}</ul>
    <div className="row"><button type="button" disabled={!!busy} onClick={()=>void act('retry',()=>api<Board>('/study-examples/'+example+'?retry=true','POST'))}>
      {busy==='retry'?'正在重试…':'重新尝试下载'}</button>{error&&<small role="alert">{error}</small>}</div>
  </details>;
}

function StudyDialog({title, close, children}:{title:string; close:()=>void; children:ReactNode}) {
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{ref.current?.showModal();},[]);
  return <dialog className="study-dialog" ref={ref} aria-label={title} onCancel={e=>{e.preventDefault();close();}}>
    <header><h3>{title}</h3><button className="icon-button" aria-label="关闭" onClick={close}><X size={17}/></button></header>
    {children}
  </dialog>;
}

export default function StudyWorkspace({entry, userId, autoTranslate, back, onFocus}:{
  entry:StudyEntry; userId:string; autoTranslate:boolean; back?:()=>void; onFocus:(open:boolean)=>void;
}) {
  const [boards,setBoards]=useState<ListedBoard[]>();
  const [examples,setExamples]=useState<StudyExample[]>([]);
  const [openingExample,setOpeningExample]=useState('');
  const [board,setBoard]=useState<Board>();
  const [name,setName]=useState((entry.collection || entry.paper?.title || '').slice(0,100));
  const [query,setQuery]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');

  function refresh() {
    setError('');
    void Promise.all([api<ListedBoard[]>(boardApi),api<StudyExample[]>('/study-examples')]).then(([personal,samples])=>{
      setBoards(personal.filter(item=>!item.example));
      setExamples(samples);
    }).catch(err=>setError(errorText(err)));
  }
  useEffect(refresh,[]);
  const open=Boolean(board);
  useLayoutEffect(()=>{
    onFocus(open);
    return ()=>onFocus(false);
  },[open,onFocus]);

  async function enter(id?:string) {
    setBusy(true);
    setError('');
    try {
      if(id) {
        let next=await api<Board>(boardApi+'/'+id);
        if(entry.paper && !next.paper_ids.includes(entry.paper.id)) {
          next=await api<Board>(boardApi+'/'+id,'PATCH',{operation:'add_paper',paper_id:entry.paper.id});
        }
        setBoard(next);
      } else {
        const papers=entry.collection
          ? await api<Paper[]>('/papers?view=library&collection='+encodeURIComponent(entry.collection))
          : entry.paper ? [entry.paper] : [];
        setBoard(await api<Board>(boardApi,'POST',{name,paper_ids:papers.map(paper=>paper.id)}));
        setName('');
      }
    } catch(err) {setError(errorText(err));}
    finally {setBusy(false);}
  }

  async function openExample(example:StudyExample) {
    setBusy(true);
    setOpeningExample(example.id);
    setError('');
    try {setBoard(await api<Board>('/study-examples/'+example.id,'POST'));}
    catch(err) {setError(errorText(err));}
    finally {setBusy(false);setOpeningExample('');}
  }

  if(board) return <OpenStudy key={board.id} initial={board} userId={userId} autoTranslate={autoTranslate}
    initialPaper={entry.paper&&board.paper_ids.includes(entry.paper.id)?entry.paper.id:undefined}
    back={()=>{setBoard(undefined);refresh();}}/>;

  const visible=boards?.filter(item=>item.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <section className="study-start">
    {back&&<button className="text-button" onClick={back}><ArrowLeft size={16}/>返回{entry.paper?'论文阅读':'论文库'}</button>}
    <div className="study-start-head">
      <span className="study-start-icon"><GitBranch size={24}/></span>
      <h1>专题学习</h1>
      <p>打开一张导图，把多篇论文的摘录、图表和研究笔记放在一起。</p>
    </div>
    <form className="study-start-create" onSubmit={e=>{e.preventDefault();void enter();}}>
      <label>新专题名称<input aria-label="新专题名称" required maxLength={100} value={name} placeholder="例如：组合图像检索"
        onChange={e=>setName(e.target.value)}/></label>
      <button className="primary" disabled={busy || !name.trim()}><Plus size={16}/>创建专题</button>
      {entry.collection && <small>创建时导入「{entry.collection}」里的论文</small>}
      {entry.paper && <small>当前论文会加入专题</small>}
    </form>
    {error && <div className="alert" role="alert">{error}<button onClick={refresh}>重试</button></div>}
    {examples.length>0&&<section aria-label="参考样例">
      <header className="study-start-list-head"><h2>参考样例</h2></header>
      <div className="study-example-list">{examples.map(example=><article key={example.id} className="study-example">
        <span className="study-overview-icon"><BookOpen size={19}/></span>
        <h3>{example.name}</h3>
        <p>{example.description}</p>
        <footer>
          <span>{example.paper_count} 篇原文 · {example.card_count} 张卡片</span>
          <button disabled={busy} aria-label={(example.installed?'打开样例 ':'下载并打开样例 ')+example.name}
            onClick={()=>void openExample(example)}>
            {openingExample===example.id?<><LoaderCircle size={15} className="spin"/>正在载入</>:example.installed?'打开样例':'下载并打开'}
          </button>
        </footer>
      </article>)}</div>
    </section>}
    <section aria-label="我的学习专题">
      <header className="study-start-list-head">
        <h2>我的专题 {boards&&<small>{boards.length}</small>}</h2>
        {!!boards?.length&&<label className="search-field"><Search size={16}/>
          <input aria-label="搜索专题" placeholder="搜索专题名称" value={query} onChange={e=>setQuery(e.target.value)}/>
        </label>}
      </header>
      <div className="study-start-list">
        {visible?.map(item=>{
          const adding=entry.paper&&!item.paper_ids.includes(entry.paper.id);
          return <button className="study-overview" key={item.id} disabled={busy} onClick={()=>void enter(item.id)}
            aria-label={(adding?'加入论文并打开 ':'打开专题 ')+item.name}>
            <span className="study-overview-top"><span className="study-overview-icon"><GitBranch size={18}/></span>
              {adding?<Plus size={17}/>:<ChevronRight size={17}/>}
            </span>
            <strong>{item.name}</strong>
            <span className="study-overview-meta">{item.paper_ids.length} 篇论文 <span>·</span> {item.card_count ?? 0} 张卡片</span>
            <small>更新于 {updatedDate.format(new Date(item.updated))}</small>
          </button>;
        })}
      </div>
      {!boards && !error && <p className="loading-line"><LoaderCircle size={16} className="spin"/> 正在读取专题</p>}
      {boards?.length===0 && <div className="study-overview-empty">还没有专题。创建第一个专题后，就可以把相关论文放进同一张导图。</div>}
      {!!boards?.length && !visible?.length && <div className="study-overview-empty">没有匹配的专题。</div>}
    </section>
  </section>;
}

function OpenStudy({initial, initialPaper, userId, autoTranslate, back}:{
  initial:Board; initialPaper?:string; userId:string; autoTranslate:boolean; back:()=>void;
}) {
  const [board,setBoard]=useState(initial);
  const [paperId,setPaperId]=useState(initialPaper || initial.papers[0]?.id || '');
  const [article,setArticle]=useState<Doc>();
  const [arrival,setArrival]=useState<Arrival>();
  const [selected,setSelected]=useState('');
  const [detailsOpen,setDetailsOpen]=useState(false);
  const [importing,setImporting]=useState(false);
  const [focus,setFocus]=useState<StudyFocus|null>(null);
  const [active,setActive]=useState('');
  const [draft,setDraft]=useState<AnnotationDraft|null>(null);
  const [excerptText,setExcerptText]=useState('');
  const [draftParent,setDraftParent]=useState('');
  const [ink,setInk]=useState('mint');
  const [unlinked,setUnlinked]=useState<string[]>([]);
  const [wide,setWide]=useState(()=>!window.matchMedia('(max-width: 760px)').matches);
  const [layout,setLayout]=useState<Layout>('split');
  const [narrowPane,setNarrowPane]=useState<'document'|'map'>('document');
  const [editor,setEditor]=useState<{cardId?:string}|null>(null);
  const [picker,setPicker]=useState(false);
  const [searching,setSearching]=useState(false);
  const [renaming,setRenaming]=useState(false);
  const [removing,setRemoving]=useState<string>();
  const [removeNote,setRemoveNote]=useState(false);
  const [deletedNotes,setDeletedNotes]=useState<string[]>([]);
  const [title,setTitle]=useState('');
  const [body,setBody]=useState('');
  const [parent,setParent]=useState('');
  const [links,setLinks]=useState<string[]>([]);
  const [library,setLibrary]=useState<Paper[]>();
  const [query,setQuery]=useState('');
  const [busy,setBusy]=useState(false);
  const [feedback,setFeedback]=useState<{message:string;cardId?:string;pending?:boolean;failed?:boolean}>();
  const [error,setError]=useState('');
  const [dialogError,setDialogError]=useState('');
  const [ratio,setRatio]=useState(50);
  const [loadVersion,setLoadVersion]=useState(0);
  const [history,setHistory]=useState<Location[]>([]);
  const cache=useRef(new Map<string,Doc>());
  const locations=useRef(new Map<string,Location>());
  const zooms=useRef(new Map<string,number>());
  const tabs=useRef<HTMLElement>(null);
  const counter=useRef(0);
  const split=useRef<HTMLDivElement>(null);
  const lock=useRef(false);
  const shown=wide?layout:layout==='split'?narrowPane:layout;
  const documentData=article?.paper.id===paperId ? article : undefined;
  const papers=useMemo(()=>new Map(board.papers.map(paper=>[paper.id,paper])),[board.papers]);
  const linked=useMemo(()=>new Map(board.cards.filter(card=>card.note_id).map(card=>[card.note_id!,card])),[board.cards]);
  const card=board.cards.find(item=>item.id===selected);
  const activeNotes=useMemo(()=>{
    if (!documentData) return [];
    const {paper,notes}=documentData;
    const all=new Map(notes.map(note=>[note.id,note]));
    for(const item of board.cards) if(item.source?.paper_id===paper.id) all.set(item.source.id,item.source);
    return [...all.values()].filter(note=>note.file_hash===paper.pdf_hash && !deletedNotes.includes(note.id));
  },[documentData,board.cards,deletedNotes]);

  useEffect(()=>{
    const media=window.matchMedia('(max-width: 760px)');
    const update=()=>setWide(!media.matches);
    media.addEventListener('change',update);
    return ()=>media.removeEventListener('change',update);
  },[]);
  useEffect(()=>{
    if(!paperId) return;
    let current=true;
    const cached=cache.current.get(paperId);
    setArticle(cached);
    Promise.all([api<Paper>('/papers/'+paperId),api<Note[]>('/notes?paper_id='+paperId)])
      .then(([paper,notes])=>{
        if(!current) return;
        const next={paper,notes};
        cache.current.set(paperId,next);
        setArticle(next);
      }).catch(err=>{if(current) setError(errorText(err));});
    return ()=>{current=false;};
  },[paperId,loadVersion]);
  useEffect(()=>{
    tabs.current?.querySelector('[aria-current=page]')?.scrollIntoView({block:'nearest',inline:'nearest'});
  },[paperId]);
  useEffect(()=>{
    if(!feedback || feedback.pending) return;
    const timer=window.setTimeout(()=>setFeedback(undefined),3000);
    return ()=>window.clearTimeout(timer);
  },[feedback]);

  function reveal(side:'document'|'map') {
    setNarrowPane(side);
    if(layout!=='split' && layout!==side) setLayout(wide?'split':side);
  }
  function center(id:string) {
    setSelected(id);
    setFocus({id,sequence:++counter.current});
    reveal('map');
  }
  function remember() {
    const here=locations.current.get(paperId);
    if(here) setHistory(items=>[...items.slice(-39),here]);
  }
  function openPaper(id:string) {
    if(id!==paperId) {
      remember();
      setPaperId(id);
      setActive('');
      setArrival(undefined);
    }
    setDraft(null);
    setUnlinked([]);
    reveal('document');
  }
  function goBack() {
    const previous=history.at(-1);
    if(!previous) return;
    setHistory(items=>items.slice(0,-1));
    setPaperId(previous.id);
    setActive('');
    setDraft(null);
    setUnlinked([]);
    const known=cache.current.get(previous.id)?.paper.pdf_hash;
    setArrival(known===previous.hash?{position:previous.position,sequence:++counter.current}:undefined);
    reveal('document');
  }
  function jump(note:Note) {
    if(!note.page) {openPaper(note.paper_id);return;}
    const paper=papers.get(note.paper_id);
    if(!paper || !paper.pdf_file || note.file_hash!==paper.pdf_hash) {
      setError('原文 PDF 已更换或缺失。这张卡片仍可编辑。');
      return;
    }
    setError('');
    remember();
    setPaperId(note.paper_id);
    setActive(note.id);
    setDraft(null);
    setUnlinked([]);
    setArrival({note,sequence:++counter.current});
    reveal('document');
  }
  function choose(id:string) {
    setSelected(id);
    const source=board.cards.find(item=>item.id===id)?.source;
    if(source) jump(source);
  }
  function pick(ids:string[]) {
    const matches=ids.map(id=>linked.get(id)).filter((item):item is StudyCard=>Boolean(item));
    if(matches.length===1) {
      setActive(matches[0].note_id!);
      setUnlinked([]);
      center(matches[0].id);
    } else if(!matches.length && ids.length===1 && !board.detached_note_ids?.includes(ids[0])) {
      setActive(ids[0]);
      attach({note_id:ids[0],parent:(card?.note_id?card.parent:card?.id) ?? null});
    } else {
      setActive(ids[0] ?? '');
      setUnlinked(matches.length?matches.map(item=>item.note_id!):ids);
    }
  }
  function select(next:AnnotationDraft|null) {
    setDraft(next);
    setExcerptText('');
    if(next) {
      setUnlinked([]);
      setDraftParent((card?.note_id?card.parent:card?.id) ?? '');
    }
  }
  async function change(values:Record<string,unknown>, after:(next:Board)=>void, dialog=false) {
    if(lock.current) return false;
    lock.current=true;
    setBusy(true);
    setError('');
    setDialogError('');
    try {
      const next=await api<Board>(boardApi+'/'+board.id,'PATCH',values);
      setBoard(next);
      after(next);
      return true;
    } catch(err) {(dialog?setDialogError:setError)(errorText(err));return false;}
    finally {lock.current=false;setBusy(false);}
  }
  function attach(values:Record<string,unknown>) {
    if(!documentData) return;
    void change({operation:'add_card',...values},next=>{
      if(!next.selected) return;
      const note=next.cards.find(item=>item.id===next.selected)?.source;
      if(note) setActive(note.id);
      setDraft(null);
      setUnlinked([]);
      window.getSelection()?.removeAllRanges();
      center(next.selected);
    });
  }
  async function moveCard(id:string, target:CardDrop) {
    if(lock.current) return;
    const destination=byId.get(target.id)?.title ?? board.name;
    const place={before:'之前',after:'之后',child:'下'}[target.placement];
    setFeedback({message:'正在保存卡片位置…',pending:true});
    const saved=await change({operation:'move_card',card_id:id,target_id:target.id||null,placement:target.placement},next=>{
      if(!next.selected) return;
      setSelected(next.selected);
      setFocus({id:next.selected,sequence:++counter.current,ifOutside:true});
      setFeedback({message:`已移到「${destination}」${place}`,cardId:id});
    });
    if(!saved) setFeedback({message:'卡片位置保存失败',failed:true});
  }
  function showLibrary() {
    setPicker(true);
    setDialogError('');
    setQuery('');
    setLibrary(undefined);
    void api<Paper[]>('/papers?view=library').then(setLibrary).catch(err=>setDialogError(errorText(err)));
  }
  function edit(item?:StudyCard, parentId?:string) {
    setDetailsOpen(false);
    setEditor({cardId:item?.id});
    setTitle(item?.title ?? '');
    setBody(item?.body ?? '');
    setParent((item?item.parent:parentId ?? card?.id) ?? '');
    setLinks(item?.links ?? []);
    setDialogError('');
  }
  const source=card?.source ?? undefined;
  function thumbnail(note:Note) {
    return note.kind==='area'&&note.file_hash&&note.file_hash===papers.get(note.paper_id)?.pdf_hash
      ? apiBase()+'/notes/'+encodeURIComponent(note.id)+'/preview' : undefined;
  }
  const candidates=unlinked.flatMap(id=>activeNotes.filter(note=>note.id===id));
  const currentPaper=papers.get(paperId);
  const sourceName=(note:Note)=>papers.get(note.paper_id)?.title || '原文';
  const byId=new Map(board.cards.map(item=>[item.id,item]));
  const editingCard=editor?.cardId?byId.get(editor.cardId):undefined;
  const cardPreview=source&&thumbnail(source);
  const toRemove=removing?byId.get(removing):undefined;
  const movingChildren=toRemove?board.cards.filter(item=>item.parent===toRemove.id).length:0;
  const related=card ? board.cards.filter(item=>card.links?.includes(item.id) || item.links?.includes(card.id)) : [];
  const matching=searching?board.cards.filter(item=>[item.title,item.body,item.source?.quote,item.source?.text,
    item.source&&sourceName(item.source)].some(value=>value?.toLowerCase().includes(query.trim().toLowerCase()))):[];
  const parentChoices=(exclude?:string)=>board.cards.filter(item=>{
    if(!exclude) return true;
    for(let test:StudyCard|undefined=item;test;test=test.parent?byId.get(test.parent):undefined) {
      if(test.id===exclude) return false;
    }
    return true;
  });
  function setFromClientX(x:number) {
    const rect=split.current?.getBoundingClientRect();
    if(rect) setRatio(Math.min(72,Math.max(28,(x-rect.left)/rect.width*100)));
  }

  return <section className="study-workspace">
    <header className="study-header">
      <button className="icon-button" aria-label="返回专题列表" onClick={back}><ArrowLeft size={19}/></button>
      <div className="study-heading"><GitBranch size={19}/><h1 title={board.name}>{board.name}</h1>
        <button className="icon-button" aria-label="重命名专题" title="重命名专题" onClick={()=>{
          setTitle(board.name);setDialogError('');setRenaming(true);
        }}><Pencil size={13}/></button>
      </div>
      <div className="study-control-group study-layout-buttons" aria-label="分屏布局">
        {wide&&<button aria-label="并排显示" title="并排显示" aria-pressed={shown==='split'} onClick={()=>{setLayout('split');setRatio(50);}}>
          <SplitSquareHorizontal size={17}/></button>}
        <button aria-label="单独显示文档" aria-pressed={shown==='document'} onClick={()=>{setNarrowPane('document');setLayout(wide?'document':'split');}}>
          <FileText size={16}/><span>文档</span></button>
        <button aria-label="单独显示导图" aria-pressed={shown==='map'} onClick={()=>{setNarrowPane('map');setLayout(wide?'map':'split');}}>
          <GitBranch size={16}/><span>导图</span></button>
      </div>
    </header>
    {board.example && board.missing && board.missing.length>0 && <MissingPapers example={board.example} missing={board.missing} update={next=>setBoard(next)}/>}
    {error && <div className="alert study-alert" role="alert">{error}
      <button className="icon-button" aria-label="关闭提示" onClick={()=>setError('')}><X size={15}/></button></div>}
    <div ref={split} className={'study-split show-'+shown} style={{'--study-ratio':ratio+'%'} as CSSProperties}>
      <section className="study-pane study-document" aria-label="专题文档">
        <div className="study-pane-head">
          <span><BookOpen size={15}/>文档</span>
          <div className="row">
            <button className="icon-button" aria-label="返回上一个阅读位置" title="返回上一个阅读位置" disabled={!history.length} onClick={goBack}><ArrowLeft size={15}/></button>
            <button type="button" className="study-details-toggle" disabled={!documentData||busy} onClick={()=>{setDialogError('');setImporting(true);}}>
              <NotebookPen size={15}/>导入阅读笔记
            </button>
            <button className="icon-button" aria-label="添加论文" title="添加论文" onClick={showLibrary}><Plus size={17}/></button>
            {wide&&<button className="icon-button" aria-label={shown==='document'?'还原分屏':'放大文档区域'} title={shown==='document'?'还原分屏':'放大文档区域'}
              onClick={()=>setLayout(shown==='document'?'split':'document')}>{shown==='document'?<Minimize2 size={15}/>:<Maximize2 size={15}/>}</button>}
          </div>
        </div>
        {board.papers.length>0 && <nav ref={tabs} className="study-documents" aria-label="专题里的论文">
          {board.papers.map(paper=><button key={paper.id} aria-current={paper.id===paperId?'page':undefined} title={paper.title} onClick={()=>openPaper(paper.id)}>
            <FileText size={14}/><span>{paper.title}</span>
          </button>)}
        </nav>}
        {documentData ? <StudyDocument key={paperId+':'+documentData.paper.pdf_hash}
          paper={documentData.paper} notes={activeNotes} active={active} arrival={arrival}
          initial={locations.current.get(paperId)?.hash===documentData.paper.pdf_hash?locations.current.get(paperId)?.position:undefined}
          initialZoom={zooms.current.get(paperId)} recordZoom={zoom=>zooms.current.set(paperId,zoom)}
          record={position=>locations.current.set(paperId,{id:paperId,position,hash:documentData.paper.pdf_hash})}
          select={select} pick={pick} areaSelection={draft?.kind==='area'?draft.segments[0]:undefined}
          reload={async()=>{setLoadVersion(value=>value+1);setBoard(await api<Board>(boardApi+'/'+board.id));}}/>
          : <div className="study-no-document">
            {paperId ? <>
              <LoaderCircle size={25} className={!error?'spin':undefined}/>
              <h3>{error?'文档载入失败':'正在打开文档'}</h3>
              {error?<button onClick={()=>{setError('');setLoadVersion(value=>value+1);}}>重新加载</button>:<p>{currentPaper?.title}</p>}
            </> : <><BookOpen size={32}/><h3>添加要一起读的论文</h3><button className="primary" onClick={showLibrary}><Plus size={15}/>从论文库添加</button></>}
          </div>}
        {draft && <section className="study-excerpt" aria-label="摘录到导图">
          <header><strong>{draft.kind==='area'?<Scan size={16}/>:<Highlighter size={16}/>}
            {draft.kind==='area'?'框选区域':'文字摘录'} · 第 {draft.segments[0].page} 页
          </strong><button className="icon-button" aria-label="取消摘录" onClick={()=>{setDraft(null);window.getSelection()?.removeAllRanges();}}><X size={16}/></button></header>
          {draft.quote && <blockquote>{draft.quote}</blockquote>}
          {draft.kind==='text'&&documentData&&<StudySelectionTools
            key={JSON.stringify([paperId,documentData.paper.pdf_hash,draft.quote,draft.segments.map(item=>item.page)])}
            paperId={paperId} fileHash={documentData.paper.pdf_hash} draft={draft} autoTranslate={autoTranslate}
            attached={excerptText} attach={setExcerptText}/>}
          <div className="study-excerpt-actions">
            <div className="ink-palette" aria-label="摘录颜色">{inks.map(([value,label])=>
              <button key={value} aria-label={label} title={label} aria-pressed={ink===value} data-color={value} onClick={()=>setInk(value)}/>)}</div>
            <select value={draftParent} aria-label="摘录加入分支" onChange={e=>setDraftParent(e.target.value)}>
              <option value="">专题根节点</option>{parentChoices().map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
            <button className="primary" disabled={busy} onClick={()=>attach({parent:draftParent||null,
              annotation:{...draft,text:excerptText,paper_id:paperId,file_hash:documentData!.paper.pdf_hash,color:ink}})}>加入导图</button>
          </div>
        </section>}
        {!draft && candidates.length>0 && <section className="study-excerpt" aria-label="当前标注">
          <header><strong>{candidates.length>1?'选择重叠的标注':'当前标注'}</strong>
            <button className="icon-button" aria-label="关闭标注" onClick={()=>setUnlinked([])}><X size={15}/></button></header>
          {candidates.map(note=>{
            const item=linked.get(note.id);
            return <div className="study-mark-choice" key={note.id}>
              <span>{(note.text || note.quote || '第 '+note.page+' 页框选').slice(0,100)}</span>
              {item?<button onClick={()=>{setActive(note.id);setUnlinked([]);center(item.id);}}>定位卡片</button>:
                <button disabled={busy} onClick={()=>attach({note_id:note.id,parent:(card?.note_id?card.parent:card?.id) ?? null})}>加入导图</button>}
            </div>;
          })}
        </section>}
      </section>
      <div className="study-divider" role="separator" aria-label="调整文档与导图宽度" aria-orientation="vertical"
        aria-valuemin={28} aria-valuemax={72} aria-valuenow={Math.round(ratio)} tabIndex={0}
        onPointerDown={e=>{if(e.button===0){e.currentTarget.setPointerCapture(e.pointerId);setFromClientX(e.clientX);}}}
        onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)) setFromClientX(e.clientX);}}
        onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setRatio(value=>Math.min(72,Math.max(28,value+(e.key==='ArrowLeft'?-4:4))));}}}/>
      <section className="study-pane study-map" aria-label="专题思维导图">
        <div className="study-pane-head">
          <span><GitBranch size={15}/>思维导图</span>
          <div className="row">
            <button type="button" className="study-details-toggle" aria-haspopup="dialog" disabled={!card}
              title={card?'查看当前卡片详情':'选中卡片后可查看详情'} onClick={()=>setDetailsOpen(true)}>
              <FileText size={15}/>卡片详情
            </button>
            <button className="icon-button" aria-label="搜索导图卡片" title="搜索导图卡片" onClick={()=>{setQuery('');setSearching(true);}}><Search size={16}/></button>
            {wide&&<button className="icon-button" aria-label={shown==='map'?'还原分屏':'放大导图区域'} title={shown==='map'?'还原分屏':'放大导图区域'}
              onClick={()=>setLayout(shown==='map'?'split':'map')}>{shown==='map'?<Minimize2 size={15}/>:<Maximize2 size={15}/>}</button>}
          </div>
        </div>
        <StudyMap name={board.name} cards={board.cards} rootStyle={board.root_style} selected={selected} focus={focus}
          choose={choose} revealCard={id=>{center(id);choose(id);}} add={id=>edit(undefined,id)} edit={id=>edit(byId.get(id))} thumbnail={thumbnail} moveCard={moveCard}
          movingBlocked={busy} moveFeedback={feedback} missDrop={()=>setFeedback({message:'未落到有效位置，卡片位置保留',failed:true})}
          saveStyle={(id,style,done)=>void change({operation:'style_node',card_id:id,style},done)}
          foldKey={`papernest:study-folds:${userId}:${board.id}`}/>
        {!board.cards.length&&<div className="study-map-footer">选中文本或拖出矩形，把第一份摘录加入导图</div>}
      </section>
    </div>
    {card&&detailsOpen&&<StudyDialog title="卡片详情" close={()=>setDetailsOpen(false)}>
        <div className="study-inspector">
          <div className="study-inspector-head">
            <div><small>{source?'论文摘录':'专题笔记'}</small><h3>{card.title}</h3></div>
            <div className="study-inspector-actions">
              <button onClick={()=>edit(card)}><Pencil size={14}/>编辑卡片</button>
              <button className="danger" aria-label="删除节点" title="从导图删除节点" onClick={()=>{setDetailsOpen(false);setDialogError('');setRemoveNote(false);setRemoving(card.id);}}>
                <Trash2 size={14}/>删除
              </button>
            </div>
          </div>
          {source && <>
            <button className="study-source" onClick={()=>{setDetailsOpen(false);jump(source);}}>
              <FileText size={14}/><span>定位原文</span>
            </button>
            {source.quote && <blockquote>{source.quote}</blockquote>}
            {cardPreview&&<img className="study-crop" src={cardPreview} alt="框选截图" onError={e=>{e.currentTarget.hidden=true;}}/>}
            {source.text && <ReadingMarkdown text={source.text}/>}
          </>}
          {card.note_id && !source && <small>原标注已从阅读笔记删除。</small>}
          {card.body && <ReadingMarkdown text={card.body}/>}
          {related.length>0&&<div className="study-link-list" aria-label="关联卡片">
            {related.map(item=><button key={item.id} onClick={()=>{center(item.id); if(item.source){setDetailsOpen(false);jump(item.source);}}}><Link2 size={14}/>{item.title}</button>)}
          </div>}
        </div>
    </StudyDialog>}
    {importing&&documentData&&<StudyDialog title="导入这篇论文的阅读笔记" close={()=>{if(!busy)setImporting(false);}}>
      <StudyNoteImport notes={documentData.notes.filter(note=>!deletedNotes.includes(note.id))}
        linked={new Set(linked.keys())} fileHash={documentData.paper.pdf_hash} cards={board.cards} initialParent={card?.id??''}
        busy={busy} error={dialogError} submit={(note_ids,parent)=>void change({
          operation:'import_notes',paper_id:paperId,note_ids,parent:parent||null,
        },next=>{
          setImporting(false);
          if(next.selected) center(next.selected);
          setFeedback({message:next.imported_count?`已导入 ${next.imported_count} 条阅读笔记`:'所选笔记已在导图中'});
        },true)}/>
    </StudyDialog>}
    {picker&&<StudyDialog title="从论文库添加" close={()=>setPicker(false)}>
      <input autoFocus aria-label="筛选要添加的论文" placeholder="按标题筛选" value={query} onChange={e=>setQuery(e.target.value)}/>
      {dialogError&&<p role="alert">{dialogError}</p>}
      <div className="study-picker">
        {!library&&!dialogError&&<p>正在载入论文库…</p>}
        {library?.filter(paper=>paper.title.toLowerCase().includes(query.trim().toLowerCase())).map(paper=>
          <button disabled={busy||board.paper_ids.includes(paper.id)} key={paper.id} onClick={()=>void change({operation:'add_paper',paper_id:paper.id},()=>{
            openPaper(paper.id);setPicker(false);
          },true)}><FileText size={16}/><span>{paper.title}</span><small>{board.paper_ids.includes(paper.id)?'已加入':paper.pdf_file?'PDF':'添加'}</small></button>)}
        {library && !library.some(paper=>paper.title.toLowerCase().includes(query.trim().toLowerCase())) && <p>论文库里没有匹配的论文。</p>}
      </div>
    </StudyDialog>}
    {searching&&<StudyDialog title="搜索导图卡片" close={()=>setSearching(false)}>
      <input autoFocus aria-label="搜索卡片内容" placeholder="卡片、摘录或论文标题" value={query} onChange={e=>setQuery(e.target.value)}/>
      <div className="study-picker">
        {matching.map(item=><button key={item.id} onClick={()=>{setSearching(false);center(item.id);}}>
          <GitBranch size={15}/><span>{item.title}</span>{item.source&&<small>第 {item.source.page} 页</small>}
        </button>)}
        {!matching.length&&<p>没有匹配的卡片。</p>}
      </div>
    </StudyDialog>}
    {editor&&<StudyDialog title={editingCard?'编辑导图卡片':'新建导图卡片'} close={()=>{if(!busy)setEditor(null);}}>
      <form className="study-editor" onSubmit={e=>{
        e.preventDefault();
        void change({operation:editor.cardId?'edit_card':'add_card',card_id:editor.cardId,title,body,links,parent:parent||null},next=>{
          setEditor(null);
          if(next.selected) center(next.selected);
        },true);
      }}>
        <label>标题<input aria-label="卡片标题" required autoFocus maxLength={160} value={title} onChange={e=>setTitle(e.target.value)}/></label>
        <label>卡片笔记<textarea aria-label="卡片笔记" value={body} maxLength={20000} onChange={e=>setBody(e.target.value)}/></label>
        {editingCard?.source&&<details className="study-inherited-note"><summary>查看继承的原笔记</summary>
          {editingCard.source.quote&&<blockquote>{editingCard.source.quote}</blockquote>}
          {editingCard.source.text&&<ReadingMarkdown text={editingCard.source.text}/>}
          {thumbnail(editingCard.source)&&<img className="study-crop" src={thumbnail(editingCard.source)} alt="框选截图" onError={e=>{e.currentTarget.hidden=true;}}/>}
        </details>}
        <label>上级卡片<select value={parent} onChange={e=>setParent(e.target.value)}>
          <option value="">专题根节点</option>{parentChoices(editor.cardId).map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        {board.cards.some(item=>item.id!==editor.cardId)&&<label>关联卡片
          <select aria-label="添加关联卡片" value="" onChange={e=>{if(e.target.value)setLinks([...links,e.target.value]);}}>
            <option value="">选择卡片</option>{board.cards.filter(item=>item.id!==editor.cardId&&!links.includes(item.id))
              .map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>}
        {links.length>0&&<div className="study-link-list">
          {links.map(id=><button type="button" key={id} aria-label={'移除关联 '+byId.get(id)?.title}
            onClick={()=>setLinks(links.filter(value=>value!==id))}>{byId.get(id)?.title}<X size={14}/></button>)}
        </div>}
        {dialogError&&<p role="alert">{dialogError}</p>}
        <div className="study-inspector-actions">
          {editingCard&&<button type="button" className="danger" disabled={busy} onClick={()=>{setEditor(null);setDialogError('');setRemoveNote(false);setRemoving(editingCard.id);}}>删除节点</button>}
          <button className="primary" disabled={busy||!title.trim()}>保存卡片</button>
        </div>
      </form>
    </StudyDialog>}
    {toRemove&&<StudyDialog title="删除导图节点" close={()=>{if(!busy)setRemoving(undefined);}}>
      <p>从导图中删除「{toRemove.title}」？</p>
      {movingChildren>0&&<p>{movingChildren} 个直接子节点会提升到这张卡片原来的层级。</p>}
      {toRemove.source&&<label className="check study-remove-note">
        <input type="checkbox" checked={removeNote} disabled={busy} onChange={e=>setRemoveNote(e.target.checked)}/>
        <span>同时删除关联的阅读笔记和 PDF 标注<small>如果其他专题引用了这条笔记，对应卡片也会失去标注链接。</small></span>
      </label>}
      {dialogError&&<p role="alert">{dialogError}</p>}
      <div className="study-remove-actions">
        <button autoFocus disabled={busy} onClick={()=>setRemoving(undefined)}>取消</button>
        <button className="study-confirm-delete" disabled={busy} onClick={()=>void change({operation:'delete_card',card_id:toRemove.id,delete_note:removeNote},()=>{
          if(removeNote && toRemove.source) {
            const id=toRemove.source.id;
            setDeletedNotes(previous=>[...previous,id]);
            if(active===id) setActive('');
            setUnlinked(previous=>previous.filter(value=>value!==id));
          }
          setRemoving(undefined);
          if(selected===toRemove.id) {
            setSelected(toRemove.parent ?? '');
            setFocus(null);
          }
        },true)}>{busy?'正在删除…':'确认删除'}</button>
      </div>
    </StudyDialog>}
    {renaming&&<StudyDialog title="重命名专题" close={()=>setRenaming(false)}>
      <form className="study-editor" onSubmit={e=>{e.preventDefault();void change({operation:'rename',name:title},()=>setRenaming(false),true);}}>
        <input aria-label="专题名称" autoFocus required maxLength={100} value={title} onChange={e=>setTitle(e.target.value)}/>
        {dialogError&&<p role="alert">{dialogError}</p>}
        <button className="primary" disabled={busy||!title.trim()}>保存名称</button>
      </form>
    </StudyDialog>}
  </section>;
}
