"""嵌入模式：宿主平台提供身份，PaperNest 只提供论文接口。

宿主负责登录与 CSRF 校验；这里用请求头 X-User 模拟宿主身份。
"""
import tests.test_core  # noqa: F401  先设置临时 PAPERNEST_DATA，再导入后端

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import core
from backend.embed import create_module


def identity(request):
    uid = request.headers.get('x-user')
    return {'id': uid, 'name': uid, 'csrf': 'host-token'} if uid else None


def test_embedded_isolation_and_feature_switches():
    saved = set(core.FEATURES)
    try:
        pn = create_module(identity=identity, prefix='/api/pn', features={'library', 'reader', 'notes', 'directions', 'settings'})
        host = FastAPI()
        host.include_router(pn.router)
        pn.install_handlers(host)
        c = TestClient(host)
        alice, bob = {'x-user': 'alice'}, {'x-user': 'bob'}

        assert c.get('/api/pn/bootstrap').status_code == 401
        boot = c.get('/api/pn/bootstrap', headers=alice).json()
        assert boot['token'] == 'host-token'
        assert 'groups' not in boot['features'] and 'study' not in boot['features']
        # 未开启的功能接口返回 404，前端也会隐藏入口
        assert c.get('/api/pn/study-boards', headers=alice).status_code == 404
        assert c.post('/api/pn/zotero/test', headers=alice).status_code == 404
        # 每个宿主用户一个独立空间
        r = c.post('/api/pn/directions', headers=alice, json={'name': '嵌入测试', 'description': '', 'keywords': ['rag'],
                                                             'excludes': [], 'categories': ['cs.CL']})
        assert r.status_code == 200, r.text
        assert [d['name'] for d in c.get('/api/pn/bootstrap', headers=alice).json()['directions']] == ['嵌入测试']
        assert c.get('/api/pn/bootstrap', headers=bob).json()['directions'] == []
        assert pn.space_of('alice') == 'h-alice'
    finally:
        core.FEATURES.clear()
        core.FEATURES.update(saved)


def test_embedded_workspace_gets_classics_and_daily_fetch_is_relevance_sorted(monkeypatch):
    """嵌入模式下每个用户的数据空间也有经典与必读；每日推荐默认 10 篇，按相关度只取几十篇候选。"""
    import asyncio
    from backend import ai, db, discovery, sources
    from backend.app import new_job, run_job
    saved = set(core.FEATURES)
    try:
        pn = create_module(identity=identity, prefix='/api/pn', features={'library', 'classics', 'directions', 'settings', 'discover'})
        host = FastAPI()
        host.include_router(pn.router)
        pn.install_handlers(host)
        c = TestClient(host)
        carol = {'x-user': 'carol-classics'}
        classics = c.get('/api/pn/papers', params={'view': 'classics', 'mode': 'all'}, headers=carol).json()
        assert len(classics) >= 20 and all(p['classic'] for p in classics)
        assert c.get('/api/pn/settings', headers=carol).json()['settings']['daily_limit'] == 10
        calls = []

        async def fetch(source, query, **kw):
            calls.append((source, kw.get('limit'), kw.get('relevance')))
            return [sources.make_paper(title='Retrieval evidence ' + source, source=source, published=ai.today())], 900, []
        monkeypatch.setattr(discovery, 'fetch', fetch)
        token = db.workspace.set(pn.space_of('carol-classics'))
        try:
            d = dict(id='rel-dir', name='RAG', description='', keywords=['retrieval'], excludes=[], categories=[], sources=['arxiv', 'openalex'])
            db.put('directions', d['id'], d)
            job = new_job('每日更新', d['id'])
            asyncio.run(run_job(job))
            saved_job = db.get('jobs', job['id'])
        finally:
            db.workspace.reset(token)
        assert saved_job['status'] == 'done', saved_job
        assert ('arxiv', 60, True) in calls and ('openalex', 40, True) in calls
        assert any('按相关度取前' in w for w in saved_job['warnings'])
    finally:
        core.FEATURES.clear()
        core.FEATURES.update(saved)


def test_host_provided_llm():
    """宿主统一提供模型：不读各用户的服务商设置，密钥不外露，请求发到宿主配置的接口。"""
    import asyncio
    import httpx
    from backend import ai, db

    saved = set(core.FEATURES)
    calls = []

    def handler(request):
        calls.append((str(request.url), request.headers.get('authorization'), request.read().decode()))
        return httpx.Response(200, json={'choices': [{'message': {'content': 'OK'}}], 'usage': {'prompt_tokens': 3, 'completion_tokens': 1}})

    real_client = httpx.AsyncClient
    try:
        pn = create_module(identity=identity, prefix='/api/pn', features={'library', 'settings'},
                           llm={'name': '测试平台', 'base_url': 'https://llm.example.com/v1', 'api_key': 'sk-host', 'model': 'm-1'})
        host = FastAPI()
        host.include_router(pn.router)
        pn.install_handlers(host)
        c = TestClient(host)
        u = {'x-user': 'carol', 'x-hub-token': 'host-token'}
        boot = c.get('/api/pn/bootstrap', headers=u).json()
        assert boot['host_llm'] == {'name': '测试平台', 'model': 'm-1', 'default_model': 'm-1', 'available': True}
        assert boot['settings']['active_provider'] == 'host'  # 默认用宿主的模型
        assert boot['providers'][0]['id'] == 'host' and 'key' not in boot['providers'][0] and len(boot['providers']) > 1
        assert c.post('/api/pn/providers/host/reveal', headers=u).status_code == 400  # 宿主的密钥不外露
        # 用户也可以给自己配别的服务商（自己的密钥）
        assert c.put('/api/pn/providers/deepseek', headers=u, json={'api_key': 'sk-own'}).status_code == 200
        assert next(p for p in c.get('/api/pn/settings', headers=u).json()['providers'] if p['id'] == 'deepseek')['has_key']
        assert c.put('/api/pn/providers/host', headers=u, json={'model': 'bad model;'}).status_code == 400
        ai.httpx.AsyncClient = lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw)
        r = c.post('/api/pn/providers/host/test', headers=u)
        assert r.status_code == 200 and r.json()['model'] == 'm-1', r.text
        url, auth, body = calls[-1]
        assert url == 'https://llm.example.com/v1/chat/completions' and auth == 'Bearer sk-host' and '"model":"m-1"' in body
        # 在宿主接口上换一个模型：地址和密钥不变
        assert c.put('/api/pn/providers/host', headers=u, json={'model': 'm-2'}).status_code == 200
        assert c.post('/api/pn/providers/host/test', headers=u).json()['model'] == 'm-2'
        assert calls[-1][1] == 'Bearer sk-host' and '"model":"m-2"' in calls[-1][2]
        assert c.get('/api/pn/settings', headers=u).json()['host_llm']['model'] == 'm-2'
        c.put('/api/pn/providers/host', headers=u, json={'model': 'm-1'})  # 选回默认
        # 宿主没配模型：给出明确提示而不是去读用户设置
        create_module(identity=identity, prefix='/api/pn', features={'library', 'settings'}, llm={'name': '测试平台'})
        r = c.post('/api/pn/providers/host/test', headers=u)
        assert r.status_code == 400 and '还没有配置大模型' in r.json()['detail']
    finally:
        ai.httpx.AsyncClient = real_client
        ai.configure_host_llm(None)
        core.FEATURES.clear()
        core.FEATURES.update(saved)


def test_own_provider_overrides_host_until_cleared(monkeypatch):
    """论文模块单独配置自己的接口就用自己的；清除密钥或没配好时回到宿主模型；宿主运行中换模型立即生效。"""
    from backend import ai
    monkeypatch.setattr(ai, 'public_url', lambda url, allow_local=False: url)  # 不做域名解析
    saved = set(core.FEATURES)
    try:
        pn = create_module(identity=identity, prefix='/api/pn', features={'library', 'settings'},
                           llm={'name': '测试平台', 'base_url': 'https://llm.example.com/v1', 'api_key': 'sk-host', 'model': 'm-1'})
        host = FastAPI()
        host.include_router(pn.router)
        c = TestClient(host)
        u = {'x-user': 'dave-own-model', 'x-hub-token': 'host-token'}
        assert c.get('/api/pn/settings', headers=u).json()['in_use']['id'] == 'host'
        c.put('/api/pn/providers/deepseek', headers=u, json={'api_key': 'sk-own', 'model': 'deepseek-chat'})
        s = c.get('/api/pn/settings', headers=u).json()
        assert s['settings']['active_provider'] == 'deepseek' and s['in_use']['own']
        c.put('/api/pn/settings', headers=u, json={'deep_provider': 'deepseek'})
        c.put('/api/pn/providers/deepseek', headers=u, json={'clear_key': True})
        s = c.get('/api/pn/settings', headers=u).json()
        assert s['settings']['active_provider'] == 'host' and s['settings']['deep_provider'] == '' and not s['in_use']['own']
        # 手动选了一个没填密钥的服务商：调用时回到宿主模型，模型名也用宿主的
        c.put('/api/pn/settings', headers=u, json={'active_provider': 'kimi', 'translate_model': 'kimi-only'})
        assert c.get('/api/pn/settings', headers=u).json()['in_use']['id'] == 'host'
        assert c.get('/api/pn/settings', headers=u).json()['in_use']['model'] == 'm-1'
        # 宿主换了模型配置
        pn.configure_llm({'name': '测试平台', 'base_url': 'https://llm.example.com/v1', 'api_key': 'sk-host', 'model': 'm-9'})
        assert c.get('/api/pn/settings', headers=u).json()['host_llm']['model'] == 'm-9'
    finally:
        ai.configure_host_llm(None)
        core.FEATURES.clear()
        core.FEATURES.update(saved)


def test_host_can_list_export_backup_and_drop_spaces(tmp_path):
    import zipfile
    saved = set(core.FEATURES)
    try:
        pn = create_module(identity=identity, prefix='/api/pn', features={'library', 'directions', 'settings'})
        host = FastAPI()
        host.include_router(pn.router)
        c = TestClient(host)
        erin = {'x-user': 'erin-storage', 'x-hub-token': 'host-token'}
        c.post('/api/pn/directions', headers=erin, json={'name': '存储测试', 'description': '', 'keywords': ['x'], 'excludes': [], 'categories': []})
        row = next(r for r in pn.storage() if r['space'] == 'h-erin-storage')
        assert row['directions'] == 1 and row['bytes'] > 0 and row['updated']
        pn.export_space('h-erin-storage', tmp_path / 'one.zip')
        assert 'papernest.sqlite3' in zipfile.ZipFile(tmp_path / 'one.zip').namelist()
        result = pn.backup_spaces(tmp_path / 'all.zip')
        assert result['spaces'] >= 1 and 'h-erin-storage/papernest.sqlite3' in zipfile.ZipFile(tmp_path / 'all.zip').namelist()
        assert pn.drop_space('h-erin-storage') and not pn.drop_space('h-erin-storage')
        assert all(r['space'] != 'h-erin-storage' for r in pn.storage())
        assert c.get('/api/pn/bootstrap', headers=erin).json()['directions'] == []  # 再来时是新的空间
    finally:
        core.FEATURES.clear()
        core.FEATURES.update(saved)
