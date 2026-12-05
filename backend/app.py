import asyncio
import hashlib
import io
import json
import os
import re
import secrets
import tempfile
import zipfile
import httpx
import pymupdf
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse
from zoneinfo import ZoneInfo
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from fastapi import FastAPI, Request, HTTPException, UploadFile, File
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from . import accounts, teams, ai, daily_lists, db, discovery, library, paper_search, recommend, research_tools, sources, study, study_examples, zotero
from .catalog import seed, DEFAULT_SETTINGS
from .security import decrypt, encrypt

db.init();seed()
accounts.init()
tasks=set()
job_lock=asyncio.Lock()
scheduler=AsyncIOScheduler()


def spawn(coro):
    task=asyncio.create_task(coro);tasks.add(task);task.add_done_callback(tasks.discard)


def configure_schedule():
    space=db.workspace.get()
    for job in ('daily:'+space,'daily-recovery:'+space):
        if scheduler.get_job(job):scheduler.remove_job(job)
    s=ai.settings()
    if s['schedule_enabled'] and s['run_mode']=='server':
        scheduler.add_job(scheduled_for,'cron',args=[space],id='daily:'+space,hour=s['schedule_hour'],minute=0,
            timezone=s['timezone'],misfire_grace_time=3600,coalesce=True,max_instances=1)
        scheduler.add_job(scheduled_for,'interval',args=[space],id='daily-recovery:'+space,minutes=15,
            misfire_grace_time=600,coalesce=True,max_instances=1)


async def scheduled_for(space):
    token=db.workspace.set(space)
    try:await scheduled()
    finally:db.workspace.reset(token)


async def scheduled():
    settings=ai.settings()
    if not settings['schedule_enabled'] or settings['run_mode']!='server':
        return
    if datetime.now(ZoneInfo(settings['timezone'])).hour<settings['schedule_hour']:
        return
    for direction in db.all_rows('directions'):
        if direction.get('daily_enabled',True):
            pending=queue_daily(direction,schedule=False)
            if pending and pending.pop('_new',False):
                await run_job(pending)
    await paper_search.refresh_subscriptions()


@asynccontextmanager
async def lifespan(app):
    scheduler.start()
    with accounts.shared() as c:
        spaces={'legacy', *(r[0] for r in c.execute('SELECT space FROM users'))}
    for space in spaces:
        token=db.workspace.set(space)
        try:
            if space != 'legacy':
                db.init()
            for job in db.all_rows('jobs'):
                if job['status'] in {'running','queued'}:
                    job.update(status='interrupted',message='上次运行被中断，可以重新获取。')
                    db.put('jobs',job['id'],job)
            configure_schedule()
            if ai.settings()['run_mode']=='server':spawn(scheduled_for(space))
        finally:db.workspace.reset(token)
    yield
    scheduler.shutdown(wait=False)
    for task in list(tasks):task.cancel()
    if tasks:await asyncio.gather(*tasks,return_exceptions=True)


app=FastAPI(title='PaperNest',lifespan=lifespan)
app.include_router(accounts.router)
app.include_router(teams.router)
hosts=['127.0.0.1','localhost','testserver']
if accounts.origin:hosts.append(urlparse(accounts.origin).hostname)
app.add_middleware(TrustedHostMiddleware,allowed_hosts=hosts)


@app.middleware('http')
async def local_protection(request,call_next):
    if request.url.path.startswith('/api'):
        origin=request.headers.get('origin')
        port=int(os.environ.get('PAPERNEST_PORT','8765'))
        allowed={f'http://{host}:{p}' for host in ('127.0.0.1','localhost') for p in (port,5173)}
        if accounts.origin:allowed.add(accounts.origin)
        if origin and origin not in allowed:
            return JSONResponse({'detail':'仅允许本机应用访问。'},403)
        user=accounts.identity(request)
        request.state.user=user
        public=request.url.path in ('/api/auth/session','/api/auth/login','/api/auth/register')
        if not user and not public:return JSONResponse({'detail':'请先登录。'},401)
        csrf=user['csrf'] if user else accounts.public_token
        if request.method in {'POST','PUT','PATCH','DELETE'} and request.headers.get('x-papernest-token')!=csrf:
            return JSONResponse({'detail':'页面会话已过期，请刷新。'},403)
    token=db.workspace.set(request.state.user['space']) if getattr(request.state,'user',None) else None
    try:response=await call_next(request)
    finally:
        if token is not None:db.workspace.reset(token)
    response.headers['X-Content-Type-Options']='nosniff'
    response.headers['Referrer-Policy']='no-referrer'
    if request.url.path.startswith('/api'):response.headers['Cache-Control']='no-store'
    return response


@app.exception_handler(ValueError)
async def value_error(request,exc):return JSONResponse({'detail':str(exc)},400)


@app.exception_handler(httpx.HTTPStatusError)
async def source_http_error(request,exc):
    return JSONResponse({'detail':f'外部来源返回 HTTP {exc.response.status_code}。请稍后重试，或手动导入 PDF。'},502)


@app.exception_handler(httpx.RequestError)
async def source_network_error(request,exc):
    return JSONResponse({'detail':'连接外部来源失败，请检查网络后重试。'},502)


def paper_or_404(pid):
    p=db.get('papers',pid)
    if not p:raise HTTPException(404,'论文不存在。')
    return p


def direction_or_default(did=''):
    d=db.get('directions',did) if did else next(iter(db.all_rows('directions')),None)
    return d or dict(id='none',name='',description='',keywords=[],excludes=[],categories=[])


def compact(p):
    return {k:v for k,v in p.items() if k not in {'pages'}} | {'page_count':len(p.get('pages',[]))}


@app.get('/api/bootstrap')
async def bootstrap(request:Request):
    return dict(token=request.state.user['csrf'],directions=db.all_rows('directions'),settings=ai.settings(),
        providers=ai.public_providers(),secrets={k:bool(v) for k,v in db.setting('secrets',{}).items()},
        counts={'papers':len(db.all_rows('papers')),'saved':sum(p.get('saved',False) for p in db.all_rows('papers'))})


@app.get('/api/settings')
async def settings_get():return {'settings':ai.settings(),'providers':ai.public_providers(),'usage':ai.usage_rows(),
    'secrets':{k:bool(v) for k,v in db.setting('secrets',{}).items()}}


@app.put('/api/settings')
async def settings_put(request:Request):
    values=await request.json();s=ai.settings()
    for k in DEFAULT_SETTINGS:
        if k in values and k!='openalex_key':s[k]=values[k]
    for k,low,high in [('daily_limit',1,30),('lookback_days',1,30),('schedule_hour',0,23),('ai_candidates',1,100),('daily_ai_calls',1,10000),('daily_token_limit',1000,100000000)]:
        if not isinstance(s[k],int) or not low<=s[k]<=high:raise ValueError(f'{k} 必须在 {low}–{high} 之间。')
    try:ZoneInfo(s['timezone'])
    except Exception:raise ValueError('时区无效。')
    if s['run_mode'] not in {'local','server'}:raise ValueError('无效运行模式。')
    for name in ('deep_model', 'translate_model'):
        if not isinstance(s[name], str) or len(s[name]) > 160:raise ValueError('模型名称过长或无效。')
    for k in ['active_provider','deep_provider','translate_provider']:
        if s[k]:ai.provider(s[k])
    secret=db.setting('secrets',{})
    for k in ['openalex_key','embedding_key','zotero_key','semantic_key','exa_key']:
        if values.get(k):secret[k]=encrypt(values[k])
        if values.get('clear_'+k):secret[k]=''
    db.set_setting('secrets',secret);db.set_setting('general',s);configure_schedule()
    return {'ok':True}


@app.put('/api/providers/{pid}')
async def provider_put(pid:str,request:Request):
    ai.save_provider(pid,await request.json());return {'ok':True}


@app.post('/api/providers/{pid}/reveal')
async def provider_reveal(pid:str):
    return {'api_key':decrypt(ai.provider(pid).get('key',''))}


@app.post('/api/providers/{pid}/models')
async def provider_models(pid:str,request:Request):
    return {'models':await ai.list_models(pid,await request.json())}


@app.post('/api/providers/{pid}/test')
async def provider_test(pid:str):
    result=await ai.generate('只回复 OK。','连接测试。','test',pid,cache=False)
    return dict(ok=True,model=result['model'],message=result['text'][:100])


@app.post('/api/directions')
async def direction_save(request:Request):
    d=await request.json()
    if not d.get('name','').strip():raise ValueError('请填写方向名称。')
    if len(d.get('description',''))>4000:raise ValueError('研究描述请控制在 4000 字以内。')
    for field in ['keywords','excludes','categories','authors','venues']:
        d[field]=[str(x).strip()[:150] for x in d.get(field,[]) if str(x).strip()][:30]
    d['id']=d.get('id') or db.uid();d['name']=d['name'][:100]
    d['sources']=[key for key in dict.fromkeys(d.get('sources') or discovery.DEFAULT)
                  if key in discovery.LABELS and key!='exa']
    d['seeds']=[str(key)[:120] for key in (d.get('seeds') or [])[:12]]
    d['daily_enabled']=bool(d.get('daily_enabled',True))
    d['min_relevance']=max(0,min(1,float(d.get('min_relevance',.18))))
    budget=d.get('ai_candidates')
    if budget is not None:
        d['ai_candidates']=max(1,min(100,int(budget)))
    db.put('directions',d['id'],d);return d


@app.delete('/api/directions/{did}')
async def direction_delete(did:str):
    with db.connect() as c:
        c.execute('DELETE FROM directions WHERE id=?',(did,));c.execute('DELETE FROM recommendations WHERE direction_id=?',(did,))
        c.execute("DELETE FROM daily_lists WHERE json_extract(data,'$.direction_id')=?",(did,))
    return {'ok':True}


@app.get('/api/library/collections')
async def collections_index():
    return library.index()


@app.get('/api/library/collections/suggestions')
async def collections_suggest():
    return library.suggest()


@app.post('/api/library/collections')
async def collections_change(request: Request):
    return library.change(await request.json())


@app.get('/api/papers')
async def paper_list(view='library',direction_id='',mode='recommended',q='',status='',collection='',unfiled:bool=False):
    d=direction_or_default(direction_id)
    if view=='today':rows=daily_lists.papers(daily_lists.latest(d),mode) if d['id']!='none' else []
    elif view=='classics':
        rows=recommend.classics(d,mode)
    else:rows=[p for p in db.all_rows('papers') if p.get('saved')]
    if status:rows=[p for p in rows if p.get('status')==status]
    if unfiled:rows=[p for p in rows if not p.get('collections')]
    if collection:rows=[p for p in rows if collection in p.get('collections',[])]
    if q:
        query=q.lower();note_ids={n['paper_id'] for n in db.notes() if query in (n['text']+' '+n['quote']).lower()}
        rows=[p for p in rows if query in (sources_doc(p)).lower() or p['id'] in note_ids]
    if view=='classics':rows=rows[:100]
    return [compact(p) for p in rows]


def sources_doc(p):
    return ' '.join([p['title'],p.get('abstract',''),' '.join(p.get('authors',[])),' '.join(p.get('tags',[])),* [x['text'] for x in p.get('pages',[])]])


@app.get('/api/papers/{pid}')
async def paper_get(pid:str):return paper_or_404(pid)


@app.patch('/api/papers/{pid}')
async def paper_patch(pid:str,request:Request):
    values=await request.json();p=paper_or_404(pid)
    if 'read_page' in values and 'file_hash' in values and values['file_hash']!=p.get('pdf_hash',''):
        raise ValueError('PDF 已更换，未更新阅读位置。')
    allowed={'saved','status','feedback','tags','collections','read_page','classic','curation','evidence'}
    if values.get('status',p['status']) not in {'未读','稍后读','正在读','已读'}:raise ValueError('阅读状态无效。')
    if values.get('feedback',p.get('feedback','')) not in {'','helpful','irrelevant','keep'}:raise ValueError('反馈无效。')
    for k,v in values.items():
        if k in allowed:p[k]=v
    if p.get('classic') and not p.get('evidence'):raise ValueError('加入经典清单时，请提供推荐依据。')
    if 'feedback' in values and values.get('direction_id') and db.get('directions',values['direction_id']):
        p['feedback_by_direction']=p.get('feedback_by_direction',{})|{values['direction_id']:values['feedback']}
    if 'read_offset' in values:
        if not isinstance(values['read_offset'], (float, int)) or not 0 <= values['read_offset'] <= 1:
            raise ValueError('阅读位置无效。')
        p['read_offset']=values['read_offset']
    if 'read_page' in values:
        p['read_at']=db.now()
    db.put('papers',pid,p);return compact(p)


@app.post('/api/import/link')
async def import_link(request:Request):
    values=await request.json();p=await sources.import_link(values.get('url',''));p['saved']=True;db.put('papers',p['id'],p)
    return compact(p)


@app.post('/api/import/pdf')
async def import_pdf(file:UploadFile=File(...),paper_id:str=''):
    content=await file.read(40*1024*1024+1)
    if len(content)>40*1024*1024:raise ValueError('PDF 不能超过 40 MB。')
    digest=hashlib.sha256(content).hexdigest()
    existing=next((p for p in db.all_rows('papers') if not p.get('study_example') and p.get('pdf_hash')==digest),None)
    if existing and not paper_id:
        existing['saved']=True;db.put('papers',existing['id'],existing);return compact(existing)
    p=paper_or_404(paper_id) if paper_id else sources.make_paper(title=Path(file.filename or '导入论文.pdf').stem,source='本地导入',saved=True)
    return compact(await asyncio.to_thread(sources.attach_pdf,p,content))


@app.post('/api/papers/{pid}/download')
async def download(pid:str):
    p=paper_or_404(pid)
    if not p.get('pdf_url'):raise ValueError('没有可用的开放 PDF 地址，请手动上传全文。')
    content=await sources.download_public(p['pdf_url'])
    return compact(await asyncio.to_thread(sources.attach_pdf,p,content))


@app.post('/api/papers/{pid}/metadata')
async def metadata(pid:str):
    p=paper_or_404(pid)
    if not (p.get('arxiv_id') or p.get('doi')):raise ValueError('该论文没有 DOI 或 arXiv 编号。')
    return compact(await sources.import_link(p.get('arxiv_id') or p['doi']))


@app.get('/api/papers/{pid}/pdf')
async def pdf(pid:str):
    p=paper_or_404(pid)
    if not p.get('pdf_file'):raise HTTPException(404,'尚未保存 PDF。')
    path=db.paper_dir()/Path(p['pdf_file']).name
    if not path.is_file():raise HTTPException(404,'PDF 文件丢失，请重新下载。')
    return FileResponse(path,media_type='application/pdf',filename=re.sub(r'[\\/:*?"<>|]','_',p['title'])[:100]+'.pdf',content_disposition_type='inline')


@app.post('/api/papers/{pid}/summary')
async def summary(pid:str,request:Request):
    values=await request.json();p=paper_or_404(pid)
    result=await ai.paper_summary(p,values.get('deep',False),direction_or_default(values.get('direction_id','')))
    # Reload to avoid losing notes/status changes made while the model was running.
    p=paper_or_404(pid);p['deep_summary' if values.get('deep') else 'summary']=result;db.put('papers',pid,p)
    return result


@app.post('/api/papers/{pid}/abstract-zh')
async def abstract_zh(pid: str):
    paper = paper_or_404(pid)
    abstract = (paper.get('abstract') or '').strip()
    if not abstract:
        raise ValueError('来源未提供摘要。')
    prompt = ('根据以下论文摘要输出 JSON，brief 为两三句简体中文速览，translation 为完整摘要的忠实中文翻译。'
              '保留原文中的数据、缩写与限定条件，只使用提供的信息。'
              + json.dumps({'title':paper['title'], 'abstract':abstract}, ensure_ascii=False))
    result = await ai.generate(ai.SYSTEM, prompt, 'abstract_zh', validate=parse_abstract_zh)
    return parse_abstract_zh(result['text'])


def parse_abstract_zh(content):
    try:
        data = json.loads(content[content.index('{'):content.rindex('}') + 1])
        if not all(isinstance(data.get(k), str) and data[k].strip() for k in ('brief','translation')):
            raise ValueError()
    except (ValueError, AttributeError):
        raise ValueError('模型未返回完整中文摘要，请重试。')
    return {key:data[key] for key in ('brief','translation')}


@app.post('/api/papers/{pid}/ask')
async def ask(pid:str,request:Request):
    values=await request.json();p=paper_or_404(pid);action=values.get('action','question');text=str(values.get('text',''))[:6000]
    if not text.strip():raise ValueError('请先选中文字或输入问题。')
    page=int(values.get('page',1));pages=p.get('pages',[])
    selected={page}
    if action in ('translate', 'explain'):
        if 'file_hash' in values and values['file_hash']!=p.get('pdf_hash'):
            raise ValueError('PDF 已更换，请重新选择文字。')
        incoming=values.get('pages',[])
        if isinstance(incoming,list):
            selected.update(n for n in incoming[:12] if isinstance(n,int) and n>0)
    context='\n'.join(x['text'][:4500 if action=='translate' else 14000]
                      for x in pages if x['page'] in selected)[:14000]
    context=context or p.get('abstract','')[:14000]
    instruction={'translate':'仅返回选文的简体中文译文，保留公式、引用和原意。不要加标题、说明、术语解释或复述原文。','explain':'结合上下文解释选中的段落。','question':'根据提供的正文回答问题；无法回答时明确说明。','concepts':'列出该论文涉及的前置知识，按基础到进阶排序，只给知识概念与学习理由，不编造课程链接。'}.get(action)
    if not instruction:raise ValueError('不支持的阅读操作。')
    context_pages='、'.join(str(n) for n in sorted(selected))
    result=await ai.generate(ai.SYSTEM,f"标题：{p['title']}\n提供的是第{context_pages}页文字或摘要节选，并非全部论文。\n上下文：{context}\n选文/问题：{text}\n{instruction}",action)
    return result | {'basis':f'第 {context_pages} 页及选文' if pages else '仅摘要'}


@app.get('/api/papers/{pid}/relations')
async def paper_relations(pid:str,target:str='',refresh:bool=False):
    return await research_tools.relations(paper_or_404(pid),target,refresh)


@app.get('/api/papers/{pid}/mindmaps')
async def paper_mindmaps(pid:str):
    paper_or_404(pid)
    return sorted((m for m in db.all_rows('mindmaps') if m['paper_id']==pid),
                  key=lambda m:m['created'],reverse=True)


@app.post('/api/papers/{pid}/mindmaps')
async def paper_mindmap_generate(pid:str,request:Request):
    return await research_tools.make_mindmap(paper_or_404(pid),bool((await request.json()).get('abstract_only')))


@app.patch('/api/papers/{pid}/mindmaps/{mid}')
async def paper_mindmap_edit(pid:str,mid:str,request:Request):
    paper_or_404(pid)
    return research_tools.edit_mindmap(pid,mid,await request.json())


@app.get('/api/notes')
async def notes_get(paper_id:str=''):
    titles={p['id']:p['title'] for p in db.all_rows('papers')}
    return [n | {'paper_title':titles.get(n['paper_id'],'')} for n in db.notes(paper_id or None)]


@app.post('/api/notes')
async def note_post(request:Request):
    v=await request.json();p=paper_or_404(v['paper_id'])
    item = validated_note(v, p)
    with db.connect() as conn:
        db.insert_note(conn, item)
    return item


@app.get('/api/notes/{nid}/preview')
async def note_preview(nid: str):
    with db.connect() as conn:
        row = conn.execute('SELECT data FROM notes WHERE id=?', (nid,)).fetchone()
    note = json.loads(row['data']) if row else {}
    if note.get('kind') != 'area' or not note.get('rects'):
        raise HTTPException(404, '这条笔记没有截图。')
    paper = paper_or_404(note['paper_id'])
    if not paper.get('pdf_file') or note['file_hash'] != paper.get('pdf_hash'):
        raise HTTPException(404, '找不到标注对应的 PDF 版本。')
    path = db.paper_dir() / Path(paper['pdf_file']).name
    try:
        with pymupdf.open(path) as document:
            page = document[note['page'] - 1]
            bounds = page.rect
            box = note['rects'][0]
            clip = pymupdf.Rect(
                bounds.x0 + box['x'] * bounds.width,
                bounds.y0 + box['y'] * bounds.height,
                bounds.x0 + (box['x'] + box['w']) * bounds.width,
                bounds.y0 + (box['y'] + box['h']) * bounds.height,
            ) & bounds
            if clip.is_empty:
                raise ValueError('empty crop')
            scale = min(3, 640 / max(clip.width, clip.height))
            image = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), clip=clip).tobytes('png')
    except (OSError, ValueError, RuntimeError, IndexError, KeyError):
        raise HTTPException(404, '截图暂不可用。') from None
    return Response(image, media_type='image/png')


def validated_note(v, p):
    kind = v.get('kind', 'text')
    if kind not in ('text', 'area'):
        raise ValueError('标注类型无效。')
    if kind == 'text' and not v.get('text','').strip() and not v.get('quote','').strip():
        raise ValueError('笔记或选文不能为空。')
    file_hash=p.get('pdf_hash','')
    if 'file_hash' in v and v['file_hash']!=file_hash:
        raise ValueError('PDF 已更换，请重新选择原文。')
    page=int(v.get('page',0))
    segments=v.get('segments')
    if segments is not None:
        if not isinstance(segments,list) or len(segments)>12:
            raise ValueError('笔记选区无效。')
        seen=set()
        for segment in segments:
            if not isinstance(segment,dict) or not isinstance(segment.get('page'),int):
                raise ValueError('笔记页码无效。')
            number=segment['page']
            if not 1<=number<=len(p.get('pages',[])) or number in seen:
                raise ValueError('笔记页码无效。')
            seen.add(number)
            rects=segment.get('rects')
            if not isinstance(rects,list) or len(rects)>100:
                raise ValueError('笔记坐标无效。')
            for rect in rects:
                if not isinstance(rect,dict) or any(not isinstance(rect.get(k),(float,int)) or not 0<=rect[k]<=1 for k in ('x','y','w','h')):
                    raise ValueError('笔记坐标无效。')
        segments=sorted(segments,key=lambda item:item['page'])
    if segments:
        page,rects=segments[0]['page'],segments[0]['rects']
    else:
        rects=v.get('rects',[])[:100]
    if kind == 'area':
        if not file_hash or not segments or len(segments) != 1 or len(rects) != 1:
            raise ValueError('请在一页 PDF 内框选一个区域。')
        rect = rects[0]
        if rect['w'] <= 0 or rect['h'] <= 0 or rect['x'] + rect['w'] > 1.000001 or rect['y'] + rect['h'] > 1.000001:
            raise ValueError('框选区域超出 PDF 页面。')
    return db.make_note(p['id'],str(v.get('text',''))[:20000],str(v.get('quote',''))[:10000],
                        page,rects,file_hash,segments,note_color(v),kind)


def note_color(values):
    color = values.get('color', 'mint')
    if color not in ('mint', 'sky', 'lavender', 'rose', 'amber'):
        raise ValueError('请选择有效的标注颜色。')
    return color


@app.patch('/api/notes/{nid}')
async def edit_note(nid: str, request: Request):
    values = await request.json()
    with db.connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT data FROM notes WHERE id=?', (nid,)).fetchone()
        if not row:
            raise HTTPException(404, '笔记不存在。')
        item = json.loads(row['data'])
        item['color'] = note_color({'color': values.get('color', item.get('color', 'mint'))})
        item['text'] = str(values.get('text', item['text'])).strip()[:20000]
        if not item['text'] and not item.get('quote') and item.get('kind') != 'area':
            raise ValueError('笔记不能为空。')
        conn.execute('UPDATE notes SET data=? WHERE id=?', (json.dumps(item, ensure_ascii=False), nid))
    return item


@app.delete('/api/notes/{nid}')
async def note_delete(nid:str):
    with db.connect() as c:c.execute('DELETE FROM notes WHERE id=?',(nid,))
    return {'ok':True}


@app.get('/api/study-boards')
async def study_board_list():
    return study.list_boards()


@app.get('/api/study-examples')
async def study_example_list():
    return study_examples.list_examples()


@app.post('/api/study-examples/{slug}')
async def study_example_open(slug: str):
    board = await study_examples.open_example(slug)
    if board is None:
        raise HTTPException(404,'专题样例不存在。')
    return board


@app.post('/api/study-boards')
async def study_board_create(request: Request):
    values = await request.json()
    ids = values.get('paper_ids', [])
    if not isinstance(ids, list) or not all(isinstance(pid, str) for pid in ids):
        raise ValueError('专题论文列表无效。')
    papers = [paper_or_404(pid) for pid in dict.fromkeys(ids)]
    return study.create(values.get('name', ''), papers)


@app.get('/api/study-boards/{bid}')
async def study_board_get(bid: str):
    return study.read(bid)


@app.patch('/api/study-boards/{bid}')
async def study_board_update(bid: str, request: Request):
    values = await request.json()
    annotation = values.get('annotation')
    note = validated_note(annotation, paper_or_404(annotation['paper_id'])) if annotation is not None else None
    return study.edit(bid, values, note)


@app.get('/api/courses')
async def courses_get(direction_id='',q='',free_only:bool=True):return recommend.courses_for(direction_or_default(direction_id),q,free_only)


@app.post('/api/courses')
async def courses_post(request:Request):
    item=await request.json()
    if not item.get('title','').strip() or urlparse(item.get('url','')).scheme not in {'https','http'}:raise ValueError('请填写课程名称和有效链接。')
    item=dict(id=db.uid(),author='',platform='个人添加',language='中文',level='不限',free='待核验',kind='课程',tags=[],description='',saved=True,status='未学习',verified='')|item
    db.put('courses',item['id'],item);return item


@app.patch('/api/courses/{cid}')
async def courses_patch(cid:str,request:Request):
    c=db.get('courses',cid)
    if not c:raise HTTPException(404,'课程不存在。')
    values=await request.json()
    for field in ['saved','status']:
        if field in values:c[field]=values[field]
    db.put('courses',cid,c);return c


@app.post('/api/concepts')
async def concepts(request:Request):
    v=await request.json();known=db.setting('known_concepts',[])
    if v.get('name') and v['name'] not in known:known.append(v['name'])
    db.set_setting('known_concepts',known);return {'ok':True}


def new_job(kind,direction_id='',query='',source='arxiv',force=False):
    j=dict(id=db.uid(),kind=kind,direction_id=direction_id,query=query,source=source,status='queued',message='等待执行',
           created=db.now(),added=0,warnings=[],day=ai.today(),force=force)
    db.put('jobs',j['id'],j);return j


def active_daily(direction_id):
    return next((job for job in db.all_rows('jobs') if job['kind']=='每日更新' and
                 job['direction_id']==direction_id and job['status'] in {'queued','running'}),None)


def queue_daily(direction,force=False,schedule=True):
    running=active_daily(direction['id'])
    if running:
        return running
    if not force:
        current=daily_lists.status(direction)
        if current['state'] in {'ready','partial'} and not current.get('stale'):
            failed_source=any(not source['ok'] and source.get('retryable',True) for source in current['sources'])
            recent=current['created']>=(datetime.now(timezone.utc)-timedelta(minutes=20)).isoformat()
            if not failed_source or recent:
                return None
        cutoff=(datetime.now(timezone.utc)-timedelta(minutes=5)).isoformat()
        if any(job['kind']=='每日更新' and job['direction_id']==direction['id'] and job['status']=='failed' and
               (job.get('finished','')>=cutoff or (job.get('day')==ai.today() and job.get('sources_paused')))
               for job in db.all_rows('jobs')):
            return None
    job=new_job('每日更新',direction['id'],force=force)
    if schedule:
        spawn(run_job(job))
        return job
    return job | {'_new':True}


def daily_terms(direction):
    phrases,_=recommend.terms(direction)
    query=' OR '.join('all:"'+term.replace('"','')+'"' for term in phrases[:8])
    if direction.get('authors'):
        authored=' OR '.join('au:"'+name.replace('"','')+'"' for name in direction['authors'][:5])
        query='('+query+') OR ('+authored+')' if query else authored
    categories=' OR '.join('cat:'+item for item in direction.get('categories',[]) if re.fullmatch(r'[A-Za-z.-]+',item))
    if query and categories:
        query='('+query+') AND ('+categories+')'
    return query or categories or 'cat:cs.AI', ' '.join(phrases[:4]) or direction['name']


async def run_job(job):
    async with job_lock:
        def update(message):
            job['message']=message
            db.put('jobs',job['id'],job)
        job['status']='running'
        update('连接论文来源')
        try:
            if job['kind']=='手动搜索':
                query=paper_search.normalize_request({'query':job['query'],'sources':[job['source']]})
                result=await paper_search.search(query,fresh=True)
                job.update(search_id=result['id'],added=len(result['ids']),fetched=len(result['ids']),warnings=result['warnings'])
                if result['sources'] and all(status['bad'] for status in result['sources']):
                    raise ValueError('所选搜索来源暂时不可用。')
            else:
                direction=direction_or_default(job['direction_id'])
                if direction['id']=='none':
                    raise ValueError('请先添加研究方向。')
                signature=daily_lists.configuration(direction)
                day=job.get('day') or ai.today()
                config=ai.settings()
                query_arxiv,query=daily_terms(direction)
                lookup=set()
                related=set()
                source_states=[]
                fetched=0
                for source in direction.get('sources') or discovery.DEFAULT:
                    label=discovery.LABELS.get(source,source)
                    update(f'获取 {direction["name"]} · {label}')
                    progress_key='daily:'+direction['id']+':'+day+':'+signature+':'+source
                    previous=db.get('source_cache',progress_key)
                    if previous and not job.get('force'):
                        lookup.update(previous['ids'])
                        source_states.append(previous['status'])
                        job['warnings'].extend(previous['warnings'])
                        fetched+=previous['status']['count']
                        continue
                    try:
                        limit=200 if source=='arxiv' else 100 if source=='openalex' else 60
                        days=config['lookback_days']
                        if source in {'arxiv','openalex','pubmed'}:
                            history=next((row for row in daily_lists.snapshots(direction['id'])
                                          if any(state['source']==source and state['ok'] for state in row['sources'])),None)
                            if history:
                                gap=(datetime.fromisoformat(day)-datetime.fromisoformat(history['day'])).days
                                days=max(days,min(gap+1,30))
                        rows,total,warnings=await discovery.fetch(source,query,days=days,
                            limit=limit,arxiv_query=query_arxiv)
                        source_ids=set()
                        for paper in rows:
                            item,added=sources.merge_paper(paper)
                            source_ids.add(item['id'])
                            job['added']+=int(added)
                        lookup.update(source_ids)
                        fetched+=len(rows)
                        if total>len(rows):
                            warnings.append(f'本次获取 {len(rows)}/{total} 条候选。')
                        warnings=[label+'：'+note for note in warnings]
                        job['warnings'].extend(warnings)
                        status=dict(source=source,label=label,ok=True,count=len(rows),total=total)
                        source_states.append(status)
                        db.put('source_cache',progress_key,dict(ids=sorted(source_ids),status=status,warnings=warnings))
                    except Exception as exc:
                        detail=str(exc) if isinstance(exc,ValueError) else '网络或来源服务暂时不可用'
                        retryable=True
                        if isinstance(exc,httpx.HTTPStatusError):
                            detail=f'HTTP {exc.response.status_code}，来源服务暂时不可用'
                            retryable=exc.response.status_code not in {401,403}
                        elif source=='dblp' and '验证页面' in detail:
                            retryable=False
                        job['warnings'].append(label+'：'+detail)
                        source_states.append(dict(source=source,label=label,ok=False,count=0,error=detail,retryable=retryable))
                if not any(status['ok'] for status in source_states):
                    job['sources_paused']=bool(source_states and all(not status['retryable'] for status in source_states))
                    raise ValueError('所有论文来源均未成功，已保留上一次可读清单。')
                try:
                    for paper in await discovery.similar(direction):
                        item,_=sources.merge_paper(paper)
                        lookup.add(item['id'])
                        related.add(item['id'])
                except (ValueError,httpx.HTTPError):
                    job['warnings'].append('相似论文来源暂时不可用，已保留其他来源。')
                if config['auto_ai'] or config['embedding_enabled']:
                    job['warnings']+=await recommend.refine(direction,update,lookup,related)
                snapshot=daily_lists.publish(direction,day,signature,lookup,source_states,job['warnings'],related)
                job.update(snapshot_id=snapshot['id'],fetched=fetched)
                if config['run_mode']=='local':
                    await paper_search.refresh_subscriptions()
            job.update(status='done',finished=db.now())
            update(f'完成，获取 {job["fetched"]} 条，新增 {job["added"]} 篇')
        except Exception as exc:
            job.update(status='failed',finished=db.now())
            update(str(exc) if isinstance(exc,ValueError) else '任务失败，请检查来源配置后重试。')


@app.get('/api/daily/status')
async def daily_status(direction_id:str):
    direction=direction_or_default(direction_id)
    if direction['id']=='none':
        return {'state':'missing','day':ai.today()}
    return daily_lists.status(direction,active_daily(direction_id))


@app.post('/api/daily/ensure')
async def daily_ensure(request:Request):
    values=await request.json()
    direction=direction_or_default(values.get('direction_id'))
    if direction['id']=='none':
        return {'state':'missing','day':ai.today()}
    config=ai.settings()
    enabled=config['schedule_enabled'] and direction.get('daily_enabled',True)
    runnable=config['run_mode']=='local' or datetime.now(ZoneInfo(config['timezone'])).hour>=config['schedule_hour']
    job=queue_daily(direction) if enabled and runnable else active_daily(direction['id'])
    return daily_lists.status(direction,job)


@app.post('/api/jobs')
async def jobs_post(request:Request):
    value=await request.json()
    direction=direction_or_default(value.get('direction_id'))
    if value.get('query'):
        job=new_job('手动搜索',direction['id'],str(value['query'])[:500],value.get('source','arxiv'))
        spawn(run_job(job))
        return job
    if direction['id']=='none':
        raise ValueError('请先添加研究方向。')
    return queue_daily(direction,force=True)


@app.post('/api/search')
async def active_search(request:Request):
    query=paper_search.normalize_request(await request.json())
    result=await paper_search.search(query)
    return search_page(result,0)


def search_page(result,offset):
    selected=result['ids'][offset:offset+30]
    scoped=result|{'ids':selected}
    remaining=offset+len(selected)
    return {key:result[key] for key in ('id','created','warnings','sources')} | {
        'total':len(result['ids']),'next':remaining if remaining<len(result['ids']) else None,
        'papers':[compact(p) for p in paper_search.items_for(scoped)]
    }


@app.get('/api/search/{sid}')
async def next_search(sid:str,offset:int=0):
    result=db.get('searches',sid)
    if not result:
        raise HTTPException(404,'该搜索已失效，请重新执行。')
    return search_page(result,max(0,offset))


@app.post('/api/search-expand')
async def expand_search(request:Request):
    return await paper_search.expand((await request.json()).get('description',''))


@app.get('/api/subscriptions')
async def subscription_list():
    return sorted(db.all_rows('subscriptions'),key=lambda s:s['created'],reverse=True)


@app.post('/api/subscriptions/ensure')
async def subscriptions_ensure():
    if ai.settings()['run_mode']=='local' and ai.settings()['schedule_enabled']:
        spawn(paper_search.refresh_subscriptions())
    return {'ok':True}


@app.get('/api/subscriptions/{sid}/papers')
async def subscription_papers(sid:str):
    sub=db.get('subscriptions',sid)
    if not sub:
        raise HTTPException(404,'找不到此订阅。')
    return [compact(paper) for pid in sub['added'] if (paper:=db.get('papers',pid))]


@app.post('/api/subscriptions')
async def subscription_save(request:Request):
    value=await request.json()
    result=db.get('searches',str(value.get('search_id','')))
    if not result:
        raise ValueError('请先执行一次检索，再保存检索式。')
    key=result['id']
    existing=db.get('subscriptions',key)
    if existing:
        existing['enabled']=bool(value.get('enabled',False))
        db.put('subscriptions',key,existing)
        return existing
    sub=dict(id=key,query=result['query'],seen=result['ids'][:3000],added=[],
             enabled=bool(value.get('enabled',False)),day=ai.today(),created=db.now(),error='')
    db.put('subscriptions',key,sub)
    return sub


@app.patch('/api/subscriptions/{sid}')
async def subscription_update(sid:str,request:Request):
    sub=db.get('subscriptions',sid)
    if not sub:
        raise HTTPException(404,'找不到此订阅。')
    sub['enabled']=bool((await request.json()).get('enabled'))
    db.put('subscriptions',sid,sub)
    return sub


@app.get('/api/jobs')
async def jobs_get():return sorted(db.all_rows('jobs'),key=lambda j:j['created'],reverse=True)[:30]


@app.get('/api/search-results')
async def search_results(q=''):return [compact(p) for p in sorted(db.all_rows('papers'),key=lambda p:p['created'],reverse=True) if not q or q.lower() in sources_doc(p).lower()][:200]


@app.post('/api/zotero/test')
async def zotero_test():return await zotero.connection()


@app.post('/api/zotero/import')
async def zotero_import(request:Request):return await zotero.import_items((await request.json()).get('collection',''))


@app.post('/api/papers/{pid}/zotero')
async def zotero_export(pid:str,request:Request):
    v=await request.json();return await zotero.export_paper(paper_or_404(pid),v.get('collection',''),v.get('include_pdf',False))


@app.get('/api/export/notes')
async def export_notes():
    blocks=[]
    for n in db.notes():
        p=paper_or_404(n['paper_id'])
        excerpt=n['quote'] or ('框选区域' if n.get('kind')=='area' else '')
        blocks.append(f"## {p['title']}\n\n第 {n['page']} 页 · {n['created']}\n\n> {excerpt}\n\n{n['text']}\n")
    return Response('\n'.join(blocks),media_type='text/markdown',headers={'Content-Disposition':'attachment; filename="notes.md"'})


@app.get('/api/export/citations')
async def citations(format='bibtex',paper_id=''):
    rows=[paper_or_404(paper_id)] if paper_id else [p for p in db.all_rows('papers') if p.get('saved')]
    blocks=[]
    clean=lambda s:str(s).replace('{','').replace('}','').replace('\\','').replace('\n',' ')
    for p in rows:
        if format=='ris':
            blocks.append('\n'.join(['TY  - JOUR','TI  - '+p['title'],*['AU  - '+a for a in p.get('authors',[])],
                'PY  - '+p.get('published','')[:4],'DO  - '+p.get('doi',''),'UR  - '+p.get('url',''),'ER  - ']))
        else:
            fields=dict(title=p['title'],author=' and '.join(p.get('authors',[])),year=p.get('published','')[:4],doi=p.get('doi',''),url=p.get('url',''))
            blocks.append('@article{paper'+re.sub('[^A-Za-z0-9]','',p['id'])+',\n'+',\n'.join('  '+k+' = {'+clean(v)+'}' for k,v in fields.items() if v)+'\n}')
    return Response('\n\n'.join(blocks),media_type='text/plain',headers={'Content-Disposition':f'attachment; filename="papers.{"ris" if format=="ris" else "bib"}"'})


@app.post('/api/import/citations')
async def import_citations(file:UploadFile=File(...)):
    raw=await file.read(5*1024*1024+1)
    if len(raw)>5*1024*1024:raise ValueError('引用文件超过 5 MB。')
    text=raw.decode('utf-8-sig');items=[]
    if (file.filename or '').lower().endswith('.ris'):
        for chunk in text.split('ER  -'):
            fields={}
            for line in chunk.splitlines():
                m=re.match(r'^([A-Z0-9]{2})\s+-\s?(.*)',line)
                if m:fields.setdefault(m[1],[]).append(m[2])
            if not (fields.get('TI') or fields.get('T1')):continue
            items.append(sources.make_paper(title=(fields.get('TI') or fields['T1'])[0],authors=fields.get('AU',[]),
                published=fields.get('PY',[''])[0],doi=fields.get('DO',[''])[0],url=fields.get('UR',[''])[0],source='RIS 导入',saved=True))
    else:
        import bibtexparser
        library=bibtexparser.parse_string(text)
        if library.failed_blocks:raise ValueError('BibTeX 解析失败，请检查格式后重试。')
        for entry in library.entries:
            f={k:v.value for k,v in entry.fields_dict.items()}
            if f.get('title'):items.append(sources.make_paper(title=f['title'],authors=f.get('author','').split(' and '),published=f.get('year',''),doi=f.get('doi',''),url=f.get('url',''),abstract=f.get('abstract',''),source='BibTeX 导入',saved=True))
    for p in items:
        item,_=sources.merge_paper(p);item['saved']=True;db.put('papers',item['id'],item)
    return {'imported':len(items)}


@app.get('/api/backup')
async def backup():
    import sqlite3
    stream=io.BytesIO()
    with tempfile.TemporaryDirectory(prefix='backup-',dir=db.data_dir()) as directory:
        target=Path(directory)/'papernest.sqlite3'
        with db.connect() as src:
            dest=sqlite3.connect(target)
            try:
                src.backup(dest)
                dest.execute("DELETE FROM settings WHERE key='secrets' OR key LIKE 'provider:%'")
                for table in ('usage','ai_cache','searches','source_cache','relation_cache'):
                    dest.execute(f'DELETE FROM {table}')
                dest.commit()
                dest.execute('VACUUM')
            finally:dest.close()
        with zipfile.ZipFile(stream,'w',zipfile.ZIP_DEFLATED) as z:
            z.write(target,'papernest.sqlite3')
            for p in db.paper_dir().glob('*.pdf'):z.write(p,'papers/'+p.name)
            z.writestr('README.txt','PaperNest backup v2. Credentials and caches are excluded. Restore through the application.\n')
    return Response(stream.getvalue(),media_type='application/zip',headers={'Content-Disposition':'attachment; filename="papernest-backup.zip"'})


@app.post('/api/restore')
async def restore(file:UploadFile=File(...)):
    import sqlite3,tempfile
    if job_lock.locked():raise ValueError('请等待获取任务完成后恢复。')
    content=await file.read(250*1024*1024+1)
    if len(content)>250*1024*1024:raise ValueError('备份超过 250 MB，请通过本地数据目录迁移。')
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        if sum(i.file_size for i in z.infolist())>1024*1024*1024:raise ValueError('解压大小超过限制。')
        if 'papernest.sqlite3' not in z.namelist():raise ValueError('不是 PaperNest 备份文件。')
        with tempfile.TemporaryDirectory(dir=db.data_dir()) as temp:
            path=Path(temp)/'restore.sqlite3';path.write_bytes(z.read('papernest.sqlite3'))
            source=sqlite3.connect(f'file:{path.as_posix()}?mode=ro',uri=True)
            try:
                if source.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('备份数据库损坏。')
                tables={row[0] for row in source.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                parsed={table:source.execute(f'SELECT * FROM {table}').fetchall()
                        for table in ['papers','directions','notes','courses','zotero_map','mindmaps','study_boards','daily_lists','subscriptions']
                        if table in tables}
                for table,rows in parsed.items():
                    for row in rows:json.loads(row[-1])
                # Restore merges by ID and never imports secrets or untrusted file paths.
                for filename in z.namelist():
                    if re.fullmatch(r'papers/[a-f0-9]{64}\.pdf',filename):
                        blob=z.read(filename)
                        if hashlib.sha256(blob).hexdigest()+'.pdf'!=Path(filename).name:raise ValueError('备份 PDF 校验失败。')
                        (db.paper_dir()/Path(filename).name).write_bytes(blob)
                with db.connect() as dest:
                    for table,rows in parsed.items():
                        for row in rows:
                            if table=='papers':
                                p=json.loads(row[-1])
                                if p.get('pdf_file') and not re.fullmatch(r'[a-f0-9]{64}\.pdf',p['pdf_file']):raise ValueError('无效附件路径。')
                            marks=','.join('?' for _ in row)
                            dest.execute(f'INSERT OR IGNORE INTO {table} VALUES ({marks})',row)
                    for key,value in source.execute("SELECT key,value FROM settings WHERE key IN ('general','known_concepts','library_collections')"):
                        json.loads(value)
                        dest.execute('INSERT OR IGNORE INTO settings VALUES (?,?)',(key,value))
            finally:source.close()
    return {'ok':True,'message':'备份已合并，现有同编号记录保持不变；密钥需重新配置。'}


DIST=db.ROOT/'frontend'/'dist'
if DIST.exists():
    app.mount('/',StaticFiles(directory=DIST,html=True),name='frontend')


if __name__=='__main__':
    import uvicorn
    uvicorn.run('backend.app:app',host='127.0.0.1',port=8765)
