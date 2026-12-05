"""Multi-paper study boards and their links to workspace annotations."""

import json

from fastapi import HTTPException

from . import db


def _required_text(value, message, limit):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        raise ValueError(message)
    return value.strip()


def _load(conn, bid):
    row = conn.execute('SELECT data FROM study_boards WHERE id=?', (bid,)).fetchone()
    if not row:
        raise HTTPException(404, '专题导图不存在。')
    return json.loads(row['data'])


def _present(conn, board):
    papers = []
    for pid in board['paper_ids']:
        row = conn.execute('SELECT data FROM papers WHERE id=?', (pid,)).fetchone()
        if row:
            paper = json.loads(row['data'])
            papers.append({key: paper.get(key, '') for key in ('id', 'title', 'pdf_file', 'pdf_hash')})

    cards = []
    for card in board['cards']:
        if not card.get('note_id'):
            cards.append(card)
            continue
        row = conn.execute('SELECT data FROM notes WHERE id=?', (card['note_id'],)).fetchone()
        cards.append(card | {'source': json.loads(row['data']) if row else None})
    return board | {'papers': papers, 'cards': cards}


def list_boards():
    return [
        {key: board[key] for key in ('id', 'name', 'paper_ids', 'updated')}
        | {'card_count': len(board['cards']), 'example': board.get('example','')}
        for board in sorted(db.all_rows('study_boards'), key=lambda item: item['updated'], reverse=True)
    ]


def create(name, papers):
    board = {
        'id': db.uid(), 'name': _required_text(name, '请输入 1–100 字的专题名称。', 100),
        'paper_ids': [paper['id'] for paper in papers], 'cards': [], 'updated': db.now(),
    }
    db.put('study_boards', board['id'], board)
    return read(board['id'])


def read(bid):
    with db.connect() as conn:
        return _present(conn, _load(conn, bid))


def _card_parent(cards, parent, card_id=None):
    if parent is not None and (not isinstance(parent, str) or parent not in cards):
        raise ValueError('上级卡片不存在。')
    ancestor = parent
    while ancestor is not None:
        if ancestor == card_id:
            raise ValueError('卡片不能移到自己的分支内。')
        ancestor = cards[ancestor]['parent']
    return parent


def _card_body(values):
    body = values.get('body', '')
    if not isinstance(body, str) or len(body) > 20000:
        raise ValueError('卡片笔记最多 20,000 字。')
    return body.strip()


def _card_links(cards, targets, card_id=None):
    if not isinstance(targets, list) or any(
        not isinstance(target, str) or target == card_id or target not in cards for target in targets
    ):
        raise ValueError('关联卡片不存在或指向自身。')
    return list(dict.fromkeys(targets))


def node_style(value):
    choices = {
        'color': ('jade', 'blue', 'violet', 'amber', 'rose', 'slate'),
        'shape': ('square', 'rounded', 'pill'),
        'emphasis': ('standard', 'filled', 'key'),
    }
    if not isinstance(value, dict) or any(
        key not in choices or option not in choices[key] for key, option in value.items()
    ):
        raise ValueError('节点样式选项无效。')
    return value


def _add_card(conn, board, cards, values, annotation):
    parent = _card_parent(cards, values.get('parent'))
    note_id = values.get('note_id')
    if annotation is not None and note_id:
        raise ValueError('请选择一种卡片来源。')
    if note_id:
        row = conn.execute('SELECT data FROM notes WHERE id=?', (note_id,)).fetchone()
        if not row:
            raise HTTPException(404, '标注已不存在。')
        source = json.loads(row['data'])
    else:
        source = annotation

    if source:
        if source['paper_id'] not in board['paper_ids']:
            raise ValueError('请先把原文加入当前专题。')
        if not source.get('page'):
            raise ValueError('这条笔记没有可跳转的原文位置。')
        duplicate = next((card for card in cards.values() if card.get('note_id') == source['id']), None)
        if duplicate:
            return duplicate['id']
        if annotation is not None:
            db.insert_note(conn, annotation)
    return _append_card(board, cards, values, parent, source)


def _append_card(board, cards, values, parent, source):
    fallback = ''
    if source:
        fallback = source.get('quote') or source.get('text') or (
            '框选截图' if source.get('kind') == 'area' else '阅读笔记'
        )
    title = _required_text(values.get('title') or ' '.join(fallback.split())[:80], '请输入 1–160 字的卡片标题。', 160)
    card = {'id': db.uid(), 'parent': parent, 'title': title, 'body': _card_body(values),
            'links': _card_links(cards, values.get('links', []))}
    if source:
        card['note_id'] = source['id']
        removed = board.get('detached_note_ids', [])
        if source['id'] in removed:
            removed.remove(source['id'])
    board['cards'].append(card)
    return card['id']


def _import_notes(conn, board, cards, values):
    paper_id = values.get('paper_id')
    if paper_id not in board['paper_ids']:
        raise ValueError('请先把原文加入当前专题。')
    parent = _card_parent(cards, values.get('parent'))
    ids = values.get('note_ids')
    if not isinstance(ids, list) or not ids or any(not isinstance(nid, str) for nid in ids):
        raise ValueError('请选择要导入的阅读笔记。')
    notes = {row['id']: json.loads(row['data']) for row in conn.execute(
        'SELECT id,data FROM notes WHERE paper_id=?', (paper_id,)
    )}
    if any(nid not in notes for nid in ids):
        raise ValueError('部分笔记已删除或不属于这篇论文，请重新打开导入窗口。')
    linked = {card.get('note_id') for card in cards.values()}
    imported = [
        _append_card(board, cards, {}, parent, notes[nid])
        for nid in dict.fromkeys(ids) if nid not in linked
    ]
    return imported


def _move_card(ordered, cards, card, values):
    placement = values.get('placement')
    target_id = values.get('target_id')
    if placement not in ('before', 'after', 'child'):
        raise ValueError('请选择有效的放置位置。')
    if target_id == card['id']:
        raise ValueError('请选择其他卡片作为目标。')
    if target_id is not None and (not isinstance(target_id, str) or target_id not in cards):
        raise ValueError('目标卡片不存在。')
    if placement == 'child':
        parent = target_id
    elif target_id is not None:
        parent = cards[target_id]['parent']
    else:
        raise ValueError('专题根节点只能接收子卡片。')
    _card_parent(cards, parent, card['id'])

    ordered.remove(card)
    card['parent'] = parent
    if placement == 'child':
        ordered.append(card)
    else:
        index = ordered.index(cards[target_id])
        ordered.insert(index + (placement == 'after'), card)


def _delete_card(conn, board, card, delete_note):
    if not isinstance(delete_note, bool):
        raise ValueError('请选择是否同时删除阅读笔记。')
    card_id = card['id']
    children = [item for item in board['cards'] if item['parent'] == card_id]
    child_ids = {child['id'] for child in children}
    for child in children:
        child['parent'] = card['parent']
    remaining = []
    for item in board['cards']:
        if card_id in item.get('links', []):
            item['links'].remove(card_id)
        if item['id'] == card_id:
            remaining.extend(children)
        elif item['id'] not in child_ids:
            remaining.append(item)
    board['cards'] = remaining
    if note_id := card.get('note_id'):
        if delete_note:
            conn.execute('DELETE FROM notes WHERE id=?', (note_id,))
        else:
            board.setdefault('detached_note_ids', []).append(note_id)


def edit(bid, values, annotation=None):
    operation = values.get('operation')
    with db.connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        board = _load(conn, bid)
        cards = {card['id']: card for card in board['cards']}
        selected = None
        imported = []
        if operation == 'add_paper':
            pid = values.get('paper_id')
            if not conn.execute('SELECT 1 FROM papers WHERE id=?', (pid,)).fetchone():
                raise HTTPException(404, '论文不存在。')
            if pid not in board['paper_ids']:
                board['paper_ids'].append(pid)
        elif operation == 'rename':
            board['name'] = _required_text(values.get('name'), '请输入 1–100 字的专题名称。', 100)
        elif operation == 'add_card':
            selected = _add_card(conn, board, cards, values, annotation)
        elif operation == 'import_notes':
            imported = _import_notes(conn, board, cards, values)
            selected = imported[0] if imported else None
        elif operation == 'style_node':
            card_id = values.get('card_id')
            style = node_style(values.get('style'))
            if card_id == '':
                board['root_style'] = style
            elif isinstance(card_id, str) and card_id in cards:
                cards[card_id]['style'] = style
            else:
                raise HTTPException(404, '卡片不存在。')
        elif operation in ('edit_card', 'delete_card', 'move_card'):
            card = cards.get(values.get('card_id'))
            if not card:
                raise HTTPException(404, '卡片不存在。')
            if operation == 'delete_card':
                _delete_card(conn, board, card, values.get('delete_note', False))
            elif operation == 'move_card':
                _move_card(board['cards'], cards, card, values)
                selected = card['id']
            else:
                card['title'] = _required_text(values.get('title'), '请输入 1–160 字的卡片标题。', 160)
                card['parent'] = _card_parent(cards, values.get('parent', card['parent']), card['id'])
                card['body'] = _card_body(values)
                card['links'] = _card_links(cards, values.get('links', card.get('links', [])), card['id'])
                selected = card['id']
        else:
            raise ValueError('专题操作无效。')

        board['updated'] = db.now()
        conn.execute('UPDATE study_boards SET data=? WHERE id=?', (json.dumps(board, ensure_ascii=False), bid))
        return _present(conn, board) | {'selected': selected} | (
            {'imported_count': len(imported)} if operation == 'import_notes' else {}
        )
