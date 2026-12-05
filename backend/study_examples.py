"""Curated study boards built from versioned, openly available source PDFs."""

import asyncio
import hashlib
import json
import re
from pathlib import Path
from tempfile import NamedTemporaryFile

import pymupdf
import httpx

from . import db, sources, study


CONTENT = Path(__file__).with_name('example_content')
COLORS = {'text': 'mint', 'area': 'sky'}


def _templates():
    return [json.loads(path.read_text(encoding='utf-8')) for path in sorted(CONTENT.glob('*.json'))]


def _board_id(slug):
    return 'example-' + slug


def list_examples():
    samples = []
    for template in _templates():
        board = db.get('study_boards', _board_id(template['id']))
        samples.append({
            'id': template['id'], 'name': template['name'], 'description': template['description'],
            'paper_count': len(template['papers']), 'card_count': len(board['cards'] if board else template['cards']),
            'installed': board is not None, 'board_id': board['id'] if board else None,
        })
    return samples


def _write_pdf(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, suffix='.part', delete=False) as temporary:
        temporary.write(content)
        pending = Path(temporary.name)
    try:
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def _matches(content, paper):
    return content.startswith(b'%PDF') and hashlib.sha256(content).hexdigest() == paper['sha256']


async def _asset(paper):
    cache = db.DATA / 'study-example-pdfs' / (paper['sha256'] + '.pdf')
    if cache.is_file():
        content = await asyncio.to_thread(cache.read_bytes)
        if _matches(content, paper):
            return cache
    try:
        limit = paper.get('download_limit_bytes')
        content = (await sources.download_public(paper['pdf_url'], max_bytes=limit) if limit
                   else await sources.download_public(paper['pdf_url']))
    except (httpx.HTTPError, OSError, ValueError) as exc:
        raise ValueError(f"暂时无法下载样例论文《{paper['label']}》，请稍后重试。") from exc
    if not _matches(content, paper):
        raise ValueError(f"《{paper['label']}》的 PDF 版本校验失败，无法安全定位样例标注。")
    await asyncio.to_thread(_write_pdf, cache, content)
    return cache


def _excerpt(document, anchor, paper, text):
    index = anchor['page'] - 1
    page = document[index]
    if 'find' in anchor:
        quote = anchor['find']
        hits = page.search_for(quote)
        if len(hits) != 1:
            raise ValueError(f"《{paper['title']}》第 {index+1} 页的样例文字定位有误。")
        hit = hits[0]
        x, y = hit.x0 / page.rect.width, hit.y0 / page.rect.height
        w, h = hit.width / page.rect.width, hit.height / page.rect.height
        kind = 'text'
    else:
        quote = ''
        x,y,w,h = anchor['box']
        kind = 'area'
    if min(x,y) < 0 or min(w,h) <= 0 or x+w > 1.000001 or y+h > 1.000001:
        raise ValueError('样例标注区域超出 PDF 页面。')
    rects = [dict(x=x,y=y,w=w,h=h)]
    return db.make_note(paper['id'], text, quote, index+1, rects, paper['pdf_hash'],
                        [{'page':index+1,'rects':rects}], anchor.get('color',COLORS[kind]), kind)


def _prepare(template, paths):
    board_id = _board_id(template['id'])
    ids = {card['id']: db.uid() for card in template['cards']}
    cards = {
        card['id']: {'id':ids[card['id']], 'parent':ids[card['parent']] if card.get('parent') else None,
                     'title':card['title'], 'body':card.get('body',''), 'links':[ids[key] for key in card.get('links',[])]}
        for card in template['cards']
    }
    for recipe in template['cards']:
        if 'style' in recipe:
            cards[recipe['id']]['style'] = study.node_style(recipe['style'])
    papers, notes = [], []
    for entry in template['papers']:
        stored = paths[entry['id']]
        with pymupdf.open(stored) as document:
            filename = stored.name
            paper = sources.make_paper(id=f"{board_id}-{entry['id']}", title=entry['title'],
                authors=entry['authors'], abstract=entry['summary'], published=str(entry['year']),
                url=entry['url'], pdf_url=entry['pdf_url'], source='专题样例', venue=entry['venue'],
                pdf_file=filename,pdf_hash=entry['sha256'], study_example=template['id'],
                pages=[{'page':page.number+1,'text':page.get_text(sort=True)} for page in document])
            papers.append(paper)
            for item in template['cards']:
                anchor = item.get('anchor')
                if anchor and anchor['paper'] == entry['id']:
                    note = _excerpt(document, anchor, paper, cards[item['id']]['body'])
                    notes.append(note)
                    cards[item['id']].update(note_id=note['id'], body='')
    for entry, paper in zip(template['papers'], papers, strict=True):
        filename = paper['pdf_file']
        destination = db.paper_dir() / filename
        if not destination.exists():
            _write_pdf(destination, paths[entry['id']].read_bytes())
    board = {'id':board_id,'example':template['id'],'name':template['name'],
             'paper_ids':[paper['id'] for paper in papers],'cards':list(cards.values()),'updated':db.now(),
             'example_styles_applied': True}
    return papers, notes, board


def _save(template, paths):
    papers, notes, board = _prepare(template, paths)
    with db.connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if not conn.execute('SELECT 1 FROM study_boards WHERE id=?', (board['id'],)).fetchone():
            for paper in papers:
                conn.execute('INSERT INTO papers VALUES (?,?)', (paper['id'],json.dumps(paper,ensure_ascii=False)))
            for note in notes:
                db.insert_note(conn,note)
            conn.execute('INSERT INTO study_boards VALUES (?,?)', (board['id'],json.dumps(board,ensure_ascii=False)))
    return study.read(board['id'])


async def open_example(slug):
    template = next((example for example in _templates() if example['id'] == slug), None)
    if template is None:
        return None
    board_id = _board_id(slug)
    if (board := db.get('study_boards', board_id)) is not None:
        if not board.get('example_styles_applied') and any('style' in card for card in template['cards']):
            with db.connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                board = study._load(conn, board_id)
                if not board.get('example_styles_applied'):
                    styles = {card['title']: card['style'] for card in template['cards'] if 'style' in card}
                    for card in board['cards']:
                        if card['title'] in styles and 'style' not in card:
                            card['style'] = study.node_style(styles[card['title']])
                    board['example_styles_applied'] = True
                    conn.execute('UPDATE study_boards SET data=? WHERE id=?', (json.dumps(board, ensure_ascii=False), board_id))
        return study.read(board_id)
    paths = {}
    for paper in template['papers']:
        if not re.fullmatch('[a-f0-9]{64}', paper['sha256']):
            raise ValueError('样例 PDF 的版本校验信息无效。')
        paths[paper['id']] = await _asset(paper)
    return await asyncio.to_thread(_save, template, paths)
