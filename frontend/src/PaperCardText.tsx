import {useEffect, useRef, useState} from 'react';
import ReadingMarkdown from './ReadingMarkdown';
import type {Paper} from './api';
import {requestAnalysis} from './annotate';

/** 模型常用单个换行分段（“**一句话总结**：…\n**研究问题**：…”），Markdown 会把它们并成一段，这里改成硬换行。 */
const keepLines = (text: string) => text.replace(/([^\n])\n(?!\n)/g, '$1  \n');

/**
 * 论文卡片的正文：有中文译文先看译文，没有就看 AI 概览，再没有就看原文摘要；
 * 都可以切回原文，太长时折叠，点“展开全文”看完整内容。
 */
export function PaperCardText({p, view}: {p: Paper; view: string}) {
  const [open, setOpen] = useState(false);
  const [original, setOriginal] = useState(false);
  const curated = view === 'classics' ? p.curation : '';
  const translation = curated ? '' : p.analysis?.translation || '';
  const overview = curated ? '' : p.analysis?.summary || p.summary?.text || '';
  let label = '', text = '';
  if (curated) {label = '精选理由'; text = curated;}
  else if (translation && !original) {label = '中文摘要'; text = translation;}
  else if (overview && !original) {label = 'AI 概览'; text = overview;}
  else {label = p.abstract ? '原文摘要' : ''; text = p.curation || p.abstract || '暂无摘要，可更新元数据或上传 PDF 后解读。';}
  const switchable = !curated && !!(translation || overview) && !!p.abstract;
  const long = text.length > 150 || text.split('\n').length > 3;
  return <div className="paper-text">
    {label && <div className="paper-text-head"><span className={label === '原文摘要' ? 'plain' : ''}>{label}</span>
      {switchable && <button type="button" className="text-button" onClick={() => setOriginal(!original)}>
        {original ? (translation ? '看中文摘要' : '看 AI 概览') : '看原文'}</button>}</div>}
    <div className={'paper-abstract' + (open || !long ? ' open' : '')}><ReadingMarkdown text={keepLines(text)}/></div>
    {long && <button type="button" className="text-button paper-more" onClick={() => setOpen(!open)}>{open ? '收起' : '展开全文'}</button>}
  </div>;
}

/** 推荐理由（模型结合研究方向写的一句话）放前面；关键词、关注作者这些规则依据另起一行。 */
export function PaperReasons({p}: {p: Paper}) {
  if (p.excluded?.length) return <div className="reason excluded"><span>筛除依据</span>{p.excluded.join('；')}</div>;
  const ai = p.analysis?.reason;
  const rules = (p.reasons ?? []).filter(reason => reason && reason !== ai);
  if (!ai && !rules.length) return null;
  return <div className="reason">
    {ai && <p className="reason-ai"><span>推荐理由</span>{ai}</p>}
    {rules.length > 0 && <p className="reason-rules"><span>{ai ? '规则依据' : '推荐依据'}</span>{rules.join('；')}</p>}
  </div>;
}

/**
 * 卡片正文：中文标题、作者、中文摘要（或 AI 概览 / 原文）、推荐理由。
 * 每日推荐由页面统一批量翻译；搜论文、经典必读、论文库（lazy）在卡片滚到眼前时才请求，结果合并进来。
 */
export function PaperCardBody({p, view, directionId, lazy}: {p: Paper; view: string; directionId: string; lazy: boolean}) {
  const host = useRef<HTMLDivElement>(null);
  const [extra, setExtra] = useState<Paper['analysis']>();
  const analysis = p.analysis?.title_zh ? p.analysis : extra ?? p.analysis;
  const paper: Paper = analysis === p.analysis ? p : {...p, analysis,
    reasons: [...(p.reasons ?? []).filter(r => r !== p.analysis?.reason), ...(analysis?.reason ? [analysis.reason] : [])]};
  useEffect(() => {
    setExtra(undefined);
    if (!lazy || p.analysis?.title_zh || !directionId || !host.current) return;
    let alive = true;
    const watcher = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      watcher.disconnect();
      void requestAnalysis(directionId, p.id).then(value => {if (alive && value) setExtra(value);});
    }, {rootMargin: '200px'});
    watcher.observe(host.current);
    return () => {alive = false; watcher.disconnect();};
  }, [p.id, lazy, directionId, !!p.analysis?.title_zh]);
  return <div ref={host} className="paper-card-body">
    {analysis?.title_zh && <div className="paper-title-zh">{analysis.title_zh}</div>}
    <div className="authors">{p.authors.slice(0, 3).join(' · ')}{p.authors.length > 3 ? ' 等' : ''}</div>
    <PaperCardText p={paper} view={view}/>
    <PaperReasons p={paper}/>
  </div>;
}
