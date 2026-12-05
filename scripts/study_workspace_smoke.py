"""Browser regression for source-linked highlights and framed PDF regions."""

import json
import os
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
from playwright.sync_api import expect, sync_playwright

from reader_v2_smoke import PYTHON, ROOT, SERVER


SECOND_PAPER = """
with pymupdf.open() as second:
    for index in range(4):
        sheet = second.new_page(width=595, height=842)
        sheet.insert_text((70,100), f'Second paper page {index + 1}: candidate coverage ablation.', fontsize=14)
        sheet.draw_rect(pymupdf.Rect(70, 145, 375, 305), color=(.1,.35,.25), fill=(.87,.95,.89), width=2)
        sheet.insert_text((92,183), 'Figure 1. Region candidate comparison', fontsize=12)
        for x, height in [(110,55),(165,69),(220,94),(275,112)]:
            sheet.draw_rect(pymupdf.Rect(x,295-height,x+30,295),fill=(.2,.55,.43))
    other = sources.make_paper(id='study-second', title='Second Paper: Region Candidate Comparison', saved=True)
    db.put('papers',other['id'],sources.attach_pdf(other,second.tobytes()))
"""
STUDY_SERVER = SERVER.replace("uvicorn.run('backend.app:app'", SECOND_PAPER + "\nuvicorn.run('backend.app:app'")


def drag_card(page, source, target, placement, touch=False):
    source.scroll_into_view_if_needed()
    target.scroll_into_view_if_needed()
    a, b = source.bounding_box(), target.bounding_box()
    vertical = {'before': .12, 'after': .86, 'child': .5}[placement]
    origin = {'x':a['x'] + a['width']/2, 'y':a['y'] + a['height']/2}
    destination = {'x':b['x'] + b['width']/2, 'y':b['y'] + b['height']*vertical}
    session = page.context.new_cdp_session(page) if touch else None
    try:
        if session:
            session.send('Emulation.setTouchEmulationEnabled', {'enabled':True})
            session.send('Input.dispatchTouchEvent', {'type':'touchStart','touchPoints':[origin]})
        else:
            page.mouse.move(**origin)
            page.mouse.down()
        expect(page.locator('.study-drag-ghost')).to_be_visible()
        if session:
            session.send('Input.dispatchTouchEvent', {'type':'touchMove','touchPoints':[destination]})
        else:
            page.mouse.move(**destination, steps=10)
        expect(target.locator('..')).to_have_attribute('data-drop', placement)
        with page.expect_response(lambda response: response.request.method=='PATCH' and '/api/study-boards/' in response.url) as response:
            if session:
                session.send('Input.dispatchTouchEvent', {'type':'touchEnd','touchPoints':[]})
            else:
                page.mouse.up()
        assert response.value.ok
    finally:
        if session:
            session.send('Emulation.setTouchEmulationEnabled', {'enabled':False})
            session.detach()


def check(base, claim):
    errors = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width':1440, 'height':900})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(base)
        page.get_by_role('button', name='注册新账号').click()
        page.get_by_label('用户名', exact=True).fill('study-fixture')
        page.get_by_label('密码', exact=True).fill('study-fixture-password')
        page.get_by_text('认领原有的本机论文库', exact=True).click()
        page.get_by_label('一次性认领码').fill(claim)
        page.get_by_role('button', name='注册并登录').click()
        study_nav = page.locator('.sidebar').get_by_role('button', name='专题学习', exact=True)
        study_nav.click()
        expect(study_nav).to_have_attribute('aria-current', 'page')
        expect(page.get_by_role('heading', name='专题学习', exact=True)).to_be_visible()
        topic = '候选区域与论文证据'
        page.get_by_label('新专题名称').fill(topic)
        page.get_by_role('button', name='创建专题').click()
        page.get_by_role('button', name='从论文库添加').click()
        page.get_by_role('dialog').get_by_role('button', name='PaperNest Reader V2 Fixture').click()
        page.get_by_role('button', name='添加论文', exact=True).click()
        page.get_by_role('dialog').get_by_role('button', name='Second Paper: Region Candidate Comparison').click()
        docs = page.get_by_role('navigation', name='专题里的论文')
        first = docs.get_by_role('button', name='PaperNest Reader V2 Fixture')
        second = docs.get_by_role('button', name='Second Paper: Region Candidate Comparison')
        doc = page.get_by_role('region', name='PDF 阅读区')
        diagram = page.get_by_role('region', name='专题导图画布')
        expect(second).to_have_attribute('aria-current', 'page')
        expect(doc).to_be_visible()
        expect(diagram).to_be_visible()
        assert abs(doc.bounding_box()['width'] - diagram.bounding_box()['width']) < 8

        page.get_by_role('button', name='添加卡片', exact=True).click()
        page.get_by_label('卡片标题').fill('方法证据')
        page.get_by_label('卡片笔记').fill('比较 **候选区域** 的覆盖率。')
        page.get_by_role('button', name='保存卡片').click()
        expect(diagram.get_by_role('button', name='方法证据')).to_have_attribute('aria-pressed', 'true')
        details_toggle = page.get_by_role('button', name='卡片详情', exact=True)
        details = page.get_by_role('dialog', name='卡片详情', exact=True)
        expect(details).to_be_hidden()
        canvas_height = diagram.bounding_box()['height']
        details_toggle.click()
        expect(details.get_by_text('候选区域', exact=True)).to_be_visible()
        assert diagram.bounding_box()['height'] == canvas_height
        page.keyboard.press('Escape')
        expect(details).to_be_hidden()
        assert diagram.bounding_box()['height'] == canvas_height

        page.get_by_role('button', name='框选', exact=True).click()
        sheet = doc.locator('[data-page="1"]')
        expect(sheet.locator('.textLayer span').first).to_be_visible()
        bounds = sheet.bounding_box()
        x = bounds['x'] + bounds['width'] * .11
        y = bounds['y'] + bounds['height'] * .17
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x+bounds['width']*.53,y+bounds['height']*.21,steps=8)
        page.mouse.up()
        expect(page.get_by_role('region', name='摘录到导图')).to_be_visible()
        page.get_by_role('button', name='加入导图', exact=True).click()
        figure = diagram.get_by_title('框选截图', exact=True)
        expect(figure).to_have_attribute('aria-pressed', 'true')
        expect(details).to_be_hidden()
        expect(figure.locator('img')).to_be_visible()
        page.wait_for_function("document.querySelector('.study-node-image')?.naturalWidth > 0")
        figure.locator('..').get_by_role('button', name='编辑此卡片').click()
        page.get_by_label('卡片标题').fill('候选框覆盖率图')
        page.get_by_label('卡片笔记').fill('检查图 1 的高召回候选。')
        page.get_by_role('button', name='保存卡片').click()
        figure = diagram.get_by_role('button', name='候选框覆盖率图')
        expect(figure).to_have_attribute('aria-pressed', 'true')

        first.click()
        page.get_by_role('button', name='下一页').click()
        expect(page.get_by_role('textbox', name='PDF 页码')).to_have_value('2')
        old_mark = doc.locator('[data-page="2"] .marker-ink span').first
        expect(old_mark).to_be_visible()
        mark_bounds = old_mark.bounding_box()
        page.mouse.click(mark_bounds['x'] + mark_bounds['width']/2,mark_bounds['y'] + mark_bounds['height']/2)
        excerpt = diagram.get_by_title('reference image and relative caption', exact=True)
        expect(excerpt).to_have_attribute('aria-pressed', 'true')
        figure.click()
        expect(second).to_have_attribute('aria-current', 'page')
        expect(page.get_by_role('textbox', name='PDF 页码')).to_have_value('1')
        expect(doc.locator('.region-ink.focused span').first).to_be_visible()
        page.get_by_role('button', name='返回上一个阅读位置').click()
        expect(first).to_have_attribute('aria-current', 'page')
        expect(page.get_by_role('textbox', name='PDF 页码')).to_have_value('2')
        expect(details).to_be_hidden()
        excerpt.hover()
        excerpt.locator('..').get_by_role('button', name='编辑此卡片').click()
        page.get_by_label('添加关联卡片').select_option(label='候选框覆盖率图')
        page.get_by_role('button', name='保存卡片').click()
        expect(diagram.locator('.study-related-edge')).to_have_count(1)
        page.get_by_role('button', name='搜索导图卡片').click()
        page.get_by_label('搜索卡片内容').fill('高召回')
        page.get_by_role('dialog').get_by_role('button', name='候选框覆盖率图').click()
        expect(figure).to_have_attribute('aria-pressed', 'true')

        def answer(route):
            action = route.request.post_data_json['action']
            route.fulfill(json={'text':{'translate':'模拟译文','explain':'模拟解释'}[action], 'basis':'选文'})
        page.route('**/api/papers/*/ask', answer)
        text_line = doc.locator('[data-page="2"] .textLayer span').filter(has_text='PaperNest reader page 2').first
        expect(text_line).to_be_visible()
        line = text_line.bounding_box()
        page.mouse.move(line['x'] + 2, line['y'] + line['height'] / 2)
        page.mouse.down()
        page.mouse.move(line['x'] + line['width'] - 2,line['y'] + line['height'] / 2,steps=12)
        page.mouse.up()
        expect(page.get_by_role('region', name='摘录到导图').get_by_text('文字摘录', exact=False)).to_be_visible()
        expect(page.get_by_text('模拟译文', exact=True)).to_be_visible()
        page.get_by_role('button', name='术语解释', exact=True).click()
        expect(page.get_by_text('模拟解释', exact=True)).to_be_visible()
        page.get_by_role('checkbox', name='将术语解释随摘录保存').check()
        page.get_by_role('button', name='加入导图', exact=True).click()
        fresh = diagram.get_by_role('button', name='PaperNest reader page 2:', exact=False)
        expect(fresh).to_have_attribute('aria-pressed','true')
        expect(fresh).to_contain_text('模拟解释')

        fit = page.get_by_role('button', name='适应导图', exact=True)
        fit.click()
        drag_card(page,figure,excerpt,'after')
        expect(diagram.get_by_role('status')).to_contain_text('之后')
        expect(figure).to_have_attribute('aria-pressed','true')
        expect(first).to_have_attribute('aria-current','page')
        assert figure.bounding_box()['y'] > excerpt.bounding_box()['y']

        fit.click()
        root = diagram.get_by_title(topic,exact=True)
        methods = diagram.get_by_title('方法证据',exact=True)
        drag_card(page,excerpt,root,'child',touch=True)
        expect(excerpt).to_have_attribute('aria-pressed','true')
        assert excerpt.locator('..').evaluate('node=>node.style.left') == methods.locator('..').evaluate('node=>node.style.left')
        with page.expect_response(lambda response: response.request.method=='PATCH' and '/api/study-boards/' in response.url) as response:
            excerpt.press('Alt+ArrowUp')
        assert response.value.ok
        assert excerpt.bounding_box()['y'] < methods.bounding_box()['y']

        divider = page.get_by_role('separator', name='调整文档与导图宽度')
        divider.focus()
        page.keyboard.press('ArrowLeft')
        expect(divider).to_have_attribute('aria-valuenow','46')
        page.get_by_role('button', name='放大导图区域').click()
        expect(doc).to_be_hidden()
        expect(diagram).to_be_visible()
        zoom = page.get_by_label('导图缩放比例')
        before = int(zoom.inner_text().removesuffix('%'))
        page.get_by_role('button', name='放大导图', exact=True).click()
        assert int(zoom.inner_text().removesuffix('%')) > before
        transform = diagram.locator('.study-map-layer').evaluate('el=>el.style.transform')
        diagram.focus()
        page.keyboard.press('ArrowRight')
        assert diagram.locator('.study-map-layer').evaluate('el=>el.style.transform') != transform
        page.get_by_role('button', name='单独显示文档').click()
        expect(diagram).to_be_hidden()
        page.get_by_role('button', name='并排显示').click()
        expect(doc).to_be_visible()
        expect(diagram).to_be_visible()
        page.get_by_role('button', name='适应导图', exact=True).click()
        figure.click()
        details_toggle.click()
        expect(details.get_by_role('img', name='框选截图')).to_be_visible()
        page.keyboard.press('Escape')
        screenshot = os.environ.get('PAPERNEST_STUDY_SCREENSHOT')
        if screenshot:
            page.screenshot(path=screenshot, animations='disabled')

        fold = diagram.get_by_role('button', name='折叠 方法证据', exact=True)
        fold.click()
        expect(figure).to_have_count(0)
        page.set_viewport_size({'width':390,'height':820})
        page.get_by_role('button', name='单独显示文档').click()
        expect(doc).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.get_by_role('button', name='单独显示导图').click()
        expect(diagram).to_be_visible()
        expect(doc).to_be_hidden()
        page.set_viewport_size({'width':1440,'height':900})
        page.get_by_role('button', name='返回专题列表').click()
        expect(study_nav).to_be_visible()
        expect(page.get_by_text('2 篇论文 · 4 张卡片', exact=True)).to_be_visible()
        overview = os.environ.get('PAPERNEST_STUDY_OVERVIEW_SCREENSHOT')
        if overview:
            page.screenshot(path=overview,animations='disabled')
        page.get_by_label('搜索专题').fill('没有的专题')
        expect(page.get_by_text('没有匹配的专题。')).to_be_visible()
        page.get_by_label('搜索专题').fill(topic)
        page.get_by_role('button', name='打开专题 '+topic).click()
        expect(diagram.get_by_role('button', name='展开 方法证据', exact=True)).to_have_attribute('aria-expanded','false')
        page.get_by_role('button', name='展开全部分支').click()
        expect(diagram.get_by_role('button', name='候选框覆盖率图')).to_be_visible()
        expect(excerpt).to_be_visible()
        assert excerpt.locator('..').evaluate('node=>node.style.left') == methods.locator('..').evaluate('node=>node.style.left')
        assert excerpt.bounding_box()['y'] < methods.bounding_box()['y']
        views = page.get_by_role('navigation', name='导图视图')
        views.get_by_role('button', name='专题总览').click()
        diagram.locator('.study-overview-item').filter(has_text='方法证据').click()
        expect(figure).to_be_visible()
        figure.click()
        expect(second).to_have_attribute('aria-current', 'page')
        diagram.locator('.study-reading-related button').first.click()
        expect(excerpt).to_have_attribute('aria-pressed', 'true')
        page.get_by_role('button', name='返回专题列表').click()
        page.get_by_role('button', name='打开专题 '+topic).click()
        expect(excerpt).to_be_visible()
        expect(diagram.locator('.study-reading')).to_be_visible()
        views.get_by_role('button', name='自由导图').click()
        methods.click()
        expect(details).to_be_hidden()
        details_toggle.click()
        remove = page.get_by_role('button', name='删除节点', exact=True)
        remove.click()
        confirmation = page.get_by_role('dialog', name='删除导图节点')
        expect(confirmation.get_by_text('直接子节点会提升', exact=False)).to_be_visible()
        confirmation.get_by_role('button', name='取消', exact=True).click()
        expect(methods).to_be_visible()
        details_toggle.click()
        remove.click()
        confirmation.get_by_role('button', name='确认删除').click()
        expect(methods).to_have_count(0)
        assert figure.locator('..').evaluate('node=>node.style.left') == excerpt.locator('..').evaluate('node=>node.style.left')
        figure.click()
        expect(second).to_have_attribute('aria-current', 'page')
        region_mark = doc.locator('.region-ink span').first
        expect(region_mark).to_be_visible()
        details_toggle.click()
        remove.click()
        remove_note = confirmation.get_by_role('checkbox',name='同时删除关联的阅读笔记和 PDF 标注',exact=False)
        expect(remove_note).not_to_be_checked()
        confirmation.get_by_role('button', name='确认删除').click()
        expect(figure).to_have_count(0)
        bounds = region_mark.bounding_box()
        page.mouse.click(bounds['x'] + bounds['width']/2,bounds['y'] + bounds['height']/2)
        add_mark = page.get_by_role('region', name='当前标注').get_by_role('button', name='加入导图')
        expect(add_mark).to_be_visible()
        expect(diagram.get_by_title('框选截图',exact=True)).to_have_count(0)
        add_mark.click()
        expect(diagram.get_by_title('框选截图',exact=True)).to_be_visible()
        details_toggle.click()
        remove.click()
        remove_note.check()
        confirmation.get_by_role('button', name='确认删除').click()
        expect(region_mark).to_have_count(0)
        first.click()
        page.get_by_role('button', name='导入阅读笔记').click()
        note_import = page.get_by_role('dialog', name='导入这篇论文的阅读笔记')
        note_import.get_by_role('checkbox', name='Technical note fixture 0:', exact=False).check()
        note_import.get_by_role('button', name='导入所选笔记').click()
        expect(diagram.get_by_role('status')).to_contain_text('已导入 1 条阅读笔记')
        expect(diagram.get_by_title('Technical note fixture 0: evidence and findings.', exact=True)).to_be_visible()
        page.get_by_role('button', name='返回专题列表').click()
        # Exercise the large example layout without downloading papers in a UI test.
        example = json.loads((ROOT/'backend/example_content/01-composed-retrieval.json').read_text('utf8'))
        def large_board(route):
            response = route.fetch()
            data = response.json()
            data.update(id='layout-fixture', name=example['name'], cards=example['cards'])
            route.fulfill(response=response, json=data)
        page.route('**/api/study-boards/*', large_board)
        page.get_by_role('button', name='打开专题 '+topic).click()
        overview_items = diagram.locator('.study-overview-item')
        expect(overview_items).to_have_count(5)
        assert overview_items.nth(3).bounding_box()['x'] > overview_items.first.bounding_box()['x']
        overview_items.filter(has_text='方法积木横向拆解').click()
        expect(diagram.get_by_role('button',name='折叠 方法积木横向拆解 · How')).to_be_visible()
        assert diagram.locator('.study-reading>.study-reading-group>.study-reading-grid>.study-reading-group').count()==4
        page.set_viewport_size({'width':390,'height':820})
        page.get_by_role('button', name='单独显示导图').click()
        views.get_by_role('button', name='专题总览').click()
        assert overview_items.nth(3).bounding_box()['x'] == overview_items.first.bounding_box()['x']
        assert diagram.locator('.study-reading').evaluate('el=>el.scrollWidth<=el.clientWidth')
        page.set_viewport_size({'width':1440,'height':900})
        page.get_by_role('button', name='返回专题列表').click()
        page.unroute('**/api/study-boards/*', large_board)
        page.get_by_role('button', name='我的论文库').click()
        page.get_by_role('button', name='专题导图', exact=True).click()
        expect(study_nav).to_have_attribute('aria-current','page')
        page.get_by_role('button', name='返回论文库', exact=True).click()
        expect(page.get_by_role('heading', name='我的论文库', exact=True)).to_be_visible()
        browser.close()
    assert not errors, errors
    print('PASS: sidebar and study search, drag reorder and reparent, persisted order, cross-PDF cards, source highlights and regions, split layout, zoom and pan.')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='papernest-study-check-') as test_data:
        with socket.socket() as listener:
            listener.bind(('127.0.0.1',0))
            port = listener.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        env = os.environ | {'PAPERNEST_DATA':test_data, 'PAPERNEST_PORT':str(port)}
        server = subprocess.Popen([str(PYTHON),'-c',STUDY_SERVER],cwd=ROOT,env=env)
        try:
            with httpx.Client(timeout=1,trust_env=False) as http:
                for _ in range(140):
                    if server.poll() is not None:
                        raise SystemExit('Test server failed to start.')
                    try:
                        if http.get(base+'/api/auth/session').is_success:
                            break
                    except httpx.TransportError:
                        time.sleep(.1)
                else:
                    raise SystemExit('Test server was not ready.')
            check(base,(Path(test_data)/'原资料认领码.txt').read_text('utf8'))
        finally:
            server.terminate()
            server.wait(timeout=10)
