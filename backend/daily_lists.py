"""Persisted reading lists. HTTP reads never trigger ranking or network requests."""
import hashlib
import json
from datetime import datetime, timedelta

from . import ai, db, recommend

MODES=('recommended','all','filtered','extended')


def configuration(direction):
    from .ai import task_provider
    config=ai.settings()
    option=task_provider('screen')
    values=[direction,{key:config[key] for key in ('daily_limit','lookback_days','auto_ai','ai_candidates','embedding_enabled','embedding_model')},
            {key:option[key] for key in ('id','base_url','model','protocol')}]
    return hashlib.sha256(json.dumps(values,sort_keys=True,ensure_ascii=False).encode()).hexdigest()


def snapshots(direction_id):
    return sorted((item for item in db.all_rows('daily_lists') if item['direction_id']==direction_id),
                  key=lambda item:(item['day'],item['created']),reverse=True)


def latest(direction):
    day=ai.today()
    expected=configuration(direction)
    rows=snapshots(direction['id'])
    return next((item for item in rows if item['day']==day and item['signature']==expected),rows[0] if rows else None)


def compact_rows(rows):
    keys=('rank_score','reasons','excluded','analysis','semantic')
    return [{'id':row['id'], **{key:row.get(key) for key in keys}} for row in rows]


def publish(direction, day, signature, lookup, source_states, warnings, related):
    config=ai.settings()
    cutoff=(datetime.fromisoformat(day)-timedelta(days=config['lookback_days'])).date().isoformat()
    short=(datetime.fromisoformat(day)-timedelta(days=3)).date().isoformat()
    ranked=recommend.rank(direction)
    recent=[p for p in ranked if p['id'] in lookup and cutoff<=p.get('published','')<=day and not p.get('classic')]
    fresh=[p for p in recent if not p['excluded'] and p['rank_score']>=direction.get('min_relevance',.18)
           and p.get('status')!='已读']
    primary=recommend.select_diverse([p for p in fresh if p['published']>=short],config['daily_limit'])
    selected={p['id'] for p in primary}
    primary+=recommend.select_diverse([p for p in fresh if p['id'] not in selected], config['daily_limit']-len(primary))
    discovery=[p for p in ranked if p['id'] in related and p['id'] not in {r['id'] for r in recent}
               and not p['excluded'] and p.get('status')!='已读']
    captured={'recommended':primary,'all':recent,
              'filtered':[p for p in recent if p['excluded'] or p['rank_score']<direction.get('min_relevance',.18)],
              'extended':discovery[:10]}
    status='partial' if warnings or any(not s['ok'] for s in source_states) else 'ready'
    record=dict(id=db.uid(),direction_id=direction['id'],day=day,signature=signature,
                created=db.now(),status=status,warnings=warnings,sources=source_states,
                lists={key:compact_rows(rows) for key,rows in captured.items()})
    # The reader observes either the completed prior list or this complete replacement.
    db.put('daily_lists',record['id'],record)
    return record


def papers(snapshot, mode):
    mode=mode if mode in MODES else 'recommended'
    rows=(snapshot or {}).get('lists',{}).get(mode,[])
    with db.connect() as c:  # 清单发布后才补上的中文译文和推荐理由
        stored={r['paper_id']:json.loads(r['data']) for r in c.execute(
            'SELECT paper_id,data FROM recommendations WHERE direction_id=?',((snapshot or {}).get('direction_id',''),))}
    found={}
    ids=[row['id'] for row in rows]
    with db.connect() as c:  # 一次查出整张清单的论文（全部候选可能有几百篇，逐条查要好几秒）
        for i in range(0,len(ids),500):
            chunk=ids[i:i+500]
            for r in c.execute(f"SELECT id,data FROM papers WHERE id IN ({','.join('?'*len(chunk))})",chunk):
                found[r['id']]=json.loads(r['data'])
    output=[]
    for row in rows:
        paper=found.get(row['id'])
        if not paper or (mode in {'recommended','extended'} and
                         (paper['status']=='已读' or paper.get('feedback')=='irrelevant')):
            continue
        item=stored.get(row['id'],{})
        later=item.get('analysis') if item.get('document')==recommend.doc(paper) else None
        if later and (later.get('title_zh') or not row.get('analysis')):
            row=row|{'analysis':later,'reasons':[r for r in row.get('reasons') or [] if r!=(row.get('analysis') or {}).get('reason')]+[later['reason']]}
        output.append(paper|row)
    return output


def status(direction, job=None):
    snapshot=latest(direction)
    if not snapshot:
        return dict(day=ai.today(),state='missing',job=job)
    return dict(day=snapshot['day'],created=snapshot['created'],state=snapshot['status'],sources=snapshot['sources'],
                warnings=snapshot['warnings'],stale=snapshot['day']!=ai.today() or snapshot['signature']!=configuration(direction),job=job)
