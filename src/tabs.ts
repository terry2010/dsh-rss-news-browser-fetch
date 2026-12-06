/**
 * 域→tab 池 + 页面内 fetch：每个 API 源一个「轻量同源页」tab（默认 robots.txt），
 * fetch 在该页 Runtime.evaluate 执行——同源无 CORS、cookie/Origin 全真。
 *
 * 生命周期分层：
 *  - pageFetch：优先创建 hidden target（新版 Chromium；不进 tab strip），旧浏览器回退普通后台 tab；
 *    高频源复用，idle 超时由 sweep 回收。
 *  - renderPage：真页面需要正常 viewport/渲染语义，使用普通后台 tab，抓完即关。
 *  - openPage/授权页：用户可见页，不归池管，sweep 绝不主动关闭。
 */

import { Cdp } from './cdp.js'
import type { ChromeInstance, InstanceInfo } from './instance.js'
import type { LogSink } from './types.js'

export interface PageTab {
  targetId: string
  sessionId: string
  url: string
  /** hidden target（type=other，不进 tab strip）；旧浏览器/不支持时为 false。 */
  hidden?: boolean
  /** 最近一次被 fetch/render/activate 使用的时间；idle sweep 依据。 */
  lastUsedAt?: number
}

interface TargetInfo {
  targetId: string
  type: string
  url: string
}

/** Chrome 冷启动首 tab：随包发布的静态说明页（lib/tabs.js → ../web/info.html）。
 *  file:// 无 hostname——不会进 tab 池、不被 sweep/收编，用户自己关掉就关掉。 */
export const INFO_PAGE_URL = new URL('../web/info.html', import.meta.url).href

/** 池化轻量页默认 idle 时限。kuaixun 每分钟使用会持续续命；zhuikan 小时级低频页通常也会在下一轮命中缓存。 */
export const DEFAULT_TAB_IDLE_TTL_MS = 60 * 60_000

/** hidden target 初始 outer/inner size 是 0；补一个常规桌面 viewport，避免页面按 0px 宽度布局。 */
const HIDDEN_VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }

/** 域的轻量页：API 所在源的 robots.txt（同源保证；失败时退回域根页）。 */
export function lightPageFor(domain: string): string {
  return `https://${domain}/robots.txt`
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export interface TabPoolOptions {
  idleTtlMs?: number
  /** 默认开启；CDP hidden target 不可用时自动回退可见后台 tab。 */
  hiddenTargets?: boolean
}

export class TabPool {
  private cdp?: Cdp
  private connecting?: Promise<Cdp>
  private tabs = new Map<string, PageTab>() // domain → tab
  private inflight = new Map<string, Promise<PageTab>>() // domain → ensure 进行中（并发去重，防双开 tab）
  /** 池属 targetId 全集：池自建或收编过的 tab 都登记——sweep 收割"脱管但还活着"的孤儿。
   *  用户经 openPage 开的页不登记：它们不归池管，巡检绝不能误伤。 */
  private readonly poolTargets = new Set<string>()
  /** 同域操作串行化：render/fetch 与 idle close 不竞争同一个池 tab。 */
  private readonly opTails = new Map<string, Promise<unknown>>()
  private hiddenSupport?: boolean
  private readonly idleTtlMs: number
  private readonly hiddenTargets: boolean
  private readonly log: LogSink

  constructor(
    private readonly inst: ChromeInstance,
    log: LogSink,
    /** 返回 true 的域跳过漂移修复——授权登录中（用户可能正跨域 OAuth），抢回 tab 会打断流程。
     *  watchdog 巡检与 ensure 的缓存修复共用这一谓词。 */
    private readonly skipDrift?: (domain: string) => boolean,
    opts: TabPoolOptions = {},
  ) {
    this.log = log
    this.idleTtlMs = Math.max(60_000, opts.idleTtlMs ?? DEFAULT_TAB_IDLE_TTL_MS)
    this.hiddenTargets = opts.hiddenTargets !== false
  }

  /** 实例 + CDP 连接 + 冷启动边沿。冷启动由首个 conn 消费：先建说明页首 tab
   *  （--silent-launch 会吞掉命令行 URL 参数，必须显式 createTarget 才有这个 tab）。 */
  private async conn(): Promise<{ cdp: Cdp; info: InstanceInfo; cold: boolean }> {
    const info = await this.inst.ensure()
    if (!this.cdp || this.cdp.closed) {
      // 并发去重：两个同时到达的 conn 只建一条 WS，否则先建的那条会泄漏
      this.connecting ??= Cdp.connect(info.browserWsUrl)
        .then((c) => { this.cdp = c; return c })
        .finally(() => { this.connecting = undefined })
      await this.connecting
    }
    const cold = this.inst.consumeColdStart()
    if (cold) await this.createInfoTab(this.cdp!)
    return { cdp: this.cdp!, info, cold }
  }

  /** 说明页首 tab：createTarget 在无窗口时会连窗口一起建；后台开不抢焦。
   *  不进 poolTargets/this.tabs——sweep 与域收编都碰不到。失败不阻塞（纯展示件）。 */
  private async createInfoTab(cdp: Cdp): Promise<void> {
    await cdp.call('Target.createTarget', { url: INFO_PAGE_URL, background: true })
      .catch((e) => this.log.info(`info page tab create ignored: ${(e as Error).message}`))
  }

  /** 同域串行化。close/idle 若排在 fetch 后面，重新检查时 lastUsedAt 已刷新，自然不会误关。 */
  private async serialized<T>(domain: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.opTails.get(domain)
    const next = (prev ?? Promise.resolve()).catch(() => {}).then(fn)
    this.opTails.set(domain, next)
    try {
      return await next
    } finally {
      if (this.opTails.get(domain) === next) this.opTails.delete(domain)
    }
  }

  private touch(domain: string): void {
    const tab = this.tabs.get(domain)
    if (tab) tab.lastUsedAt = Date.now()
  }

  /** 窗口显隐：worker 冷启动最小化（无声基建），用户主动操作恢复前台。best-effort，失败不阻塞。 */
  private async setWindowState(cdp: Cdp, state: 'normal' | 'minimized'): Promise<void> {
    try {
      const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets')
      const page = (targetInfos ?? []).find((t) => t.type === 'page')
      if (!page) return
      const { windowId } = await cdp.call<{ windowId: number }>('Browser.getWindowForTarget', { targetId: page.targetId })
      await cdp.call('Browser.setWindowBounds', { windowId, bounds: { windowState: state } })
    } catch (e) {
      this.log.info(`setWindowState(${state}) ignored: ${(e as Error).message}`)
    }
  }

  private async targetInfo(cdp: Cdp, targetId: string): Promise<TargetInfo | undefined> {
    const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets')
    return (targetInfos ?? []).find((t) => t.targetId === targetId)
  }

  /** 创建池化轻量页。优先 hidden target（不进 tab strip）；老浏览器/不支持时回退普通后台 tab。
   *  targetId 在返回前立即登记：此后任何中途失败都能被 sweep 收割，不会留无籍孤儿。 */
  private async createPoolTarget(cdp: Cdp, url: string): Promise<{ targetId: string; hidden: boolean }> {
    const createVisible = async (): Promise<{ targetId: string; hidden: boolean }> => {
      const { targetId } = await cdp.call<{ targetId: string }>('Target.createTarget', { url, background: true })
      this.poolTargets.add(targetId)
      return { targetId, hidden: false }
    }
    if (this.hiddenTargets && this.hiddenSupport !== false) {
      try {
        const { targetId } = await cdp.call<{ targetId: string }>('Target.createTarget', { url, background: true, hidden: true })
        this.poolTargets.add(targetId)
        const info = await this.targetInfo(cdp, targetId).catch(() => undefined)
        if (info?.type === 'other') {
          this.hiddenSupport = true
          return { targetId, hidden: true }
        }
        // 老内核可能静默忽略未知 hidden 参数：看到的是普通 page。这个 tab 可继续用，
        // 但后续创建不再尝试 hidden，避免每个域都留下可见 tab。
        this.hiddenSupport = false
        this.log.info('cdp hidden targets unavailable; using background visible tabs')
        return { targetId, hidden: false }
      } catch (e) {
        this.hiddenSupport = false
        this.log.info(`cdp hidden targets unavailable (${(e as Error).message}); using background visible tabs`)
      }
    }
    return createVisible()
  }

  /** 关池属 target。只有确认关闭成功才移出 registry；失败保留，下轮 sweep 继续重试。 */
  private async closePoolTarget(cdp: Cdp, targetId: string, reason: string): Promise<boolean> {
    try {
      const r = await cdp.call<{ success?: boolean } | undefined>('Target.closeTarget', { targetId })
      if (r && typeof r === 'object' && r.success === false) throw new Error('closeTarget returned success=false')
      this.poolTargets.delete(targetId)
      this.log.info(`closed pool tab ${targetId} (${reason})`)
      return true
    } catch (e) {
      this.log.info(`close pool tab ${targetId} failed (${reason}); will retry in sweep: ${(e as Error).message}`)
      return false
    }
  }

  /** 临时 render tab 的关闭。render 中不登记，避免 sweep 把还在抓的页当孤儿；关闭失败才登记，
   *  让下一轮 sweep 收割这个确实已经完工但没收掉的页。 */
  private async closeEphemeralTarget(cdp: Cdp, targetId: string): Promise<void> {
    try {
      const r = await cdp.call<{ success?: boolean } | undefined>('Target.closeTarget', { targetId })
      if (r && typeof r === 'object' && r.success === false) throw new Error('closeTarget returned success=false')
    } catch (e) {
      this.poolTargets.add(targetId)
      this.log.info(`render tab close failed; registered for sweep retry: ${(e as Error).message}`)
    }
  }

  /** 取/建某域的轻量页 tab，返回 attach 好的 sessionId。并发调用按 domain 去重。
   *  coldWindowState：冷启动时窗口怎么摆——worker 路径最小化，用户路径（activate）恢复前台。 */
  ensure(domain: string, coldWindowState: 'minimized' | 'normal' = 'minimized'): Promise<PageTab> {
    let task = this.inflight.get(domain)
    if (!task) {
      task = this.ensure0(domain, coldWindowState).finally(() => { this.inflight.delete(domain) })
      this.inflight.set(domain, task)
    }
    return task
  }

  private async ensure0(domain: string, coldWindowState: 'minimized' | 'normal'): Promise<PageTab> {
    const want = lightPageFor(domain)
    const { cdp, cold } = await this.conn()
    if (cold) await this.setWindowState(cdp, coldWindowState)
    const sameHost = (u: string) => u === want || safeUrl(u)?.hostname === domain

    const cached = this.tabs.get(domain)
    const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets')
    const allTargets = targetInfos ?? []
    const pages = allTargets.filter((t) => t.type === 'page')

    // 缓存命中也要复核 origin：漂移/授权跳转回来后 origin 可能已不对——
    // chrome-error 等 opaque origin 页面里 fetch 必挂且不自愈，只在建 tab 时校验一次是不够的
    if (cached && allTargets.some((t) => t.targetId === cached.targetId)) {
      let host = await this.originHost(cdp, cached.sessionId).catch(() => undefined)
      if (host === domain) return cached
      // 授权流程中不抢 tab（与 watchdog 的 skipDrift 一致）：cross-origin 失败交给消费方
      if (this.skipDrift?.(domain)) return cached
      const nav = await cdp.call('Page.navigate', { url: want }, cached.sessionId).then(() => true, () => false)
      if (nav) {
        await this.waitLoaded(cdp, cached.targetId, sameHost)
        host = await this.originHost(cdp, cached.sessionId).catch(() => undefined)
        if (host === domain) return cached
      }
      // session 失效或修不回来 → 走下方重建；遗弃前把旧 tab 关掉。close 失败不会丢 registry，
      // sweep 会持续重试，不会退化成永久孤儿。
      this.tabs.delete(domain)
      await this.closePoolTarget(cdp, cached.targetId, `replace ${domain}`)
    }

    // 只收编「已经在池属 registry 里」的同域可见 tab（WS 重连后旧池 tab 还活着的场景）。
    // 绝不能仅凭 host 收编任意可见页：那可能是用户/agent 手动打开的页面，一旦入池，
    // idle sweep 就会把它自动关掉。hidden target type=other，不在 page 列表里——正常路径靠 cached/poolTargets 管理。
    // 说明页首 tab 是 file:// 无 hostname，永不命中这里。
    let target = pages.find((t) => sameHost(t.url) && this.poolTargets.has(t.targetId)) as TargetInfo | undefined
    let created = false
    let hidden = false
    if (!target) {
      const made = await this.createPoolTarget(cdp, want)
      target = { targetId: made.targetId, type: made.hidden ? 'other' : 'page', url: want }
      created = true
      hidden = made.hidden
    }
    try {
      if (created) await this.waitLoaded(cdp, target.targetId, sameHost)
      const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true })
      if (hidden) {
        await cdp.call('Emulation.setDeviceMetricsOverride', HIDDEN_VIEWPORT, sessionId)
          .catch((e) => this.log.info(`hidden viewport override ignored: ${(e as Error).message}`))
      }
      const tab: PageTab = { targetId: target.targetId, sessionId, url: target.url, hidden, lastUsedAt: Date.now() }
      // 轻量页加载失败会停在 chrome-error://（opaque origin，页面 fetch 必挂且不自愈）——
      // origin 校验不属目标域时回退到域根页兜底
      let host = await this.originHost(cdp, sessionId).catch(() => undefined)
      if (host !== domain) {
        await cdp.call('Page.navigate', { url: `https://${domain}/` }, sessionId).catch(() => {})
        await this.waitLoaded(cdp, target.targetId, (u) => safeUrl(u)?.hostname === domain)
      }
      this.tabs.set(domain, tab)
      // 收编场景只在完整接管后登记；自建 target 创建时已登记，这里幂等。
      this.poolTargets.add(target.targetId)
      return tab
    } catch (e) {
      // attach/加载/修复途中挂 → 只收自建的 tab（复用到的现存页可能是用户的，不能动）
      if (created) await this.closePoolTarget(cdp, target.targetId, `abort ${domain}`)
      throw e
    }
  }

  /** 等 target 落地到 match 的 URL（最多 8s）。失败不算致命——fetch 时再验 origin。 */
  private async waitLoaded(cdp: Cdp, targetId: string, match?: (u: string) => boolean): Promise<void> {
    for (let i = 0; i < 16; i++) {
      await sleep(500)
      const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets')
      const t = (targetInfos ?? []).find((x) => x.targetId === targetId)
      if (!t) return
      if (match ? match(t.url) : (t.url !== 'about:blank' && t.url !== 'chrome://new-tab-page/')) return
    }
  }

  /** tab 当前 location.origin 的 hostname；opaque origin（'null'）等解析失败 → undefined。 */
  private async originHost(cdp: Cdp, sessionId: string): Promise<string | undefined> {
    const { result } = await this.evalRaw(sessionId, 'location.origin')
    return safeUrl(String(result?.value ?? ''))?.hostname
  }

  /** tab 漂出预期域 → navigate 回轻量页（watchdog 调用）。 */
  private async resetIfDrifted(cdp: Cdp, domain: string): Promise<void> {
    const tab = this.tabs.get(domain)
    if (!tab) return
    try {
      const { result } = await this.evalRaw<string>(tab.sessionId, 'location.href')
      const url = String(result?.value ?? '')
      const host = safeUrl(url)?.hostname
      if (host !== domain && !host?.endsWith(`.${domain}`)) {
        await cdp.call('Page.navigate', { url: lightPageFor(domain) }, tab.sessionId)
        this.log.info(`tab for ${domain} drifted to ${url}; navigated back`)
      }
    } catch { /* tab 可能已死，下次 ensure 重建 */ }
  }

  /** 在 tab 上下文执行表达式（awaitPromise）。超时由 cdp.call 计时（Runtime.evaluate 本身没有
   *  timeout 参数）；页内任务超时后仍在跑、结果被丢弃——对只读 fetch 无害。 */
  async evalRaw<T = unknown>(sessionId: string, expression: string, timeoutMs = 15_000): Promise<{ result?: { value?: T } }> {
    const { cdp } = await this.conn()
    return cdp.call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    }, sessionId, timeoutMs)
  }

  /** 激活 tab 到前台（授权态：用户登录/过验证）。hidden 工作页不能展示，退回可见用户页。 */
  async activate(domain: string): Promise<void> {
    const { cdp } = await this.conn()
    await this.setWindowState(cdp, 'normal') // 可能缩在 Dock——恢复
    const tab = await this.ensure(domain, 'normal') // 用户路径：冷启动也不最小化
    this.touch(domain)
    if (tab.hidden) {
      await this.openPage(`https://${domain}/`)
      return
    }
    await cdp.call('Target.activateTarget', { targetId: tab.targetId })
  }

  /** 用户主动开一个前台页面（设置页「打开 Chrome」/授权 URL）——不走域白名单，用户的窗口用户作主。 */
  async openPage(url: string): Promise<void> {
    // conn 内部消费冷启动边沿（顺带建说明页首 tab）——这里只需把窗口恢复前台
    const { cdp } = await this.conn()
    await this.setWindowState(cdp, 'normal')
    const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets')
    const pages = (targetInfos ?? []).filter((t) => t.type === 'page')
    const parsed = safeUrl(url)
    const bring = (t: TargetInfo) => cdp.call('Target.activateTarget', { targetId: t.targetId })
    // 精确 URL 优先；其次同 origin（重定向后的落地页也算「已开着」——避免每次点都双开 tab）
    const existing = pages.find((t) => t.url === url)
      ?? (parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:')
        ? pages.find((t) => safeUrl(t.url)?.origin === parsed.origin)
        : undefined)
    if (existing) { await bring(existing); return }
    const { targetId } = await cdp.call<{ targetId: string }>('Target.createTarget', { url })
    await cdp.call('Target.activateTarget', { targetId })
  }

  /** 页面内 fetch：返回值交给调用方（adapter）判定非 JSON/挑战页。init 已由 service 层归一化。 */
  async pageFetch(domain: string, url: string, init?: Record<string, unknown>): Promise<{ status: number; body: string }> {
    return this.serialized(domain, async () => {
      const tab = await this.ensure(domain)
      this.touch(domain)
      try {
        const expr = `fetch(${JSON.stringify(url)}, ${JSON.stringify(init ?? {})})
          .then(async r => ({ status: r.status, body: await r.text() }))
          .catch(e => ({ error: String(e) }))`
        const { result } = await this.evalRaw<{ status?: number; body?: string; error?: string }>(tab.sessionId, expr, 20_000)
        const v = result?.value
        if (v?.error) throw new Error(`page fetch failed: ${v.error}`)
        if (typeof v?.status !== 'number') throw new Error('page fetch returned no result (tab dead?)')
        return { status: v.status, body: v.body ?? '' }
      } finally {
        this.touch(domain)
      }
    })
  }

  /**
   * 渲染档：开一个普通后台 tab 真导航到 url → 等 readyState=complete + waitMs 稳定 →
   * 取 outerHTML → finally 关闭。渲染需要正常 viewport/outerWindow 语义，不用 hidden target；
   * 临时 tab 的生命周期只有一次抓取，抓完即关。cookie/storage 仍在 profile 内保留。
   */
  async renderPage(domain: string, url: string, opts?: { waitMs?: number }): Promise<{ status: number; html: string; url: string }> {
    const { cdp } = await this.conn()
    let targetId: string | undefined
    try {
      const created = await cdp.call<{ targetId: string }>('Target.createTarget', { url, background: true })
      targetId = created.targetId
      const { sessionId } = await cdp.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
      await cdp.call('Page.enable', {}, sessionId).catch(() => {})
      const deadline = Date.now() + 25_000
      let ready = false
      while (Date.now() < deadline) {
        // createTarget 返回后初始 about:blank 也可能是 complete——必须等真实导航先落地，
        // 否则会误把空白页当渲染结果并立刻关 tab。
        const { result } = await this.evalRaw<boolean>(sessionId, 'location.href !== "about:blank" && document.readyState === "complete"').catch(() => ({ result: undefined }))
        if (result?.value === true) { ready = true; break }
        await sleep(500)
      }
      if (!ready) this.log.info(`renderPage ${domain}: readyState wait timed out, extracting anyway`)
      await sleep(Math.min(Math.max(opts?.waitMs ?? 1500, 0), 10_000))
      const { result } = await this.evalRaw<unknown>(sessionId, 'JSON.stringify({u: location.href, h: document.documentElement.outerHTML})')
      let html = '', finalUrl = url
      try { const v = JSON.parse(String(result?.value ?? '{}')) as { u?: string; h?: string }; html = v.h ?? ''; finalUrl = v.u ?? url } catch { /* 解析失败保持空 */ }
      return { status: 200, html, url: finalUrl }
    } finally {
      if (targetId) await this.closeEphemeralTarget(cdp, targetId)
    }
  }

  /** 域→tab 清单（watchdog/状态展示用）。 */
  domains(): string[] { return [...this.tabs.keys()] }

  /** 显式释放某域的池 tab（站点禁用/删除/规则换域）。关闭失败也由 sweep 继续收尾。 */
  async closeDomain(domain: string, reason = 'released'): Promise<boolean> {
    return this.serialized(domain, async () => {
      const tab = this.tabs.get(domain)
      if (!tab) return false
      this.tabs.delete(domain)
      if (!this.inst.running) {
        this.poolTargets.delete(tab.targetId)
        return true
      }
      const { cdp } = await this.conn()
      await this.closePoolTarget(cdp, tab.targetId, `${reason}: ${domain}`)
      return true
    })
  }

  /** 巡检：实例活着、孤儿收割、死 tab 清理、idle 回收、URL 没漂（skipDrift 命中的域跳过——授权登录中）。 */
  async sweep(): Promise<void> {
    if (!this.inst.running) return
    try {
      const { cdp } = await this.conn()
      const { targetInfos } = await cdp.call<{ targetInfos: TargetInfo[] }>('Target.getTargets')
      const alive = new Set((targetInfos ?? []).map((t) => t.targetId))
      const tracked = new Set([...this.tabs.values()].map((t) => t.targetId))
      // 孤儿收割：池属（自建/收编过）但已不在域表里、却还活着的页 → 关掉。
      // 用户 openPage 页不在集内，不误伤。close 失败保留 registry，下轮继续。
      for (const tid of [...this.poolTargets]) {
        if (!alive.has(tid)) { this.poolTargets.delete(tid); continue }
        if (!tracked.has(tid)) await this.closePoolTarget(cdp, tid, 'orphan reaper')
      }
      const now = Date.now()
      for (const [domain, tab] of [...this.tabs]) {
        if (!alive.has(tab.targetId)) { this.tabs.delete(domain); this.poolTargets.delete(tab.targetId) } // 用户关了 tab → 下次 ensure 重建
      }
      // idle 回收：高频源每次 fetch 都续命；低频/废弃域不会无限占位。授权中域跳过。
      for (const [domain, tab] of [...this.tabs]) {
        if (this.skipDrift?.(domain)) continue
        const usedAt = tab.lastUsedAt ?? 0
        if (now - usedAt >= this.idleTtlMs) await this.closeDomain(domain, `idle>${Math.round(this.idleTtlMs / 60_000)}min`)
      }
      for (const domain of this.tabs.keys()) {
        if (this.skipDrift?.(domain)) continue
        await this.resetIfDrifted(cdp, domain)
      }
    } catch (e) {
      this.log.warn(`watchdog sweep failed: ${(e as Error).message}`)
      if (this.cdp?.closed) { this.cdp = undefined; this.tabs.clear() }
    }
  }

  async close(): Promise<void> {
    this.tabs.clear()
    this.poolTargets.clear()
    this.opTails.clear()
    this.cdp?.close()
    this.cdp = undefined
  }
}

/** URL 解析防御：非法 URL 返回 undefined 而不是 throw。 */
function safeUrl(u: string): URL | undefined {
  try { return new URL(u) } catch { return undefined }
}
