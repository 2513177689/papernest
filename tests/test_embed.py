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
