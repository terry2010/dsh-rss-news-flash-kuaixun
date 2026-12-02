/**
 * 快讯视图挂载：静态 ticker 页 /dsh-rss-news-flash-kuaixun/。
 * 条目读本插件独立库 /api/rss-news-kuaixun/items（认证 conn 面）。
 * 与主插件/browser-fetch 同一套 webServer 路由惯例（kind + sameSite 防护）。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseKeywords, type AlertFlags, type AlertStore } from './alerts.js'
import type { KxDb } from './db.js'

const BASE = '/dsh-rss-news-flash-kuaixun'

interface Req {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  on(event: 'data', cb: (chunk: Buffer | string) => void): unknown
  on(event: 'end', cb: () => void): unknown
}
interface Res {
  statusCode: number
  setHeader(k: string, v: string): void
  end(b?: string | Buffer): void
}
export interface WebServerLike {
  register(opts: { kind: string; path: string; handler: (req: Req, res: Res) => void }): () => void
}
type Log = { info(msg: string): void }

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

function sameSite(req: Req): boolean {
  return String(req.headers?.['sec-fetch-site'] || '').toLowerCase() !== 'cross-site'
}

// webDir 惰性缓存+兜底：宿主热重载可能产出 import.meta.url 残缺的僵尸模块实例——降级 500 而非穿透崩宿主
let cachedWebDir: string | null | undefined
function webDirOf(): string | null {
  if (cachedWebDir !== undefined) return cachedWebDir
  try { cachedWebDir = join(fileURLToPath(new URL('.', import.meta.url)), 'web') } catch { cachedWebDir = null }
  return cachedWebDir
}
async function serveStatic(res: Res, rel: string): Promise<void> {
  const webDir = webDirOf()
  if (!webDir) { res.statusCode = 500; res.end('static unavailable: hot-reload instance, restart required'); return }
  const safe = rel.split('?')[0].replace(/^\/+|\.{2,}/g, '') || 'index.html'
  const file = join(webDir, safe)
  try {
    const body = await readFile(file)
    res.statusCode = 200
    res.setHeader('content-type', MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream')
    res.end(body)
  } catch {
    res.statusCode = 404
    res.end('not found')
  }
}

function readBody(req: Req): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = ''
    req.on('data', (c) => { s += c; if (s.length > 8192) reject(new Error('body too large')) })
    req.on('end', () => resolve(s))
  })
}

const json = (res: Res, code: number, body: unknown) => {
  res.statusCode = code
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

/** 注册 ticker 页路由 + 条目/提醒 API；返回 disposer。MOUNT 于 ctx.inject(['webServer']) 内调用。
 *  hasBf 探测可选依赖 browserFetch 是否在场（默认不在）——设置页据此提示安装。 */
export function mountUi(ws: WebServerLike, log: Log, alerts: AlertStore, db: KxDb, hasBf: () => boolean = () => false): () => void {
  const guard = (fn: (req: Req, res: Res) => void | Promise<void>) => (req: Req, res: Res): Promise<void> => {
    if (!sameSite(req)) { res.statusCode = 403; res.end('forbidden'); return Promise.resolve() }
    // .then 包装：fn 同步抛错发生在 Promise.resolve 求值之前会穿透——统一转 rejection 进 catch
    return Promise.resolve().then(() => fn(req, res)).catch(() => { res.statusCode = 500; res.end('error') })
  }
  const disposers = [
    ws.register({ kind: 'exact', path: `${BASE}/`, handler: guard((_q, r) => serveStatic(r, 'index.html')) }),
    ws.register({ kind: 'exact', path: BASE, handler: guard((_q, r) => serveStatic(r, 'index.html')) }),
    ws.register({ kind: 'prefix', path: `${BASE}/web`, handler: guard((q, r) => serveStatic(r, (q.url || '').replace(`${BASE}/web/`, ''))) }),

    // 可选依赖探测：设置页据此提示安装 browser-fetch（缺它部分源断供，见 README#browser-fetch）
    ws.register({
      kind: 'exact', path: `${BASE}/api/deps`,
      handler: guard((_q, res) => json(res, 200, { browserFetch: hasBf() })),
    }),
    // 条目查询：source/q/after/before/sort/page/pageSize——参数口径对齐主插件 /api/items
    ws.register({
      kind: 'exact', path: `${BASE}/api/items`,
      handler: guard((req, res) => {
        const u = new URL(req.url || '', 'http://x')
        const sp = u.searchParams
        const page = Math.max(1, Number(sp.get('page')) || 1)
        const pageSize = Math.min(100, Math.max(1, Number(sp.get('pageSize')) || 50))
        const r = db.query({
          source: sp.get('source') || undefined,
          q: (sp.get('q') || '').toLowerCase() || undefined,
          after: sp.get('after') || undefined,
          before: sp.get('before') || undefined,
          sort: sp.get('sort') || undefined,
          page, pageSize,
        })
        const items = r.items.map((it) => ({
          id: it.id, sourceId: it.sourceId, title: it.title, link: it.link,
          summary: it.summary, content: it.content,
          publishedAt: it.publishedAt, fetchedAt: it.fetchedAt,
          state: { hot: it.hot === 1 }, tags: it.tags, market: it.market,
        }))
        json(res, 200, { ok: true, total: r.total, page, pageSize, items })
      }),
    }),
    // 提醒配置：GET 读全量 {keywords,keyword,important,multi}；
    // POST 部分更新——字段缺省不动（关开关不会清关键字，词只有用户能删）；
    // 要求 JSON content-type：非简单请求跨站过不了 preflight，与 dep dismiss 同一 CSRF 口径
    ws.register({
      kind: 'exact', path: `${BASE}/api/alerts`,
      handler: guard(async (req, res) => {
        if (req.method === 'GET') {
          const c = alerts.config()
          return json(res, 200, { keywords: c.keywords, keyword: c.keyword, important: c.important, multi: c.multi })
        }
        if (req.method === 'POST') {
          const ct = String(req.headers?.['content-type'] || '')
          if (!ct.includes('application/json')) return json(res, 403, { error: 'json content-type required' })
          const body = JSON.parse((await readBody(req)) || '{}') as {
            keywords?: unknown; keyword?: unknown; important?: unknown; multi?: unknown
          }
          if (body.keywords !== undefined) {
            const kws = parseKeywords(
              Array.isArray(body.keywords) ? (body.keywords as string[]).join(' ') : String(body.keywords ?? ''),
            )
            alerts.setKeywords(kws)
            log.info(`alerts: ${kws.length} keyword(s) saved`)
          }
          const flags: Partial<AlertFlags> = {}
          if (typeof body.keyword === 'boolean') flags.keyword = body.keyword
          if (typeof body.important === 'boolean') flags.important = body.important
          if (typeof body.multi === 'boolean') flags.multi = body.multi
          if (Object.keys(flags).length) alerts.setFlags(flags)
          const c = alerts.config()
          return json(res, 200, { keywords: c.keywords, keyword: c.keyword, important: c.important, multi: c.multi })
        }
        json(res, 405, { error: 'method not allowed' })
      }),
    }),
  ]
  log.info('kuaixun ticker page mounted')
  return () => { for (const d of disposers) d() }
}
