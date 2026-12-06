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
import type { ChromeInstance } from './instance.js';
import type { LogSink } from './types.js';
export interface PageTab {
    targetId: string;
    sessionId: string;
    url: string;
    /** hidden target（type=other，不进 tab strip）；旧浏览器/不支持时为 false。 */
    hidden?: boolean;
    /** 最近一次被 fetch/render/activate 使用的时间；idle sweep 依据。 */
    lastUsedAt?: number;
}
/** Chrome 冷启动首 tab：随包发布的静态说明页（lib/tabs.js → ../web/info.html）。
 *  file:// 无 hostname——不会进 tab 池、不被 sweep/收编，用户自己关掉就关掉。 */
export declare const INFO_PAGE_URL: string;
/** 池化轻量页默认 idle 时限。kuaixun 每分钟使用会持续续命；zhuikan 小时级低频页通常也会在下一轮命中缓存。 */
export declare const DEFAULT_TAB_IDLE_TTL_MS: number;
/** 域的轻量页：API 所在源的 robots.txt（同源保证；失败时退回域根页）。 */
export declare function lightPageFor(domain: string): string;
export interface TabPoolOptions {
    idleTtlMs?: number;
    /** 默认开启；CDP hidden target 不可用时自动回退可见后台 tab。 */
    hiddenTargets?: boolean;
}
export declare class TabPool {
    private readonly inst;
    /** 返回 true 的域跳过漂移修复——授权登录中（用户可能正跨域 OAuth），抢回 tab 会打断流程。
     *  watchdog 巡检与 ensure 的缓存修复共用这一谓词。 */
    private readonly skipDrift?;
    private cdp?;
    private connecting?;
    private tabs;
    private inflight;
    /** 池属 targetId 全集：池自建或收编过的 tab 都登记——sweep 收割"脱管但还活着"的孤儿。
     *  用户经 openPage 开的页不登记：它们不归池管，巡检绝不能误伤。 */
    private readonly poolTargets;
    /** 同域操作串行化：render/fetch 与 idle close 不竞争同一个池 tab。 */
    private readonly opTails;
    private hiddenSupport?;
    private readonly idleTtlMs;
    private readonly hiddenTargets;
    private readonly log;
    constructor(inst: ChromeInstance, log: LogSink, 
    /** 返回 true 的域跳过漂移修复——授权登录中（用户可能正跨域 OAuth），抢回 tab 会打断流程。
     *  watchdog 巡检与 ensure 的缓存修复共用这一谓词。 */
    skipDrift?: ((domain: string) => boolean) | undefined, opts?: TabPoolOptions);
    /** 实例 + CDP 连接 + 冷启动边沿。冷启动由首个 conn 消费：先建说明页首 tab
     *  （--silent-launch 会吞掉命令行 URL 参数，必须显式 createTarget 才有这个 tab）。 */
    private conn;
    /** 说明页首 tab：createTarget 在无窗口时会连窗口一起建；后台开不抢焦。
     *  不进 poolTargets/this.tabs——sweep 与域收编都碰不到。失败不阻塞（纯展示件）。 */
    private createInfoTab;
    /** 同域串行化。close/idle 若排在 fetch 后面，重新检查时 lastUsedAt 已刷新，自然不会误关。 */
    private serialized;
    private touch;
    /** 窗口显隐：worker 冷启动最小化（无声基建），用户主动操作恢复前台。best-effort，失败不阻塞。 */
    private setWindowState;
    private targetInfo;
    /** 创建池化轻量页。优先 hidden target（不进 tab strip）；老浏览器/不支持时回退普通后台 tab。
     *  targetId 在返回前立即登记：此后任何中途失败都能被 sweep 收割，不会留无籍孤儿。 */
    private createPoolTarget;
    /** 关池属 target。只有确认关闭成功才移出 registry；失败保留，下轮 sweep 继续重试。 */
    private closePoolTarget;
    /** 临时 render tab 的关闭。render 中不登记，避免 sweep 把还在抓的页当孤儿；关闭失败才登记，
     *  让下一轮 sweep 收割这个确实已经完工但没收掉的页。 */
    private closeEphemeralTarget;
    /** 取/建某域的轻量页 tab，返回 attach 好的 sessionId。并发调用按 domain 去重。
     *  coldWindowState：冷启动时窗口怎么摆——worker 路径最小化，用户路径（activate）恢复前台。 */
    ensure(domain: string, coldWindowState?: 'minimized' | 'normal'): Promise<PageTab>;
    private ensure0;
    /** 等 target 落地到 match 的 URL（最多 8s）。失败不算致命——fetch 时再验 origin。 */
    private waitLoaded;
    /** tab 当前 location.origin 的 hostname；opaque origin（'null'）等解析失败 → undefined。 */
    private originHost;
    /** tab 漂出预期域 → navigate 回轻量页（watchdog 调用）。 */
    private resetIfDrifted;
    /** 在 tab 上下文执行表达式（awaitPromise）。超时由 cdp.call 计时（Runtime.evaluate 本身没有
     *  timeout 参数）；页内任务超时后仍在跑、结果被丢弃——对只读 fetch 无害。 */
    evalRaw<T = unknown>(sessionId: string, expression: string, timeoutMs?: number): Promise<{
        result?: {
            value?: T;
        };
    }>;
    /** 激活 tab 到前台（授权态：用户登录/过验证）。hidden 工作页不能展示，退回可见用户页。 */
    activate(domain: string): Promise<void>;
    /** 用户主动开一个前台页面（设置页「打开 Chrome」/授权 URL）——不走域白名单，用户的窗口用户作主。 */
    openPage(url: string): Promise<void>;
    /** 页面内 fetch：返回值交给调用方（adapter）判定非 JSON/挑战页。init 已由 service 层归一化。 */
    pageFetch(domain: string, url: string, init?: Record<string, unknown>): Promise<{
        status: number;
        body: string;
    }>;
    /**
     * 渲染档：开一个普通后台 tab 真导航到 url → 等 readyState=complete + waitMs 稳定 →
     * 取 outerHTML → finally 关闭。渲染需要正常 viewport/outerWindow 语义，不用 hidden target；
     * 临时 tab 的生命周期只有一次抓取，抓完即关。cookie/storage 仍在 profile 内保留。
     */
    renderPage(domain: string, url: string, opts?: {
        waitMs?: number;
    }): Promise<{
        status: number;
        html: string;
        url: string;
    }>;
    /** 域→tab 清单（watchdog/状态展示用）。 */
    domains(): string[];
    /** 显式释放某域的池 tab（站点禁用/删除/规则换域）。关闭失败也由 sweep 继续收尾。 */
    closeDomain(domain: string, reason?: string): Promise<boolean>;
    /** 巡检：实例活着、孤儿收割、死 tab 清理、idle 回收、URL 没漂（skipDrift 命中的域跳过——授权登录中）。 */
    sweep(): Promise<void>;
    close(): Promise<void>;
}
//# sourceMappingURL=tabs.d.ts.map