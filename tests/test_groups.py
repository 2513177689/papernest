"""End-to-end account isolation and shared group membership contracts."""
from fastapi.testclient import TestClient
from tests.test_core import client, pdf_bytes
from backend import db
from backend.app import app


def test_group_round_trip(client):
    other=TestClient(app)
    anonymous=TestClient(app)
    assert anonymous.get('/api/bootstrap').status_code==401
    assert anonymous.get('/api/backup').status_code==401
    credentials={'name':'member-'+db.uid(),'password':'disposable-password'}
    other.headers['X-PaperNest-Token']=other.get('/api/auth/session').json()['token']
    assert other.post('/api/auth/register',json=credentials).is_success
    session=other.get('/api/auth/session').json()
    other.headers['X-PaperNest-Token']=session['token']
    blob=pdf_bytes()
    paper=client.post('/api/import/pdf',files={'file':('lab.pdf',blob)}).json()
    assert other.get('/api/papers/'+paper['id']).status_code==404
    group=client.post('/api/groups',json={'name':'实验室'}).json()['id']
    path='/api/groups/'+group
    code=client.get(path).json()['invite']
    assert other.get(path).status_code==404
    assert other.post('/api/groups/join',json={'invite':code}).is_success
    assert other.get(path).json()['invite']==''
    assert other.post(path+'/membership',json={'action':'rotate'}).status_code==403
    anchor={'page':1,'hash':paper['pdf_hash'],'quote':'Retrieval augmented generation.'}
    share={'paper_id':paper['id'],'body':'讨论这一段','include_pdf':True,'anchor':anchor}
    wid=client.post(path+'/share',json=share).json()['id']
    assert client.post(path+'/share',json=share).json()['id']==wid
    info=other.get(path).json()
    assert len(info['works'])==1 and info['posts'][0]['anchor']==anchor
    pdfid=info['works'][0]['versions'][anchor['hash']]
    assert other.get(path+'/files/'+pdfid).content==blob
    assert anonymous.get(path+'/files/'+pdfid).status_code==401
    assert other.post(path+'/messages',json={'body':'这里有证据','parent':info['posts'][0]['id']}).is_success
    reply=client.get(path).json()['posts'][-1]
    assert reply['work']==wid
    assert client.post(path+'/pin/'+str(reply['id'])).is_success
    saved=other.post(path+'/works/'+wid+'/save',json={}).json()['id']
    assert other.get('/api/papers/'+saved+'/pdf').content==blob
    other.post('/api/notes',json={'paper_id':saved,'text':'仅自己可见'})
    assert all(n['text']!='仅自己可见' for n in client.get('/api/notes').json())
    assert other.post(path+'/files',files={'file':('minutes.txt',b'group notes')}).is_success
    fid=client.get(path).json()['posts'][-1]['file']
    assert client.get(path+'/files/'+fid).content==b'group notes'
    assert client.post(path+'/membership',json={'action':'rotate'}).is_success
    assert client.post(path+'/membership',json={'action':'remove','id':session['user']['id']}).is_success
    assert other.post('/api/groups/join',json={'invite':code}).status_code==400
    assert other.get(path+'/files/'+fid).status_code==404
    assert other.post(path+'/messages',json={'body':'hello'}).status_code==404
    assert other.post('/api/auth/logout').is_success
    assert other.get('/api/papers').status_code==401
    other.headers['X-PaperNest-Token']=other.get('/api/auth/session').json()['token']
    assert other.post('/api/auth/login',json=credentials).is_success
    assert other.get('/api/papers/'+saved).is_success
