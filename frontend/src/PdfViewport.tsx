import {forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState} from 'react';
import * as pdfjs from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import type {Box, Note, Segment} from './api';

pdfjs.GlobalWorkerOptions.workerSrc = worker;

export type Position = {page: number; offset: number; left?: number};
type Target = Position & {region?: Box};
export type PdfView = {
  jump: (page: number, offset?: number, left?: number) => void;
  jumpRegion: (page: number, box: Box) => void;
  jumpText: (page: number, quote: string) => void;
  anchor: (segment: Segment) => DOMRect | null;
};
export type SelectedText = {quote: string; segments: Segment[]; anchor: Segment};
type Props = {
  file: string;
  initial: Position;
  zoom: number;
  extracted?: {page: number; text: string}[];
  notes: Note[];
  activeNote: string;
  onPosition: (position: Position) => void;
  onSelection: (selection: SelectedText | null) => void;
  onPickNotes: (ids: string[]) => void;
  onOutline: (entries: {title: string; page: number}[]) => void;
  onCount: (count: number) => void;
  onScroll: () => void;
  areaMode?: boolean;
  areaSelection?: Segment;
  onArea?: (segment: Segment | null) => void;
};

export function noteSegments(note: Note): Segment[] {
  return note.segments?.length ? note.segments : note.page ? [{page: note.page, rects: note.rects || []}] : [];
}

// PDF.js may expose several overlapping text runs on one printed line.
function lineBoxes(rects: Box[]): Box[] {
  const lines: Box[] = [];
  for (const r of [...rects].sort((a,b)=>a.x-b.x || a.y-b.y)) {
    const line=lines.find(l=>Math.abs(l.y+l.h/2-r.y-r.h/2)<Math.min(l.h,r.h)*.3 &&
      r.x<=l.x+l.w+.003 && l.x<=r.x+r.w+.003);
    if (!line) {lines.push({...r});continue;}
    const bottom=Math.max(line.y+line.h,r.y+r.h);
    line.w=Math.max(line.x+line.w,r.x+r.w)-line.x;
    line.y=Math.min(line.y,r.y);
    line.h=bottom-line.y;
  }
  return lines.sort((a,b)=>a.y-b.y || a.x-b.x);
}

/* 选区防跳（移植自 pdf.js 官方阅读器的 TextLayerBuilder）：文字层里的每段文字是绝对定位的 span，
   拖选时指针一落到行间或栏间空白，浏览器就按 DOM 顺序把选区扩到很远，一下子选中大片区域。
   做法是在文字层里放一个 .endOfContent（样式在 pdf_viewer.css 里），拖选时铺满整层，
   并随时把它挪到选区正在变化的那一端旁边，这样选区最多只会扩到当前这一段文字。 */
const textLayers = new Map<HTMLDivElement, HTMLDivElement>();
let selectionGuard: AbortController | undefined;
function resetLayer(end: HTMLDivElement, layer: HTMLDivElement) {
  layer.append(end);
  end.style.width = '';
  end.style.height = '';
  layer.classList.remove('selecting');
}
function guardSelection(layer: HTMLDivElement) {
  const end = document.createElement('div');
  end.className = 'endOfContent';
  layer.append(end);
  const down = () => layer.classList.add('selecting');
  layer.addEventListener('mousedown', down);
  textLayers.set(layer, end);
  if (!selectionGuard) {
    selectionGuard = new AbortController();
    const {signal} = selectionGuard;
    let pointerDown = false;
    let previous: Range | undefined;
    const resetAll = () => textLayers.forEach(resetLayer);
    document.addEventListener('pointerdown', () => {pointerDown = true;}, {signal});
    document.addEventListener('pointerup', () => {pointerDown = false; resetAll();}, {signal});
    window.addEventListener('blur', () => {pointerDown = false; resetAll();}, {signal});
    document.addEventListener('keyup', () => {if (!pointerDown) resetAll();}, {signal});
    document.addEventListener('selectionchange', () => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0) {resetAll(); return;}
      const active = new Set<HTMLDivElement>();
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        for (const div of textLayers.keys()) if (!active.has(div) && range.intersectsNode(div)) active.add(div);
      }
      for (const [div, endDiv] of textLayers) {
        if (active.has(div)) div.classList.add('selecting'); else resetLayer(endDiv, div);
      }
      if (/Firefox\//.test(navigator.userAgent)) return;  // Firefox 自己处理得好
      const range = selection.getRangeAt(0);
      const modifyStart = !!previous && (range.compareBoundaryPoints(Range.END_TO_END, previous) === 0 ||
        range.compareBoundaryPoints(Range.START_TO_END, previous) === 0);
      let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
      if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
      const holder = anchor instanceof Element ? anchor.parentElement : null;
      const parent = holder?.closest<HTMLDivElement>('.textLayer');
      const endDiv = parent ? textLayers.get(parent) : undefined;
      if (holder && parent && endDiv && anchor) {
        endDiv.style.width = parent.style.width;
        endDiv.style.height = parent.style.height;
        holder.insertBefore(endDiv, modifyStart ? anchor : anchor.nextSibling);
      }
      previous = range.cloneRange();
    }, {signal});
  }
  return () => {
    layer.removeEventListener('mousedown', down);
    textLayers.delete(layer);
    end.remove();
    if (!textLayers.size) {selectionGuard?.abort(); selectionGuard = undefined;}
  };
}

function PageCanvas({pdf, page, width}: {pdf: pdfjs.PDFDocumentProxy; page: number; width: number}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false;
    let rendering: pdfjs.RenderTask | undefined;
    let textLayer: pdfjs.TextLayer | undefined;
    let release: (() => void) | undefined;
    const image = canvas.current!;
    const text = layer.current!;
    setFailed(false);
    async function render() {
      const source = await pdf.getPage(page);
      if (disposed) return;
      const scale = width / source.getViewport({scale: 1}).width;
      const viewport = source.getViewport({scale});
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2,
        Math.sqrt(10_000_000 / (viewport.width * viewport.height)), 4608 / Math.max(viewport.width,viewport.height));
      image.width = Math.ceil(viewport.width * pixelRatio);
      image.height = Math.ceil(viewport.height * pixelRatio);
      image.style.width = viewport.width + 'px';
      image.style.height = viewport.height + 'px';
      text.replaceChildren();
      text.style.setProperty('--scale-factor', String(scale));
      text.style.width = viewport.width + 'px';
      text.style.height = viewport.height + 'px';
      rendering = source.render({
        canvasContext: image.getContext('2d')!,
        viewport,
        transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
      });
      await rendering.promise;
      if (disposed) return;
      const content = await source.getTextContent();
      if (disposed) return;
      textLayer = new pdfjs.TextLayer({textContentSource: content, container: text, viewport});
      await textLayer.render();
      if (!disposed) release = guardSelection(text);
    }
    render().catch(() => {if (!disposed) setFailed(true);});
    return () => {
      disposed = true;
      rendering?.cancel();
      textLayer?.cancel();
      release?.();
    };
  }, [pdf, page, width]);
  return <><canvas ref={canvas}/><div ref={layer} className="textLayer"/>{failed && <p className="pdf-page-error">此页渲染失败，可切换文字阅读。</p>}</>;
}

function boxOf(rect: DOMRect, root: DOMRect): Box | undefined {
  const x = Math.max(rect.left, root.left);
  const y = Math.max(rect.top, root.top);
  const right = Math.min(rect.right, root.right);
  const bottom = Math.min(rect.bottom, root.bottom);
  if (right - x < 1 || bottom - y < 1) return;
  return {x: (x - root.left) / root.width, y: (y - root.top) / root.height,
    w: (right - x) / root.width, h: (bottom - y) / root.height};
}

export default forwardRef<PdfView, Props>(function PdfViewport(props, ref) {
  const {file, zoom, extracted, notes, activeNote} = props;
  const viewport = useRef<HTMLDivElement>(null);
  const pages = useRef<(HTMLDivElement | null)[]>([]);
  const position = useRef(props.initial);
  const pending = useRef<Target | null>(props.initial);
  const previousLayout = useRef('');
  const frame = useRef(0);
  const textFrame = useRef(0);
  const start = useRef<{x: number; y: number} | undefined>(undefined);
  const drawing = useRef<{page: number; x: number; y: number; pointer: number} | null>(null);
  const [area, setArea] = useState<Segment | null>(null);
  const [pdf, setPdf] = useState<pdfjs.PDFDocumentProxy>();
  const [sizes, setSizes] = useState<number[]>([]);
  const [width, setWidth] = useState(500);
  const [visible, setVisible] = useState([1, 3]);
  const [pinned, setPinned] = useState<number[]>([]);
  const [error, setError] = useState('');
  const callbacks = useRef(props);
  callbacks.current = props;
  const notesByPage = useMemo(() => {
    const index = new Map<number, {note: Note; segment: Segment}[]>();
    for (const note of notes) for (const segment of noteSegments(note)) {
      const entries = index.get(segment.page) ?? [];
      entries.push({note, segment});
      index.set(segment.page, entries);
    }
    return index;
  }, [notes]);

  useEffect(() => {
    if (!viewport.current) return;
    const ro = new ResizeObserver(([entry]) => {
      if(entry.contentRect.width > 0) setWidth(Math.floor(entry.contentRect.width));
    });
    ro.observe(viewport.current);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const loading = pdfjs.getDocument({url: file, isEvalSupported: false});
    let disposed = false;
    let settled = false;
    async function open() {
      const doc = await loading.promise;
      if (disposed) return;
      const firstViewport = (await doc.getPage(1)).getViewport({scale: 1});
      if (disposed) return;
      setPdf(doc);
      setSizes(Array(doc.numPages).fill(firstViewport.height / firstViewport.width));
      callbacks.current.onCount(doc.numPages);
      const entries: {title: string; page: number}[] = [];
      type Entry = NonNullable<Awaited<ReturnType<typeof doc.getOutline>>>[number];
      async function visit(items: Entry[]) {
        for (const item of items) {
          const destination = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
          const target = destination?.[0];
          if (target != null) {
            try {
              entries.push({title:item.title, page:1 + (typeof target === 'number' ? target : await doc.getPageIndex(target))});
            } catch { /* Some PDFs contain broken destinations. */ }
          }
          if (item.items.length) await visit(item.items);
        }
      }
      void doc.getOutline().then(items => items ? visit(items) : undefined)
        .then(() => {if (!disposed) callbacks.current.onOutline(entries);}).catch(() => {});
      const ratios: number[] = [];
      for (let first = 1; first <= doc.numPages && !disposed; first += 12) {
        const group = await Promise.all(Array.from({length: Math.min(12, doc.numPages + 1 - first)}, (_, i) => first + i)
          .map(async n => {
            const v = (await doc.getPage(n)).getViewport({scale:1});
            return v.height / v.width;
          }));
        ratios.push(...group);
      }
      if (!disposed) setSizes(ratios);
    }
    void loading.promise.then(()=>{settled=true;},()=>{settled=true;});
    open().catch(() => {if (!disposed) setError('PDF 加载失败，可切换文字阅读。');});
    return () => {
      disposed = true;
      let released=false;
      const destroy = () => {
        if(released) return;
        released=true;
        void loading.destroy().catch(() => {});
      };
      if (settled) {destroy();return;}
      // An early Terminate message can race with PDF.js worker initialization.
      const timeout=window.setTimeout(destroy,10000);
      const close=()=>{window.clearTimeout(timeout);destroy();};
      void loading.promise.then(close,close);
    };
  }, [file]);

  function updateVisible() {
    const view = viewport.current;
    if (!view || !pages.current[0]) return;
    const bounds = view.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    let first = 0, end = pages.current.length;
    while (first < end) {
      const middle = (first + end) >>> 1;
      const box = pages.current[middle]?.getBoundingClientRect();
      if (box && box.bottom <= bounds.top + 12) first = middle + 1;
      else end = middle;
    }
    if (!pages.current[first]) return;
    let last = first;
    while ((pages.current[last + 1]?.getBoundingClientRect().top ?? Infinity) < bounds.bottom) last++;
    const surface = pages.current[first]!.getBoundingClientRect();
    const next = {page:first + 1, offset:Math.max(0, Math.min(.999, (bounds.top + 12 - surface.top) / surface.height)),
      left:view.scrollLeft / Math.max(1, view.scrollWidth - view.clientWidth)};
    position.current = next;
    setVisible(old => old[0] === first + 1 && old[1] === last + 1 ? old : [first + 1, last + 1]);
    callbacks.current.onPosition(next);
    callbacks.current.onScroll();
  }
  function queueVisible() {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(updateVisible);
  }
  useEffect(() => () => {cancelAnimationFrame(frame.current);cancelAnimationFrame(textFrame.current);}, []);

  function go(next: Target) {
    const view = viewport.current;
    const surface = pages.current[next.page - 1];
    if (!view || !surface) {
      pending.current = next;
      return;
    }
    const bounds = surface.getBoundingClientRect();
    view.scrollTop += bounds.top - view.getBoundingClientRect().top + bounds.height * next.offset - 12;
    if (next.region) {
      const left = bounds.left - view.getBoundingClientRect().left + bounds.width * next.region.x;
      const w = bounds.width * next.region.w;
      if (left < 8 || left + w > view.clientWidth - 8) {
        view.scrollLeft += left + (Math.min(w, view.clientWidth - 16) - view.clientWidth) / 2;
      }
    } else if (next.left !== undefined) {
      view.scrollLeft = next.left * (view.scrollWidth - view.clientWidth);
    }
    pending.current = null;
    updateVisible();
  }
  useImperativeHandle(ref, () => ({
    jump(page, offset = 0, left) {cancelAnimationFrame(textFrame.current);go({page, offset, left});},
    jumpRegion(page, region) {
      cancelAnimationFrame(textFrame.current);
      go({page, offset:Math.max(0, region.y - .14), region});
    },
    jumpText(page, quote) {
      cancelAnimationFrame(textFrame.current);
      go({page,offset:0});
      const deadline=performance.now()+1800;
      const normalize=(value:string)=>value.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
      const sought=normalize(quote);
      function locate() {
        const surface=pages.current[page-1];
        const runs=surface?.querySelectorAll<HTMLSpanElement>('.textLayer span');
        if ((!runs?.length || !surface) && performance.now()<deadline) {
          textFrame.current=requestAnimationFrame(locate);
          return;
        }
        if (!runs?.length || !surface) return;
        const textRuns=Array.from(runs).filter(span=>!span.querySelector('span') && span.textContent?.trim());
        const shifts:number[]=[];
        let joined='';
        for (const span of textRuns) {shifts.push(joined.length);joined+=normalize(span.textContent||'')+' ';}
        const from=joined.indexOf(sought);
        if (from<0 || !sought) return;
        const end=shifts.findIndex(offset=>offset>from);
        const index=(end<0?shifts.length:end)-1;
        const found=textRuns[index];
        if (found) {
          const root=surface.getBoundingClientRect();
          go({page,offset:Math.max(0,(found.getBoundingClientRect().top-root.top)/root.height-.15)});
          found.animate([{backgroundColor:'#efbf6b99'},{backgroundColor:'transparent'}],{duration:2000});
        }
      }
      textFrame.current=requestAnimationFrame(locate);
    },
    anchor(segment) {
      const view = viewport.current?.getBoundingClientRect();
      const surface = pages.current[segment.page - 1]?.getBoundingClientRect();
      const rect = segment.rects[segment.rects.length - 1];
      if (!view || !surface || !rect) return null;
      const x = surface.left + rect.x * surface.width;
      const y = surface.top + rect.y * surface.height;
      const result = new DOMRect(x, y, rect.w * surface.width, rect.h * surface.height);
      return result.bottom < view.top || result.top > view.bottom
        || result.right < view.left || result.left > view.right ? null : result;
    },
  }));
  useLayoutEffect(() => {
    if (!sizes.length && !extracted?.length) return;
    const key = [width, zoom, Boolean(extracted), sizes.length].join(':');
    const next = pending.current ?? position.current;
    if (key !== previousLayout.current || pending.current) {
      previousLayout.current = key;
      go({...next, page:Math.min(next.page, extracted?.length ?? sizes.length)});
    } else if (!extracted) {
      go(next);
    }
  }, [sizes, width, zoom, Boolean(extracted), extracted?.length]);

  useEffect(() => {
    if (!props.areaMode) {drawing.current = null; setArea(null);}
  }, [props.areaMode]);

  function areaAt(x: number, y: number, minimum: number): Segment | null {
    const origin = drawing.current;
    const surface = origin && pages.current[origin.page - 1]?.getBoundingClientRect();
    if (!origin || !surface) return null;
    const right = Math.max(origin.x, x), bottom = Math.max(origin.y, y);
    const left = Math.min(origin.x, x), top = Math.min(origin.y, y);
    const box = boxOf(new DOMRect(left, top, right - left, bottom - top), surface);
    if (!box || box.w * surface.width < minimum || box.h * surface.height < minimum) return null;
    return {page:origin.page, rects:[box]};
  }

  function selectText(x: number, y: number) {
    const selection = window.getSelection();
    const view = viewport.current;
    if (!view) return;
    if (selection && !selection.isCollapsed && selection.rangeCount &&
        view.contains(selection.anchorNode) && view.contains(selection.focusNode)) {
      const quote = selection.toString().trim().slice(0, 6000);
      if (!quote) return;
      const range = selection.getRangeAt(0);
      const segments = pages.current.flatMap((surface, i) => {
        if (!surface || !range.intersectsNode(surface)) return [];
        const surfaceBounds = surface.getBoundingClientRect();
        const walker=document.createTreeWalker(surface,NodeFilter.SHOW_TEXT);
        const rects:Box[]=[];
        for(let node=walker.nextNode();node;node=walker.nextNode()){
          if(!node.textContent?.trim() || !range.intersectsNode(node) ||
            !node.parentElement?.closest('.textLayer,.pdf-extracted p'))continue;
          const fragment=document.createRange();
          fragment.selectNodeContents(node);
          if(node===range.startContainer)fragment.setStart(node,range.startOffset);
          if(node===range.endContainer)fragment.setEnd(node,range.endOffset);
          for(const rect of fragment.getClientRects()){
            const box=boxOf(rect,surfaceBounds);
            if(box && rect.width && rect.height)rects.push(box);
          }
        }
        return rects.length?[{page:i + 1, rects:lineBoxes(rects).slice(0, 100)}]:[];
      }).slice(0, 12);
      if (segments.length) {
        setPinned(segments.map(segment => segment.page));
        callbacks.current.onSelection({quote, segments, anchor:segments[segments.length - 1]});
      }
      return;
    }
    setPinned([]);
    if (start.current && Math.hypot(x - start.current.x, y - start.current.y) > 6) return;
    const surface = pages.current.find(item => {
      const b = item?.getBoundingClientRect();
      return b && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
    });
    const bounds = surface?.getBoundingClientRect();
    if (surface && bounds) {
      const bx = (x - bounds.left) / bounds.width, by = (y - bounds.top) / bounds.height;
      const page = pages.current.indexOf(surface) + 1;
      const hits = notesByPage.get(page)?.filter(({segment}) => segment.rects.some(rect =>
        bx >= rect.x && bx <= rect.x + rect.w && by >= rect.y && by <= rect.y + rect.h));
      if (hits?.length) callbacks.current.onPickNotes(hits.map(({note}) => note.id));
    }
    callbacks.current.onSelection(null);
  }

  const pageWidth = Math.max(1, Math.floor(width * zoom));
  const rows = extracted ?? sizes.map((_, i) => ({page:i + 1, text:''}));
  return <div className={'pdf-scroll'+(props.areaMode?' region-mode':'')} ref={viewport} role="region" aria-label="PDF 阅读区" tabIndex={0}
    onScroll={queueVisible}
    onPointerDown={e => {
      start.current = {x:e.clientX, y:e.clientY};
      const surface=(e.target as HTMLElement).closest<HTMLElement>('[data-page]');
      if (surface?.dataset.page) setPinned([Number(surface.dataset.page)]);
      if (props.areaMode && surface?.dataset.page && e.button === 0 && e.isPrimary) {
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        drawing.current = {page:Number(surface.dataset.page), x:e.clientX, y:e.clientY, pointer:e.pointerId};
        setArea(null);
        callbacks.current.onArea?.(null);
        e.currentTarget.setPointerCapture(e.pointerId);
      }
    }}
    onPointerMove={e => {
      if (drawing.current?.pointer === e.pointerId) setArea(areaAt(e.clientX, e.clientY, 1));
    }}
    onPointerCancel={e => {
      if (drawing.current?.pointer === e.pointerId) {drawing.current = null; setArea(null);}
    }}
    onPointerUp={e => {
      if (!props.areaMode) {selectText(e.clientX, e.clientY); return;}
      if (drawing.current?.pointer !== e.pointerId) return;
      const segment = areaAt(e.clientX, e.clientY, 8);
      drawing.current = null;
      setArea(null);
      if (!segment) selectText(e.clientX,e.clientY);
      callbacks.current.onArea?.(segment);
    }}
    onKeyUp={e => {if (e.shiftKey && !props.areaMode) selectText(-1, -1);}}>
    {!rows.length && <div className="empty">{error || '正在加载 PDF…'}</div>}
    <div className="pdf-box">
      {rows.map(({page, text}) => {
        const mounted = (page >= visible[0] - 2 && page <= visible[1] + 2) || pinned.includes(page);
        const marks = extracted ? [] : notesByPage.get(page)?.map(({note, segment}) =>
          <div key={note.id} className={`marker-ink${note.kind === 'area' ? ' region-ink' : ''}${note.id===activeNote?' focused':''}`} data-color={note.color || 'mint'}>
            {(note.kind === 'area' ? segment.rects : lineBoxes(segment.rects)).map((r,i)=><span key={i} className={note.id===activeNote?'is-active':''} data-color={note.color || 'mint'}
              style={{left:r.x*100+'%',top:(r.y+(note.kind==='area'?0:r.h*.33))*100+'%',width:r.w*100+'%',height:r.h*(note.kind==='area'?100:62)+'%'}}/>)}
          </div>);
        const selectedArea = area ?? props.areaSelection;
        const draft = selectedArea?.page === page ? selectedArea.rects[0] : null;
        return <div data-page={page} key={page} ref={node => {pages.current[page - 1] = node;}}
          className={extracted ? 'extracted pdf-extracted' : 'pdf-page'}
          style={extracted ? undefined : {width:pageWidth, height:pageWidth * sizes[page - 1]}}>
          {extracted ? <><b>第 {page} 页</b><p>{text || '此页无可提取文字，需要 OCR。'}</p></> :
            <>{mounted && pdf && <PageCanvas pdf={pdf} page={page} width={pageWidth}/>}<div className="highlight-layer">{marks}
              {draft && <span className="region-draft" style={{left:`${draft.x * 100}%`,top:`${draft.y * 100}%`,width:`${draft.w * 100}%`,height:`${draft.h * 100}%`}}/>}
            </div></>}
        </div>;
      })}
    </div>
  </div>;
});
