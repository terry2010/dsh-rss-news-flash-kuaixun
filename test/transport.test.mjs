/** transport.js：node 优先/browser 回落的传输矩阵 + 挑战页判定。全 mock 无网络。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { getDoc, looksLikeChallenge, markAuth } = await import('../lib/transport.js')

const mkCtx = (result) => ({ fetch: async () => result, signal: AbortSignal.timeout(1000) })
const okDoc = { url: 'https://x', status: 200, body: '<html/>' }
const failDoc = { error: 'net down' }
const mkBf = (impl) => ({
  fetch: impl ?? (async () => ({ status: 200, body: 'browser-body' })),
  declareDomains() {}, markAuthRequired() {},
})

test('transport: node 成功直回不碰 browser', async () => {
  let bfHit = false
  const bf = mkBf(async () => { bfHit = true; return { status: 200, body: 'b' } })
  const doc = await getDoc(mkCtx(okDoc), bf, 'x.com', 'https://x')
  assert.equal(doc.status, 200)
  assert.equal(bfHit, false)
})

test('transport: node 失败 + browser 在 → 回落 browser 结果', async () => {
  const doc = await getDoc(mkCtx(failDoc), mkBf(), 'x.com', 'https://x')
  assert.equal(doc.body, 'browser-body')
  assert.equal(doc.status, 200)
})

test('transport: node 失败 + 无 browser → 透传 node 原始错误', async () => {
  const doc = await getDoc(mkCtx(failDoc), undefined, 'x.com', 'https://x')
  assert.equal(doc.error, 'net down')
})

test('transport: node 失败 + browser 也挂 → 回 node 原始错误（更准）', async () => {
  const bf = mkBf(async () => { throw new Error('browser dead') })
  const doc = await getDoc(mkCtx(failDoc), bf, 'x.com', 'https://x')
  assert.equal(doc.error, 'net down')
})

test('transport: preferBrowser——browser 优先成功不碰 node；browser 挂回落 node', async () => {
  let nodeHit = false
  const ctx = { fetch: async () => { nodeHit = true; return okDoc }, signal: AbortSignal.timeout(1000) }
  const doc = await getDoc(ctx, mkBf(), 'x.com', 'https://x', { preferBrowser: true })
  assert.equal(doc.body, 'browser-body')
  assert.equal(nodeHit, false)
  // browser 挂 → node
  const bf2 = mkBf(async () => { throw new Error('dead') })
  const doc2 = await getDoc(ctx, bf2, 'x.com', 'https://x', { preferBrowser: true })
  assert.equal(doc2.status, 200)
  assert.equal(nodeHit, true)
  // preferBrowser 但无 bf → node 路径
  const doc3 = await getDoc(mkCtx(okDoc), undefined, 'x.com', 'https://x', { preferBrowser: true })
  assert.equal(doc3.status, 200)
})

test('transport: looksLikeChallenge——状态码与正文双通道', async () => {
  assert.equal(looksLikeChallenge('', 401), true)
  assert.equal(looksLikeChallenge('', 403), true)
  assert.equal(looksLikeChallenge('', 429), true)
  assert.equal(looksLikeChallenge('normal page', 200), false)
  assert.equal(looksLikeChallenge('请完成安全验证后继续', 200), true)
  assert.equal(looksLikeChallenge('captcha required', 200), true)
  // 只扫前 2000 字符
  assert.equal(looksLikeChallenge('x'.repeat(3000) + 'captcha', 200), false)
})

test('transport: markAuth 代理到 bf；bf 缺席安全无操作', async () => {
  let marked = null
  const bf = { markAuthRequired: (d, on) => { marked = { d, on } } }
  markAuth(bf, 'x.com', true)
  assert.deepEqual(marked, { d: 'x.com', on: true })
  assert.doesNotThrow(() => markAuth(undefined, 'x.com'))
  assert.doesNotThrow(() => markAuth({}, 'x.com')) // 无 markAuthRequired 方法
})
