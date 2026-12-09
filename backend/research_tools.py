"""Evidence-backed research tools for a single paper."""
import asyncio
import hashlib
import json
import re
import unicodedata
from datetime import datetime, timedelta, timezone

from . import ai, db, sources
from .security import decrypt


def normalized(text):
    return ' '.join(unicodedata.normalize('NFKC', text).casefold().replace('\u00ad', '').split())


def json_answer(text):
    value = text.strip()
    if value.startswith('```'):
        value = re.sub(r'^\x60{3}(?:json)?\s*|\s*\x60{3}$', '', value, flags=re.I)
    try:
        return json.loads(value)
    except ValueError as exc:
        raise ValueError('模型返回的结构无法读取，请重试或换一个模型。') from exc


def page_batches(pages):
    batch = []
    size = 0
    for number, text in pages.items():
        if batch and size + len(text) > 22000:
            yield batch
            batch, size = [], 0
        batch.append((number, text))
        size += len(text)
    if batch:
        yield batch


async def make_mindmap(paper, abstract_only=False):
    pages = {row['page']: row['text'][:12000] for row in paper.get('pages', []) if row['text'].strip()}
    use_pdf = bool(not abstract_only and pages and not paper.get('scanned'))
    covered = []
    if use_pdf:
        batches = list(page_batches(pages))
        if len(batches) == 1:
            material = '\n'.join(f'[第{n}页] {text}' for n, text in batches[0])
            covered = list(pages)
        else:
            pieces = []
            for batch in batches:
                material = '\n'.join(f'[第{n}页] {text}' for n, text in batch)
                prompt = f'为思维导图提取这部分论文的 4–6 条要点，每条保留页码和逐字引用（最多 140 字）。\n{material}'
                result = await ai.generate(ai.SYSTEM, prompt, 'mindmap')
                pieces.append(result['text'])
                covered.extend(n for n, _ in batch)
            material = '\n'.join(pieces)
        basis = '正文' if all(len(row['text']) <= 12000 for row in paper.get('pages', [])) else '正文节选'
    else:
        material = paper.get('abstract') or ''
        if not material.strip():
            raise ValueError('暂无可用于生成导图的正文或摘要。')
        basis = '仅摘要'
    prompt = (
        f"论文：{paper['title']}\n依据：{basis}\n{material}\n"
        '请用中文输出 JSON 对象，只有一个 nodes 数组。每个节点为 '
        '{"id":"唯一短 ID","parent":null 或父节点 ID,"title":"短标题","detail":"一句解释","page":null 或真实页号,"quote":"原文逐字摘录或空字符串"}。'
        '只设一个根节点及不超过 35 个节点。按文章内容选择有意义的分支。先写父节点。'
        '摘录必须来自输入，摘要层级不给论文页码。'
    )
    answer = await ai.generate(ai.SYSTEM, prompt, 'mindmap')
    result = json_answer(answer['text'])
    rows = result.get('nodes') if isinstance(result, dict) else None
    if not isinstance(rows, list) or not 1 <= len(rows) <= 35:
        raise ValueError('导图节点格式不正确，请重试。')
    ids = {}
    nodes = []
    for value in rows:
        if not isinstance(value, dict):
            raise ValueError('导图节点格式不正确。')
        key, parent = value.get('id'), value.get('parent')
        title = value.get('title')
        if (not isinstance(key, str) or not key or key in ids or
                not isinstance(title, str) or not title.strip() or
                (parent is not None and (not isinstance(parent, str) or parent not in ids)) or
                (parent is None and nodes)):
            raise ValueError('导图必须具有唯一根节点及有效的父子关系。')
        ids[key] = db.uid()
        page = value.get('page')
        quote = str(value.get('quote') or '')[:350]
        grounded = use_pdf and type(page) is int and page in pages and len(normalized(quote)) >= 8 and normalized(quote) in normalized(pages[page])
        evidence = {'page': page, 'quote': quote} if grounded else None
        nodes.append({'id': ids[key], 'parent': ids.get(parent), 'title': title.strip()[:160],
                      'detail': str(value.get('detail') or '')[:800], 'kind':'paper', 'evidence':evidence})
    graph = dict(id=db.uid(), paper_id=paper['id'], revision=1, basis=basis, nodes=nodes,
                 pages=covered, file_hash=paper.get('pdf_hash','') if use_pdf else '',
                 model=answer['model'], provider=answer['provider'], created=db.now(), updated=db.now())
    db.put('mindmaps', graph['id'], graph)
    return graph


def edit_mindmap(paper_id, graph_id, request):
    with db.connect() as connection:
        connection.execute('BEGIN IMMEDIATE')
        row = connection.execute('SELECT data FROM mindmaps WHERE id=?', (graph_id,)).fetchone()
        graph = json.loads(row['data']) if row else {}
        if graph.get('paper_id') != paper_id:
            raise ValueError('找不到此版本的思维导图。')
        if request.get('revision') != graph['revision']:
            raise ValueError('图谱已被另一窗口更新。本次编辑仍在当前界面，请刷新后重新确认。')
        title, detail = request.get('title'), request.get('detail', '')
        if not isinstance(title, str) or not title.strip() or len(title) > 160 or not isinstance(detail, str) or len(detail) > 800:
            raise ValueError('节点标题不能为空，标题最多 160 字，说明最多 800 字。')
        nodes = graph['nodes']
        target = next((n for n in nodes if n['id'] == request.get('node_id')), None)
        if target is None:
            raise ValueError('找不到节点。')
        if request.get('operation') == 'add':
            if len(nodes) >= 100:
                raise ValueError('每张导图最多保存 100 个节点。')
            nodes.append(dict(id=db.uid(), parent=target['id'], title=title.strip(), detail=detail,
                              kind='personal', evidence=None))
        elif request.get('operation') == 'edit':
            if target['kind'] == 'paper':
                target['original'] = {'title':target['title'], 'detail':target['detail']}
                target['kind'] = 'edited'
            target.update(title=title.strip(), detail=detail)
        else:
            raise ValueError('未知的编辑操作。')
        graph.update(revision=graph['revision'] + 1, updated=db.now())
        connection.execute('UPDATE mindmaps SET data=? WHERE id=?', (json.dumps(graph,ensure_ascii=False), graph_id))
    return graph


def work_id(value):
    match = re.fullmatch(r'(?:https://openalex\.org/)?(W\d+)', value or '', flags=re.I)
    return match[1].upper() if match else ''


async def openalex(path='', params=None):
    query = dict(params or {})
    credential = db.setting('secrets',{}).get('openalex_key','')
    if credential:
        query['api_key'] = decrypt(credential)
    return await sources.request_json('https://api.openalex.org/works' + path, query)


def graph_node(work):
    paper = sources.from_openalex(work)
    return {key: paper[key] for key in ('title','authors','abstract','published','url','doi','openalex_id','venue','citations')} | {
        'id': work_id(work['id']), 'local_id':'', 'year': work.get('publication_year') or int((paper['published'] or '0')[:4] or 0),
    }


def link_local(nodes):
    local = db.all_rows('papers')
    by_doi = {p['doi']:p for p in local if p.get('doi')}
    by_id = {p.get('openalex_id') or p['id'].removeprefix('oa-'):p for p in local}
    for node in nodes:
        paper = by_id.get(node['id']) or by_doi.get(node['doi'])
        if paper:
            node['local_id'] = paper['id']
            node['saved'] = paper.get('saved',False)


async def resolve_work(paper):
    wid = work_id(paper.get('openalex_id') or paper['id'].removeprefix('oa-'))
    if wid:
        return await openalex('/' + wid)
    doi = paper.get('doi')
    if doi and re.fullmatch(r'10\.\d{4,9}/[^?#\s]+', doi):
        try:
            return await openalex('/https://doi.org/' + doi)
        except sources.httpx.HTTPStatusError as exc:
            if exc.response.status_code != 404:
                raise
    rows = (await openalex(params={'search':paper['title'], 'per-page':8})).get('results',[])
    exact = [row for row in rows if normalized(row.get('title') or '') == normalized(paper['title'])]
    surname = normalized((paper.get('authors') or [''])[0]).split()
    year = (paper.get('published') or '')[:4]
    reliable = [row for row in exact if surname and year and
                row.get('publication_year') == int(year) and
                any(surname[-1] in normalized(a['author'].get('display_name','')).split()
                    for a in row.get('authorships', []))] if year.isdecimal() else []
    if len(reliable) == 1:
        return reliable[0]
    return {'candidates':[graph_node(row) for row in (exact or rows[:4])]}


async def relations(paper, target='', refresh=False):
    if target and not work_id(target):
        raise ValueError('OpenAlex 记录编号无效。')
    cache_key = hashlib.sha256((paper['id']+'|'+target+'|v2').encode()).hexdigest()
    cached = db.get('relation_cache',cache_key)
    if cached and not refresh and datetime.fromisoformat(cached['fetched']) + timedelta(days=3) > datetime.now(timezone.utc):
        link_local(cached['nodes'])
        return cached
    try:
        center = await openalex('/' + target) if target else await resolve_work(paper)
        if 'candidates' in center:
            return center
        root = graph_node(center)
        refs = [work_id(v) for v in center.get('referenced_works', [])]
        related = [work_id(v) for v in center.get('related_works', [])]
        ids = list(dict.fromkeys(v for v in refs[:40]+related[:10] if v))[:50]  # OpenAlex 一次最多按 50 个编号查
        async def outgoing():
            return (await openalex(params={'filter':'openalex_id:'+'|'.join(ids),'per-page':len(ids)})).get('results',[]) if ids else []
        async def incoming():  # 引用本文的论文：按被引次数取最有影响的
            return await openalex(params={'filter':'cites:'+root['id'],'per-page':24,'sort':'cited_by_count:desc'})
        outgoing_data, incoming_data = await asyncio.gather(outgoing(),incoming())
        works = {work_id(w['id']): w for w in outgoing_data + incoming_data.get('results',[])}
        upstream = {work_id(w['id']):graph_node(w) for w in outgoing_data}
        downstream = {work_id(w['id']):graph_node(w) for w in incoming_data.get('results',[])}
        nodes = {root['id']:root} | upstream | downstream
        edges = [{'from':root['id'],'to':wid,'kind':'references'} for wid in refs if wid in upstream]
        edges += [{'from':wid,'to':root['id'],'kind':'cited_by'} for wid in downstream]
        edges += [{'from':root['id'],'to':wid,'kind':'related'} for wid in related[:10] if wid in upstream and wid not in refs]
        # 周边论文之间的引用：哪些参考文献也被后来的工作引用，构成真正的网络
        edges += [{'from':wid,'to':cited,'kind':'links'} for wid, work in works.items()
                  for cited in dict.fromkeys(work_id(v) for v in work.get('referenced_works', []))
                  if cited in nodes and cited != wid and cited != root['id'] and wid != root['id']]
        result = dict(center=root['id'], nodes=list(nodes.values()), edges=edges, fetched=db.now(),
                      totals={'references':len(refs),'cited_by':incoming_data.get('meta',{}).get('count',len(downstream)),'related':len(related)})
        db.put('relation_cache', cache_key, result)
        link_local(result['nodes'])
        return result
    except (sources.httpx.HTTPError, ValueError):
        if cached:
            link_local(cached['nodes'])
            return cached | {'stale':True}
        raise
