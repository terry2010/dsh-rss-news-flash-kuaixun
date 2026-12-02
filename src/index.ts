/**
 * dsh-rss-news-flash-kuaixun 插件入口（私有包）。
 *
 * 契约（cordis bundle）：
 *  - name    'rss-news-flash-kuaixun'（cordis.patch.yml 里 id 必须一致）
 *  - inject  []（rndSources 走内部 ctx.inject 动态等待——主插件后装自动激活；
 *    缺席时 warn + /api/dep 路由指路，应用内 modal 由 lib/client.js 呈现）
 *  - apply   独立抓取管线（自有 fetcher/kv/轮询/SQLite）+ 提醒 + 视图注册
 *
 * 存储完全独立：条目/源定义/游标全在 companions/rss-news-flash-kuaixun/kuaixun.db，
 * 不进主插件 store.db。启动时调 rndSources.removeSources 清掉历史注入数据。
 * 仍消费 rndSources 的 notify（桌面通知）与 registerView（阅读器 tab）；
 * apiVersion≥2 时另经 registerBriefType 挂「快讯快报」条目供给器，
 * 让主插件快报产线（调度/AI概括/落盘/合并视图）直接吃 KxDb 窗口数据。
 *
 * browserFetch 为可选依赖（ctx.inject 动态）——装了 dsh-rss-news-browser-fetch 时
 * node fetch 失败的请求自动回落专用 Chrome 页面内 fetch；未装则纯 node。
 */

import { appendFileSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { MethodCtx, MethodHandler, RawItem, SourceDef } from 'dsh-rss-news-daily'

import { KxDb, resolveDataDir } from './db.js'
import { mountUi, type WebServerLike } from './ui.js'
import { fakeWsCapture, mountCapturedStatic, mountCapturedConn, type ConnectionLike } from './conn-api.js'
import { createAlerter, openAlertStore, type AlertItem } from './alerts.js'
import { briefDef, briefItems } from './brief.js'
import { hasService, markSeenMain, mountDepRoutes } from './dep-prompt.js'
import { similarTitle } from './similar.js'
import type { BrowserFetchLike } from './transport.js'
import { cls } from './methods/cls.js'
import { jin10 } from './methods/jin10.js'
import { wscn } from './methods/wscn.js'
import { eastmoney } from './methods/eastmoney.js'
import { ths } from './methods/ths.js'
import { sina } from './methods/sina.js'

export const name = 'rss-news-flash-kuaixun'
// 不静态 inject rndSources：主插件缺席时插件整个 PENDING 静默装死，用户无感知。
// 改为 apply 始终运行 + 内部 ctx.inject 待命——缺主插件打 warn 指路，
// 用户随后装上主插件时 cordis 自动解析 pending inject，本插件就地激活（自愈）。
export const inject: string[] = []

/** 源定义：method 名 = 'rss-news-flash-kuaixun:<方法>'，与下方 handlers 一一对应。 */
const sources = JSON.parse(
  readFileSync(new URL('./sources.flash.json', import.meta.url), 'utf8'),
) as { sources: SourceDef[] }

/** 声明给 browserFetch 的域并集（API 所在源，不是站点源）。 */
const DOMAINS = [
  'cls.cn', 'www.cls.cn',
  'jin10.com', 'www.jin10.com', 'flash-api.jin10.com',
  'awtmt.com', 'api-one-wscn.awtmt.com',
  'eastmoney.com', 'newsapi.eastmoney.com', 'np-weblist.eastmoney.com',
  '10jqka.com.cn', 'news.10jqka.com.cn',
  'sina.com.cn', 'zhibo.sina.com.cn',
]

/** 抓取周期：六源都是轻量 JSON/列表端点，60s 一轮足够快讯时效 */
const POLL_MS = 60_000

type FeedSourceLike = Parameters<MethodHandler>[0]

export function apply(ctx: Context) {
  const log = ctx.logger('kuaixun')
  // 依赖提示路由无条件挂——webServer 是宿主服务，与 rndSources 无关；
  // 客户端 modal 按 GET /api/dep 的 mainPresent/kind/prompted 自行决策。
  ctx.inject(['webServer'], (c) => {
    const { ws: fake, captured } = fakeWsCapture()
    mountDepRoutes(fake as never, ctx, log, resolveDataDir())
    c.effect(() => mountCapturedStatic((c as unknown as { webServer: WebServerLike }).webServer, captured))
  })
  ctx.inject(['connection'], (c) => {
    const conn = (c as unknown as { connection?: ConnectionLike }).connection
    if (!conn) return
    const { ws: fake, captured } = fakeWsCapture()
    mountDepRoutes(fake as never, ctx, log, resolveDataDir())
    c.effect(() => mountCapturedConn(conn, captured))
  })
  if (!hasService(ctx, 'rndSources')) {
    log.warn('rss-news-flash-kuaixun 依赖主插件 dsh-rss-news-daily（rndSources 服务）：请先安装主插件；装上后本插件自动激活，无需重装')
  }
  // inject 声明挂在回调的子 ctx 上——bootstrap 必须用 c 才能访问 rndSources
  ctx.inject(['rndSources'], (c) => { void bootstrap(c, log).catch((e) => log.warn(`bootstrap failed (plugin inert, host unaffected): ${(e as Error).message}`)) })
}

async function bootstrap(ctx: Context, log: ReturnType<Context['logger']>) {
  markSeenMain()
  if (ctx.rndSources.apiVersion < 1) {
    log.warn('rndSources apiVersion < 1; kuaixun inert (upgrade dsh-rss-news-daily)')
    return
  }
  // 运行时值必须动态加载：顶层静态 import 会让主插件升级窗口（包已删未装）里
  // 本插件模块本身加载失败，宿主升级校验因此报错中止（2026-12-01 实锤事故）。
  // type-only import 被 tsc 擦除不构成运行时依赖；到这里 rndSources 服务已在场。
  const daily = await import('dsh-rss-news-daily').catch(() => undefined)
  if (!daily) {
    log.warn('dsh-rss-news-daily 包文件暂缺（升级中？）——kuaixun 保持惰性，主插件恢复后自动激活')
    return
  }
  let bf: BrowserFetchLike | undefined
  ctx.inject(['browserFetch'], (c) => {
    bf = (c as unknown as { browserFetch: BrowserFetchLike }).browserFetch
    bf.declareDomains(name, DOMAINS)
    log.info('browserFetch attached: node-first with browser fallback enabled')
    // 依赖禁用/卸载时 cordis dispose 本回调上下文——置空引用（同 zhuikan）：死服务不再被调
    c.effect(() => () => { bf = undefined; log.info('browserFetch detached: pure node transport') }, 'kuaixun: bf detach')
  })
  const get = () => bf

  // ---- 独立存储 + 自有抓取管线 ----
  const db = new KxDb()
  const alerts = openAlertStore()
  // 多源检测：新条目 ±3h 内是否已有其它源报道同一事件（标题相似度同前端聚类）
  const findMulti = (it: AlertItem): string[] => {
    if (!it.sourceId) return [] // 缺 sourceId 无法排除自身——宁可不报也不错报
    const t = Date.parse(it.publishedAt || it.fetchedAt || '')
    if (!Number.isFinite(t)) return []
    const after = new Date(t - 3 * 3600e3).toISOString()
    const before = new Date(t + 3 * 3600e3).toISOString()
    const out: string[] = []
    for (const d of sources.sources) {
      if (d.url === it.sourceId) continue
      const r = db.query({ source: d.url, after, before, pageSize: 50, sort: 'published' })
      if (r.items.some((c) => similarTitle(it.title, c.title))) out.push(d.title)
    }
    return out
  }
  // 告警发射台账：每条一行 jsonl——用户/诊断可查「到底发没发、发的什么」（保留最近 200 条）
  const fireLogFile = join(resolveDataDir(), 'alerts-fire.jsonl')
  const recordFire = (body: string) => {
    try {
      appendFileSync(fireLogFile, JSON.stringify({ at: new Date().toISOString(), body }) + '\n')
      const st = statSync(fireLogFile)
      if (st.size > 64 * 1024) {
        const lines = readFileSync(fireLogFile, 'utf8').split('\n').filter(Boolean).slice(-200)
        writeFileSync(fireLogFile, lines.join('\n') + '\n')
      }
    } catch { /* 台账失败不影响告警 */ }
  }
  const alerter = createAlerter({
    store: alerts,
    notify: (t, b, p) => ctx.rndSources.notify(t, b, p),
    findMulti,
    log,
    fired: recordFire,
  })
  // 主插件策略 fetcher（SSRF/超时/大小限制）；proxy 沿用主插件缺省（伴随插件拿不到 prefs）
  const fetcher = daily.createFetcher({ timeoutMs: 12_000, retries: 1 })

  const handlers = new Map<string, MethodHandler>([
    ['rss-news-flash-kuaixun:cls-telegraph', cls(get)],
    ['rss-news-flash-kuaixun:jin10-flash', jin10(get)],
    ['rss-news-flash-kuaixun:wscn-lives', wscn(get)],
    ['rss-news-flash-kuaixun:em-ajax', eastmoney(get)],
    ['rss-news-flash-kuaixun:ths-push', ths(get)],
    ['rss-news-flash-kuaixun:sina-zhibo', sina(get)],
  ])
  const feedSrc = (d: SourceDef): FeedSourceLike => ({
    id: d.url, url: d.url, title: d.title, category: d.category ?? '快讯',
    tier: d.tier ?? 1, lang: d.lang ?? 'zh', method: d.method ?? '',
    enabled: d.enabled !== false, builtin: false, provider: name, weight: 1,
    summarize: false, stream: true, addedAt: '', cooldownHours: d.cooldownHours,
    health: { ok: 0, fail: 0, failStreak: 0 },
  }) as FeedSourceLike
  const mctx = (d: SourceDef): MethodCtx => ({
    fetch: fetcher, log, signal: undefined, kv: db.kv(d.url),
  })

  // 失败退避：源连续失败按 2^n×60s 拉长间隔（≤30min），成功即复位——
  // 挂掉的源不再每分钟白打一次，恢复后自动回常速
  const backoff = new Map<string, { streak: number; nextAt: number }>()
  const BACKOFF_CAP = 30 * 60_000

  let running = false
  const poll = async () => {
    if (running) return
    running = true
    try {
      // 各源新条目先全部入库，再统一过提醒——同批跨源报道才能互相命中「多源」
      const batch: AlertItem[] = []
      const rs = await Promise.allSettled(sources.sources.map(async (d) => {
        const bo = backoff.get(d.url)
        if (bo && Date.now() < bo.nextAt) return
        const h = handlers.get(d.method ?? '')
        if (!h) { log.warn(`no handler for ${d.method}`); return }
        let items: RawItem[]
        try {
          items = await h(feedSrc(d), mctx(d))
        } catch (e) {
          const streak = (bo?.streak ?? 0) + 1
          const delay = Math.min(POLL_MS * 2 ** streak, BACKOFF_CAP)
          backoff.set(d.url, { streak, nextAt: Date.now() + delay })
          log.warn(`${d.title} fetch failed ×${streak}，${Math.round(delay / 60000)}min 后重试: ${(e as Error).message}`)
          return
        }
        if (bo?.streak) log.info(`${d.title} recovered after ${bo.streak} failure(s)`)
        backoff.delete(d.url)
        const fresh = db.insert(d.url, items)
        if (!db.baseline(d.url)) { db.markBaseline(d.url); return } // 首跑基线：只入库不告警
        for (const it of fresh) {
          batch.push({
            src: d.title, sourceId: d.url, title: it.title, content: it.content,
            publishedAt: it.publishedAt, fetchedAt: it.fetchedAt, hot: it.hot === 1,
          })
        }
      }))
      // 入库/基线异常（含 dispose 在途撞上 db 已关）——记日志下轮再来，不静默
      for (const r of rs) {
        if (r.status === 'rejected') log.warn(`poll task failed: ${(r.reason as Error)?.message ?? String(r.reason)}`)
      }
      alerter.check(batch)
    } catch (e) {
      // 兜底：告警/库层面异常绝不外溢成 unhandledRejection（void poll() 无人接）
      log.warn(`poll round failed: ${(e as Error).message}`)
    } finally { running = false }
  }

  // 历史清理：早期版本把六源注入主库（sources+items+methodState）——转独立存储后清掉；
  // 'news-kuaixun' 为改名前 provider（0.1.0 前），旧源行的 method 不换名会残留 unknown method
  for (const p of [name, 'news-kuaixun']) {
    void ctx.rndSources.removeSources(p).then((n) => {
      if (n) log.info(`cleaned ${n} legacy source(s) + items from main store (provider=${p})`)
    }).catch((e) => log.warn(`legacy cleanup failed for ${p}: ${(e as Error).message}`))
  }

  void poll()
  const timer = setInterval(() => { void poll() }, POLL_MS)
  timer.unref?.()

  // 阅读器「快讯」tab：ticker 视图（密排时序流，数据走本插件 /api/items）
  ctx.rndSources.registerView(name, { id: 'kuaixun', title: '快讯', url: '/dsh-rss-news-flash-kuaixun/' })

  // 「快讯快报」类型：条目供给器挂 KxDb 窗口——调度/AI概括/落盘/合并视图/通知全走主插件产线
  if (ctx.rndSources.apiVersion >= 2) {
    ctx.rndSources.registerBriefType(name, briefDef(sources.sources), { items: async (since) => briefItems(db, since) })
  } else {
    log.warn('rndSources apiVersion < 2: 快讯快报未注册（升级 dsh-rss-news-daily）')
  }
  ctx.inject(['webServer'], (c) => {
    const { ws: fake, captured } = fakeWsCapture()
    mountUi(fake as never, log, alerts, db, () => hasService(ctx, 'browserFetch'))
    c.effect(() => mountCapturedStatic((c as unknown as { webServer: WebServerLike }).webServer, captured))
  })
  ctx.inject(['connection'], (c) => {
    const conn = (c as unknown as { connection?: ConnectionLike }).connection
    if (!conn) return
    const { ws: fake, captured } = fakeWsCapture()
    mountUi(fake as never, log, alerts, db, () => hasService(ctx, 'browserFetch'))
    c.effect(() => mountCapturedConn(conn, captured))
  })
  ctx.effect(() => () => {
    clearInterval(timer)
    alerter.dispose()
    db.close()
  })
  log.info(`kuaixun: independent pipeline, ${sources.sources.length} sources @${POLL_MS / 1000}s, db=${resolveDataDir()}`)
}
