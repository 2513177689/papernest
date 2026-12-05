import asyncio
import hashlib
import json
import secrets
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from urllib.parse import quote
from . import accounts, db, sources

router=APIRouter(prefix='/api/groups')
listeners: dict[str, dict[asyncio.Event, str]] = {}
inboxes: set[asyncio.Event] = set()


def notify_post(gid):
    notify(gid)
    for event in inboxes:
        event.set()


@router.get('/notifications')
async def notifications(request:Request):
    uid=request.state.user['id']
    last=request.headers.get('last-event-id','')
    with accounts.shared() as c:
        start=int(last) if last.isascii() and last.isdigit() and len(last)<19 else c.execute('SELECT COALESCE(MAX(id),0) FROM posts').fetchone()[0]
    async def stream():
        cursor=start
        event=asyncio.Event()
        inboxes.add(event)
        try:
            yield f'id: {cursor}\nevent: ready\ndata: {{}}\n\n'
            while True:
                event.clear()
                user=accounts.identity(request)
                if not user or user['id']!=uid:return
                with accounts.shared() as c:
                    rows=c.execute("""SELECT p.id,p.team,t.name AS group_name,u.name AS author,
                        CASE WHEN p.body!='' THEN substr(p.body,1,120) WHEN p.file IS NOT NULL THEN '文件 · '||f.name
                        WHEN p.work IS NOT NULL THEN '分享论文' ELSE '新消息' END AS preview
                        FROM posts p JOIN teams t ON t.id=p.team JOIN members m ON m.team=p.team
                        JOIN users u ON u.id=p.author LEFT JOIN uploads f ON f.id=p.file
                        WHERE m.user=? AND p.author!=? AND p.id>? ORDER BY p.id LIMIT 100""",(uid,uid,cursor)).fetchall()
                for row in rows:
                    cursor=row['id']
                    yield f'id: {cursor}\ndata: {json.dumps(dict(row))}\n\n'
                if len(rows)==100:continue
                try:await asyncio.wait_for(event.wait(),timeout=20)
                except asyncio.TimeoutError:yield ': heartbeat\n\n'
        finally:
            inboxes.discard(event)
    return StreamingResponse(stream(),media_type='text/event-stream',headers={'X-Accel-Buffering':'no'})


def notify(gid):
    for event in listeners.get(gid, {}):
        event.set()


@router.get('/{gid}/events')
async def events(gid:str,request:Request):
    with accounts.shared() as c:member(c,gid,request)
    async def stream():
        event=asyncio.Event()
        room=listeners.setdefault(gid,{})
        room[event]=request.state.user['id']
        notify(gid)
        try:
            while True:
                changed=True
                try:await asyncio.wait_for(event.wait(),timeout=15)
                except asyncio.TimeoutError:changed=False
                event.clear()
                user=accounts.identity(request)
                with accounts.shared() as c:
                    allowed=user and c.execute('SELECT 1 FROM members WHERE team=? AND user=?',(gid,user['id'])).fetchone()
                if not allowed:
                    yield 'event: revoked\ndata: {}\n\n'
                    return
                if changed:
                    yield 'data: '+json.dumps({'online':len(set(room.values()))})+'\n\n'
                else:
                    yield ': heartbeat\n\n'
        finally:
            room.pop(event,None)
            if room:notify(gid)
            else:listeners.pop(gid,None)
    return StreamingResponse(stream(),media_type='text/event-stream',headers={'X-Accel-Buffering':'no'})


def text(value,limit):
    return str(value or '').strip()[:limit]


def member(c,gid,request,owner=False):
    uid=request.state.user['id']
    team=c.execute('SELECT t.* FROM teams t JOIN members m ON t.id=m.team WHERE t.id=? AND m.user=?',(gid,uid)).fetchone()
    if not team:raise HTTPException(404,'小组不存在或你没有访问权限。')
    if owner and team['owner']!=uid:raise HTTPException(403,'需要组长权限。')
    return team


def message(c,gid,request,body='',work=None,file=None,parent=None,anchor=None):
    if parent:
        row=c.execute('SELECT work FROM posts WHERE team=? AND id=?',(gid,parent)).fetchone()
        if not row:raise ValueError('回复的消息不存在。')
        if work and work!=row['work']:raise ValueError('消息属于其他讨论。')
        work=row['work']
    c.execute('INSERT INTO posts(team,author,body,created,work,file,parent,anchor) VALUES (?,?,?,?,?,?,?,?)',
              (gid,request.state.user['id'],body,db.now(),work,file,parent,json.dumps(anchor) if anchor else None))


@router.get('')
def list_groups(request:Request):
    with accounts.shared() as c:
        return [dict(r) for r in c.execute('SELECT t.id,t.name FROM teams t JOIN members m ON t.id=m.team WHERE m.user=? ORDER BY t.name',(request.state.user['id'],))]


@router.post('')
async def create(request:Request):
    name=text((await request.json()).get('name'),80)
    if not name:raise ValueError('请输入小组名称。')
    gid=db.uid();uid=request.state.user['id']
    with accounts.shared() as c:
        c.execute('INSERT INTO teams VALUES (?,?,?,?)',(gid,name,uid,secrets.token_urlsafe(24)))
        c.execute('INSERT INTO members VALUES (?,?)',(gid,uid))
    return {'id':gid}


@router.post('/join')
async def join(request:Request):
    invite=text((await request.json()).get('invite'),200)
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE')
        row=c.execute('SELECT id FROM teams WHERE invite=?',(invite,)).fetchone()
        if not row:raise ValueError('邀请已失效。')
        c.execute('INSERT OR IGNORE INTO members VALUES (?,?)',(row['id'],request.state.user['id']))
    notify(row['id'])
    return dict(row)


@router.get('/{gid}')
def detail(gid:str,request:Request):
    with accounts.shared() as c:
        c.execute('BEGIN')
        team=member(c,gid,request)
        owner=team['owner']==request.state.user['id']
        members=[dict(r) for r in c.execute('SELECT u.id,u.name FROM members m JOIN users u ON u.id=m.user WHERE m.team=? ORDER BY u.name',(gid,))]
        works=[dict(id=r['id'],category=r['category'],**json.loads(r['metadata'])) for r in c.execute('SELECT * FROM works WHERE team=?',(gid,))]
        posts=[dict(r) | {'anchor':json.loads(r['anchor']) if r['anchor'] else None} for r in c.execute(
            'SELECT p.id,p.author AS author_id,u.name AS author,p.body,p.created,p.work,p.file,f.name AS filename,p.parent,p.pinned,p.anchor FROM posts p JOIN users u ON u.id=p.author LEFT JOIN uploads f ON f.id=p.file WHERE p.team=? ORDER BY p.id',(gid,))]
        return dict(name=team['name'],owner=owner,owner_id=team['owner'],invite=team['invite'] if owner else '',members=members,works=works,posts=posts)


@router.post('/{gid}/membership')
async def membership(gid:str,request:Request):
    v=await request.json();uid=request.state.user['id']
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE')
        team=member(c,gid,request)
        if v.get('action')=='rotate' and team['owner']==uid:
            c.execute('UPDATE teams SET invite=? WHERE id=?',(secrets.token_urlsafe(24),gid))
        elif v.get('action')=='remove' and (team['owner']==uid or v.get('id')==uid) and v.get('id')!=team['owner']:
            c.execute('DELETE FROM members WHERE team=? AND user=?',(gid,v.get('id')))
        else:raise HTTPException(403,'无权执行该成员操作。')
    notify(gid)
    return {'ok':True}


@router.post('/{gid}/messages')
async def send(gid:str,request:Request):
    v=await request.json();body=text(v.get('body'),12000)
    if not body:raise ValueError('消息不能为空。')
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE');member(c,gid,request)
        work=v.get('work') or None
        if work and not c.execute('SELECT 1 FROM works WHERE id=? AND team=?',(work,gid)).fetchone():raise ValueError('论文不存在。')
        message(c,gid,request,body,work,parent=v.get('parent'))
    notify_post(gid)
    return {'ok':True}


@router.post('/{gid}/pin/{mid}')
async def pin(gid:str,mid:int,request:Request):
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE');member(c,gid,request,True)
        c.execute('UPDATE posts SET pinned=1-pinned WHERE team=? AND id=?',(gid,mid))
    notify(gid)
    return {'ok':True}


@router.post('/{gid}/files')
async def upload(gid:str,request:Request,file:UploadFile):
    with accounts.shared() as c:member(c,gid,request)
    body=await file.read(20*1024*1024+1)
    if len(body)>20*1024*1024:raise ValueError('小组文件上限为 20 MB。')
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE');member(c,gid,request)
        fid=db.uid()
        c.execute('INSERT INTO uploads VALUES (?,?,?,?)',(fid,gid,Path(file.filename or '附件').name[:160],body))
        message(c,gid,request,file=fid)
    notify_post(gid)
    return {'ok':True}


@router.get('/{gid}/files/{fid}')
def download(gid:str,fid:str,request:Request):
    with accounts.shared() as c:
        member(c,gid,request)
        row=c.execute('SELECT name,body FROM uploads WHERE team=? AND id=?',(gid,fid)).fetchone()
        if not row:raise HTTPException(404,'文件不存在。')
        return Response(row['body'],media_type='application/octet-stream',headers={'Content-Disposition':"attachment; filename*=UTF-8''"+quote(row['name'],safe='')})


@router.post('/{gid}/share')
async def share(gid:str,request:Request):
    v=await request.json()
    with accounts.shared() as c:member(c,gid,request)
    p=db.get('papers',str(v.get('paper_id','')))
    if not p:raise ValueError('论文不存在。')
    meta={k:p.get(k) for k in ('title','abstract','authors','doi','arxiv_id','published','url','pdf_url','source','tags')}
    identity=p.get('doi') or p.get('arxiv_id') or p.get('pdf_hash') or p['title'].strip().casefold()
    anchor=None;blob=None
    if v.get('include_pdf'):
        path=db.paper_dir()/Path(p.get('pdf_file') or 'missing').name
        if not path.is_file():raise ValueError('本地没有 PDF。')
        if path.stat().st_size>40*1024*1024:raise ValueError('共享 PDF 上限 40 MB。')
        blob=path.read_bytes()
        if hashlib.sha256(blob).hexdigest()!=p.get('pdf_hash'):raise ValueError('PDF 版本已变更。')
    if v.get('anchor'):
        src=v['anchor'];page=int(src.get('page',0))
        if not blob or src.get('hash')!=p.get('pdf_hash') or not 1<=page<=len(p.get('pages',[])):raise ValueError('选区与共享 PDF 不匹配。')
        anchor=dict(page=page,quote=text(src.get('quote'),6000),hash=p['pdf_hash'])
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE');member(c,gid,request)
        row=c.execute('SELECT id,metadata FROM works WHERE team=? AND identity=?',(gid,identity)).fetchone()
        wid=row['id'] if row else db.uid()
        old=json.loads(row['metadata']) if row else {}
        versions=old.get('versions',{})
        if blob and p['pdf_hash'] not in versions:
            fid=db.uid()
            c.execute('INSERT INTO uploads VALUES (?,?,?,?)',(fid,gid,p['title'][:100]+'.pdf',blob))
            versions[p['pdf_hash']]=fid
        meta.update(versions=versions,latest=p['pdf_hash'] if blob else old.get('latest',''))
        c.execute('INSERT INTO works(id,team,identity,metadata) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata',(wid,gid,identity,json.dumps(meta,ensure_ascii=False)))
        message(c,gid,request,text(v.get('body'),12000),wid,anchor=anchor)
    notify_post(gid)
    return {'id':wid}


@router.post('/{gid}/works/{wid}/{action}')
async def work_action(gid:str,wid:str,action:str,request:Request):
    v=await request.json()
    with accounts.shared() as c:
        c.execute('BEGIN IMMEDIATE');member(c,gid,request)
        row=c.execute('SELECT metadata FROM works WHERE team=? AND id=?',(gid,wid)).fetchone()
        if not row:raise HTTPException(404,'论文不存在。')
        if action=='category':
            c.execute('UPDATE works SET category=? WHERE id=?',(text(v.get('name'),80),wid))
            notify(gid)
            return {'ok':True}
        if action!='save':raise HTTPException(404)
        meta=json.loads(row[0]);versions=meta.pop('versions');latest=meta.pop('latest')
        version=v.get('version') or latest
        if version and version not in versions:raise ValueError('共享版本不存在。')
        blob=c.execute('SELECT body FROM uploads WHERE team=? AND id=?',(gid,versions[version])).fetchone()[0] if version else None
    paper,_=sources.merge_paper(sources.make_paper(id='shared-'+wid,**meta))
    if blob and paper.get('pdf_hash')!=version:
        if paper.get('pdf_file'):
            version_id='shared-'+wid+'-'+version
            paper=db.get('papers',version_id) or sources.make_paper(id=version_id,**meta)
        if paper.get('pdf_hash')!=version:paper=sources.attach_pdf(paper,blob)
    paper['saved']=True
    db.put('papers',paper['id'],paper)
    return {'id':paper['id']}
