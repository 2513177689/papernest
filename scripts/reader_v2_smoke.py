"""Run the v2 browser check against a disposable local database and multi-page PDF."""
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PYTHON = ROOT / ('.venv/Scripts/python.exe' if os.name == 'nt' else '.venv/bin/python')
if not PYTHON.is_file():
    PYTHON = Path(sys.executable)

SERVER = """
import os
import json
import pymupdf
import uvicorn
from pathlib import Path
from backend import ai, db, sources

db.init()
db.set_setting('general', ai.settings() | {'schedule_enabled':False})
real_generate=ai.generate
async def fixture_generate(system, prompt, task='summary', *args, **kwargs):
    if task=='abstract_zh':
        return {'text':json.dumps({'brief':'测试中文速览','translation':'完整测试摘要译文'})}
    if task=='mindmap':
        return {'text':json.dumps({'nodes':[
            {'id':'root','parent':None,'title':'Fixture mind map'},
            {'id':'evidence','parent':'root','title':'Evidence section','page':2,
             'quote':'The method retrieves a target image and uses independent evidence.'}
        ]}),'model':'fixture','provider':'fixture'}
    return await real_generate(system,prompt,task,*args,**kwargs)
ai.generate=fixture_generate
doc=pymupdf.open()
for i in range(1,15):
    page=doc.new_page(width=595,height=842)
    page.insert_text((70,120),f'PaperNest reader page {i}: a reference image and relative caption.',fontsize=12)
    for j in range(8):
        page.insert_text((70,170+30*j),'The method retrieves a target image and uses independent evidence.',fontsize=11)
paper=sources.make_paper(id='reader-v2-fixture',title='PaperNest Reader V2 Fixture',abstract='An abstract fixture.',tags=['图像检索'],saved=True,status='正在读')
paper=sources.attach_pdf(paper,doc.tobytes())
paper['summary']={'text':'**研究问题**\\n\\n本文使用合成文档验证。[第2页]\\n\\n- 可点击的页码',
        'basis':'验证样本','provider':'fixture','model':'fixture','created':db.now()}
db.put('papers',paper['id'],paper)
for i in range(20):
    db.note_add(paper['id'],f'Technical note fixture {i}: evidence and findings.',page=1,file_hash=paper['pdf_hash'])
db.note_add(paper['id'],'Legacy anchored note','reference image and relative caption',2,
            rects=[{'x':.118,'y':.127,'w':.56,'h':.023}],file_hash=paper['pdf_hash'])
uvicorn.run('backend.app:app',host='127.0.0.1',port=int(os.environ['PAPERNEST_PORT']),log_level='warning')
"""


def check(base,claim):
    errors = []
    calls = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width':1440,'height':920})
        page.on('pageerror', lambda error: errors.append(str(error)))
        def translated(route):
            calls.append(route.request.post_data_json['text'])
            route.fulfill(json={'text':'**这是验证译文**','model':'fixture','provider':'fixture','basis':'选文','created':''})
        page.route('**/api/papers/reader-v2-fixture/ask', translated)
        page.goto(base)
        page.get_by_role('button',name='注册新账号').click()
        page.get_by_label('用户名',exact=True).fill('reader-test')
        page.get_by_label('密码',exact=True).fill('reader-test-pass')
        page.get_by_text('认领原有的本机论文库',exact=True).click()
        page.get_by_label('一次性认领码').fill(claim)
        page.get_by_role('button',name='注册并登录').click()
        page.get_by_role('button',name='科研小组',exact=True).click()
        page.get_by_label('新小组名称').fill('Fixture research team')
        page.get_by_role('button',name='创建小组').click()
        page.get_by_role('button',name='成员',exact=True).click()
        invite=page.get_by_label('邀请链接',exact=True).input_value()
        peer=browser.new_page()
        peer.goto(invite)
        peer.get_by_role('button',name='注册新账号').click()
        peer.get_by_label('用户名',exact=True).fill('reader-peer')
        peer.get_by_label('密码',exact=True).fill('peer-password')
        peer.get_by_role('button',name='注册并登录').click()
        peer.get_by_role('button',name='加入小组',exact=True).click()
        page.get_by_role('button',name='我的论文库',exact=False).click()
        peer.get_by_label('小组消息').fill('Hello from peer')
        peer.get_by_label('小组消息').press('Enter')
        alert=page.get_by_label('群聊新消息').get_by_role('button',name='Fixture research team · 1 条新消息',exact=False)
        expect(alert).to_be_visible()
        alert.click()
        expect(page.get_by_label('小组消息')).to_be_visible()
        expect(page.get_by_text('Hello from peer',exact=True)).to_be_visible(timeout=10000)
        expect(page.get_by_text('2 人在线',exact=True)).to_be_visible()
        expect(page.locator('.chat-message:not(.outgoing)').get_by_text('Hello from peer',exact=True)).to_be_visible()
        expect(peer.locator('.outgoing').get_by_text('Hello from peer',exact=True)).to_be_visible()
        peer.goto('about:blank')
        expect(page.get_by_text('1 人在线',exact=True)).to_be_visible(timeout=10000)
        page.get_by_label('小组消息').fill('Welcome back')
        page.get_by_label('小组消息').press('Enter')
        peer.goto(base)
        peer.get_by_role('button',name='科研小组',exact=True).click()
        expect(peer.get_by_text('Welcome back',exact=True)).to_be_visible()
        expect(page.get_by_text('2 人在线',exact=True)).to_be_visible()

        page.get_by_role('button',name='我的论文库',exact=False).click()
        organizer=page.get_by_label('论文分类',exact=True)
        organizer.get_by_role('button',name='管理分类').click()
        organizer.get_by_label('分类名称').fill('研读')
        organizer.get_by_role('button',name='创建分类').click()
        card=page.locator('.paper-card').filter(has_text='PaperNest Reader V2 Fixture')
        card.get_by_role('button',name='分享到小组').click()
        share=page.get_by_role('dialog',name='分享到科研小组')
        share.get_by_label('讨论内容').fill('Read the evidence')
        share.get_by_label('向组员共享此版本 PDF').check()
        share.get_by_role('button',name='发布到小组').click()
        expect(peer.get_by_text('Read the evidence',exact=True)).to_be_visible(timeout=10000)
        peer.get_by_role('button',name='小组论文库',exact=True).click()
        peer.get_by_role('button',name='阅读共享 PDF').click()
        expect(peer.get_by_role('dialog',name='小组共享 PDF').locator('canvas').first).to_be_visible()
        peer.get_by_role('button',name='关闭阅读').click()
        peer.get_by_role('button',name='退出登录').click()
        expect(peer.get_by_role('button',name='登录',exact=True)).to_be_visible()
        peer.close()
        card.locator('.paper-filing summary').click()
        card.get_by_role('button',name='研读',exact=True).click()
        expect(card.get_by_role('button',name='研读',exact=True)).to_have_attribute('aria-pressed','true')
        organizer.get_by_label('要管理的分类').select_option('研读')
        organizer.get_by_label('分类名称').fill('课程文献')
        organizer.get_by_role('button',name='保存名称').click()
        expect(card.get_by_role('button',name='课程文献',exact=True)).to_have_attribute('aria-pressed','true')
        card.get_by_role('button',name='课程文献',exact=True).click()
        expect(card.get_by_role('button',name='课程文献',exact=True)).to_have_attribute('aria-pressed','false')
        organizer.get_by_role('button',name='自动整理').click()
        expect(organizer.get_by_text('论文主题标签 · 图像检索')).to_be_visible()
        organizer.get_by_role('button',name='应用所选建议').click()
        expect(card.get_by_role('button',name='图像检索',exact=True)).to_have_attribute('aria-pressed','true')
        organizer.get_by_role('button',name='图像检索').click()
        expect(card).to_be_visible()
        page.get_by_role('button',name='阅读与解读',exact=True).first.click()
        pdf = page.get_by_role('region',name='PDF 阅读区')
        side = page.get_by_label('阅读侧栏内容')
        expect(pdf.locator('[data-page="1"] .textLayer span').first).to_be_visible()
        expect(side.locator('strong').get_by_text('研究问题')).to_be_visible()
        note_tab = page.get_by_role('button',name='笔记 21')
        note_tab.click()
        expect(side.get_by_text('Legacy anchored note',exact=True)).to_be_attached()
        side.evaluate('(el) => el.scrollTop = 170')
        side_before = side.evaluate('(el) => el.scrollTop')
        box_before = side.bounding_box()
        assert side_before > 0
        pdf.hover()
        page.mouse.wheel(0, pdf.locator('[data-page="1"]').bounding_box()['height'] + 25)
        expect(page.get_by_role('textbox',name='跳转页码')).to_have_value('2')
        assert side.evaluate('(el) => el.scrollTop') == side_before, 'PDF wheel moved the annotation panel'
        assert side.bounding_box() == box_before, 'PDF wheel changed the panel position'
        assert page.evaluate('window.scrollY') == 0
        before = pdf.evaluate('(el) => el.scrollTop')
        side.hover()
        page.mouse.wheel(0, 240)
        page.wait_for_function("(expected) => document.querySelector('.assistant-content').scrollTop > expected",arg=side_before)
        assert pdf.evaluate('(el) => el.scrollTop') == before, 'Panel wheel moved the PDF'
        assert pdf.locator('canvas').count() < 10, 'Offscreen PDF pages were all mounted'
        legacy=side.get_by_text('Legacy anchored note',exact=True).locator('..')
        legacy.click()
        card=page.locator('#'+legacy.locator('..').get_attribute('id'))
        card.get_by_role('button',name='编辑笔记').click()
        card.get_by_label('编辑笔记正文').fill('Edited legacy note')
        card.get_by_role('button',name='淡紫').click()
        card.get_by_role('button',name='保存修改').click()
        updated=side.get_by_role('button',name='第 2 页 ↗ Edited legacy note',exact=False)
        updated.click()
        expect(pdf.locator('[data-page="2"] .highlight-layer span[data-color=lavender]')).to_have_count(1)
        expect(pdf.locator('[data-page="2"] .highlight-layer .is-active')).to_have_count(1)
        page.get_by_label('缩放比例').select_option('1.25')
        page.get_by_role('textbox',name='跳转页码').fill('1')
        page.get_by_role('textbox',name='跳转页码').press('Enter')
        target=pdf.locator('[data-page="1"] .textLayer span').first
        expect(target).to_be_visible()
        target.evaluate("""el => {
          const span=el.firstChild, range=document.createRange();
          range.setStart(span, 0); range.setEnd(span, Math.min(span.textContent.length, 36));
          const selection=window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
          el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        }""")
        float_panel=page.get_by_label('选区翻译')
        expect(float_panel.get_by_text('这是验证译文')).to_be_visible()
        assert len(calls)==1
        float_panel.get_by_role('button',name='记笔记').click()
        page.get_by_label('阅读笔记').fill('A linked note from the first page')
        page.get_by_role('button',name='保存笔记').click()
        expect(side.get_by_text('A linked note from the first page')).to_be_visible()
        pdf.locator('[data-page="1"] .highlight-layer span').first.evaluate("""mark => {
          window.getSelection().removeAllRanges();
          const surface=mark.closest('.pdf-page'), box=mark.getBoundingClientRect();
          const x=(box.left+box.right)/2,y=(box.top+box.bottom)/2;
          for(const type of ['pointerdown','pointerup'])surface.dispatchEvent(new PointerEvent(type,{bubbles:true,clientX:x,clientY:y}));
        }""")
        expect(side.locator('.note-active').get_by_text('A linked note from the first page')).to_be_visible()
        (ROOT/'artifacts').mkdir(exist_ok=True)
        page.screenshot(path=str(ROOT/'artifacts'/'reader-v2-check.png'))
        page.get_by_role('button',name='思维导图',exact=True).click()
        side.get_by_role('button',name='生成思维导图').click()
        side.get_by_role('button',name='Evidence section').click()
        side.get_by_role('button',name='第 2 页').click()
        expect(page.get_by_role('textbox',name='跳转页码')).to_have_value('2')
        side.get_by_role('button',name='编辑节点').click()
        side.get_by_role('textbox',name='标题').fill('Edited evidence')
        expect(side.get_by_role('status').get_by_text('已保存')).to_be_visible()
        side.get_by_role('button',name='新增个人分支').click()
        side.get_by_role('textbox',name='标题').fill('My research note')
        side.get_by_role('button',name='保存节点').click()
        expect(side.get_by_role('button',name='My research note')).to_be_visible()
        side.get_by_role('button',name='生成新版本').click()
        expect(side.get_by_text('已保存为新版本')).to_be_visible()
        side.get_by_label('导图版本').select_option(index=1)
        side.get_by_role('button',name='展开完整导图').click()
        expect(side.get_by_role('button',name='My research note')).to_be_visible()
        side.get_by_role('button',name='收起大图').click()
        page.set_viewport_size({'width':390,'height':844})
        if side.is_visible():
            page.get_by_role('button',name='关闭阅读侧栏').click()
        expect(side).to_be_hidden()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        expect(pdf).to_be_visible()
        page.set_viewport_size({'width':1440,'height':920})
        page.get_by_role('button',name='返回',exact=True).click()
        page.get_by_role('button',name='搜论文',exact=True).click()
        page.get_by_label('检索范围',exact=True).select_option('local')
        page.get_by_label('检索字段').select_option('notes')
        page.get_by_label('论文检索词').fill('linked note from the first page')
        page.get_by_role('button',name='搜索',exact=True).click()
        expect(page.get_by_text('命中 1 篇',exact=True)).to_be_visible()
        page.get_by_role('button',name='阅读与解读',exact=True).click()
        page.get_by_role('button',name='返回',exact=True).click()
        expect(page.get_by_label('论文检索词')).to_have_value('linked note from the first page')
        expect(page.get_by_text('命中 1 篇',exact=True)).to_be_visible()
        expect(page.get_by_text('测试中文速览',exact=True)).to_be_visible()
        page.get_by_text('完整摘要译文',exact=True).click()
        expect(page.get_by_text('完整测试摘要译文',exact=True)).to_be_visible()
        page.get_by_role('button',name='阅读与解读',exact=True).click()
        graph_nodes=[dict(id=k,title=k,authors=[],abstract='A graph fixture',published='2020',url='') for k in ['Root','Reference','Topic']]
        page.route('**/relations?*',lambda r:r.fulfill(json=dict(center='Root',nodes=graph_nodes,
            edges=[{'from':'Root','to':'Reference','kind':'references'},{'from':'Root','to':'Topic','kind':'related'}],
            totals={'references':1,'cited_by':0,'related':1},fetched='2026-12-03')))
        page.get_by_role('button',name='文献图谱',exact=True).click()
        page.get_by_role('button',name='Topic',exact=True).click()
        expect(page.get_by_role('heading',name='Topic')).to_be_visible()
        page.get_by_label('主题相近').uncheck()
        expect(page.get_by_role('button',name='Topic',exact=True)).to_have_count(0)
        browser.close()
    assert not errors, errors
    print('PASS: continuous PDF; independent panels; virtual pages; old note jump; Markdown; auto translation; two-way note linkage; mind map evidence, edits and versions; narrow layout; local search and return.')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='papernest-reader-check-') as test_data:
        with socket.socket() as listener:
            listener.bind(('127.0.0.1',0))
            port=listener.getsockname()[1]
        base=f'http://127.0.0.1:{port}'
        env=os.environ | {'PAPERNEST_DATA':test_data,'PAPERNEST_PORT':str(port)}
        server=subprocess.Popen([str(PYTHON),'-c',SERVER],cwd=ROOT,env=env)
        try:
            with httpx.Client(timeout=1,trust_env=False) as client:
                for _ in range(140):
                    if server.poll() is not None:
                        raise SystemExit('Test server failed to start.')
                    try:
                        if client.get(base+'/api/auth/session').status_code==200:
                            break
                    except httpx.TransportError:
                        time.sleep(.1)
                else:
                    raise SystemExit('Test server was not ready.')
            check(base,(Path(test_data)/'原资料认领码.txt').read_text('utf8'))
        finally:
            server.terminate()
            server.wait(timeout=10)
