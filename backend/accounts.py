"""Accounts and group services use a shared database separate from private libraries."""
import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field
from . import db
from .catalog import seed

router = APIRouter(prefix='/api/auth')
public_token = secrets.token_urlsafe(32)
cookie = 'papernest_session'
duration = 30 * 86400
claim_file = db.DATA / '原资料认领码.txt'
origin = os.environ.get('PAPERNEST_PUBLIC_ORIGIN','').rstrip('/')


@contextmanager
def shared():
    conn = sqlite3.connect(db.DATA / 'community.sqlite3', timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys=ON')
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init():
    with shared() as c:
        c.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,salt BLOB NOT NULL,password BLOB NOT NULL,space TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),csrf TEXT NOT NULL,expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS attempts(ip TEXT PRIMARY KEY,started INTEGER,n INTEGER);
        CREATE TABLE IF NOT EXISTS teams(id TEXT PRIMARY KEY,name TEXT NOT NULL,owner TEXT REFERENCES users(id),invite TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS members(team TEXT REFERENCES teams(id),user TEXT REFERENCES users(id),PRIMARY KEY(team,user));
        CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY,team TEXT REFERENCES teams(id),name TEXT NOT NULL,body BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS works(id TEXT PRIMARY KEY,team TEXT REFERENCES teams(id),identity TEXT NOT NULL,metadata TEXT NOT NULL,category TEXT NOT NULL DEFAULT '',UNIQUE(team,identity));
        CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY,team TEXT REFERENCES teams(id),author TEXT REFERENCES users(id),body TEXT NOT NULL,created TEXT NOT NULL,work TEXT REFERENCES works(id),file TEXT REFERENCES uploads(id),parent INTEGER REFERENCES posts(id),anchor TEXT,pinned INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS team_posts ON posts(team,id);
        """)
        if not c.execute("SELECT 1 FROM users WHERE space='legacy'").fetchone() and not claim_file.exists():
            with claim_file.open('x',encoding='utf8') as f:
                f.write(secrets.token_urlsafe(24))
            claim_file.chmod(0o600)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def identity(request):
    raw = request.cookies.get(cookie,'')
    if not raw:return None
    with shared() as c:
        return c.execute('SELECT u.id,u.name,u.space,s.csrf FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?',(digest(raw),time.time())).fetchone()


class Credentials(BaseModel):
    name: str = Field(min_length=1,max_length=48)
    password: str = Field(min_length=1,max_length=256)
    claim: str = Field(default='',max_length=128)


def hash_password(password,salt):
    return hashlib.scrypt(password.encode(),salt=salt,n=32768,r=8,p=1,maxmem=67108864)


def issue(c,response,uid):
    raw=secrets.token_urlsafe(40)
    c.execute('DELETE FROM sessions WHERE expires<=?',(time.time(),))
    c.execute('INSERT INTO sessions VALUES (?,?,?,?)',(digest(raw),uid,secrets.token_urlsafe(32),int(time.time())+duration))
    response.set_cookie(cookie,raw,max_age=duration,httponly=True,samesite='strict',secure=origin.startswith('https://'),path='/')
    return {'ok':True}


def limit(request):
    ip=request.client.host if request.client else 'local'
    now=int(time.time())
    with shared() as c:
        c.execute('BEGIN IMMEDIATE')
        row=c.execute('SELECT started,n FROM attempts WHERE ip=?',(ip,)).fetchone()
        if row and now-row['started']<300 and row['n']>=35:
            raise HTTPException(429,'尝试过于频繁，请稍后再试。')
        start,n=(row['started'],row['n']+1) if row and now-row['started']<300 else (now,1)
        c.execute('INSERT OR REPLACE INTO attempts VALUES (?,?,?)',(ip,start,n))


@router.get('/session')
def session(request:Request):
    user=request.state.user
    return {'user':{'name':user['name'],'id':user['id']} if user else None,'token':user['csrf'] if user else public_token,'claim_available':claim_file.is_file()}


@router.post('/register')
def register(credentials:Credentials, request:Request,response:Response):
    limit(request)
    name=credentials.name.strip()
    if not name or len(credentials.password)<8:raise ValueError('请输入用户名，密码至少 8 个字符。')
    uid=db.uid()
    salt=secrets.token_bytes(16)
    hashed=hash_password(credentials.password,salt)
    with shared() as c:
        c.execute('BEGIN IMMEDIATE')
        space=uid
        if credentials.claim:
            if c.execute("SELECT 1 FROM users WHERE space='legacy'").fetchone() or not claim_file.exists() or not hmac.compare_digest(credentials.claim.strip().encode(),claim_file.read_bytes().strip()):
                raise ValueError('原资料认领码无效或已经使用。')
            space='legacy'
        try:c.execute('INSERT INTO users VALUES (?,?,?,?,?)',(uid,name,salt,hashed,space))
        except sqlite3.IntegrityError:raise ValueError('该用户名已被使用。')
        if space!='legacy':
            token=db.workspace.set(space)
            try:db.init();seed()
            finally:db.workspace.reset(token)
        result=issue(c,response,uid)
    if space=='legacy':claim_file.unlink(missing_ok=True)
    return result


@router.post('/login')
def login(credentials:Credentials,request:Request,response:Response):
    limit(request)
    with shared() as c:
        row=c.execute('SELECT * FROM users WHERE name=?',(credentials.name.strip(),)).fetchone()
        hashed=hash_password(credentials.password,row['salt'] if row else bytes(16))
        if not row or not hmac.compare_digest(hashed,row['password']):raise HTTPException(401,'用户名或密码错误。')
        return issue(c,response,row['id'])


@router.post('/logout')
def logout(request:Request,response:Response):
    with shared() as c:c.execute('DELETE FROM sessions WHERE token=?',(digest(request.cookies.get(cookie,'')),))
    response.delete_cookie(cookie,path='/')
    return {'ok':True}
