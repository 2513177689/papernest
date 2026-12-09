"""Adapters for public scholarly sources, with bounded directory caching."""
import asyncio
import hashlib
import json
import re
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from html.parser import HTMLParser
from urllib.parse import parse_qs, urljoin, urlparse

import httpx

from . import db, sources
from .security import decrypt

LABELS = {
    'arxiv':'arXiv', 'openalex':'OpenAlex', 'cvf':'CVF', 'openreview':'OpenReview',
    'neurips':'NeurIPS Proceedings', 'pmlr':'PMLR', 'hf':'Hugging Face Daily Papers',
    'dblp':'DBLP', 'pubmed':'PubMed', 'exa':'Exa',
}
DEFAULT = ['arxiv', 'openalex']
DIRECTORIES = {'cvf', 'neurips', 'pmlr'}
USER_AGENT = {'User-Agent':'PaperNest/2 scholarly reader'}


class CatalogHTML(HTMLParser):
    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.links = []
        self.meta = {}
        self._href = None
        self._label = []
        self.feed(html)

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == 'a':
            self._href = attrs.get('href')
            self._label = []
        if tag == 'meta':
            key = (attrs.get('name') or attrs.get('property') or '').lower()
            if key and attrs.get('content'):
                self.meta.setdefault(key, []).append(attrs['content'])

    def handle_data(self, data):
        if self._href:
            self._label.append(data)

    def handle_endtag(self, tag):
        if tag == 'a' and self._href:
            self.links.append((self._href, ' '.join(''.join(self._label).split())))
            self._href = None


class PmlrContents(CatalogHTML):
    def __init__(self, html):
        self.volumes = []
        self._item = None
        self._volume = ''
        super().__init__(html)

    def handle_starttag(self, tag, attributes):
        if tag == 'li':
            self._item=[]
            self._volume=''
        if self._item is not None and tag == 'a':
            href=dict(attributes).get('href','')
            if re.fullmatch(r'v\d+/?',href):
                self._volume=href
        super().handle_starttag(tag,attributes)

    def handle_data(self, data):
        if self._item is not None:
            self._item.append(data)
        super().handle_data(data)

    def handle_endtag(self, tag):
        if tag=='li' and self._item is not None:
            if self._volume:
                self.volumes.append((self._volume,' '.join(''.join(self._item).split())))
            self._item=None
        super().handle_endtag(tag)


async def get(url, params=None, headers=None):
    async with httpx.AsyncClient(timeout=18, headers=USER_AGENT, follow_redirects=False) as client:
        response = await client.get(url, params=params, headers=headers)
        response.raise_for_status()
        return response


def source_paper(source, ident, **fields):
    safe_id=ident if re.fullmatch(r'[A-Za-z0-9._-]+',ident) else hashlib.sha256(ident.encode()).hexdigest()[:24]
    return sources.make_paper(id=source+'-'+safe_id, source=LABELS[source],
                              source_keys={source:ident}, **fields)


def accepted(paper):
    return paper | {'publication_status':'已录用', 'kind':'conference'}


async def directory_index(source, url, venue='', year=''):
    cache_key = 'index:' + url
    old = db.get('source_cache',cache_key)
    if old and (datetime.now(timezone.utc)-datetime.fromisoformat(old['updated'])).total_seconds() < 36*3600:
        return old['rows'], False
    try:
        doc = CatalogHTML((await get(url)).text)
        bib=next((href for href,label in doc.links if label.casefold()=='bib' and href.endswith('.bib')),'')
        if source=='pmlr' and bib:
            rows=await pmlr_bibliography(urljoin(url,bib),venue,year,pmlr_cross_links(doc,url))
            if rows:
                db.put('source_cache',cache_key,{'updated':db.now(),'rows':rows})
                return rows,False
    except httpx.HTTPError:
        if old:
            return old['rows'], True
        raise
    rows = []
    for href, title in doc.links:
        link = urljoin(url, href)
        if urlparse(link).hostname != urlparse(url).hostname or len(title) < 8:
            continue
        path = urlparse(link).path
        if source=='cvf':
            valid = '/html/' in path and path.endswith('_paper.html')
            pdf = link.replace('/html/','/papers/').replace('.html','.pdf')
        elif source=='neurips':
            valid = '/hash/' in path and bool(re.search(r'-Abstract(?:-[\w-]+)?\.html$',path))
            pdf = re.sub(r'-Abstract((?:-[\w-]+)?).html$',r'-Paper\1.pdf',link.replace('/hash/','/file/'))
        else:
            valid = bool(re.fullmatch(r'/v\d+/[^/]+\.html',path)) and title.lower() not in {'citeproc','openreview','download pdf'}
            pdf = ''
        if valid:
            ident = hashlib.sha256(link.encode()).hexdigest()[:20]
            rows.append(accepted(source_paper(source, ident, title=title,url=link,pdf_url=pdf,
                venue=venue,published=year,date_precision='year')))
    rows = list({p['id']:p for p in rows}.values())
    if not rows:
        raise ValueError(LABELS[source]+' 目录没有解析出论文，可能需要更新适配器。')
    db.put('source_cache', cache_key, {'updated':db.now(),'rows':rows})
    return rows, False


async def pmlr_volumes(years):
    cache_key = 'index:pmlr-volumes'
    saved = db.get('source_cache',cache_key)
    if saved and (datetime.now(timezone.utc)-datetime.fromisoformat(saved['updated'])).total_seconds()<86400:
        rows=saved['rows']
    else:
        root='https://proceedings.mlr.press/'
        doc=PmlrContents((await get(root)).text)
        rows=[]
        seen=set()
        for href,label in doc.volumes:
            link=urljoin(root,href)
            year=re.search(r'\b(20\d{2})\b',label)
            if urlparse(link).hostname!='proceedings.mlr.press' or not re.fullmatch(r'/v\d+/?',urlparse(link).path) or not year or link in seen:
                continue
            seen.add(link)
            rows.append((link.rstrip('/')+'/',label,year[1]))
        if not rows:
            raise ValueError('PMLR 未返回可解析的卷目录。')
        db.put('source_cache',cache_key,{'updated':db.now(),'rows':rows})
    return [(url,label,year) for url,label,year in rows if year in years and
            re.search(r'\bICML\b|International Conference on Machine Learning|\bAISTATS\b|Artificial Intelligence and Statistics|\bCoRL\b|Conference on Robot Learning',label,re.I)]


def pmlr_cross_links(document, root):
    result={}
    current=''
    for href,label in document.links:
        link=urljoin(root,href)
        parsed=urlparse(link)
        name=label.casefold()
        if name in {'abs','abstract'} and parsed.hostname=='proceedings.mlr.press':
            current=link
        if current and parsed.hostname=='openreview.net' and parsed.path=='/forum':
            ids=parse_qs(parsed.query).get('id',[])
            if ids:
                result[current]=(link,ids[0])
    return result


async def pmlr_bibliography(url, venue, year, cross_links):
    import bibtexparser
    response=await get(url)
    library=await asyncio.to_thread(bibtexparser.parse_string,response.text)
    rows=[]
    for entry in library.entries:
        if entry.entry_type.lower()!='inproceedings':
            continue
        data={field.key:field.value for field in entry.fields}
        link=data.get('url','')
        if urlparse(link).hostname!='proceedings.mlr.press' or not data.get('title'):
            continue
        authors=[]
        for part in re.split(r'\s+and\s+',data.get('author','')):
            bits=part.split(',',1)
            authors.append(' '.join(reversed([bit.strip() for bit in bits])).strip())
        row=accepted(source_paper('pmlr',entry.key,title=data['title'],abstract=data.get('abstract',''),
                authors=[v for v in authors if v],venue=venue,published=data.get('year') or year,
                date_precision='year',url=link,pdf_url=data.get('pdf',''),indexed_detail=True))
        if link in cross_links:
            official,ident=cross_links[link]
            row['source_keys']['openreview']=ident
            row['source_links']=[{'source':'OpenReview','url':official,'status':'公开论坛'}]
        rows.append(row)
    return rows


async def enrich_entry(paper):
    if paper.get('indexed_detail'):
        return paper
    old=db.get('source_cache','entry:'+paper['id'])
    if old:
        return old['paper']
    try:
        doc=CatalogHTML((await get(paper['url'])).text)
    except httpx.HTTPError:
        return paper
    meta=doc.meta
    first=lambda *keys: next((meta[k][0] for k in keys if meta.get(k)), '')
    fields={'title':first('citation_title','og:title'),'authors':meta.get('citation_author',[]),
            'abstract':first('citation_abstract','description','og:description'),
            'published':first('citation_publication_date','citation_date'),
            'doi':sources.normalize_doi(first('citation_doi')),
            'pdf_url':first('citation_pdf_url')}
    if not fields['pdf_url']:
        link=next((href for href,label in doc.links if 'pdf' in label.casefold() and '.pdf' in href.casefold()),'')
        if link:
            fields['pdf_url']=urljoin(paper['url'],link)
    if fields['published']:
        fields['published']=fields['published'].replace('/','-')
        fields['date_precision']='day' if re.fullmatch(r'\d{4}-\d{2}-\d{2}',fields['published']) else 'year'
    ref=next((href for href,_ in doc.links if urlparse(href).hostname in {'arxiv.org','www.arxiv.org'}), '')
    if ref:
        fields['arxiv_id']=sources.arxiv_id(ref)
    result=paper|{k:v for k,v in fields.items() if v}
    db.put('source_cache','entry:'+paper['id'],{'paper':result})
    return result


def words(query):
    return re.findall(r'[\w-]+',query.casefold())


def score(query, paper):
    pieces=words(query)
    title=paper.get('title','').casefold()
    body=' '.join([paper.get('abstract',''),paper.get('venue',''),*paper.get('authors',[])]).casefold()
    return sum((3 if part in title else 1 if part in body else 0) for part in pieces)


async def catalog(source, query, lower, upper, limit):
    now=date.today().year
    lower=max(1990, lower or now-2)
    upper=min(now+1, upper or now)
    years=[str(year) for year in range(max(lower, upper-4),upper+1)]
    if source=='cvf':
        targets=[(f'https://openaccess.thecvf.com/{venue}{year}?day=all',venue,year)
                 for year in years for venue in ('CVPR','ICCV') if venue!='ICCV' or int(year)%2]
    elif source=='neurips':
        targets=[('https://proceedings.neurips.cc/paper_files/paper/'+year,'NeurIPS',year) for year in years]
    else:
        targets=await pmlr_volumes(years)
    if not targets:
        return [],0,['所选年份暂无可用目录。']
    gate=asyncio.Semaphore(3)
    async def index(args):
        async with gate:
            return await directory_index(source,*args)
    groups=await asyncio.gather(*(index(t) for t in targets),return_exceptions=True)
    if all(isinstance(g,Exception) for g in groups):
        raise ValueError('无法读取所选会议目录。')
    warnings=['已检索索引年份 '+', '.join(years)]
    warnings.extend('目录不可用：'+label+' '+year for (_,label,year),value in zip(targets,groups) if isinstance(value,Exception))
    if any(value[1] for value in groups if not isinstance(value,Exception)):
        warnings.append('部分目录使用上次同步的缓存。')
    if upper-lower>=5:
        warnings.append('本次最多回查连续五年，可缩小年份后继续。')
    rows=[p for result in groups if not isinstance(result,Exception) for p in result[0] if not query or score(query,p)]
    rows.sort(key=lambda p:(score(query,p),p['published']),reverse=True)
    async def detail(p):
        async with gate:
            return await enrich_entry(p)
    rows = await asyncio.gather(*(detail(p) for p in rows[:min(limit,24)]))
    return list(rows),sum(1 for result in groups if not isinstance(result,Exception) for p in result[0] if not query or score(query,p)),warnings


async def huggingface(query, days, limit):
    dates=[date.today()-timedelta(days=n) for n in range(min(days or 7,7))]
    result=[]
    warnings=[]
    for d in dates:
        cache_key='hf:'+d.isoformat()
        saved=db.get('source_cache',cache_key)
        if saved and d!=date.today():
            rows=saved['rows']
        else:
            try:
                rows=(await get('https://huggingface.co/api/daily_papers',{'date':d.isoformat()})).json()
                if not isinstance(rows,list):
                    raise ValueError('Daily Papers 返回格式无效。')
                db.put('source_cache',cache_key,{'rows':rows})
            except (httpx.HTTPError,ValueError):
                if saved:
                    rows=saved['rows']
                else:
                    warnings.append(d.isoformat()+' 未能更新')
                    continue
        for item in rows:
            entry=item.get('paper',{})
            arxiv=sources.arxiv_id(entry.get('id',''))
            if arxiv and entry.get('title'):
                result.append(source_paper('hf',arxiv,title=entry['title'], arxiv_id=arxiv,
                    authors=[a.get('name','') for a in entry.get('authors',[])], abstract=entry.get('summary',''),
                    published=(entry.get('publishedAt') or '')[:10],source_seen=d.isoformat(),
                    url='https://huggingface.co/papers/'+arxiv,pdf_url='https://arxiv.org/pdf/'+arxiv))
    if len(warnings)==len(dates):
        raise ValueError('Hugging Face Daily Papers 暂时不可用。')
    result=list({p['arxiv_id']:p for p in reversed(result)}.values())
    result=[p for p in result if not query or score(query,p)]
    return result[:limit],len(result),warnings


async def dblp(query, limit):
    response=await get('https://dblp.org/search/publ/api',{'q':query,'format':'json','h':limit})
    if 'json' not in response.headers.get('content-type',''):
        raise ValueError('DBLP 返回了网页或验证页面，本次无法读取书目接口。')
    data=response.json()['result']['hits']
    rows=[]
    for hit in data.get('hit',[]):
        item=hit['info']
        authors=item.get('authors',{}).get('author',[])
        authors=authors if isinstance(authors,list) else [authors]
        ident=item['key']
        rows.append(source_paper('dblp',ident,title=item['title'],authors=[a.get('text','') if isinstance(a,dict) else a for a in authors],
            venue=item.get('venue',''),kind=item.get('type',''),published=str(item.get('year','')),
            date_precision='year',doi=sources.normalize_doi(item.get('doi')),url=item.get('ee') if isinstance(item.get('ee'),str) else item.get('url','')))
    return rows,int(data.get('@total',len(rows))),[]


async def openreview(query, limit, year=None, venue='ICLR'):
    hosts={'ICLR':'ICLR.cc','NeurIPS':'NeurIPS.cc','ICML':'ICML.cc'}
    if venue not in hosts:
        raise ValueError('OpenReview 目前支持 ICLR、NeurIPS、ICML。')
    year=year or date.today().year
    venue_id=f'{hosts[venue]}/{year}/Conference'
    # The public group declares the API schema; public venueid notes identify accepted submissions.
    group=(await get('https://api2.openreview.net/groups',{'id':venue_id})).json().get('groups',[])
    legacy=bool(group and not group[0].get('domain'))
    base='https://api.openreview.net' if legacy else 'https://api2.openreview.net'
    rows=[]
    params={'content.venueid':venue_id, 'limit':min(100,limit*2)}
    data=(await get(base+'/notes',params)).json()
    for item in data.get('notes',[]):
        content=item.get('content',{})
        def field(name,default=''):
            value=content.get(name,default)
            return value.get('value',default) if isinstance(value,dict) else value
        title=field('title')
        ident=item.get('forum') or item['id']
        if not title:
            continue
        row=source_paper('openreview',ident,title=title,authors=field('authors',[]),
            abstract=field('abstract'),venue=venue,published=str(year),date_precision='year',
            url='https://openreview.net/forum?id='+ident,
            pdf_url='https://openreview.net/pdf?id='+ident if field('pdf') else '')
        rows.append(accepted(row) if field('venueid')==venue_id else row)
    return [p for p in rows if not query or score(query,p)][:limit],data.get('count',len(rows)),['OpenReview 本次查询 '+venue_id]


async def pubmed(query, days, limit):
    base='https://eutils.ncbi.nlm.nih.gov/entrez/eutils/'
    if days:
        query=f'({query}) AND ("last {days} days"[crdt])'
    found=(await get(base+'esearch.fcgi',{'db':'pubmed','term':query,'retmode':'json','retmax':limit})).json()['esearchresult']
    if not found['idlist']:
        return [],0,[]
    records=ET.fromstring((await get(base+'efetch.fcgi',{'db':'pubmed','id':','.join(found['idlist']),'retmode':'xml'})).content)
    rows=[]
    for record in records.findall('PubmedArticle'):
        med=record.find('MedlineCitation')
        article=med.find('Article') if med is not None else None
        if article is None:
            continue
        ident=med.findtext('PMID')
        pub=article.find('Journal/JournalIssue/PubDate')
        year=pub.findtext('Year','') if pub is not None else ''
        precise=article.find('ArticleDate')
        if precise is not None and precise.findtext('Year') and precise.findtext('Month') and precise.findtext('Day'):
            year='-'.join(precise.findtext(field).zfill(2) for field in ('Year','Month','Day'))
        title=''.join(article.find('ArticleTitle').itertext())
        ids={e.get('IdType'):e.text for e in record.findall('PubmedData/ArticleIdList/ArticleId')}
        rows.append(source_paper('pubmed',ident,title=title,
            authors=[' '.join([a.findtext('ForeName',''),a.findtext('LastName','')]).strip() or a.findtext('CollectiveName','') for a in article.findall('AuthorList/Author')],
            abstract='\n'.join(''.join(e.itertext()) for e in article.findall('Abstract/AbstractText')),
            venue=article.findtext('Journal/Title',''),published=year,date_precision='day' if len(year)==10 else 'year',
            doi=sources.normalize_doi(ids.get('doi')),url=f'https://pubmed.ncbi.nlm.nih.gov/{ident}/',
            pdf_url='',fulltext_url='https://pmc.ncbi.nlm.nih.gov/articles/'+ids['pmc']+'/' if ids.get('pmc') else ''))
    return rows,int(found['count']),[]


async def exa(query, limit):
    key=db.setting('secrets',{}).get('exa_key')
    if not key:
        raise ValueError('请在模型与设置中填写 Exa API Key。')
    async with httpx.AsyncClient(timeout=25) as client:
        response=await client.post('https://api.exa.ai/search',headers={'x-api-key':decrypt(key)},
            json={'query':query,'category':'publication','numResults':min(limit,25)})
        response.raise_for_status()
    rows=[]
    for hit in response.json().get('results',[]):
        url=hit.get('url','')
        if url and hit.get('title'):
            rows.append(source_paper('exa',hashlib.sha256(url.encode()).hexdigest()[:20],title=hit['title'],url=url,
                published=(hit.get('publishedDate') or '')[:10],arxiv_id=sources.arxiv_id(url) if urlparse(url).hostname=='arxiv.org' else ''))
    return rows,len(rows),[]


async def fetch(source, query, *, days=None, limit=60, lower=None, upper=None, venue='', arxiv_query=None, relevance=False):
    if source=='arxiv':
        rows,total=await sources.fetch_arxiv(arxiv_query or query,days=days,limit=limit,relevance=relevance)
        return rows,total,[]
    if source=='openalex':
        rows,total=await sources.fetch_openalex(query,days=days,limit=limit,relevance=relevance)
        return rows,total,[]
    if source in DIRECTORIES:
        return await catalog(source,query,lower,upper,limit)
    if source=='hf':
        return await huggingface(query,days,limit)
    if source=='dblp':
        return await dblp(query,limit)
    if source=='pubmed':
        return await pubmed(query,days,limit)
    if source=='openreview':
        return await openreview(query,limit,upper or lower,venue if venue in {'ICLR','NeurIPS','ICML'} else 'ICLR')
    if source=='exa' and not days:
        return await exa(query,limit)
    raise ValueError('不支持的论文来源。')


def scholar_id(paper):
    if paper.get('doi'):
        return 'DOI:'+paper['doi']
    if paper.get('arxiv_id'):
        return 'ARXIV:'+paper['arxiv_id']
    if paper.get('source_keys',{}).get('pubmed'):
        return 'PMID:'+paper['source_keys']['pubmed']
    return ''


async def similar(direction):
    positives = [scholar_id(p) for p in db.all_rows('papers') if p['id'] in direction.get('seeds',[]) or
                 p.get('feedback_by_direction',{}).get(direction['id'])=='helpful']
    negatives = [scholar_id(p) for p in db.all_rows('papers') if p.get('feedback_by_direction',{}).get(direction['id'])=='irrelevant']
    positive=list(dict.fromkeys(i for i in positives if i))[:12]
    negative=list(dict.fromkeys(i for i in negatives if i and i not in positive))[:12]
    if not positive:
        return []
    signature=hashlib.sha256(json.dumps([positive,negative]).encode()).hexdigest()
    key='semantic-scholar:'+signature
    saved=db.get('source_cache',key)
    if saved and (datetime.now(timezone.utc)-datetime.fromisoformat(saved['updated'])).days<7:
        return saved['rows']
    auth=db.setting('secrets',{}).get('semantic_key','')
    headers={'x-api-key':decrypt(auth)} if auth else {}
    async with httpx.AsyncClient(timeout=25) as client:
        response=await client.post('https://api.semanticscholar.org/recommendations/v1/papers/',
            headers=headers, params={'limit':30,'fields':'title,authors,abstract,publicationDate,year,externalIds,url,venue,openAccessPdf'},
            json={'positivePaperIds':positive,'negativePaperIds':negative})
        response.raise_for_status()
    rows=[]
    for row in response.json().get('recommendedPapers',[]):
        if not row.get('paperId') or not row.get('title'):
            continue
        ids=row.get('externalIds') or {}
        rows.append(sources.make_paper(id='s2-'+row['paperId'],source='Semantic Scholar',title=row['title'],
            source_keys={'semantic_scholar':row['paperId']}, doi=sources.normalize_doi(ids.get('DOI')),arxiv_id=ids.get('ArXiv',''),
            abstract=row.get('abstract') or '',authors=[a['name'] for a in row.get('authors',[])],
            published=row.get('publicationDate') or str(row.get('year') or ''),venue=row.get('venue') or '',
            url=row.get('url') or '',pdf_url=(row.get('openAccessPdf') or {}).get('url') or ''))
    db.put('source_cache',key,{'updated':db.now(),'rows':rows})
    return rows
