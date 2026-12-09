"""独立运行的 PaperNest：在核心路由之外加上账号、研究小组、本机访问保护和前端静态页面。

嵌入其他平台请改用 backend.embed，不要导入本文件（它会初始化 PaperNest 自己的账号库）。
"""
import os
from contextlib import asynccontextmanager
from urllib.parse import urlparse
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from . import accounts, teams, db
from . import core
from .core import *  # noqa: F401,F403  兼容旧的 from backend.app import run_job 等写法
from .core import new_job, run_job, queue_daily, scheduled, scheduler  # noqa: F401

accounts.init()


@asynccontextmanager
async def lifespan(app):
    with accounts.shared() as c:
        spaces={'legacy', *(r[0] for r in c.execute('SELECT space FROM users'))}
    await core.startup(spaces)
    yield
    await core.shutdown()


app=FastAPI(title='PaperNest',lifespan=lifespan)
app.include_router(accounts.router)
app.include_router(teams.router)
app.include_router(core.router,prefix='/api')
core.install_handlers(app)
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



DIST=db.ROOT/'frontend'/'dist'
if DIST.exists():
    app.mount('/',StaticFiles(directory=DIST,html=True),name='frontend')


if __name__=='__main__':
    import uvicorn
    uvicorn.run('backend.app:app',host='127.0.0.1',port=8765)
