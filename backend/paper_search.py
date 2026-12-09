"""Query-scoped search and saved monitoring rules."""
import asyncio
import hashlib
import json
import re
from datetime import datetime, timezone

from . import ai, db, discovery, recommend, sources
from .research_tools import json_answer

SCOPES={'online','local','recent'}
FIELDS={'any','title','author','body','notes'}
SORTS={'relevance','newest','citations'}
_subscription_lock=asyncio.Lock()


def normalize_request(value):
    if not isinstance(value,dict):
        raise ValueError('查询参数无效。')
    result={}
    for name,length in {'query':500,'must':400,'either':400,'exclude':400,'author':120,'venue':120,
                        'kind':80,'publication_status':30,'reading_status':30}.items():
        result[name]=' '.join(str(value.get(name) or '').split())[:length]
    for name, options, default in [('scope',SCOPES,'online'),('field',FIELDS,'any'),('sort',SORTS,'relevance')]:
        chosen=value.get(name)
        result[name]=chosen if isinstance(chosen,str) and chosen in options else default
    incoming=value.get('sources') or discovery.DEFAULT
    if not isinstance(incoming,list) or any(not isinstance(s,str) or s not in discovery.LABELS for s in incoming):
        raise ValueError('论文来源无效。')
    result['sources']=list(dict.fromkeys(incoming))
    for key in ('lower','upper'):
        try:
            result[key]=int(value[key]) if value.get(key) else None
        except (TypeError, ValueError):
            raise ValueError('年份无效。') from None
        if result[key] is not None and not 1900<=result[key]<=datetime.now().year+1:
            raise ValueError('年份超出范围。')
    if result['lower'] and result['upper'] and result['lower']>result['upper']:
        raise ValueError('起始年份比结束年份晚。')
    for key in ('has_pdf','downloaded','saved'):
        result[key]=value.get(key) is True
    result['direction_id']=str(value.get('direction_id') or '')[:120]
    return result


def terms(text):
    return [m[0] or m[1] for m in re.findall(r'"([^"]+)"|([^\s",，]+)',text.casefold())]


def match(row, query, local=False, note_text=''):
    fields={'title':row['title'].casefold(),'author':' '.join(row.get('authors',[])).casefold(),
            'abstract':row.get('abstract','').casefold(),'body':'','notes':''}
    if local:
        fields['body']=' '.join(p['text'] for p in row.get('pages',[])).casefold()
        fields['notes']=note_text.casefold()
    scope=query['field']
    haystack=' '.join(fields.values()) if scope=='any' else fields.get(scope,'')
    primary=terms(query['query'])
    match_groups=bool(primary and all(term in haystack for term in primary))
    if primary and not match_groups:
        return
    if any(term not in haystack for term in terms(query['must'])) or any(term in haystack for term in terms(query['exclude'])):
        return
    options=terms(query['either'])
    if options and not any(term in haystack for term in options):
        return
    year=row.get('published','')[:4]
    if (query['lower'] or query['upper']) and (not year.isdecimal() or
        not (query['lower'] or 0)<=int(year)<=(query['upper'] or 9999)):
        return
    if query['author'] and query['author'].casefold() not in fields['author']:
        return
    venues=[term.strip() for term in re.split(r'[，,|]',query['venue'].casefold()) if term.strip()]
    if venues and not any(term in row.get('venue','').casefold() for term in venues):
        return
    if query['kind'] and query['kind'].casefold() not in row.get('kind','').casefold():
        return
    status=row.get('publication_status') or ('预印本' if row.get('arxiv_id') else '状态未知')
    if query['publication_status'] and query['publication_status']!=status:
        return
    if (query['has_pdf'] and not row.get('pdf_url')) or (query['downloaded'] and not row.get('pdf_file')) or (query['saved'] and not row.get('saved')):
        return
    if query['reading_status'] and row.get('status')!=query['reading_status']:
        return
    searched=primary+terms(query['must'])+options
    found=[name for name,text in fields.items() if any(term in text for term in searched)]
    score=discovery.score(query['query']+' '+query['must']+' '+query['either'],row)
    return row|{'search_score':score,'matched_fields':found}


def identity(query):
    text=query['query'].strip()
    id_arxiv=sources.arxiv_id(text) if re.fullmatch(r'(?:https?://(?:www\.)?arxiv\.org/(?:abs|pdf)/)?\d{4}\.\d{4,5}(?:v\d+)?(?:\.pdf)?',text,flags=re.I) else ''
    doi=sources.normalize_doi(text)
    if not re.fullmatch(r'10\.\d{4,9}/\S+',doi):
        doi=''
    return doi,id_arxiv


def signature(query):
    return hashlib.sha256(json.dumps(query,ensure_ascii=False,sort_keys=True).encode()).hexdigest()


def items_for(result):
    return [paper | result.get('matches',{}).get(key,{}) for key in result['ids']
            if (paper:=db.get('papers',key))]


async def search(query, fresh=False):
    key=signature(query)
    saved=db.get('searches',key)
    if query['scope']=='online' and saved and not fresh and not any(f['bad'] for f in saved.get('sources',[])):
        if (datetime.now(timezone.utc)-datetime.fromisoformat(saved['created'])).total_seconds()<900:
            return saved
    refs=[]
    warnings=[]
    source_states=[]
    notes={}
    doi,arxiv=identity(query)
    if query['scope']=='online' and (doi or arxiv):
        refs=[await sources.import_link(doi or arxiv)]
    elif query['scope']=='online':
        content=' '.join(p for p in (query['query'], query['must'], query['author']) if p) or query['either']
        if not content.strip():
            raise ValueError('请输入需要检索的题名、作者或关键词。')
        async def collect(source):
            try:
                result=await discovery.fetch(source,content,limit=60,lower=query['lower'],upper=query['upper'],venue=query['venue'])
                return source,*result,False
            except (ValueError, discovery.httpx.HTTPError, KeyError) as exc:
                status=exc.response.status_code if isinstance(exc,discovery.httpx.HTTPStatusError) else ''
                detail=str(exc) if isinstance(exc,ValueError) else f'来源请求失败 {status}'.strip()
                return source,[],0,[detail],True
        for source,rows,total,notices,bad in await asyncio.gather(*(collect(s) for s in query['sources'])):
            source_states.append(dict(id=source,label=discovery.LABELS[source],count=len(rows),total=total,bad=bad))
            if total>len(rows):
                notices.append(f'仅筛选本次取回的 {len(rows)} / {total} 条，可缩小搜索范围。')
            warnings.extend(discovery.LABELS[source]+'：'+notice for notice in notices)
            refs.extend(item for item,_ in await asyncio.to_thread(sources.merge_papers,rows))
    else:
        refs=db.all_rows('papers')
        if query['scope']=='local':
            refs=[p for p in refs if p.get('saved') or p.get('pdf_file')]
        for note in db.notes():
            notes[note['paper_id']]=notes.get(note['paper_id'],'')+' '+note['text']+' '+note['quote']
    if doi or arxiv:
        by_id=lambda p: (doi and p.get('doi')==doi) or (arxiv and p.get('arxiv_id')==arxiv)
        rows=[p|{'search_score':100,'matched_fields':['id']} for p in refs if by_id(p)]
    else:
        rows=[found for pid,p in {p['id']:p for p in refs}.items() if
              (found:=match(p,query,query['scope']!='online',notes.get(pid,''))) is not None]
    ranked={p['id']:p['rank_score'] for p in recommend.rank(db.get('directions',query['direction_id']),rows)} if query['direction_id'] and db.get('directions',query['direction_id']) else {}
    def ordering(paper):
        default=(paper['search_score']+3*ranked.get(paper['id'],0),paper.get('published',''),paper['title'])
        if query['scope']=='recent':
            return (paper.get('created',''),*default)
        if query['sort']=='citations':
            # Older records used zero as a placeholder when no citation source was queried.
            known=bool(paper.get('openalex_id') or paper.get('source')=='OpenAlex' or paper.get('citations'))
            return (known,paper.get('citations',0) if known else -1,*default)
        if query['sort']=='newest':
            return (paper.get('published',''),*default)
        return default
    rows.sort(key=ordering,reverse=True)
    result=dict(id=key,ids=[p['id'] for p in rows],query=query,created=db.now(),warnings=warnings,sources=source_states,
                matches={p['id']:{'search_score':p['search_score'],'matched_fields':p['matched_fields']} for p in rows})
    db.put('searches',key,result)
    return result


async def expand(text):
    output=await ai.generate(ai.SYSTEM,
        '把下列研究意图转换为学术搜索条件，保留明确限制，不编造论文。只输出 JSON 对象，字段 query 为主要英文关键词，'
        'either 为可选同义词，exclude 为排除词，短语放双引号中。意图：'+str(text)[:1500],'search')
    result=json_answer(output['text'])
    if not isinstance(result,dict):
        raise ValueError('模型未返回检索条件。')
    return {name: str(result.get(name) or '')[:400] for name in ('query','either','exclude')}


async def refresh_subscriptions():
    if _subscription_lock.locked():
        return
    async with _subscription_lock:
        await update_subscriptions()


async def update_subscriptions():
    for sub in db.all_rows('subscriptions'):
        if not sub.get('enabled') or sub.get('day')==ai.today():
            continue
        try:
            found=await search(sub['query'],fresh=True)
            if found['sources'] and all(s['bad'] for s in found['sources']):
                raise ValueError('所有订阅来源暂时不可用。')
            seen=set(sub.get('seen',[]))
            sub['added']=[pid for pid in found['ids'] if pid not in seen]
            sub['seen']=list(dict.fromkeys(found['ids']+sub.get('seen',[])))[:3000]
            sub['day']=ai.today()
            sub['error']=''
            sub['updated']=db.now()
        except (ValueError, discovery.httpx.HTTPError) as exc:
            sub['error']=str(exc) if isinstance(exc,ValueError) else '订阅来源暂时不可用。'
        persisted=db.get('subscriptions',sub['id'])
        if persisted:
            db.put('subscriptions',sub['id'],sub|{'enabled':persisted['enabled']})
