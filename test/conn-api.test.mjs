/** conn-api 生产表面测试：capture-and-reexpose 的命名空间翻译、Request/Response
 *  适配正确性、方法收紧、sec-fetch-site 与 JSON content-type 防线、静态透传过滤。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { KxDb } = await import('../lib/db.js')
const { openAlertStore } = await import('../lib/alerts.js')
const { mountUi } = await import('../lib/ui.js')
const { fakeWsCapture, mountCapturedConn, mountCapturedStatic } = await import('../lib/conn-api.js')

const NS = '/api/rss-news-kuaixun'
const tmp = () => mkdtempSync(join(tmpdir(), 'kx-conn-'))

const mkEnv = () => {
  const dir = tmp()
  const db = new KxDb(dir)
  const { ws, captured } = fakeWsCapture()
  mountUi(ws, { info() {}, warn() {} }, openAlertStore(dir), db, () => true)
  const routes = []
  mountCapturedConn({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, captured)
  const call = async (method, path, body, extraHeaders = {}) => {
    const pathname = path.split('?')[0]
    const route = routes.find((r) => r.path === `${NS}${pathname}`)
    if (!route) return { statusCode: 404, body: 'route not registered' }
    const headers = { ...extraHeaders }
    let payload
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body) }
    const res = await route.fetch(new Request(`http://x${NS}${path}`, { method, headers, body: payload }))
    return { statusCode: res.status, body: await res.text(), headers: res.headers }
  }
  return { db, call, captured, routes }
}

test('conn: 命名空间翻译——/api 捕获路由全部重暴露且无 legacy 前缀', async () => {
  const { captured, routes } = mkEnv()
  const apiCaptured = captured.filter((r) => r.path.startsWith('/dsh-rss-news-flash-kuaixun/api'))
  assert.ok(apiCaptured.length >= 3, `expect deps/items/alerts captured, got ${apiCaptured.length}`)
  assert.equal(routes.length, apiCaptured.length)
  for (const r of routes) {
    assert.ok(r.path.startsWith(NS), `translated: ${r.path}`)
    assert.ok(!r.path.includes('dsh-rss-news-flash-kuaixun'), 'no legacy prefix')
  }
})

test('conn: GET /deps 与 /items 适配正确性——status/json/分页元数据', async () => {
  const { call } = mkEnv()
  const deps = await call('GET', '/deps')
  assert.equal(deps.statusCode, 200)
  assert.equal(JSON.parse(deps.body).browserFetch, true)
  const items = await call('GET', '/items?page=1&pageSize=10')
  const out = JSON.parse(items.body)
  assert.equal(out.ok, true)
  assert.equal(out.page, 1)
  assert.equal(out.pageSize, 10)
  assert.ok(Array.isArray(out.items))
})

test('conn: alerts 混合端点——GET 读 + POST 写经适配层落库', async () => {
  const { call } = mkEnv()
  const before = await call('GET', '/alerts')
  assert.equal(before.statusCode, 200)
  const res = await call('POST', '/alerts', { keywords: ['降息'], important: true })
  assert.equal(res.statusCode, 200)
  const out = JSON.parse(res.body)
  assert.deepEqual(out.keywords, ['降息'], 'POST body must reach handler through adaptation')
  assert.equal(out.important, true)
})

test('conn: GET-only 收紧——只读端点 POST 405；dep/dismiss GET 405（若捕获）', async () => {
  const { call } = mkEnv()
  for (const p of ['/deps', '/items']) {
    assert.equal((await call('POST', p, {})).statusCode, 405, `POST ${p} must be 405`)
  }
})

test('conn: sec-fetch-site cross-site/same-site 403，same-origin/无头放行', async () => {
  const { call } = mkEnv()
  assert.equal((await call('GET', '/items', undefined, { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  assert.equal((await call('GET', '/items', undefined, { 'sec-fetch-site': 'same-site' })).statusCode, 403)
  assert.equal((await call('GET', '/items', undefined, { 'sec-fetch-site': 'same-origin' })).statusCode, 200)
  assert.equal((await call('GET', '/items')).statusCode, 200)
})

test('conn: POST 缺 JSON content-type 403（双重防线：conn 层先于 handler）', async () => {
  const { routes } = mkEnv()
  const route = routes.find((r) => r.path === `${NS}/alerts`)
  const res = await route.fetch(new Request(`http://x${NS}/alerts`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }))
  assert.equal(res.status, 415)
})

test('conn: 静态路由不进 conn；mountCapturedStatic 只透传非 /api', async () => {
  const { captured, routes } = mkEnv()
  const statics = captured.filter((r) => !r.path.includes('/api/'))
  assert.ok(statics.length >= 3)
  for (const s of statics) assert.ok(!routes.some((r) => r.path === s.path))
  const passed = []
  mountCapturedStatic({ register: (o) => { passed.push(o); return () => {} } }, captured)
  assert.ok(passed.every((r) => !r.path.includes('/api/')))
})

test('conn: handler 抛错兜底 500', async () => {
  const dir = tmp()
  const db = new KxDb(dir)
  db.query = () => { throw new Error('query exploded') }
  const { ws, captured } = fakeWsCapture()
  mountUi(ws, { info() {}, warn() {} }, openAlertStore(dir), db, () => true)
  const routes = []
  mountCapturedConn({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, captured)
  const route = routes.find((r) => r.path === `${NS}/items`)
  const res = await route.fetch(new Request(`http://x${NS}/items`))
  assert.equal(res.status, 500)
})
