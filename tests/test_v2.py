"""Regression checks for the v2 contracts that connect the browser and storage."""
import json
import hashlib
import io
import sqlite3
import zipfile

import pymupdf
from tests.test_core import client

from backend import ai, db, discovery, paper_search, research_tools, sources, study_examples


def article(client):
    with pymupdf.open() as doc:
        for index in range(2):
            doc.new_page().insert_text((30,80), 'Fixture page %s: a unique grounded evidence passage from the paper.' % (index+1))
        response=client.post('/api/import/pdf',files={'file':('evidence.pdf',doc.tobytes(),'application/pdf')})
    assert response.status_code==200
    return response.json()


def test_note_segments_version_and_offset(client):
    paper=article(client)
    box={'x':.1,'y':.2,'w':.2,'h':.04}
    body={'paper_id':paper['id'],'quote':'cross page quote','file_hash':paper['pdf_hash'],
          'segments':[{'page':1,'rects':[box]},{'page':2,'rects':[box]}]}
    result=client.post('/api/notes',json=body)
    assert result.status_code==200
    assert result.json()['page']==1 and result.json()['segments']==body['segments']
    assert client.post('/api/notes',json=body|{'file_hash':'outdated'}).status_code==400
    assert client.post('/api/notes',json=body|{'segments':[{'page':3,'rects':[]}]}).status_code==400
    updated=client.patch('/api/papers/'+paper['id'],json={'read_page':2,'read_offset':.5})
    assert updated.status_code==200
    assert updated.json()['read_page']==2 and updated.json()['read_offset']==.5


def test_study_board_links_two_pdfs_and_keeps_annotations_consistent(client, tmp_path):
    first = article(client)
    with pymupdf.open() as doc:
        doc.new_page().draw_rect(pymupdf.Rect(50, 50, 120, 120))
        second = client.post('/api/import/pdf', files={'file': ('figure.pdf', doc.tobytes(), 'application/pdf')}).json()
    base = '/api/study-boards'
    board = client.post(base, json={'name':'Evidence comparison', 'paper_ids':[first['id']]}).json()
    url = f"{base}/{board['id']}"
    branch = client.patch(url, json={'operation':'add_card','title':'Methods','body':'My note'}).json()
    parent = branch['selected']
    assert branch['cards'][0]['body'] == 'My note'
    annotation = {'paper_id':second['id'],'kind':'area','file_hash':second['pdf_hash'],
                  'segments':[{'page':1,'rects':[{'x':.1,'y':.2,'w':.25,'h':.3}]}]}
    request = {'operation':'add_card','parent':parent,'annotation':annotation}
    assert client.patch(url, json=request).status_code == 400
    assert client.patch(url, json={'operation':'add_paper','paper_id':second['id']}).is_success
    assert client.patch(url, json=request | {'title':'x'*161}).status_code == 400
    assert client.get('/api/notes', params={'paper_id':second['id']}).json() == []
    invalid = annotation | {'segments':[{'page':1,'rects':[{'x':.9,'y':.1,'w':.25,'h':.2}]}]}
    assert client.patch(url, json=request | {'annotation':invalid}).status_code == 400
    assert client.patch(url, json=request | {'annotation':annotation | {'file_hash':'stale'}}).status_code == 400
    added = client.patch(url, json=request).json()
    child = added['cards'][-1]
    assert child['parent'] == parent and child['source']['kind'] == 'area'
    assert child['source']['segments'] == annotation['segments']
    assert client.patch(url, json={'operation':'edit_card','card_id':parent,'title':'Methods',
                                   'parent':child['id']}).status_code == 400
    note_id = child['source']['id']
    crop = client.get(f'/api/notes/{note_id}/preview')
    assert crop.is_success and crop.headers['content-type'] == 'image/png'
    assert max(pymupdf.Pixmap(crop.content).width, pymupdf.Pixmap(crop.content).height) <= 642
    duplicate = client.patch(url, json={'operation':'add_card','note_id':note_id}).json()
    assert duplicate['selected'] == child['id'] and len(duplicate['cards']) == 2
    archive = zipfile.ZipFile(io.BytesIO(client.get('/api/backup').content))
    backup_file = tmp_path / 'papernest.sqlite3'
    backup_file.write_bytes(archive.read('papernest.sqlite3'))
    connection = sqlite3.connect(backup_file)
    try:
        saved = json.loads(connection.execute('SELECT data FROM study_boards WHERE id=?', (board['id'],)).fetchone()[0])
        assert saved['cards'][-1]['note_id'] == note_id
    finally:
        connection.close()
    nested = client.patch(url, json={'operation':'add_card','title':'Context','parent':child['id'],
                                     'links':[child['id']]}).json()['selected']
    removed = client.patch(url, json={'operation':'delete_card','card_id':child['id']}).json()
    assert removed['detached_note_ids'] == [note_id]
    assert [card['id'] for card in removed['cards']] == [parent,nested]
    assert removed['cards'][-1]['parent'] == parent and removed['cards'][-1]['links'] == []
    assert client.get('/api/notes', params={'paper_id':second['id']}).json()[0]['id'] == note_id
    attached = client.patch(url, json={'operation':'add_card','note_id':note_id}).json()
    assert attached['detached_note_ids'] == [] and attached['cards'][-1]['source']['id'] == note_id
    assert client.patch(url, json={'operation':'delete_card','card_id':attached['selected'],'delete_note':True}).is_success
    assert client.get('/api/notes', params={'paper_id':second['id']}).json() == []
    assert client.get(f'/api/notes/{note_id}/preview').status_code == 404


def test_import_reading_notes_is_atomic_and_keeps_original_content(client):
    paper = article(client)
    note = client.post('/api/notes', json={'paper_id':paper['id'], 'text':'My original reading note'}).json()
    board = client.post('/api/study-boards', json={'name':'Study', 'paper_ids':[paper['id']]}).json()
    url = '/api/study-boards/' + board['id']
    operation = {'operation':'import_notes','paper_id':paper['id'],'note_ids':[note['id'], 'missing']}
    assert client.patch(url, json=operation).status_code == 400
    assert not client.get(url).json()['cards']
    operation['note_ids'] = [note['id'], note['id']]
    added = client.patch(url, json=operation).json()
    assert added['imported_count'] == 1
    assert added['cards'][0]['source']['text'] == note['text']
    assert added['cards'][0]['source']['page'] == 0
    assert client.patch(url, json=operation).json()['imported_count'] == 0
    assert len(client.get('/api/notes', params={'paper_id':paper['id']}).json()) == 1


def test_study_example_installs_once_with_real_pdf_anchors(client, monkeypatch, tmp_path):
    with pymupdf.open() as document:
        document.new_page().insert_text((50,90),'Verified example excerpt.')
        content = document.tobytes()
    url = 'https://example.org/paper.pdf'
    digest = hashlib.sha256(content).hexdigest()
    template = {
        'id':'fixture','name':'Sample board','description':'Compare source evidence.',
        'papers':[{'id':'one','label':'Paper','title':'Source paper','authors':['Example Author'],'year':2025,
                   'venue':'Fixture','summary':'A paper for the workflow.','url':url,'pdf_url':url,'sha256':digest}],
        'cards':[{'id':'root','title':'Read first'},{'id':'text','title':'Text','parent':'root','body':'Evidence note',
                 'anchor':{'paper':'one','page':1,'find':'Verified example excerpt.'}},
                 {'id':'figure','title':'Box','parent':'root','anchor':{'paper':'one','page':1,'box':[.1,.2,.4,.3]}}],
    }
    path = tmp_path / 'example.json'
    path.write_text(json.dumps(template),encoding='utf-8')
    monkeypatch.setattr(study_examples,'CONTENT',tmp_path)
    downloads = []

    async def download(link):
        downloads.append(link)
        return content

    monkeypatch.setattr(sources,'download_public',download)
    assert client.get('/api/study-examples').json()[0]['installed'] is False
    sample_url = '/api/study-examples/fixture'
    installed = client.post(sample_url).json()
    assert len(installed['cards']) == 3 and len(installed['papers']) == 1
    assert installed['cards'][1]['source']['text'] == 'Evidence note'
    assert installed['cards'][1]['source']['rects'][0]['w'] > 0
    assert installed['cards'][2]['source']['kind'] == 'area'
    paper_id = installed['papers'][0]['id']
    assert client.get(f'/api/papers/{paper_id}/pdf').content == content
    assert client.post(sample_url).json() == installed and downloads == [url]
    assert client.get('/api/study-examples').json()[0]['installed'] is True
    assert all(paper['id']!=paper_id for paper in client.get('/api/papers?view=library').json())


def test_study_example_opens_without_blocked_papers_and_accepts_manual_upload(client, monkeypatch, tmp_path):
    def pdf(text):
        with pymupdf.open() as document:
            document.new_page().insert_text((50,90),text)
            return document.tobytes()
    good, blocked = pdf('Open access excerpt.'), pdf('Publisher hosted excerpt.')
    paper = lambda key, content: {'id':key,'label':key.upper(),'title':key+' paper','authors':['A'],'year':2025,'venue':'V',
        'summary':'s','url':'https://example.org/'+key,'pdf_url':'https://example.org/'+key+'.pdf','sha256':hashlib.sha256(content).hexdigest()}
    template = {'id':'partial','name':'Partial','description':'d','papers':[paper('open',good),paper('acm',blocked)],
        'cards':[{'id':'root','title':'Root'},
                 {'id':'a','title':'A','parent':'root','body':'From open','anchor':{'paper':'open','page':1,'find':'Open access excerpt.'}},
                 {'id':'b','title':'B','parent':'root','body':'From publisher','anchor':{'paper':'acm','page':1,'find':'Publisher hosted excerpt.'}}]}
    (tmp_path / 'partial.json').write_text(json.dumps(template),encoding='utf-8')
    monkeypatch.setattr(study_examples,'CONTENT',tmp_path)

    async def download(link, max_bytes=None):
        if 'acm' in link:
            raise ValueError('403')  # 出版方拒绝脚本下载
        return good

    monkeypatch.setattr(sources,'download_public',download)
    board = client.post('/api/study-examples/partial').json()
    assert [p['title'] for p in board['papers']] == ['open paper']
    assert [m['id'] for m in board['missing']] == ['acm'] and board['missing'][0]['url'] == 'https://example.org/acm'
    pending = next(c for c in board['cards'] if c['title'] == 'B')
    assert pending['pending'] == 'acm' and pending['body'] == 'From publisher' and 'source' not in pending
    wrong = client.post('/api/study-examples/partial/papers/acm', files={'file':('x.pdf', good, 'application/pdf')})
    assert wrong.status_code == 400 and '版本' in wrong.json()['detail']
    done = client.post('/api/study-examples/partial/papers/acm', files={'file':('acm.pdf', blocked, 'application/pdf')}).json()
    assert done['missing'] == [] and [p['title'] for p in done['papers']] == ['open paper', 'acm paper']
    card = next(c for c in done['cards'] if c['title'] == 'B')
    assert card['source']['quote'] == 'Publisher hosted excerpt.' and card['body'] == '' and 'pending' not in card
    assert client.post('/api/study-examples/partial').json()['missing'] == []


def test_study_board_moves_branches_and_persists_sibling_order(client):
    board = client.post('/api/study-boards',json={'name':'Arrange evidence'}).json()
    url = '/api/study-boards/' + board['id']

    def add(title, parent=None):
        return client.patch(url,json={'operation':'add_card','title':title,'parent':parent}).json()['selected']

    first = add('First branch')
    child = add('Evidence',first)
    second = add('Second branch')
    third = add('Third branch')

    def move(card, target, placement):
        return client.patch(url,json={'operation':'move_card','card_id':card,'target_id':target,'placement':placement})

    assert move(first, child, 'child').status_code == 400
    assert move(first, child, 'after').status_code == 400
    assert move(third, first, 'before').is_success
    assert move(third, second, 'after').is_success
    assert move(third, second, 'after').is_success
    rows = client.get(url).json()['cards']
    assert [card['id'] for card in rows if card['parent'] is None] == [first,second,third]
    assert move(first, second, 'child').is_success
    rows = {card['id']:card for card in client.get(url).json()['cards']}
    assert rows[first]['parent'] == second and rows[child]['parent'] == first
    assert move(first, None, 'child').is_success
    assert [card['id'] for card in client.get(url).json()['cards'] if card['parent'] is None] == [second,third,first]


def test_search_results_isolation_and_subscription(client, monkeypatch):
    async def provider(source,query,**kwargs):
        record=sources.make_paper(title=query+' methods',abstract=query+' evidence',published='2025-04-15',
                                  doi='10.5000/'+query.lower(),source=discovery.LABELS[source])
        return [record],1,[]
    monkeypatch.setattr(discovery,'fetch',provider)
    first=client.post('/api/search',json={'query':'UniqueAlpha','sources':['arxiv','openalex']})
    second=client.post('/api/search',json={'query':'UniqueBeta','sources':['arxiv']})
    assert first.status_code==second.status_code==200
    alpha,beta=first.json(),second.json()
    assert alpha['id']!=beta['id'] and alpha['total']==beta['total']==1
    assert alpha['papers'][0]['title']=='UniqueAlpha methods'
    assert len(alpha['papers'][0]['sources'])==2
    assert client.get('/api/search/'+alpha['id']).json()['papers'][0]['title']=='UniqueAlpha methods'
    saved=client.post('/api/subscriptions',json={'search_id':alpha['id'],'enabled':True}).json()
    assert saved['enabled'] and len(saved['seen'])==1 and not saved['added']


def test_daily_saved_list_and_no_get_recompute(client, monkeypatch):
    direction={'id':'daily-v2-fixture','name':'Evidence retrieval','keywords':['evidence retrieval'],
               'description':'','sources':['arxiv'],'categories':[]}
    db.put('directions',direction['id'],direction)
    calls=[]
    async def fetch(source, query, **opts):
        calls.append(source)
        return [sources.make_paper(id='daily-v2-entry',title='Evidence retrieval and reasoning',
                                  abstract='Evidence retrieval answers factual questions.',
                                  published=ai.today(),source='arXiv')],1,[]
    monkeypatch.setattr(discovery,'fetch',fetch)
    ensure=client.post('/api/daily/ensure',json={'direction_id':direction['id']})
    assert ensure.status_code==200
    import time
    for _ in range(50):
        state=client.get('/api/daily/status',params={'direction_id':direction['id']}).json()
        if state['state']=='ready':
            break
        time.sleep(.03)
    assert state['state']=='ready', state
    assert len(calls)==1
    def invalid(*args, **kwargs):
        raise AssertionError('Daily GET must not rank the corpus.')
    monkeypatch.setattr('backend.recommend.rank',invalid)
    for _ in range(3):
        assert client.get('/api/papers',params={'view':'today','direction_id':direction['id']}).json()[0]['id']=='daily-v2-entry'
        assert client.post('/api/daily/ensure',json={'direction_id':direction['id']}).json()['state']=='ready'
    assert len(calls)==1


def test_daily_failure_keeps_the_last_published_list(client, monkeypatch):
    from backend import daily_lists
    from backend.app import new_job, run_job
    import asyncio
    direction={'id':'daily-fallback','name':'Vision','keywords':['vision'],'description':'','sources':['arxiv']}
    db.put('directions',direction['id'],direction)
    document=sources.make_paper(id='vision-existing',title='Vision evidence and methods',published=ai.today())
    db.put('papers',document['id'],document)
    old=daily_lists.publish(direction,ai.today(),daily_lists.configuration(direction),{document['id']},
                          [{'source':'arxiv','ok':True}],[],set())
    async def fail(*args,**kwargs):
        raise ValueError('offline')
    monkeypatch.setattr(discovery,'fetch',fail)
    job=new_job('每日更新',direction['id'],force=True)
    asyncio.run(run_job(job))
    assert db.get('jobs',job['id'])['status']=='failed'
    assert daily_lists.latest(direction)['id']==old['id']


def test_daily_papers_get_chinese_translation_and_reason_in_batches(client, monkeypatch):
    from backend import daily_lists
    direction={'id':'daily-zh','name':'检索增强','keywords':['retrieval'],'description':'','sources':['arxiv']}
    db.put('directions',direction['id'],direction)
    papers=[sources.make_paper(id=f'zh-{i}',title=f'Retrieval study {i}',abstract=f'We study retrieval {i}.',published=ai.today()) for i in range(6)]
    for paper in papers:db.put('papers',paper['id'],paper)
    calls=[]
    async def model(system,prompt,task='summary',**kwargs):
        calls.append(task)
        count=prompt.count('标题：')
        items=[{'i':i,'title_zh':f'检索研究 {i}','translation':'我们研究检索。','reason':'和检索增强直接相关','relevance':.8} for i in range(1,count+1)]
        return {'text':'```json\n'+json.dumps({'items':items},ensure_ascii=False)+'\n```','model':'m','provider':'p'}
    monkeypatch.setattr(ai,'generate',model)
    first=client.post('/api/daily/annotate',json={'direction_id':direction['id'],'ids':[p['id'] for p in papers]}).json()
    assert first['error']=='' and len(first['items'])==6 and calls==['annotate','annotate']  # 4 + 2 篇，两次请求
    assert first['items']['zh-0']['title_zh']=='检索研究 1' and first['items']['zh-0']['reason']
    again=client.post('/api/daily/annotate',json={'direction_id':direction['id'],'ids':['zh-0','zh-5']}).json()
    assert len(again['items'])==2 and len(calls)==2  # 已有译文直接读缓存
    daily_lists.publish(direction,ai.today(),daily_lists.configuration(direction),{p['id'] for p in papers},[{'source':'arxiv','ok':True}],[],set())
    shown=client.get('/api/papers',params={'view':'today','direction_id':direction['id'],'mode':'all'}).json()
    assert shown and all(p['analysis']['translation']=='我们研究检索。' for p in shown)
    assert all(p['reasons'].count('和检索增强直接相关')==1 for p in shown)
    async def broke(*args,**kwargs):raise ValueError('已达到今天的 AI 调用上限')
    monkeypatch.setattr(ai,'generate',broke)
    extra=sources.make_paper(id='zh-new',title='Another retrieval paper',abstract='New.',published=ai.today());db.put('papers',extra['id'],extra)
    failed=client.post('/api/daily/annotate',json={'direction_id':direction['id'],'ids':['zh-new','zh-1']}).json()
    assert '上限' in failed['error'] and list(failed['items'])==['zh-1']


def test_annotation_retries_papers_the_model_skipped(client, monkeypatch):
    """模型一批里漏掉某篇（或那篇结果无法解析）时，单独再问一次，不让卡片一直没有译文。"""
    direction={'id':'daily-retry','name':'检索增强','keywords':['retrieval'],'description':'','sources':['arxiv']}
    db.put('directions',direction['id'],direction)
    papers=[sources.make_paper(id=f'rt-{i}',title=f'Retry study {i}',abstract='Abstract.',published=ai.today()) for i in range(4)]
    for paper in papers:db.put('papers',paper['id'],paper)
    prompts=[]
    async def model(system,prompt,task='summary',**kwargs):
        prompts.append(prompt.count('标题：'))
        count=prompt.count('标题：')
        skip={2,3} if count>1 else set()  # 第一次漏掉第 2、3 篇
        items=[{'i':i,'title_zh':f'重试 {i}','translation':'译文','reason':'有用','relevance':.5} for i in range(1,count+1) if i not in skip]
        return {'text':json.dumps({'items':items},ensure_ascii=False),'model':'m','provider':'p'}
    monkeypatch.setattr(ai,'generate',model)
    result=client.post('/api/daily/annotate',json={'direction_id':direction['id'],'ids':[p['id'] for p in papers]}).json()
    assert result['error']=='' and sorted(result['items'])==['rt-0','rt-1','rt-2','rt-3']
    assert prompts==[4,1,1]  # 一批 4 篇，漏掉的 2 篇各补问一次，不会无限重试


def test_mindmap_evidence_personal_edits_and_rerun(client, monkeypatch):
    paper=article(client)
    async def model(*args,**kwargs):
        payload={'nodes':[{'id':'root','parent':None,'title':'Problem','page':1,'quote':'a unique grounded evidence passage'},
                          {'id':'method','parent':'root','title':'Method','page':2,'quote':'invented evidence absent from this PDF'}]}
        return {'text':json.dumps(payload),'model':'test','provider':'test'}
    monkeypatch.setattr(ai,'generate',model)
    url='/api/papers/'+paper['id']+'/mindmaps'
    first=client.post(url,json={})
    assert first.status_code==200
    generated=first.json()
    assert generated['nodes'][0]['evidence']['page']==1
    assert generated['nodes'][1]['evidence'] is None
    patch=url+'/'+generated['id']
    root=generated['nodes'][0]['id']
    changed=client.patch(patch,json={'revision':1,'operation':'edit','node_id':root,'title':'My explanation'})
    assert changed.status_code==200 and changed.json()['nodes'][0]['original']['title']=='Problem'
    stale=client.patch(patch,json={'revision':1,'operation':'edit','node_id':root,'title':'Stale window'})
    assert stale.status_code==400
    personal=client.patch(patch,json={'revision':2,'operation':'add','node_id':root,'title':'My extension'})
    assert personal.status_code==200 and personal.json()['nodes'][-1]['kind']=='personal'
    assert client.post(url,json={}).status_code==200
    maps=client.get(url).json()
    assert len(maps)>=2
    old=next(m for m in maps if m['id']==generated['id'])
    assert [n['title'] for n in old['nodes']]==['My explanation','Method','My extension']
    saved=client.get('/api/backup')
    with db.connect() as connection:
        connection.execute('DELETE FROM mindmaps WHERE id=?',(generated['id'],))
    assert client.post('/api/restore',files={'file':('backup.zip',saved.content,'application/zip')}).status_code==200
    assert db.get('mindmaps',generated['id'])['nodes'][-1]['title']=='My extension'


def test_graph_edges_and_cached_fallback(client, monkeypatch):
    paper=sources.make_paper(id='graph-fixture',title='Evidence paper',openalex_id='W91234')
    db.put('papers',paper['id'],paper)
    def record(wid):
        return {'id':'https://openalex.org/'+wid,'title':wid,'authorships':[]}
    async def mock(path='',params=None):
        if path:
            return record('W91234')|{'referenced_works':['https://openalex.org/W91235'],
                                       'related_works':['https://openalex.org/W91235']}
        if params['filter'].startswith('cites:'):
            assert params['sort']=='cited_by_count:desc'
            return {'results':[record('W91236')|{'referenced_works':['https://openalex.org/W91235'],'cited_by_count':7,'publication_year':2024}],'meta':{'count':21}}
        return {'results':[record('W91235')|{'cited_by_count':900,'publication_year':2017}]}
    monkeypatch.setattr(research_tools,'openalex',mock)
    url='/api/papers/'+paper['id']+'/relations'
    result=client.get(url)
    assert result.status_code==200
    graph=result.json()
    assert graph['totals']['cited_by']==21
    # 同时是参考文献又“主题相近”的只算参考文献；引用本文的 W91236 也引用了 W91235，周边论文之间连成网络
    assert {(e['from'],e['to'],e['kind']) for e in graph['edges']}=={
        ('W91234','W91235','references'),('W91236','W91234','cited_by'),('W91236','W91235','links')}
    nodes={n['id']:n for n in graph['nodes']}
    assert nodes['W91235']['citations']==900 and nodes['W91235']['year']==2017 and nodes['W91236']['year']==2024
    async def unavailable(*args,**kwargs):
        raise ValueError('offline')
    monkeypatch.setattr(research_tools,'openalex',unavailable)
    assert client.get(url+'?refresh=true').json()['stale']


def test_explicit_key_reveal_is_not_in_settings_or_backup(client, monkeypatch):
    monkeypatch.setattr(ai,'public_url',lambda *args,**kwargs: None)
    assert client.put('/api/providers/deepseek',json={'api_key':'fixture-secret-only'}).status_code==200
    normal=client.get('/api/settings')
    assert 'fixture-secret-only' not in normal.text
    assert client.post('/api/providers/deepseek/reveal',headers={'X-PaperNest-Token':'bad'}).status_code==403
    assert client.post('/api/providers/deepseek/reveal').json()['api_key']=='fixture-secret-only'
    archive=zipfile.ZipFile(io.BytesIO(client.get('/api/backup').content))
    raw=archive.read('papernest.sqlite3')
    assert b'fixture-secret-only' not in raw and b'provider:deepseek' not in raw
    assert client.put('/api/providers/deepseek',json={'clear_key':True}).status_code==200


def test_model_list_gemini_filters_embedding_models(client, monkeypatch):
    import httpx
    saved=ai.provider('gemini').get('key')
    monkeypatch.setattr(ai,'public_url',lambda *args,**kwargs:None)
    original=httpx.AsyncClient
    requests=[]
    async def respond(request):
        requests.append(request)
        assert request.headers['x-goog-api-key']=='fixture-draft-key'
        if request.url.params.get('pageToken')=='next':
            return httpx.Response(200,json={'models':[{'name':'models/example-two','supportedGenerationMethods':['generateContent']}]})
        return httpx.Response(200,json={'models':[
            {'name':'models/example-one','supportedGenerationMethods':['generateContent']},
            {'name':'models/example-embedding','supportedGenerationMethods':['embedContent']},
        ],'nextPageToken':'next'})
    monkeypatch.setattr(ai.httpx,'AsyncClient',lambda **kw:original(**kw,transport=httpx.MockTransport(respond)))
    result=client.post('/api/providers/gemini/models',json={'api_key':'fixture-draft-key'})
    assert result.status_code==200
    assert [item['id'] for item in result.json()['models']]==['example-one','example-two']
    assert len(requests)==2
    assert ai.provider('gemini').get('key')==saved
