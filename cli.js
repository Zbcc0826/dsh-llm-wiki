#!/usr/bin/env node
/**
 * 无 DSH 依赖的维基命令行。stdout 只打一个 JSON，诊断走 stderr。
 * 根目录只认 LLM_WIKI_ROOT，不会回退到 ~/.dsh/llm-wiki。
 */
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultEmbedder } from './embed.js'
import { queryGraph } from './graph.js'
import { completeCompatible } from './llm.js'
import { createRegistry, externalSlots } from './parsers.js'
import { retrieve } from './retrieve.js'
import { catalogOf, ensureWiki, orphansOf } from './store.js'
import { ingest, lint, query } from './workflow.js'

/** 写锁超过这段时间，或持有进程已退出，就清掉。 */
const LOCK_TTL_MS = 10 * 60 * 1000

/** 证据正文交给调用方时截到这么多字，避免整页灌进桥接输出。 */
const HIT_TEXT_LIMIT = 700

const COMMANDS = new Set(['init', 'status', 'parsers', 'read', 'graph', 'retrieve', 'lint', 'query', 'ingest'])

const VALUE_FLAGS = {
  '--slug': 'slug',
  '--start': 'start',
  '--hops': 'hops',
  '--predicate': 'predicate',
  '--question': 'question',
  '--k': 'k',
  '--path': 'path',
  '--text': 'text',
  '--title': 'title',
  '--media-type': 'mediaType',
}

/** 失败时的简体中文说明。成功路径可以自带 message。 */
const MESSAGES = {
  BAD_COMMAND: '请指定子命令：init、status、parsers、read、graph、retrieve、lint、query、ingest。',
  BAD_ARGS: '参数不正确。',
  NEED_WIKI_ROOT: '未设置 LLM_WIKI_ROOT。请把它指向维基根目录后再运行。此命令不会改用 ~/.dsh/llm-wiki。',
  NOT_INITIALIZED: '维基还没有初始化（缺少 index.md 或 schema.md）。请先运行 init。本次不会创建目录，也不会写入文件。',
  NOT_APPROVED: '这次会写入维基，需要显式加上 --yes。未确认前不会调用模型，也不会写入 log.md。',
  NEED_LLM_CONFIG: '需要模型，但 WIKI_OPENAI_BASE_URL、WIKI_OPENAI_MODEL、WIKI_OPENAI_API_KEY 尚未配齐。status、read、graph、retrieve、lint 等只读命令仍可使用。请设置这三项后再运行 ingest、query 或 lint --apply。',
  WIKI_LOCKED: '维基正在被别的写入占用（.wiki.lock）。请稍后再试。',
  NEED_SOURCE: '请用 --path 或 --text 提供一份材料，二者只能选一个。',
  BOTH_SOURCE: '不能同时提供 --path 和 --text。',
  NEED_QUESTION: '请用 --question 给出问题。',
  NEED_START: '请用 --start 指定图谱起点。',
  NEED_SLUG: '请用 --slug 指定要读的页，例如 entity/name。',
  BAD_HOPS: '--hops 必须是 0 到 4 的整数。',
  BAD_PREDICATE: '--predicate 只能是小写连字符形式的谓语。',
  BAD_K: '--k 必须是 1 到 100 的整数。',
  MISSING: '没有找到这一页。',
  NOT_FOUND: '没有找到这个起点。',
  EMPTY_WIKI: '维基里还没有页面。',
  NO_PAGES: '没有检索到可用的页面。',
  NO_PARSER: '没有能解析这种材料的解析器。',
  NEED_EXTERNAL_PARSER: '这类材料需要外部解析器，本命令不能直接解析。',
  TOO_LARGE: '材料超过大小上限，已拒绝。',
  NOT_A_FILE: '路径不存在或不是文件。',
  BAD_PATCH: '模型给出的补丁不合格。',
  UNCITED: '回答没有引用本次证据中的页面。',
  INCOMPLETE: '模型输出被长度截断，已拒绝。',
  EMPTY_MODEL: '模型没有返回正文。',
  THINKING_LEAKED: '模型只返回了推理内容，没有可用正文。',
  TIMEOUT: '模型请求超时。',
  UPSTREAM: '模型或上游请求失败。',
  BAD_PARSE: '解析结果无法读取。',
  PARSE: '解析材料时出错。',
  EXISTS: '页面已存在，不能重复创建。',
  LINT_CREATE: '体检不能新建页面。',
  SOURCE_DROPPED: '不能删除已有依据。',
  INDEX_DROPPED: '不能删除已有别名、主张或关系。',
  NO_MODEL: '没有可用的模型调用。',
}

const EXIT_CONFIG = new Set([
  'NEED_WIKI_ROOT', 'NEED_LLM_CONFIG', 'NOT_INITIALIZED', 'NEED_SOURCE', 'BOTH_SOURCE',
  'NEED_QUESTION', 'NEED_START', 'BAD_HOPS', 'BAD_PREDICATE', 'BAD_COMMAND', 'BAD_ARGS',
  'NEED_SLUG', 'BAD_K', 'NO_MODEL',
])
const EXIT_DENIED = new Set(['NOT_APPROVED', 'WIKI_LOCKED'])
const EXIT_REJECT = new Set([
  'BAD_PATCH', 'UNCITED', 'EMPTY_WIKI', 'NO_PAGES', 'NO_PARSER', 'NEED_EXTERNAL_PARSER',
  'TOO_LARGE', 'NOT_A_FILE', 'MISSING', 'INCOMPLETE', 'EMPTY_MODEL', 'THINKING_LEAKED',
  'NOT_FOUND', 'BAD_PARSE', 'PARSE', 'EXISTS', 'LINT_CREATE', 'SOURCE_DROPPED', 'INDEX_DROPPED',
])

/**
 * 执行一次命令。options.exit === false 时不结束进程，便于测试注入 embed。
 * options.env 缺省才读 process.env，测试可以隔离开本机环境。
 */
export async function runCli(argv = process.argv.slice(2), options = {}) {
  const stderr = options.stderr ?? process.stderr
  let outcome
  try {
    outcome = await execute(argv, options)
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    outcome = {
      exitCode: 1,
      payload: { ok: false, command: commandOf(argv), code: 'UPSTREAM', message: '命令执行失败' },
    }
  }
  const line = `${JSON.stringify(outcome.payload)}\n`
  const stdout = options.stdout ?? process.stdout
  await new Promise((resolve) => {
    stdout.write(line, () => resolve())
  })
  if (options.exit === false) return outcome
  process.exit(outcome.exitCode)
}

/** 解析参数、做门禁，再调用只读或写入流程。 */
async function execute(argv, options) {
  const env = options.env ?? process.env
  const parsed = parseArgs(argv)
  if (!parsed.ok) return finish(parsed.command, parsed)

  const command = parsed.command
  const rootRaw = String(env.LLM_WIKI_ROOT ?? '').trim()
  if (!rootRaw) return finish(command, { ok: false, code: 'NEED_WIKI_ROOT' })
  const root = path.resolve(rootRaw)

  if (command !== 'init' && !isInitialized(root)) {
    return finish(command, { ok: false, code: 'NOT_INITIALIZED' })
  }
  if (needsApproval(command, parsed.flags) && parsed.flags.yes !== true) {
    return finish(command, { ok: false, code: 'NOT_APPROVED' })
  }
  const invalid = validateArgs(command, parsed)
  if (invalid) return finish(command, invalid)

  let config = null
  if (needsModel(command, parsed.flags)) {
    config = readModelConfig(env)
    if (!config.ok) return finish(command, config)
  }

  let release = () => {}
  if (needsLock(command, parsed.flags)) {
    const locked = acquireLock(root)
    if (!locked.ok) return finish(command, locked)
    release = locked.release
  }
  try {
    const result = await dispatch(command, parsed, root, config, options)
    return finish(command, result)
  } finally {
    release()
  }
}

/** 子命令分发。写命令到这里时，--yes 和模型配置都已经检查过。 */
async function dispatch(command, parsed, root, config, options) {
  if (command === 'init') {
    ensureWiki(root)
    return { ok: true, message: '维基已就绪' }
  }
  if (command === 'status') return statusOf(root)
  if (command === 'parsers') return parsersOf()
  if (command === 'read') return readPage(root, parsed.values.slug)
  if (command === 'graph') {
    return queryGraph(catalogOf(root).pages, {
      start: parsed.values.start,
      ...(parsed.values.hops !== undefined ? { hops: parsed.values.hops } : {}),
      ...(parsed.values.predicate !== undefined ? { predicate: parsed.values.predicate } : {}),
    })
  }
  if (command === 'retrieve') return retrieveEvidence(root, parsed, options)
  if (command === 'lint') {
    if (parsed.flags.apply !== true) return lint({ root, apply: false })
    return lint({
      root,
      apply: true,
      complete: modelCall(config, 8192, options),
      approve: approveOnce,
    })
  }
  if (command === 'query') {
    return query({
      root,
      question: parsed.values.question,
      file: parsed.flags.file === true,
      embed: parsed.flags.noEmbed ? false : (typeof options.embed === 'function' ? options.embed : undefined),
      ...(parsed.values.k !== undefined ? { k: Number(parsed.values.k) } : {}),
      complete: modelCall(config, 4096, options),
      approve: approveOnce,
    })
  }
  return ingest({
    root,
    input: {
      path: parsed.values.path,
      text: parsed.values.text,
      title: parsed.values.title,
      mediaType: parsed.values.mediaType,
    },
    complete: modelCall(config, 8192, options),
    approve: approveOnce,
  })
}

/** --yes 已经在进模型之前挡住了未确认的写入，这里只负责放行这一次。 */
async function approveOnce() {
  return 'allowed-once'
}

/** 摄入和体检用 8192，提问用 4096。thinking 由适配器默认省略。 */
function modelCall(config, maxTokens, options) {
  return (messages) => completeCompatible(messages, {
    baseUrl: config.baseUrl,
    model: config.model,
    key: config.key,
    maxTokens,
    timeoutMs: 180000,
    fetch: options.fetch,
  })
}

/** 只读状态。不建目录，也不碰模型。 */
function statusOf(root) {
  const catalog = catalogOf(root)
  const registry = createRegistry()
  return {
    ok: true,
    message: '已读取维基状态',
    pages: catalog.total,
    truncated: catalog.truncated,
    broken: catalog.broken,
    orphans: orphansOf(root),
    parsers: registry.list(),
    external: externalSlots(registry.list()),
    recent: recentLog(root),
  }
}

/** 解析器清单与状态里的那一份相同，方便单独查看。 */
function parsersOf() {
  const registry = createRegistry()
  return {
    ok: true,
    message: '已列出现有解析器',
    parsers: registry.list(),
    external: externalSlots(registry.list()),
  }
}

/** 按种类/slug 读一页。标识对不上就不拼路径，避免目录穿越。 */
function readPage(root, slug) {
  const page = catalogOf(root).pages.find((item) => `${item.kind}/${item.slug}` === slug)
  if (!page) return { ok: false, code: 'MISSING', slug }
  return { ok: true, message: '已读取页面', page }
}

/**
 * 零对话模型调用的取证。--no-embed 关闭向量；向量抛错时 retrieve 会降级为词面。
 */
async function retrieveEvidence(root, parsed, options) {
  const embed = parsed.flags.noEmbed ? undefined : embedderFor(root, options)
  const ranked = await retrieve(parsed.values.question, catalogOf(root).pages, {
    ...(parsed.values.k !== undefined ? { k: Number(parsed.values.k) } : {}),
    embed,
  })
  return {
    ok: true,
    message: '已取回证据',
    hits: (ranked.hits ?? []).map(shapeHit),
    embedding: ranked.embedding,
    coverage: ranked.coverage,
    conflicts: ranked.conflicts ?? [],
  }
}

/** 测试可注入 embed；否则用维基目录里的本地向量缓存。 */
function embedderFor(root, options) {
  if (typeof options.embed === 'function') return options.embed
  return defaultEmbedder(path.join(root, '.cache', 'embeddings'))
}

/** 桥接只需要这六个字段。正文截断，冲突和残缺必须是布尔值。 */
function shapeHit(hit) {
  const score = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0
  return {
    id: hit.id,
    page: hit.page,
    score,
    conflict: hit.conflict === true,
    partial: hit.partial === true,
    text: String(hit.text ?? '').slice(0, HIT_TEXT_LIMIT),
  }
}

/** 最近五条日志标题。没有日志文件时当空，不因此创建它。 */
function recentLog(root) {
  try {
    return readFileSync(path.join(root, 'log.md'), 'utf8').split('\n').filter((line) => line.startsWith('## [')).slice(-5)
  } catch {
    return []
  }
}

/** 目录存在且同时有 index.md、schema.md 才算初始化过。 */
function isInitialized(root) {
  try {
    if (!statSync(root).isDirectory()) return false
  } catch {
    return false
  }
  return existsSync(path.join(root, 'index.md')) && existsSync(path.join(root, 'schema.md'))
}

/** 模型只在真正要生成或改写时才读取。retrieve 和只读 lint 不走这里。 */
function needsModel(command, flags) {
  if (command === 'ingest' || command === 'query') return true
  return command === 'lint' && flags.apply === true
}

/** 会改维基内容的命令必须带 --yes。init 只建空库，不需要模型确认。 */
function needsApproval(command, flags) {
  if (command === 'ingest') return true
  if (command === 'query' && flags.file === true) return true
  return command === 'lint' && flags.apply === true
}

/** init 和已批准的写命令加独占锁。只读命令不加，避免被写入挡住查阅。 */
function needsLock(command, flags) {
  if (command === 'init') return true
  return needsApproval(command, flags)
}

/** 三个环境变量缺一不可。这里不打印密钥本身。 */
function readModelConfig(env) {
  const baseUrl = String(env.WIKI_OPENAI_BASE_URL ?? '').trim()
  const model = String(env.WIKI_OPENAI_MODEL ?? '').trim()
  const key = String(env.WIKI_OPENAI_API_KEY ?? '').trim()
  if (!baseUrl || !model || !key) return { ok: false, code: 'NEED_LLM_CONFIG' }
  return { ok: true, baseUrl, model, key }
}

/** 在调用模型和加锁之前拦住明显的参数错误。 */
function validateArgs(command, parsed) {
  const { values } = parsed
  if (values.k !== undefined && !validK(values.k)) return { ok: false, code: 'BAD_K' }
  if ((command === 'query' || command === 'retrieve') && !String(values.question ?? '').trim()) {
    return { ok: false, code: 'NEED_QUESTION' }
  }
  if (command === 'read' && !String(values.slug ?? '').trim()) return { ok: false, code: 'NEED_SLUG' }
  if (command === 'graph' && !String(values.start ?? '').trim()) return { ok: false, code: 'NEED_START' }
  if (command !== 'ingest') return null
  const hasPath = values.path !== undefined
  const hasText = values.text !== undefined
  if (hasPath && hasText) return { ok: false, code: 'BOTH_SOURCE' }
  if (!hasPath && !hasText) return { ok: false, code: 'NEED_SOURCE' }
  return null
}

/** --k 只接受 1 到 100 的十进制整数，避免把 0 或小数传进取证。 */
function validK(value) {
  if (!/^[1-9]\d*$/.test(String(value))) return false
  const number = Number(value)
  return number >= 1 && number <= 100
}

/**
 * 独占创建 .wiki.lock。过期或进程已退出的旧锁会先清掉。
 * 释放时只删除自己写入的那一份。
 */
function acquireLock(root) {
  mkdirSync(root, { recursive: true })
  const file = path.join(root, '.wiki.lock')
  clearStaleLock(file)
  try {
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') return { ok: false, code: 'WIKI_LOCKED' }
    throw error
  }
  return {
    ok: true,
    release() {
      try {
        const info = JSON.parse(readFileSync(file, 'utf8'))
        if (info.pid === process.pid) unlinkSync(file)
      } catch {
        // 锁已被别人换掉或不存在，就留给对方处理。
      }
    },
  }
}

/** 损坏的锁只按修改时间过期；正常锁看写入时间或 PID。 */
function clearStaleLock(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  let info = null
  try { info = JSON.parse(raw) } catch { info = null }
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    if (Date.now() - statSync(file).mtimeMs > LOCK_TTL_MS) unlinkSync(file)
    return
  }
  const at = Number(info.at)
  const expired = !Number.isFinite(at) || Date.now() - at > LOCK_TTL_MS
  if (expired || !pidAlive(info.pid)) {
    try { unlinkSync(file) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

/** 信号 0 只探测进程是否还在。EPERM 表示在，但当前用户不能发信号。 */
function pidAlive(pid) {
  const value = Number(pid)
  if (!Number.isInteger(value) || value <= 0) return false
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 把 argv 收成子命令和旗标。布尔旗标没有值，其余旗标取下一个参数。 */
function parseArgs(argv) {
  const token = argv[0]
  if (!token || token.startsWith('-') || !COMMANDS.has(token)) {
    return { ok: false, command: typeof token === 'string' && !token.startsWith('-') ? token : '', code: 'BAD_COMMAND' }
  }
  const flags = { yes: false, apply: false, file: false, noEmbed: false }
  const values = {}
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--yes') { flags.yes = true; continue }
    if (flag === '--apply') { flags.apply = true; continue }
    if (flag === '--file') { flags.file = true; continue }
    if (flag === '--no-embed') { flags.noEmbed = true; continue }
    const name = VALUE_FLAGS[flag]
    if (!name) return { ok: false, command: token, code: 'BAD_ARGS', message: `不认识的参数：${flag}` }
    const next = argv[index + 1]
    if (next === undefined) return { ok: false, command: token, code: 'BAD_ARGS', message: `${flag} 缺少参数` }
    values[name] = next
    index += 1
  }
  return { ok: true, command: token, flags, values }
}

/** 成功时 code 为 null。失败消息优先用调用方已经写好的中文。 */
function finish(command, result) {
  const payload = envelope(command, result)
  return { exitCode: exitCodeOf(payload.ok, payload.code), payload }
}

/** 固定字段在前，其余结果原样带上，供桥接读取 answer、pages、hits 等。 */
function envelope(command, result) {
  const ok = result.ok === true
  const code = ok ? null : String(result.code || 'UPSTREAM')
  const given = typeof result.message === 'string' ? result.message.trim() : ''
  const message = ok
    ? (given || '完成')
    : (given && /[\u4e00-\u9fff]/.test(given) ? given : (MESSAGES[code] || '命令失败'))
  const rest = { ...result }
  delete rest.ok
  delete rest.code
  delete rest.message
  return { ok, command, code, message, ...rest }
}

/** 五档退出码：0 成功，1 上游，2 配置，3 未批准或锁，4 材料或补丁被拒。 */
function exitCodeOf(ok, code) {
  if (ok) return 0
  if (code === 'UPSTREAM' || code === 'TIMEOUT') return 1
  if (EXIT_CONFIG.has(code)) return 2
  if (EXIT_DENIED.has(code)) return 3
  if (EXIT_REJECT.has(code)) return 4
  return 1
}

/** 异常时尽量把已经认出的子命令放进 JSON。 */
function commandOf(argv) {
  const token = argv?.[0]
  return typeof token === 'string' && !token.startsWith('-') ? token : ''
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    const payload = { ok: false, command: '', code: 'UPSTREAM', message: '命令执行失败' }
    process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(1))
  })
}
