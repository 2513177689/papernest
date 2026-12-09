"""把 PaperNest 作为一个模块嵌入其他平台（宿主）。

宿主只需要提供“当前用户是谁”，账号、登录、CSRF 都由宿主负责：

    from backend.embed import create_module

    pn = create_module(
        identity=lambda request: {'id': 'u123', 'name': '小明', 'csrf': '...'},  # 未登录返回 None
        data_dir='/srv/data/papernest',
        prefix='/api/papernest',
        features={'discover', 'search', 'library', 'reader', 'notes', 'study'},
        llm={'name': '宿主平台', 'base_url': 'https://api.deepseek.com', 'api_key': '…', 'model': 'deepseek-chat'},
    )
    app.include_router(pn.router)
    pn.install_handlers(app)
    # 宿主 lifespan 中：await pn.startup() …… await pn.shutdown()

前端对应地使用 frontend/src/embed.tsx 中的 <PaperNestModule apiBase="/api/papernest" />。

与独立版的区别：
- 不加载 PaperNest 自己的账号表和研究小组（groups），这两部分交给宿主；
- 每个宿主用户对应一个独立的数据空间 accounts/h-<id>/，互相隔离；
- features 之外的接口返回 404，前端也会隐藏对应入口，用多少开多少；
- 传了 llm 时，翻译、概览、全文解读、导图等 AI 功能默认用宿主统一提供的模型（OpenAI Chat 兼容）；
  用户也可以在设置页给论文模块单独配置自己的服务商和密钥，清除密钥后回到宿主模型。
  宿主在运行中换了模型（例如管理员在后台改了接口），调用 configure_llm(新配置) 即可，不用重启。
- 宿主的管理后台可以用 storage / export_space / backup_spaces / drop_space 查看、导出、备份和清空各用户的论文数据。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Awaitable, Callable

from fastapi import APIRouter, Depends, HTTPException, Request

# 接口路径前缀 → 所属功能。未列出的接口属于基础能力（论文、笔记、阅读器、设置），总是开启。
FEATURE_ROUTES = {
    'zotero': re.compile(r'^/(zotero|papers/[^/]+/zotero)(/|$)'),
    'backup': re.compile(r'^/(backup|restore)(/|$)'),
    'courses': re.compile(r'^/(courses|concepts)(/|$)'),
    'study': re.compile(r'^/(study-boards|study-examples)(/|$)'),
    'search': re.compile(r'^/(search|search-expand|search-results|subscriptions)(/|$)'),
    'discover': re.compile(r'^/daily(/|$)'),
}
DEFAULT_FEATURES = {'discover', 'search', 'classics', 'library', 'reader', 'notes', 'study', 'courses',
                    'directions', 'settings', 'jobs'}


@dataclass
class EmbeddedPaperNest:
    router: APIRouter
    startup: Callable[[], Awaitable[None]]
    shutdown: Callable[[], Awaitable[None]]
    install_handlers: Callable
    features: set[str]
    space_of: Callable[[str], str]
    configure_llm: Callable[[dict | None], None]
    storage: Callable[[], list[dict]]
    export_space: Callable[[str, Path], None]
    backup_spaces: Callable[[Path], dict]
    drop_space: Callable[[str], bool]


def _space(user_id: str) -> str:
    safe = re.sub(r'[^A-Za-z0-9_-]', '', str(user_id))[:48]
    if not safe:
        raise HTTPException(400, '无效的用户标识。')
    return 'h-' + safe


def _snapshot(src: Path, dest: Path) -> None:
    """用 SQLite 的在线备份复制数据库，写到一半的事务不会进备份。"""
    con, out = sqlite3.connect(src, timeout=15), sqlite3.connect(dest)
    try:
        con.backup(out)
    finally:
        out.close()
        con.close()


def _zip_space(zf: zipfile.ZipFile, root: Path, prefix: str) -> None:
    """把一个用户空间写进压缩包：数据库用快照，PDF 等文件原样放入（PDF 本身已压缩，不再压）。"""
    with tempfile.TemporaryDirectory() as tmp:
        for f in sorted(root.rglob('*')):
            if not f.is_file() or f.name.endswith(('-wal', '-shm', '-journal')):
                continue
            name = prefix + f.relative_to(root).as_posix()
            if f.suffix == '.sqlite3':
                copy = Path(tmp) / f.name
                _snapshot(f, copy)
                zf.write(copy, name, compress_type=zipfile.ZIP_DEFLATED)
            else:
                zf.write(f, name, compress_type=zipfile.ZIP_STORED if f.suffix.lower() == '.pdf' else zipfile.ZIP_DEFLATED)


def _space_stats(root: Path) -> dict:
    size, pdfs, latest = 0, 0, 0.0
    for f in root.rglob('*'):
        if f.is_file():
            st = f.stat()
            size += st.st_size
            latest = max(latest, st.st_mtime)
            pdfs += f.suffix.lower() == '.pdf'
    row = {'space': root.name, 'bytes': size, 'pdfs': pdfs,
           'updated': datetime.fromtimestamp(latest, timezone.utc).isoformat(timespec='seconds') if latest else ''}
    dbfile = root / 'papernest.sqlite3'
    if dbfile.exists():
        con = sqlite3.connect(f'file:{dbfile}?mode=ro', uri=True, timeout=15)
        try:
            one = lambda sql: con.execute(sql).fetchone()[0]
            row.update(papers=one('SELECT COUNT(*) FROM papers'),
                       saved=one("SELECT COUNT(*) FROM papers WHERE json_extract(data, '$.saved')"),
                       notes=one('SELECT COUNT(*) FROM notes'), directions=one('SELECT COUNT(*) FROM directions'),
                       boards=one('SELECT COUNT(*) FROM study_boards'))
        except sqlite3.Error:
            pass  # 还没建表的空间只报文件大小
        finally:
            con.close()
    return row


def create_module(identity: Callable[[Request], dict | None], data_dir: str | Path | None = None,
                  prefix: str = '/api/papernest', features: set[str] | None = None,
                  llm: dict | None = None) -> EmbeddedPaperNest:
    features = set(features or DEFAULT_FEATURES) - {'groups'}
    # db / core 在导入时读取这两个环境变量，必须先设置
    if data_dir:
        os.environ['PAPERNEST_DATA'] = str(Path(data_dir).resolve())
    os.environ['PAPERNEST_FEATURES'] = ','.join(sorted(features))
    from . import ai, core, db  # noqa: E402  延迟导入

    # 宿主统一提供模型时，所有 AI 功能共用它（{name, base_url, api_key, model, protocol}）；不传则沿用按用户配置
    ai.configure_host_llm(llm)

    from .catalog import CLASSICS, COURSES, seed
    catalog_version = hashlib.sha256(json.dumps([CLASSICS, COURSES], sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]
    seeded: set[str] = set()

    def ensure_catalog(space: str) -> None:
        """经典与必读、课程清单：独立运行时建库就写入，嵌入模式下每个用户的数据空间要单独补。"""
        if space in seeded:
            return
        if db.setting('catalog_version', '') != catalog_version:
            seed()
            db.set_setting('catalog_version', catalog_version)
        seeded.add(space)

    core.FEATURES.clear()
    core.FEATURES.update(features)
    ready: set[str] = set()

    def prepare(space: str) -> None:
        if space in ready:
            return
        token = db.workspace.set(space)
        try:
            db.init()
            core.configure_schedule()
        finally:
            db.workspace.reset(token)
        ready.add(space)

    async def bind(request: Request):
        # 用实际请求路径判断（FastAPI 新版的嵌套路由里 route.path 不含前缀）
        path = request.url.path
        path = path[len(prefix):] if path.startswith(prefix) else path
        for feature, pattern in FEATURE_ROUTES.items():
            if feature not in features and pattern.match(path):
                raise HTTPException(404, '该功能在当前平台未启用。')
        user = identity(request)
        if not user:
            raise HTTPException(401, '请先登录。')
        space = _space(user['id'])
        request.state.user = {**user, 'space': space, 'csrf': user.get('csrf', '')}
        prepare(space)
        token = db.workspace.set(space)
        try:
            ensure_catalog(space)
            yield
        finally:
            db.workspace.reset(token)

    router = APIRouter(prefix=prefix, dependencies=[Depends(bind)])
    router.include_router(core.router)

    async def startup():
        accounts_dir = db.DATA / 'accounts'
        spaces = [p.name for p in accounts_dir.iterdir() if p.is_dir() and p.name.startswith('h-')] if accounts_dir.exists() else []
        ready.update(spaces)
        await core.startup(spaces)

    def space_dirs() -> list[Path]:
        accounts = db.DATA / 'accounts'
        return sorted(p for p in accounts.iterdir() if p.is_dir() and p.name.startswith('h-')) if accounts.exists() else []

    def storage() -> list[dict]:
        """每个用户空间的占用和条目数（不读论文和笔记的内容）。"""
        return [_space_stats(root) for root in space_dirs()]

    def export_space(space: str, dest: Path) -> None:
        root = db.DATA / 'accounts' / space
        if not root.is_dir():
            raise ValueError('这个用户还没有论文数据。')
        with zipfile.ZipFile(dest, 'w') as zf:
            _zip_space(zf, root, '')

    def backup_spaces(dest: Path) -> dict:
        """把所有用户空间打成一个压缩包，每个用户一个目录。"""
        roots = space_dirs()
        with zipfile.ZipFile(dest, 'w') as zf:
            for root in roots:
                _zip_space(zf, root, root.name + '/')
        return {'spaces': len(roots), 'bytes': dest.stat().st_size}

    def drop_space(space: str) -> bool:
        """清空一个用户的论文数据：先停掉它的定时任务，再删目录；用户下次打开论文页会得到一个新的空间。"""
        root = db.DATA / 'accounts' / space
        for job in ('daily:' + space, 'daily-recovery:' + space):
            if core.scheduler.get_job(job):
                core.scheduler.remove_job(job)
        ready.discard(space)
        seeded.discard(space)
        if not root.is_dir():
            return False
        shutil.rmtree(root)
        return True

    return EmbeddedPaperNest(router=router, startup=startup, shutdown=core.shutdown,
                             install_handlers=core.install_handlers, features=features, space_of=_space,
                             configure_llm=ai.configure_host_llm, storage=storage, export_space=export_space,
                             backup_spaces=backup_spaces, drop_space=drop_space)
