"""Typing focus and content-sized launcher layout, using the in-memory sandbox."""
from playwright.sync_api import expect
from v4_r2_cases import footer_bottom


def enter(page, query):
    page.evaluate('__hivenSandbox.open()')
    field = page.locator('.global-launcher-panel textarea').first
    page.wait_for_timeout(250)
    field.click()
    field.fill(query)
    expect(page.locator('[data-launcher-row-index]').first).to_be_visible()
    field.press('Enter')


def s58(page):
    # Picking a value chip option hands focus back to the field typed in before.
    page.evaluate('__hivenSandbox.appearance("light", "zh")')
    enter(page, 'qr')
    field = page.locator('.qr-surface__input')
    expect(field).to_be_focused()
    page.locator('[data-value-chip]').first.click()
    page.locator('.hiven-value-menu [role=option]').nth(1).click()
    expect(field).to_be_focused()
    page.keyboard.type('hi')
    expect(field).to_have_value('hi')
    page.keyboard.press('Escape')
    # A clicked history row keeps ⌫ for deletion; typing still goes to the search.
    page.evaluate('__hivenSandbox.copy("synthetic focus")')
    page.wait_for_timeout(500)
    page.evaluate('__hivenSandbox.openSurface({pluginId:"clipboard-history",surfaceId:"main",source:"builtin"})')
    page.locator('.clipboard-history-item').first.click()
    page.keyboard.type('syn')
    expect(page.locator('[data-clipboard-history-search]')).to_have_value('syn')


def s59(page):
    # Overflowing command content scrolls inside the capped panel; fixed surfaces fill their window.
    page.evaluate('__hivenSandbox.appearance("light", "zh")')
    enter(page, '计算器')
    field = page.locator('#calculator-expression')
    for index in range(14):
        field.fill(f'{index}+1')
        field.press('Enter')
    page.clock.run_for(300)
    page.wait_for_function('__hivenSandbox.launcherSize()?.height === 640')
    footer_bottom(page, '.surface-shell-footer')
    body = page.locator('.global-launcher-surface-shell .surface-chrome-body')
    assert body.evaluate('el => el.scrollHeight > el.clientHeight'), 'long history must scroll'
    body.evaluate('el => { el.scrollTop = el.scrollHeight }')
    last = page.locator('.global-launcher-panel').get_by_text('0+1', exact=True)
    assert last.bounding_box()['y'] + last.bounding_box()['height'] <= page.locator('.surface-shell-footer').bounding_box()['y'] + 1
    page.keyboard.press('Escape')
    enter(page, '大爆炸')
    page.clock.run_for(300)
    window = page.evaluate('__hivenSandbox.launcherSize().height')
    assert round(page.locator('.global-launcher-panel').bounding_box()['height']) == window - 24, window
    footer_bottom(page, '.surface-shell-footer')


def s60(page):
    # Losing focus hides the launcher but keeps its content for 20 seconds.
    field = page.locator('.global-launcher-panel textarea').first

    def blur():
        page.wait_for_timeout(300)  # Past the show-time jitter guard.
        page.evaluate('__hivenSandbox.blurLauncher()')
        page.wait_for_function('document.querySelector(".global-launcher-overlay")?.getAttribute("aria-hidden") === "true"')

    def reopen():
        page.evaluate('__hivenSandbox.open()')
        page.wait_for_timeout(400)

    reopen()
    field.fill('json')
    expect(page.locator('[data-launcher-row-index]').first).to_be_visible()
    rows = page.locator('[data-launcher-row-index]').count()
    blur()
    page.clock.fast_forward(15000)
    reopen()
    expect(field).to_have_value('json')
    expect(field).to_be_focused()
    expect(page.locator('[data-launcher-row-index]')).to_have_count(rows)
    # Providers still answer after a resume.
    field.fill('1+2')
    expect(page.locator('.global-launcher-panel').get_by_text('1+2 = 3').first).to_be_visible()

    blur()
    page.clock.fast_forward(20500)
    reopen()
    expect(field).to_have_value('')

    # A deliberate close still clears right away.
    field.fill('json')
    page.keyboard.press('Escape')
    page.keyboard.press('Escape')
    page.wait_for_function('document.querySelector(".global-launcher-overlay")?.getAttribute("aria-hidden") === "true"')
    reopen()
    expect(field).to_have_value('')

    # An explicit target replaces kept content instead of stacking on it.
    field.fill('json')
    blur()
    page.evaluate('''async () => {
        const { requestOpenPluginSurfaceTool } = await import('/src/workspace/pluginSurfaceOpenRequest.ts')
        await requestOpenPluginSurfaceTool({ pluginId: 'qr-code', surfaceId: 'main', source: 'builtin' })
    }''')
    expect(page.locator('.qr-surface__input')).to_be_visible()
    page.keyboard.press('Escape')
    expect(page.locator('.qr-surface__input')).to_have_count(0)
    expect(field).to_have_value('')

    # An attached block survives and expires with the rest.
    page.evaluate('''async () => {
        const { setPendingObjectBlock } = await import('/src/launcher/clipboard/pendingObjectBlock.ts')
        const { createQueryObjectBlock } = await import('/src/launcher/clipboard/objectBlock.ts')
        setPendingObjectBlock(createQueryObjectBlock({ query: 'synthetic\\nblock' }))
    }''')
    block = page.locator('.object-block-content')
    expect(block).to_be_visible()
    blur()
    reopen()
    expect(block).to_be_visible()
    blur()
    page.clock.fast_forward(20500)
    reopen()
    expect(block).to_have_count(0)


def s61(page):
    # ⌘D keeps any tool page's live work open; clipboard history stays put after pasting.
    page.evaluate('__hivenSandbox.appearance("light", "zh")')
    page.evaluate('__hivenSandbox.usePageWindows(true)')
    window = page.locator('.sandbox-surface')

    def open_tool(plugin, surface='main', text=None):
        page.evaluate("""async target => {
            const { requestOpenPluginSurfaceTool } = await import('/src/workspace/pluginSurfaceOpenRequest.ts')
            await requestOpenPluginSurfaceTool(target)
        }""", {'pluginId': plugin, 'surfaceId': surface, 'source': 'builtin', **({'initialText': text} if text else {})})
        expect(window).to_be_visible()
        assert page.evaluate('__hivenSandbox.surfaceWindow().page') == 'shown'

    def keep():
        page.keyboard.press('Meta+d')
        page.wait_for_function('__hivenSandbox.surfaceWindow().closeOnBlur === false')

    def fits_content():
        # The window grows with its content instead of cutting it off.
        page.wait_for_function("""() => {
            const body = document.querySelector('.sandbox-surface .surface-chrome-body')
            return body.scrollHeight <= body.clientHeight + 1 || __hivenSandbox.surfaceWindow().height === 640
        }""")

    open_tool('currency-converter')
    window.locator('.currency-list').wait_for()
    fits_content()
    open_tool('date-time-assistant')
    window.locator('.date-time-body').wait_for()
    fits_content()

    open_tool('calculator')
    field = window.locator('#calculator-expression')
    before = page.evaluate('__hivenSandbox.surfaceWindow().height')
    for value in range(8):
        field.fill(f'{value} + 1')
        field.press('Enter')
    page.wait_for_function('before => __hivenSandbox.surfaceWindow().height > before', arg=before)
    fits_content()

    # A search result opens its own entry even though the page runs in another window.
    open_tool('memo', text='{"memoOpen":{"type":"search","query":"wifi"}}')
    expect(window.locator('input').first).to_have_value('wifi')
    page.keyboard.press('Meta+n')
    window.locator('.memo-text-editor').fill('half written')
    keep()
    expect(window.locator('.memo-text-editor')).to_have_value('half written')

    open_tool('regex-tester', text='foo 123')
    keep()
    expect(window.get_by_text('foo 123').first).to_be_visible()

    page.evaluate('__hivenSandbox.open()')
    page.evaluate('__hivenSandbox.copy("paste twice")')
    page.wait_for_timeout(500)
    # The sandbox records history only while the launcher page is showing.
    page.evaluate('__hivenSandbox.openSurface({pluginId:"clipboard-history",surfaceId:"main",source:"builtin"})')
    page.locator('.clipboard-history-item').first.wait_for()
    page.evaluate('__hivenSandbox.openSurface({pluginId:"clipboard-history",surfaceId:"main",source:"builtin"}, "window")')
    window.locator('.clipboard-history-item').first.wait_for()
    keep()
    window.locator('[data-clipboard-history-search]').press('Enter')
    page.wait_for_function('__hivenSandbox.editor().text === "paste twice"')
    page.wait_for_timeout(300)
    expect(window).to_be_visible()


def s62(page):
    # Launcher pages open in their own window: ⌘D keeps the same live page, Esc returns to the search.
    page.evaluate('__hivenSandbox.appearance("light", "zh")')
    page.evaluate('__hivenSandbox.usePageWindows(true)')
    page.evaluate('__hivenSandbox.open()')
    window = page.locator('.sandbox-surface')
    launcher = page.locator('.sandbox-launcher')

    def open_from_search(query, title):
        search = page.locator('.global-launcher-panel textarea').first
        search.fill(query)
        page.locator('.launcher-item-title').filter(has_text=title).first.wait_for()
        search.press('Enter')
        expect(window).to_be_visible()
        expect(launcher).to_be_hidden()
        assert page.evaluate('__hivenSandbox.surfaceWindow().page') == 'shown'

    open_from_search('计算器', '计算器')
    field = window.locator('#calculator-expression')
    field.fill('6 * 7')
    expect(window.locator('output')).to_have_text('42')
    before = page.evaluate('__hivenSandbox.surfaceWindow().height')
    assert 318 <= before <= 640, before
    field.evaluate('node => { node.dataset.live = "same" }')

    page.keyboard.press('Escape')
    expect(launcher).to_be_visible()
    expect(window).to_be_hidden()
    expect(page.locator('.global-launcher-panel textarea').first).to_be_focused()

    open_from_search('计算器', '计算器')
    expect(field).to_have_value('6 * 7')
    field.focus()
    page.keyboard.press('Meta+d')
    page.wait_for_function('document.querySelector(".plugin-surface-window-frame").getAnimations().length > 0')
    page.wait_for_function('__hivenSandbox.surfaceWindow().closeOnBlur === false')
    assert field.get_attribute('data-live') == 'same'
    expect(window.locator('.surface-shell-close')).to_be_visible()
    page.keyboard.press('Escape')
    expect(window).to_be_hidden()
    # Closing the user's own window ends its work: the next opening starts empty.
    page.evaluate('__hivenSandbox.open()')
    open_from_search('计算器', '计算器')
    expect(field).to_have_value('')


def s63(page):
    """⌘D on settings: they move to their own window and the launcher is free again."""
    hosted = page.locator('.global-launcher-host-surface-shell')
    window = page.locator('.sandbox-surface .plugin-surface-window-frame')
    field = page.locator('.global-launcher-panel textarea').first

    def open_settings():
        page.evaluate('__hivenSandbox.open()')
        page.wait_for_timeout(250)
        field.fill('settings')
        expect(page.locator('[data-launcher-row-index]').first).to_contain_text('Settings')
        field.press('Enter')

    open_settings()
    expect(hosted).to_be_visible()
    # An unsaved AI profile would be lost: stay until it is saved or cancelled.
    hosted.locator('.system-settings-tab').nth(1).click()
    hosted.locator('.ai-section-head .ai-action-btn, .ai-empty-state .ai-action-btn').first.click()
    hosted.locator('.ai-subpage input').first.fill('Draft')
    page.keyboard.press('Meta+d')
    expect(hosted).to_contain_text('Save or cancel')
    expect(window).to_have_count(0)
    hosted.locator('.ai-back-btn').click()

    hosted.locator('.system-settings-tab').nth(2).click()
    page.keyboard.press('Meta+d')
    expect(window).to_be_visible()
    expect(hosted).to_have_count(0)
    # It opens on the tab the user was looking at.
    expect(window.locator('.system-settings-tab').nth(2)).to_have_class('system-settings-tab active')

    # Work only the launcher may do still gets done.
    window.locator('.system-settings-tab').nth(0).click()
    page.wait_for_function("__hivenSandbox.snapshot().then(s => s.commands.includes('settings_task_finish'))")

    # Opening settings again goes to that window instead of showing them twice.
    page.evaluate("history.replaceState(null, '', location.href.replace('window=settings', 'window=launcher'))")
    open_settings()
    page.wait_for_function('!__hivenSandbox.launcherVisible()')
    expect(hosted).to_have_count(0)
    page.keyboard.press('Escape')
    expect(window).to_have_count(0)
