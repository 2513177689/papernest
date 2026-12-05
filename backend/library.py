"""User collections and local, explainable filing suggestions."""
import json
import re
from collections import Counter, defaultdict

from . import db


def index():
    papers = [p for p in db.all_rows('papers') if p.get('saved')]
    counts = Counter(name for p in papers for name in set(p.get('collections', [])))
    names = sorted(set(db.setting('library_collections', [])) | counts.keys())
    return dict(groups=[dict(name=n, count=counts[n]) for n in names],
                total=len(papers), unfiled=sum(not p.get('collections') for p in papers))


def suggest():
    papers = [p for p in db.all_rows('papers') if p.get('saved')]
    profiles = defaultdict(Counter)
    names = set(db.setting('library_collections', []))
    for p in papers:
        for name in p.get('collections', []):
            names.add(name)
            profiles[name].update(t.casefold() for t in p.get('tags', []) if t)
    result = []
    for p in papers:
        if p.get('collections'):
            continue
        tags = [t.strip() for t in p.get('tags', []) if t.strip()]
        content = ' '.join([p['title'], p.get('abstract', ''), *tags]).casefold()
        matches = []
        for name in sorted(names):
            terms = [t for t in tags if profiles[name][t.casefold()]]
            direct = bool(re.search(r'(?<![a-z0-9])' + re.escape(name.casefold()) + r'(?![a-z0-9])', content))
            if direct or terms:
                matches.append((int(direct), len(terms), name, '命中分类名' if direct else '同类论文标签 · ' + '、'.join(terms[:3])))
        if matches:
            _, _, name, reason = max(matches)
        else:
            name = next((t for t in tags if len(t)<=80), '')
            if not name:
                continue
            reason = '论文主题标签 · ' + name
        result.append(dict(id=p['id'], title=p['title'], name=name, reason=reason))
    return result


def change(values):
    op = values.get('operation')
    name = str(values.get('name', '')).strip()
    new = str(values.get('new_name', '')).strip()
    if op not in ('create', 'rename', 'remove', 'assign', 'apply'):
        raise ValueError('无效的分类操作。')
    for label in ([name, new] if op=='rename' else [name] if op!='apply' else []):
        if not label or len(label)>80:
            raise ValueError('分类名称须为 1 至 80 个字符。')
    with db.connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute("SELECT value FROM settings WHERE key='library_collections'").fetchone()
        names = set(json.loads(row[0]) if row else [])
        papers = [json.loads(r[0]) for r in conn.execute('SELECT data FROM papers')]
        names.update(n for p in papers for n in p.get('collections', []))
        if op=='create' and name in names or op=='rename' and new!=name and new in names:
            raise ValueError('该分类名称已存在。')
        if op in ('rename','remove','assign') and name not in names:
            raise ValueError('分类已变更，请刷新后重试。')
        if op=='create':
            names.add(name)
        elif op in ('rename','remove'):
            names.discard(name)
            if op=='rename':
                names.add(new)
        accepted = {s['id']:s['name'] for s in suggest() if s['name']==values.get('choices', {}).get(s['id'])} if op=='apply' else {}
        changed = 0
        for p in papers:
            old = p.get('collections', [])
            if op=='apply' and p['id'] in accepted:
                groups = [accepted[p['id']]]
                names.update(groups)
            elif op=='assign' and p.get('saved') and p['id']==values.get('paper_id'):
                groups = [*dict.fromkeys([*old, name])] if values.get('included') else [n for n in old if n!=name]
            elif op in ('remove','rename') and name in old:
                groups = [new if n==name else n for n in old if n!=name or op=='rename']
            else:
                continue
            if groups != old:
                p['collections'] = groups
                conn.execute('UPDATE papers SET data=? WHERE id=?', (json.dumps(p,ensure_ascii=False),p['id']))
                changed += 1
        conn.execute('INSERT OR REPLACE INTO settings VALUES (?,?)', ('library_collections',json.dumps(sorted(names),ensure_ascii=False)))
    return {'changed':changed}
