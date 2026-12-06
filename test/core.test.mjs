import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { checkAllowedUrl, sanitizeOpenUrl, normalizeInit, validateDomainFormat } from '../lib/service.js'
import { lightPageFor, INFO_PAGE_URL } from '../lib/tabs.js'
import { classifyExit, CloseCounter } from '../lib/instance.js'
import { hostAllowed, originAllowed, trusted, resolveWebPath } from '../lib/ui.js'

test('checkAllowedUrl: 未声明域拒绝', () => {
  const declared = new Set(['a.com'])
  assert.throws(() => checkAllowedUrl(declared, 'b.com', 'https://b.com/x'), /not declared/)
})

test('checkAllowedUrl: 精确 host 放行；子域拒绝（页面 origin 是精确域，子域必然 CORS 失败）', () => {
  const declared = new Set(['a.com'])
  checkAllowedUrl(declared, 'a.com', 'https://a.com/api?x=1')
  assert.throws(() => checkAllowedUrl(declared, 'a.com', 'https://sub.a.com/api'), /!= declared domain/)
})

test('checkAllowedUrl: 大小写归一 + 坏 URL 拒绝', () => {
  const declared = new Set(['a.com'])
  checkAllowedUrl(declared, 'A.COM', 'https://A.COM/x')
  assert.throws(() => checkAllowedUrl(declared, 'a.com', 'not a url'), /bad url/)
  assert.throws(() => checkAllowedUrl(declared, 'a.com', 'file:///etc/passwd'), /!= declared domain/)
  assert.throws(() => checkAllowedUrl(declared, 'a.com', 'javascript:alert(1)'), /!= declared domain/)
})

test('checkAllowedUrl: http 拒绝——页面 origin 固定 https，http fetch 是混合内容必被拦', () => {
  const declared = new Set(['a.com'])
  assert.throws(() => checkAllowedUrl(declared, 'a.com', 'http://a.com/api'), /https/)
})

test('validateDomainFormat: 纯 host 放行；scheme/端口/路径/杂字符拒绝', () => {
  for (const ok of ['api.example.com', 'localhost', 'a.b.c.d', '[::1]', 'xn--fiqs8s']) {
    assert.doesNotThrow(() => validateDomainFormat(ok), ok)
  }
  for (const bad of ['https://a.com', 'a.com:8080', 'a.com/x', 'a b.com', '.a.com', 'a.com.', 'a..b', '']) {
    assert.throws(() => validateDomainFormat(bad), /invalid domain/, bad)
  }
})

test('sanitizeOpenUrl: 空值 → about:blank；http(s) 放行；危险协议拒绝', () => {
  assert.equal(sanitizeOpenUrl(), 'about:blank')
  assert.equal(sanitizeOpenUrl('  '), 'about:blank')
  assert.equal(sanitizeOpenUrl('about:blank'), 'about:blank')
  assert.equal(sanitizeOpenUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(sanitizeOpenUrl('http://x.cn'), 'http://x.cn')
  for (const u of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<h1>x</h1>', 'chrome://settings']) {
    assert.throws(() => sanitizeOpenUrl(u), /只允许/)
  }
})

test('normalizeInit: Headers/键值对数组归一为 plain object（JSON.stringify 会把它们静默吞成 {}）', () => {
  assert.deepEqual(normalizeInit(), {})
  assert.deepEqual(normalizeInit(undefined), {})
  assert.deepEqual(
    normalizeInit({ method: 'POST', headers: new Headers({ a: '1' }), body: 'x', credentials: 'include' }),
    { method: 'POST', headers: { a: '1' }, body: 'x', credentials: 'include' },
  )
  assert.deepEqual(normalizeInit({ headers: [['b', '2']] }), { headers: { b: '2' } })
  assert.deepEqual(normalizeInit({ headers: { c: '3' } }), { headers: { c: '3' } })
})

test('normalizeInit: 不认识的 key / 非 string 值显式报错，而不是序列化时静默丢字段', () => {
  assert.throws(() => normalizeInit({ signal: AbortSignal.timeout(9) }), /signal/)
  assert.throws(() => normalizeInit({ mode: 'cors' }), /mode/)
  assert.throws(() => normalizeInit({ body: 42 }), /body/)
  assert.throws(() => normalizeInit({ headers: { a: 1 } }), /headers/)
  assert.throws(() => normalizeInit('GET'), /must be an object/)
})

test('classifyExit: ours/boot-fail/crash/user 分类矩阵——启动期退出（单例交接）不算用户关闭', () => {
  assert.equal(classifyExit(0, null, true, false), 'ours')
  assert.equal(classifyExit(null, 'SIGTERM', true, false), 'ours')
  assert.equal(classifyExit(0, null, false, true), 'boot-fail')
  assert.equal(classifyExit(1, null, false, true), 'boot-fail')
  assert.equal(classifyExit(1, null, false, false), 'crash')
  assert.equal(classifyExit(null, 'SIGSEGV', false, false), 'crash')
  assert.equal(classifyExit(null, 'SIGABRT', false, false), 'crash')
  assert.equal(classifyExit(0, null, false, false), 'user')
  assert.equal(classifyExit(null, 'SIGTERM', false, false), 'user')
  assert.equal(classifyExit(null, 'SIGKILL', false, false), 'user')
})

test('CloseCounter: 连关 3 次转暂停；只有 resume() 清零——自动重拉（spawn 成功）不清零', () => {
  const c = new CloseCounter(3)
  c.bump(); c.bump()
  assert.equal(c.paused, false)
  assert.equal(c.count, 2)
  c.bump()
  assert.equal(c.paused, true)
  c.resume()
  assert.equal(c.paused, false)
  assert.equal(c.count, 0)
  c.bump(); c.bump()
  assert.equal(c.paused, false, 'resume 后重新累积')
  c.bump()
  assert.equal(c.paused, true)
})

test('hostAllowed: 仅 loopback——DNS 重绑定/局域网主机名一律拒绝', () => {
  assert.equal(hostAllowed('127.0.0.1:7018'), true)
  assert.equal(hostAllowed('localhost'), true)
  assert.equal(hostAllowed('LOCALHOST:8080'), true)
  assert.equal(hostAllowed('[::1]:8080'), true)
  assert.equal(hostAllowed('evil.com'), false)
  assert.equal(hostAllowed('localhost.evil.com'), false)
  assert.equal(hostAllowed('127.0.0.1.evil.com'), false)
  assert.equal(hostAllowed('192.168.1.5:7018'), false)
  assert.equal(hostAllowed(undefined), false)
})

test('originAllowed: Origin 存在必须与 Host 一致；缺失放行；null（file://）拒绝', () => {
  assert.equal(originAllowed('http://127.0.0.1:7018', '127.0.0.1:7018'), true)
  assert.equal(originAllowed('http://evil.com', '127.0.0.1:7018'), false)
  assert.equal(originAllowed('null', '127.0.0.1:7018'), false)
  assert.equal(originAllowed('not a url', '127.0.0.1:7018'), false)
  assert.equal(originAllowed(undefined, '127.0.0.1:7018'), true)
})

test('trusted: 三道防线合体——Host 不对直接 403', () => {
  assert.equal(trusted({ headers: { host: '127.0.0.1:7018', 'sec-fetch-site': 'same-origin' } }), true)
  assert.equal(trusted({ headers: { host: 'evil.com', 'sec-fetch-site': 'same-origin' } }), false)
  assert.equal(trusted({ headers: { host: '127.0.0.1:7018', 'sec-fetch-site': 'cross-site' } }), false)
  // DNS 重绑定：sec-fetch-site 是 same-origin，靠 Host 校验挡住
  assert.equal(trusted({ headers: { host: 'evil.com', 'sec-fetch-site': 'same-origin', origin: 'http://evil.com' } }), false)
  // curl：无 Origin、无 sec-fetch-site，Host 对即放行
  assert.equal(trusted({ headers: { host: '127.0.0.1:7018' } }), true)
})

test('resolveWebPath: 遍历拒绝；合法路径保留（.. 字符删除的误伤不再存在）', () => {
  assert.equal(resolveWebPath('/srv/web', 'index.html'), '/srv/web/index.html')
  assert.equal(resolveWebPath('/srv/web', 'sub/a.js'), '/srv/web/sub/a.js')
  assert.equal(resolveWebPath('/srv/web', 'a..b.js'), '/srv/web/a..b.js')
  assert.equal(resolveWebPath('/srv/web', 'index.html?theme=dark'), '/srv/web/index.html')
  assert.equal(resolveWebPath('/srv/web', '../package.json'), undefined)
  assert.equal(resolveWebPath('/srv/web', '../../etc/passwd'), undefined)
  assert.equal(resolveWebPath('/srv/web', '/etc/passwd'), undefined)
  assert.equal(resolveWebPath('/srv/web', ''), '/srv/web')
})

test('lightPageFor: 轻量页是域的 robots.txt', () => {
  assert.equal(lightPageFor('a.com'), 'https://a.com/robots.txt')
})

test('INFO_PAGE_URL: file:// 指向随包发布的说明页', () => {
  assert.ok(INFO_PAGE_URL.startsWith('file://'), 'must be a file:// URL')
  assert.ok(INFO_PAGE_URL.endsWith('/web/info.html'), 'must resolve to web/info.html')
  assert.ok(existsSync(fileURLToPath(INFO_PAGE_URL)), 'info.html must ship with the package')
})

test('TabPool.ensure: file:// 说明页 tab 不被收编为域 tab', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  // 冷启动窗口：首 tab 是说明页（file://）——不得被当成 d.com 的轻量页收编/复用
  const pages = [{ targetId: 'info', type: 'page', url: INFO_PAGE_URL }]
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.createTarget') { pages.push({ targetId: 't1', type: 'page', url: params.url }); return { targetId: 't1' } }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://d.com' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    const tab = await pool.ensure('d.com')
    assert.equal(tab.targetId, 't1', 'must create a fresh domain tab, not adopt the info page')
    assert.ok(pages.some((p) => p.targetId === 'info'), 'info tab must be left alone')
    assert.ok(!calls.some((c) => c.method === 'Target.closeTarget' && c.params.targetId === 'info'),
      'info tab must never be closed by the pool')
  } finally { Cdp.connect = orig }
})

// ---- TabPool 孤儿 tab 收割（ensure 修复失败/attach 失败两条泄漏路径） ----

function fakeInst() {
  return {
    ensure: async () => ({ port: 1, httpBase: 'http://127.0.0.1:1', browserWsUrl: 'ws://x' }),
    consumeColdStart: () => false,
    running: true,
  }
}

test('TabPool.ensure: 修不回 origin 的缓存 tab 被关闭而非遗弃成孤儿', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  // t1：缓存 tab，URL 能 nav 回轻量页但 document origin 始终停在跨域（SSO 反弹）——修复注定失败
  const pages = [{ targetId: 't1', type: 'page', url: 'https://evil.com/x' }]
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Runtime.evaluate') return { result: { value: sessionId === 's2' ? 'https://d.com' : 'https://evil.com' } }
      if (method === 'Page.navigate') { if (sessionId === 's1') pages[0].url = 'https://d.com/robots.txt'; return {} }
      if (method === 'Target.closeTarget') { const i = pages.findIndex((p) => p.targetId === params.targetId); if (i >= 0) pages.splice(i, 1); return {} }
      if (method === 'Target.createTarget') { pages.push({ targetId: 't2', type: 'page', url: 'https://d.com/robots.txt' }); return { targetId: 't2' } }
      if (method === 'Target.attachToTarget') return { sessionId: 's2' }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    pool.tabs.set('d.com', { targetId: 't1', sessionId: 's1', url: 'https://d.com/robots.txt' })
    const tab = await pool.ensure('d.com')
    assert.equal(tab.targetId, 't2', 'rebuilt tab returned')
    assert.deepEqual(
      calls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId),
      ['t1'], 'unrepaired cached tab must be closed, not orphaned in the window',
    )
  } finally { Cdp.connect = orig }
})

test('TabPool.ensure: attachToTarget 失败时收掉刚 createTarget 的 tab', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  const pages = []
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params) {
      calls.push({ method, params })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.createTarget') { pages.push({ targetId: 't9', type: 'page', url: 'https://d.com/robots.txt' }); return { targetId: 't9' } }
      if (method === 'Target.attachToTarget') throw new Error('target gone')
      if (method === 'Target.closeTarget') return {}
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    await assert.rejects(() => pool.ensure('d.com'), /target gone/)
    assert.deepEqual(
      calls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId),
      ['t9'], 'half-created tab must be closed, not left as an orphan',
    )
  } finally { Cdp.connect = orig }
})

test('TabPool.sweep: 收割脱管的池属孤儿 tab，用户页不受波及', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  // t_ok=在管域 tab；t_orphan=池属但已脱管（泄漏产物）；t_user=用户 openPage 开的页
  const pages = [
    { targetId: 't_ok', type: 'page', url: 'https://d.com/robots.txt' },
    { targetId: 't_orphan', type: 'page', url: 'https://sso.evil.com/login' },
    { targetId: 't_user', type: 'page', url: 'https://anything.example/' },
  ]
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params) {
      calls.push({ method, params })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://d.com/robots.txt' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    pool.tabs.set('d.com', { targetId: 't_ok', sessionId: 's1', url: 'https://d.com/robots.txt', lastUsedAt: Date.now() })
    pool.poolTargets.add('t_ok')
    pool.poolTargets.add('t_orphan') // 池曾经建过、map 已丢——典型孤儿
    await pool.sweep()
    assert.deepEqual(
      calls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId),
      ['t_orphan'], 'only the untracked pool-owned page is reaped; user page untouched',
    )
    assert.equal(pool.poolTargets.has('t_user'), false)
    assert.equal(pool.poolTargets.has('t_ok'), true, 'live tracked tab stays registered')
  } finally { Cdp.connect = orig }
})

test('TabPool: hidden target 创建参数与 viewport 补偿；type=other 仍被池管理', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  const pages = []
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.createTarget') {
        const t = { targetId: 'h1', type: params.hidden ? 'other' : 'page', url: params.url }
        pages.push(t)
        return { targetId: 'h1' }
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'hs1' }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://d.com' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    const tab = await pool.ensure('d.com')
    assert.equal(tab.targetId, 'h1')
    assert.equal(tab.hidden, true)
    const create = calls.find((c) => c.method === 'Target.createTarget')
    assert.equal(create.params.hidden, true, 'modern Chromium should first try hidden target')
    assert.equal(create.params.background, true)
    assert.ok(calls.some((c) => c.method === 'Emulation.setDeviceMetricsOverride' && c.params.width > 0),
      'hidden target has 0x0 initial viewport; pool must override it')
  } finally { Cdp.connect = orig }
})

test('TabPool: hidden 不可用时回退普通后台 tab，且后续不再重复尝试 hidden', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const creates = []
  const pages = []
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params) {
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.createTarget') {
        creates.push(params)
        if (params.hidden) throw new Error('Invalid parameters: hidden')
        const id = `v${creates.filter((p) => !p.hidden).length}`
        pages.push({ targetId: id, type: 'page', url: params.url })
        return { targetId: id }
      }
      if (method === 'Target.attachToTarget') return { sessionId: `s${pages.length}` }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://d.com' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    await pool.ensure('d.com')
    assert.deepEqual(creates.map((p) => !!p.hidden), [true, false], 'first falls back once, no duplicate visible leak')
    assert.equal(pages.length, 1)
  } finally { Cdp.connect = orig }
})

test('TabPool.sweep: idle 域 tab 会回收；授权中域跳过', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  const pages = [
    { targetId: 't_idle', type: 'page', url: 'https://idle.com/robots.txt' },
    { targetId: 't_auth', type: 'page', url: 'https://auth.com/robots.txt' },
  ]
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params) {
      calls.push({ method, params })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.closeTarget') {
        const i = pages.findIndex((p) => p.targetId === params.targetId)
        if (i >= 0) pages.splice(i, 1)
        return { success: true }
      }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://idle.com/robots.txt' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} }, (d) => d === 'auth.com', { idleTtlMs: 60_000 })
    pool.tabs.set('idle.com', { targetId: 't_idle', sessionId: 's1', url: 'https://idle.com/robots.txt', lastUsedAt: Date.now() - 61_000 })
    pool.tabs.set('auth.com', { targetId: 't_auth', sessionId: 's2', url: 'https://auth.com/robots.txt', lastUsedAt: Date.now() - 61_000 })
    pool.poolTargets.add('t_idle')
    pool.poolTargets.add('t_auth')
    await pool.sweep()
    assert.deepEqual(calls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId), ['t_idle'])
    assert.equal(pool.tabs.has('idle.com'), false)
    assert.equal(pool.tabs.has('auth.com'), true, 'auth-required domain must not be idle-closed while user may be verifying')
  } finally { Cdp.connect = orig }
})

test('TabPool.closeDomain: 显式释放域 tab；close 失败仍保留 registry 供 sweep 重试', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const pages = [{ targetId: 't1', type: 'page', url: 'https://d.com/robots.txt' }]
  let failClose = true
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params) {
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.closeTarget') {
        if (failClose) throw new Error('cdp timeout: Target.closeTarget')
        const i = pages.findIndex((p) => p.targetId === params.targetId)
        if (i >= 0) pages.splice(i, 1)
        return { success: true }
      }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://d.com/robots.txt' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    pool.tabs.set('d.com', { targetId: 't1', sessionId: 's1', url: 'https://d.com/robots.txt', lastUsedAt: Date.now() })
    pool.poolTargets.add('t1')
    assert.equal(await pool.closeDomain('d.com'), true)
    assert.equal(pool.tabs.has('d.com'), false)
    assert.equal(pool.poolTargets.has('t1'), true, 'failed close must stay registered for retry')
    failClose = false
    await pool.sweep()
    assert.equal(pages.length, 0, 'sweep retries and eventually closes the target')
    assert.equal(pool.poolTargets.has('t1'), false)
  } finally { Cdp.connect = orig }
})

test('TabPool.renderPage: 使用临时可见 tab，抓取结束即关闭；不关域池 tab', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const calls = []
  const pages = []
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.createTarget') {
        pages.push({ targetId: 'r1', type: 'page', url: params.url })
        return { targetId: 'r1' }
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'rs1' }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression)
        if (expr.includes('document.readyState')) return { result: { value: true } }
        return { result: { value: JSON.stringify({ u: 'https://d.com/final', h: '<html>rendered</html>' }) } }
      }
      if (method === 'Target.closeTarget') {
        const i = pages.findIndex((p) => p.targetId === params.targetId)
        if (i >= 0) pages.splice(i, 1)
        return { success: true }
      }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    const r = await pool.renderPage('d.com', 'https://d.com/list', { waitMs: 0 })
    assert.equal(r.url, 'https://d.com/final')
    assert.match(r.html, /rendered/)
    const create = calls.find((c) => c.method === 'Target.createTarget')
    assert.equal(create.params.hidden, undefined, 'render path must use a normal visible-background target, not a hidden 0x0 target')
    assert.deepEqual(calls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId), ['r1'])
    assert.equal(pages.length, 0)
    assert.equal(pool.poolTargets.has('r1'), false, 'successfully closed ephemeral tab must not enter orphan registry')
  } finally { Cdp.connect = orig }
})

test('TabPool.ensure: 不收编未登记的用户同域页，避免 idle 回收误关用户 tab', async () => {
  const { TabPool } = await import('../lib/tabs.js')
  const { Cdp } = await import('../lib/cdp.js')
  const creates = []
  const pages = [{ targetId: 'user1', type: 'page', url: 'https://d.com/robots.txt' }]
  const fake = {
    closed: false, close() { this.closed = true },
    async call(method, params) {
      if (method === 'Target.getTargets') return { targetInfos: pages.map((p) => ({ ...p })) }
      if (method === 'Target.createTarget') {
        creates.push(params)
        const id = `pool${creates.length}`
        pages.push({ targetId: id, type: params.hidden ? 'other' : 'page', url: params.url })
        return { targetId: id }
      }
      if (method === 'Target.attachToTarget') return { sessionId: `s${creates.length}` }
      if (method === 'Runtime.evaluate') return { result: { value: 'https://d.com' } }
      return {}
    },
  }
  const orig = Cdp.connect
  Cdp.connect = async () => fake
  try {
    const pool = new TabPool(fakeInst(), { info() {}, warn() {}, error() {} })
    const tab = await pool.ensure('d.com')
    assert.equal(creates.length, 1, 'must create a pool-owned worker instead of adopting the user page')
    assert.notEqual(tab.targetId, 'user1')
    assert.equal(pool.poolTargets.has('user1'), false, 'user page must stay outside pool ownership')
  } finally { Cdp.connect = orig }
})
