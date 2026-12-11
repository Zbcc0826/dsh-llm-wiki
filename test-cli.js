/**
 * 独立 CLI 与 OpenAI 兼容适配器。不访问真实模型，不读本机密钥。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { extractJson, completeCompatible, MODEL } from './llm.js'
import { writePage } from './pages.js'
import { runCli } from './cli.js'

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url))
const LOCK_TTL_MS = 10 * 60 * 1000

/** 子进程只继承测试显式给出的环境，避免带上本机密钥或用户目录。 */
function runProcess(args, env = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'wiki-home-'))
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: home,
        TMPDIR: tmpdir(),
        LANG: 'C',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code, signal) => {
      let json = null
      let parseError = null
      try { json = JSON.parse(stdout) } catch (error) { parseError = error }
      resolve({ code, signal, stdout, stderr, json, parseError, home })
    })
  })
}

function assertJsonLine(result) {
  assert.equal(result.parseError, null, result.stdout)
  assert.equal(result.stdout.trim().split('\n').length, 1)
  assert.equal(result.stderr, '')
  assert.equal(typeof result.json.message, 'string')
  assert.equal(result.json.message.length > 0, true)
}

function tempRoot() {
  return mkdtempSync(path.join(tmpdir(), 'wiki-root-'))
}

async function initRoot() {
  const root = tempRoot()
  const result = await runProcess(['init'], { LLM_WIKI_ROOT: root })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return { root, result }
}

/** 本地回环，只应答测试自己构造的补丁。 */
function listen(handler) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : {}
    const record = { url: req.url, method: req.method, headers: req.headers, body }
    requests.push(record)
    const outcome = await handler(record)
    if (!outcome) return
    res.writeHead(outcome.status ?? 200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(outcome.json ?? {}))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        requests,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close() {
          server.closeAllConnections?.()
          return new Promise((done) => server.close(() => done()))
        },
      })
    })
  })
}

function llmEnv(root, baseUrl, extra = {}) {
  return {
    LLM_WIKI_ROOT: root,
    WIKI_OPENAI_BASE_URL: baseUrl,
    WIKI_OPENAI_MODEL: 'wiki-test-model',
    WIKI_OPENAI_API_KEY: 'test-loop-token',
    ...extra,
  }
}

function systemText(body) {
  const message = (body.messages ?? []).find((item) => item.role === 'system')
  return typeof message?.content === 'string' ? message.content : ''
}

function hashFrom(body) {
  for (const message of [...(body.messages ?? [])].reverse()) {
    if (typeof message.content !== 'string') continue
    try {
      const parsed = JSON.parse(message.content)
      if (typeof parsed.hash === 'string') return parsed.hash
    } catch {
      // 修复轮次的提示不是 JSON。
    }
  }
  return ''
}

test('extractJson 先剥代码围栏，多个对象时优先 pages 或 answer', () => {
  assert.equal(MODEL, 'deepseek-v4-flash')
  assert.equal(extractJson('前文 {"a":1} 后文').a, 1)
  assert.equal(extractJson('{"a":'), null)
  assert.equal(extractJson('```json\n{"a":1}\n```').a, 1)
  assert.equal(extractJson('{"a":"{"}').a, '{')
  assert.deepEqual(extractJson('{"a":1} {"pages":[{"k":1}],"summary":"s"}').pages, [{ k: 1 }])
  assert.equal(extractJson('{"note":true} {"answer":"东"}').answer, '东')
  const fenced = '说明\n```json\n{"note":1}\n```\n{"pages":[1],"summary":"x"}'
  assert.deepEqual(extractJson(fenced).pages, [1])
})

test('completeCompatible 默认不发 thinking，并兼容文本块、截断和鉴权失败', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers })
    const asked = calls.at(-1).body
    if (asked.probe === 'array') {
      return Response.json({
        model: 'array-model',
        choices: [{
          finish_reason: 'stop',
          message: { content: [{ type: 'text', text: '{"a":' }, { type: 'reasoning', text: '不要交给解析' }, { type: 'text', text: '1}' }] },
        }],
      })
    }
    if (asked.probe === 'leak') {
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: '机密推理过程' } }],
      })
    }
    if (asked.probe === 'length') {
      return Response.json({
        choices: [{ finish_reason: 'length', message: { content: '半截' } }],
      })
    }
    if (asked.probe === 'max') {
      return Response.json({
        choices: [{ finish_reason: 'max_tokens', message: { content: '半截' } }],
      })
    }
    if (asked.probe === 'empty') {
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '  ' } }] })
    }
    if (asked.probe === '401') {
      return new Response('denied test-loop-token', { status: 401 })
    }
    if (asked.probe === '403') {
      return new Response('forbidden test-loop-token', { status: 403 })
    }
    if (asked.probe === 'abort') {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
    return Response.json({
      model: 'wiki-test-model',
      choices: [{ finish_reason: 'stop', message: { content: 'ok-text' } }],
    })
  }
  const base = { fetch: fetchImpl, baseUrl: 'https://example.test/v1/', model: 'wiki-test-model', key: 'test-loop-token' }
  const plain = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, maxTokens: 8192 })
  assert.equal(plain.ok, true)
  assert.equal(plain.text, 'ok-text')
  assert.equal(plain.model, 'wiki-test-model')
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions')
  assert.equal(Object.hasOwn(calls[0].body, 'thinking'), false)
  assert.equal(Object.hasOwn(calls[0].body, 'stream'), false)
  assert.equal(calls[0].body.max_tokens, 8192)
  assert.equal(calls[0].body.temperature, 0)
  assert.equal(calls[0].headers.Authorization, 'Bearer test-loop-token')

  const extra = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { top_p: 0.2 } })
  assert.equal(extra.ok, true)
  assert.equal(calls[1].body.top_p, 0.2)
  assert.equal(calls[1].body.temperature, 0)
  assert.equal(Object.hasOwn(calls[1].body, 'thinking'), false)

  const blocks = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: 'array' } })
  assert.equal(blocks.ok, true)
  assert.equal(blocks.text, '{"a":1}')
  assert.equal(blocks.text.includes('不要交给解析'), false)

  const leaked = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: 'leak' } })
  assert.equal(leaked.ok, false)
  assert.equal(leaked.code, 'THINKING_LEAKED')
  assert.equal(JSON.stringify(leaked).includes('机密推理过程'), false)

  const length = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: 'length' } })
  assert.equal(length.code, 'INCOMPLETE')
  assert.equal(length.text, undefined)
  const maxTokens = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: 'max' } })
  assert.equal(maxTokens.code, 'INCOMPLETE')
  const empty = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: 'empty' } })
  assert.equal(empty.code, 'EMPTY_MODEL')
  const denied = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: '401' } })
  assert.equal(denied.code, 'UPSTREAM')
  assert.equal(denied.status, 401)
  assert.equal(denied.message.includes('test-loop-token'), false)
  assert.match(denied.message, /401/)
  assert.match(denied.message, /[\u4e00-\u9fff]/)
  const forbidden = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: '403' } })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.message.includes('test-loop-token'), false)
  const aborted = await completeCompatible([{ role: 'user', content: 'hi' }], { ...base, extraBody: { probe: 'abort' } })
  assert.equal(aborted.code, 'TIMEOUT')
  const missing = await completeCompatible([{ role: 'user', content: 'hi' }], { fetch: fetchImpl })
  assert.equal(missing.code, 'NEED_LLM_CONFIG')
})

test('completeCompatible 把回环超时记为 TIMEOUT', async () => {
  const server = createServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const result = await completeCompatible([{ role: 'user', content: 'hi' }], {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'wiki-test-model',
      key: 'test-loop-token',
      timeoutMs: 200,
    })
    assert.equal(result.code, 'TIMEOUT')
    assert.match(result.message, /超时/)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('未设置 LLM_WIKI_ROOT 时退出 2，且不回退到 ~/.dsh/llm-wiki', async () => {
  const result = await runProcess(['status'])
  assertJsonLine(result)
  assert.equal(result.code, 2)
  assert.equal(result.json.ok, false)
  assert.equal(result.json.command, 'status')
  assert.equal(result.json.code, 'NEED_WIKI_ROOT')
  assert.match(result.json.message, /LLM_WIKI_ROOT/)
  assert.equal(existsSync(path.join(result.home, '.dsh', 'llm-wiki')), false)
  rmSync(result.home, { recursive: true, force: true })
})

test('未初始化的只读命令不创建目录', async () => {
  const missing = path.join(tmpdir(), `wiki-missing-${process.pid}-${Date.now()}`)
  const absent = await runProcess(['status'], { LLM_WIKI_ROOT: missing })
  assertJsonLine(absent)
  assert.equal(absent.code, 2)
  assert.equal(absent.json.code, 'NOT_INITIALIZED')
  assert.equal(existsSync(missing), false)

  const root = tempRoot()
  writeFileSync(path.join(root, 'note.txt'), 'keep')
  const before = readdirSync(root)
  const present = await runProcess(['parsers'], { LLM_WIKI_ROOT: root })
  assert.equal(present.json.code, 'NOT_INITIALIZED')
  assert.deepEqual(readdirSync(root), before)
  rmSync(root, { recursive: true, force: true })
  rmSync(absent.home, { recursive: true, force: true })
  rmSync(present.home, { recursive: true, force: true })
})

test('init 幂等，并保留已有图式', async () => {
  const { root, result } = await initRoot()
  assertJsonLine(result)
  assert.equal(result.json.command, 'init')
  assert.equal(result.json.code, null)
  for (const rel of ['raw', 'pages', 'schema.md', 'index.md', 'log.md']) {
    assert.equal(existsSync(path.join(root, rel)), true, rel)
  }
  for (const kind of ['source', 'entity', 'event', 'concept', 'query']) {
    assert.equal(statSync(path.join(root, 'pages', kind)).isDirectory(), true)
  }
  writeFileSync(path.join(root, 'schema.md'), '人改过的图式\n')
  const again = await runProcess(['init'], { LLM_WIKI_ROOT: root })
  assert.equal(again.code, 0)
  assert.equal(readFileSync(path.join(root, 'schema.md'), 'utf8'), '人改过的图式\n')
  rmSync(root, { recursive: true, force: true })
  rmSync(result.home, { recursive: true, force: true })
  rmSync(again.home, { recursive: true, force: true })
})

test('status、parsers、read、graph 只读且不需要模型', async () => {
  const { root } = await initRoot()
  writePage(root, {
    kind: 'entity', slug: 'ann', title: 'Ann', summary: '人', body: 'Ann 在公司工作。',
    relations: ['works-for entity/acme'], sources: [], cites: [], contradicts: [], aliases: ['安妮'], claims: [],
  })
  writePage(root, {
    kind: 'entity', slug: 'acme', title: 'Acme', summary: '公司', body: 'Acme 是公司。',
    sources: [], cites: [], contradicts: [], aliases: [], claims: [],
  })
  const status = await runProcess(['status'], { LLM_WIKI_ROOT: root })
  assertJsonLine(status)
  assert.equal(status.code, 0)
  assert.equal(status.json.code, null)
  assert.equal(status.json.pages, 2)
  assert.ok(Array.isArray(status.json.orphans))
  assert.ok(status.json.parsers.some((item) => item.id === 'plain'))
  assert.ok(Array.isArray(status.json.recent))

  const parsers = await runProcess(['parsers'], { LLM_WIKI_ROOT: root })
  assert.equal(parsers.code, 0)
  assert.ok(parsers.json.external.some((item) => item.family === 'pdf' && item.ready === false))

  const page = await runProcess(['read', '--slug', 'entity/ann'], { LLM_WIKI_ROOT: root })
  assert.equal(page.code, 0)
  assert.equal(page.json.page.title, 'Ann')
  const missing = await runProcess(['read', '--slug', 'entity/missing'], { LLM_WIKI_ROOT: root })
  assert.equal(missing.code, 4)
  assert.equal(missing.json.code, 'MISSING')
  const needSlug = await runProcess(['read'], { LLM_WIKI_ROOT: root })
  assert.equal(needSlug.code, 2)
  assert.equal(needSlug.json.code, 'NEED_SLUG')

  const graph = await runProcess(['graph', '--start', 'entity/ann', '--hops', '1'], { LLM_WIKI_ROOT: root })
  assert.equal(graph.code, 0)
  assert.equal(graph.json.nodes.some((node) => node.id === 'entity/acme'), true)
  const hops = await runProcess(['graph', '--start', 'entity/ann', '--hops', '9'], { LLM_WIKI_ROOT: root })
  assert.equal(hops.code, 2)
  assert.equal(hops.json.code, 'BAD_HOPS')
  const predicate = await runProcess(['graph', '--start', 'Ann', '--predicate', 'Bad'], { LLM_WIKI_ROOT: root })
  assert.equal(predicate.code, 2)
  assert.equal(predicate.json.code, 'BAD_PREDICATE')
  const needStart = await runProcess(['graph'], { LLM_WIKI_ROOT: root })
  assert.equal(needStart.code, 2)
  assert.equal(needStart.json.code, 'NEED_START')
  rmSync(root, { recursive: true, force: true })
})

test('retrieve 不调用对话模型，命中带正文片段，向量失败仍成功', async () => {
  const { root } = await initRoot()
  const long = `证据起点${'甲'.repeat(2000)}`
  writePage(root, {
    kind: 'source', slug: 'story', title: '故事', summary: '楼梯', body: long, partial: true,
    sources: [], cites: [], contradicts: ['source/other'], aliases: [], claims: [],
  })
  writePage(root, {
    kind: 'source', slug: 'other', title: '另一面', summary: '相反', body: '另一面说证据起点在西侧。', partial: false,
    sources: [], cites: [], contradicts: ['source/story'], aliases: [], claims: [],
  })
  const server = await listen(() => ({ json: { choices: [{ message: { content: '不应调用' }, finish_reason: 'stop' }] } }))
  try {
    const found = await runProcess(
      ['retrieve', '--question', '证据起点在哪里', '--no-embed', '--k', '4'],
      llmEnv(root, server.baseUrl),
    )
    assertJsonLine(found)
    assert.equal(found.code, 0)
    assert.equal(found.json.ok, true)
    assert.equal(found.json.embedding, 'off')
    assert.equal(server.requests.length, 0)
    assert.equal(existsSync(path.join(root, '.cache')), false)
    assert.ok(found.json.hits.length > 0)
    for (const hit of found.json.hits) {
      assert.deepEqual(Object.keys(hit).sort(), ['conflict', 'id', 'page', 'partial', 'score', 'text'])
      assert.equal(typeof hit.score, 'number')
      assert.equal(typeof hit.conflict, 'boolean')
      assert.equal(typeof hit.partial, 'boolean')
      assert.equal(hit.text.length <= 700, true)
    }
    const story = found.json.hits.find((hit) => hit.page === 'source/story')
    assert.ok(story)
    assert.equal(story.partial, true)
    assert.equal(story.text.includes('证据起点'), true)
    assert.equal(story.text.length, 700)
    assert.equal(found.json.hits.some((hit) => hit.conflict === true), true)

    const badK = await runProcess(['retrieve', '--question', '证据起点', '--k', '0'], { LLM_WIKI_ROOT: root })
    assert.equal(badK.code, 2)
    assert.equal(badK.json.code, 'BAD_K')
    const needQuestion = await runProcess(['retrieve'], { LLM_WIKI_ROOT: root })
    assert.equal(needQuestion.code, 2)
    assert.equal(needQuestion.json.code, 'NEED_QUESTION')
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('retrieve 在注入的向量失败时降级为 unavailable', async () => {
  const root = tempRoot()
  const stdout = collect()
  const env = { LLM_WIKI_ROOT: root }
  const created = await runCli(['init'], { env, stdout, exit: false })
  assert.equal(created.exitCode, 0)
  writePage(root, {
    kind: 'source', slug: 'story', title: '故事', summary: '楼梯', body: '证据起点在北楼。', partial: false,
    sources: [], cites: [], contradicts: [], aliases: [], claims: [],
  })
  let calls = 0
  const ranked = await runCli(['retrieve', '--question', '证据起点'], {
    env,
    stdout: collect(),
    exit: false,
    embed: async () => {
      calls += 1
      throw new Error('权重不可用')
    },
  })
  assert.equal(ranked.exitCode, 0)
  assert.equal(ranked.payload.ok, true)
  assert.equal(ranked.payload.embedding, 'unavailable')
  assert.equal(calls > 0, true)
  assert.equal(ranked.payload.hits[0].text.includes('证据起点'), true)

  calls = 0
  const skipped = await runCli(['retrieve', '--question', '证据起点', '--no-embed'], {
    env,
    stdout: collect(),
    exit: false,
    embed: async () => {
      calls += 1
      throw new Error('不应调用')
    },
  })
  assert.equal(skipped.payload.embedding, 'off')
  assert.equal(calls, 0)
  rmSync(root, { recursive: true, force: true })
})

test('写命令缺少 --yes 时不调用模型也不写日志', async () => {
  const { root } = await initRoot()
  const logBefore = readFileSync(path.join(root, 'log.md'), 'utf8')
  const server = await listen(() => ({ json: { choices: [{ message: { content: '不应调用' }, finish_reason: 'stop' }] } }))
  try {
    const ingest = await runProcess(['ingest', '--text', '河向东'], llmEnv(root, server.baseUrl))
    assertJsonLine(ingest)
    assert.equal(ingest.code, 3)
    assert.equal(ingest.json.code, 'NOT_APPROVED')
    assert.match(ingest.json.message, /--yes/)
    const query = await runProcess(['query', '--file', '--question', '河向哪流'], llmEnv(root, server.baseUrl))
    assert.equal(query.code, 3)
    assert.equal(query.json.code, 'NOT_APPROVED')
    const lint = await runProcess(['lint', '--apply'], llmEnv(root, server.baseUrl))
    assert.equal(lint.code, 3)
    assert.equal(lint.json.code, 'NOT_APPROVED')
    assert.equal(server.requests.length, 0)
    assert.equal(readFileSync(path.join(root, 'log.md'), 'utf8'), logBefore)
    assert.equal(existsSync(path.join(root, '.wiki.lock')), false)
    assert.equal(readdirSync(path.join(root, 'raw')).length, 0)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('需要模型但未配置时在调用前退出，只读 lint 仍可用', async () => {
  const { root } = await initRoot()
  const ingest = await runProcess(['ingest', '--yes', '--text', '河向东'], { LLM_WIKI_ROOT: root })
  assertJsonLine(ingest)
  assert.equal(ingest.code, 2)
  assert.equal(ingest.json.code, 'NEED_LLM_CONFIG')
  assert.match(ingest.json.message, /WIKI_OPENAI_BASE_URL/)
  assert.match(ingest.json.message, /只读/)
  const query = await runProcess(['query', '--question', '河向哪流'], { LLM_WIKI_ROOT: root, WIKI_OPENAI_MODEL: 'wiki-test-model' })
  assert.equal(query.code, 2)
  assert.equal(query.json.code, 'NEED_LLM_CONFIG')
  const lint = await runProcess(['lint'], { LLM_WIKI_ROOT: root })
  assert.equal(lint.code, 4)
  assert.equal(lint.json.code, 'EMPTY_WIKI')
  assert.equal(existsSync(path.join(root, '.wiki.lock')), false)
  rmSync(root, { recursive: true, force: true })
})

test('参数错误使用退出码 2，材料问题使用退出码 4', async () => {
  const { root } = await initRoot()
  const server = await listen(() => ({ json: { choices: [{ message: { content: '不应调用' }, finish_reason: 'stop' }] } }))
  const env = llmEnv(root, server.baseUrl)
  try {
    const both = await runProcess(['ingest', '--yes', '--path', 'a.txt', '--text', '同时'], env)
    assert.equal(both.code, 2)
    assert.equal(both.json.code, 'BOTH_SOURCE')
    const need = await runProcess(['ingest', '--yes'], env)
    assert.equal(need.code, 2)
    assert.equal(need.json.code, 'NEED_SOURCE')
    const question = await runProcess(['query', '--yes'], env)
    assert.equal(question.code, 2)
    assert.equal(question.json.code, 'NEED_QUESTION')
    const missingFile = await runProcess(['ingest', '--yes', '--path', path.join(root, 'missing.txt')], env)
    assert.equal(missingFile.code, 4)
    assert.equal(missingFile.json.code, 'NOT_A_FILE')
    const zip = path.join(root, 'bundle.zip')
    writeFileSync(zip, 'PK')
    const parser = await runProcess(['ingest', '--yes', '--path', zip], env)
    assert.equal(parser.code, 4)
    assert.equal(parser.json.code, 'NO_PARSER')
    const pdf = path.join(root, 'a.pdf')
    writeFileSync(pdf, '%PDF')
    const external = await runProcess(['ingest', '--yes', '--path', pdf], env)
    assert.equal(external.code, 4)
    assert.equal(external.json.code, 'NEED_EXTERNAL_PARSER')
    const huge = path.join(root, 'huge.txt')
    writeFileSync(huge, Buffer.alloc(2_000_001, 97))
    const large = await runProcess(['ingest', '--yes', '--path', huge], env)
    assert.equal(large.code, 4)
    assert.equal(large.json.code, 'TOO_LARGE')
    const unknown = await runProcess(['nope'], { LLM_WIKI_ROOT: root })
    assert.equal(unknown.code, 2)
    assert.equal(unknown.json.code, 'BAD_COMMAND')
    assert.equal(server.requests.length, 0)
    assert.equal(readFileSync(path.join(root, 'log.md'), 'utf8').includes('失败'), false)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('活锁返回 WIKI_LOCKED，过期锁和已退出进程的锁可以清掉', async () => {
  const { root } = await initRoot()
  const lock = path.join(root, '.wiki.lock')
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }))
  const held = await runProcess(['ingest', '--yes', '--text', '河向东'], {
    LLM_WIKI_ROOT: root,
    WIKI_OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
    WIKI_OPENAI_MODEL: 'wiki-test-model',
    WIKI_OPENAI_API_KEY: 'test-loop-token',
  })
  assertJsonLine(held)
  assert.equal(held.code, 3)
  assert.equal(held.json.code, 'WIKI_LOCKED')
  assert.equal(existsSync(lock), true)
  const status = await runProcess(['status'], { LLM_WIKI_ROOT: root })
  assert.equal(status.code, 0)

  writeFileSync(lock, JSON.stringify({ pid: 2147483646, at: Date.now() }))
  const dead = await runProcess(['init'], { LLM_WIKI_ROOT: root })
  assert.equal(dead.code, 0, dead.stdout + dead.stderr)
  assert.equal(existsSync(lock), false)

  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - LOCK_TTL_MS - 1000 }))
  const expired = await runProcess(['init'], { LLM_WIKI_ROOT: root })
  assert.equal(expired.code, 0, expired.stdout + expired.stderr)
  assert.equal(existsSync(lock), false)

  writeFileSync(lock, 'not-json')
  const fresh = await runProcess(['ingest', '--yes', '--text', '河向东'], {
    LLM_WIKI_ROOT: root,
    WIKI_OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
    WIKI_OPENAI_MODEL: 'wiki-test-model',
    WIKI_OPENAI_API_KEY: 'test-loop-token',
  })
  assert.equal(fresh.code, 3)
  assert.equal(fresh.json.code, 'WIKI_LOCKED')
  const old = new Date(Date.now() - LOCK_TTL_MS - 1000)
  utimesSync(lock, old, old)
  const cleared = await runProcess(['init'], { LLM_WIKI_ROOT: root })
  assert.equal(cleared.code, 0, cleared.stdout + cleared.stderr)
  rmSync(root, { recursive: true, force: true })
})

test('ingest、query、lint --apply 经回环适配器写盘，且请求体不带 thinking', async () => {
  const { root } = await initRoot()
  const server = await listen((record) => {
    const system = systemText(record.body)
    assert.equal(Object.hasOwn(record.body, 'thinking'), false)
    assert.equal(record.body.temperature, 0)
    assert.equal(record.body.model, 'wiki-test-model')
    assert.equal(record.headers.authorization, 'Bearer test-loop-token')
    if (system.includes('只修改已有页面')) {
      assert.equal(record.body.max_tokens, 8192)
      const source = readFileSync(path.join(root, 'pages', 'source', 'note.md'), 'utf8')
      const hash = source.match(/"([a-f0-9]{64})"/)?.[1]
      return {
        json: {
          model: 'wiki-test-model',
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: '补了一句',
                pages: [{
                  kind: 'source', slug: 'note', title: '笔记', summary: '向东', body: '河向东。补充。',
                  sources: hash ? [hash] : [], update: true,
                }],
              }),
            },
          }],
        },
      }
    }
    if (system.includes('选出能回答问题')) {
      assert.equal(record.body.max_tokens, 4096)
      return { json: { model: 'wiki-test-model', choices: [{ finish_reason: 'stop', message: { content: '{"ids":["source/note#0"]}' } }] } }
    }
    if (system.includes('只根据给出的证据')) {
      assert.equal(record.body.max_tokens, 4096)
      return {
        json: {
          model: 'wiki-test-model',
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                answer: '向东', citations: ['source/note'], slug: 'where', title: '流向', summary: '向东', body: '河向东。见 [[source/note]]。',
              }),
            },
          }],
        },
      }
    }
    assert.equal(record.body.max_tokens, 8192)
    const hash = hashFrom(record.body)
    const payload = {
      summary: '记下河',
      pages: [{ kind: 'source', slug: 'note', title: '笔记', summary: '向东', body: '河向东。', sources: [hash] }],
    }
    return {
      json: {
        model: 'wiki-test-model',
        choices: [{ finish_reason: 'stop', message: { content: `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`` } }],
      },
    }
  })
  try {
    const ingested = await runProcess(
      ['ingest', '--yes', '--text', '河向东', '--title', '河记'],
      llmEnv(root, `${server.baseUrl}/`),
    )
    assertJsonLine(ingested)
    assert.equal(ingested.code, 0, ingested.stdout)
    assert.equal(ingested.json.ok, true)
    assert.equal(ingested.json.pages.includes('source/note'), true)
    assert.equal(existsSync(path.join(root, 'pages', 'source', 'note.md')), true)
    assert.match(readFileSync(path.join(root, 'log.md'), 'utf8'), /ingest/)
    assert.match(JSON.stringify(server.requests[0].body), /河记/)
    assert.equal(existsSync(path.join(root, '.wiki.lock')), false)

    const answered = await runProcess(
      ['query', '--question', '河向哪流', '--no-embed'],
      llmEnv(root, server.baseUrl),
    )
    assert.equal(answered.code, 0, answered.stdout)
    assert.equal(answered.json.answer, '向东')
    assert.deepEqual(answered.json.citations, ['source/note'])
    assert.equal(existsSync(path.join(root, 'pages', 'query', 'where.md')), false)

    const filed = await runProcess(
      ['query', '--question', '河向哪流', '--no-embed', '--file', '--yes'],
      llmEnv(root, server.baseUrl),
    )
    assert.equal(filed.code, 0, filed.stdout)
    assert.equal(filed.json.filed, 'query/where')

    const readonly = await runProcess(['lint'], { LLM_WIKI_ROOT: root })
    assert.equal(readonly.code, 0, readonly.stdout)
    assert.equal(readonly.json.applied, false)

    const applied = await runProcess(['lint', '--apply', '--yes'], llmEnv(root, server.baseUrl))
    assert.equal(applied.code, 0, applied.stdout + applied.stderr)
    assert.equal(applied.json.applied, true)
    assert.match(readFileSync(path.join(root, 'pages', 'source', 'note.md'), 'utf8'), /补充/)
    assert.equal(ingested.stdout.includes('test-loop-token'), false)
    assert.equal(answered.stdout.includes('test-loop-token'), false)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('上游 401 从 CLI 以退出码 1 返回，且密钥不出现在 stdout', async () => {
  const { root } = await initRoot()
  const server = await listen(() => ({ status: 401, json: { error: 'bad test-loop-token' } }))
  try {
    const result = await runProcess(['ingest', '--yes', '--text', '河向东'], llmEnv(root, server.baseUrl))
    assert.equal(result.code, 1)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.code, 'UPSTREAM')
    assert.equal(result.stdout.includes('test-loop-token'), false)
    assert.match(result.json.message, /401/)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('package.json 注册 llm-wiki 命令并一起跑测试', () => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.bin['llm-wiki'], './cli.js')
  assert.equal(pkg.files.includes('cli.js'), true)
  assert.match(pkg.scripts.test, /test-cli\.js/)
  assert.equal(readFileSync(CLI, 'utf8').startsWith('#!/usr/bin/env node\n'), true)
})

/** 收集 stdout，避免直接写进测试进程的标准输出。 */
function collect() {
  const chunks = []
  return {
    write(line, callback) {
      chunks.push(line)
      if (callback) callback()
      return true
    },
    text() { return chunks.join('') },
  }
}
