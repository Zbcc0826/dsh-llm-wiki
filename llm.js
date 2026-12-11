/**
 * 调用 DeepSeek。测试注入 complete，不走这里。
 * dsv4.1flash 不是这把密钥能用的模型名。
 */
import { readFileSync } from 'node:fs'

/** 请求用的模型名。响应里的 model 字段经常是 deepseek-flash。 */
export const MODEL = 'deepseek-v4-flash'

const ENDPOINT = 'https://api.deepseek.com/chat/completions'

/**
 * 读取密钥。环境变量优先，其次是 DEEPSEEK_KEY_FILE 指向的文件。读不到就返回空字符串。
 */
export function loadKey(env = process.env, readFile = readFileSync) {
  const direct = env.DEEPSEEK_API_KEY?.trim()
  if (direct) return direct
  const file = env.DEEPSEEK_KEY_FILE?.trim()
  if (!file) return ''
  try {
    return String(readFile(file, 'utf8')).trim()
  } catch {
    return ''
  }
}

/** 错误文本里如果混进了密钥，换成占位。 */
export function redact(text, key) {
  const body = String(text ?? '')
  if (!key) return body.slice(0, 300)
  return body.split(key).join('[key]').slice(0, 300)
}

/**
 * 从模型回复里取 JSON 对象。散文或半截对象都返回 null。
 * 先去掉 ```json 代码围栏。若有多个平衡对象，优先带 pages 或 answer 的那个。
 */
export function extractJson(text) {
  const source = stripFences(String(text ?? ''))
  const objects = []
  let depth = 0
  let start = -1
  let inString = false
  let escape = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
      continue
    }
    if (ch === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && start >= 0) {
        try {
          const value = JSON.parse(source.slice(start, i + 1))
          if (value && typeof value === 'object' && !Array.isArray(value)) objects.push(value)
        } catch {
          // 括号配平了但不是合法 JSON，继续找后面的对象。
        }
        start = -1
      }
    }
  }
  if (objects.length === 0) return null
  return objects.find(prefersPayload) ?? objects[0]
}

/** 去掉模型常包在答案外面的 markdown 围栏，避免围栏本身挡住 JSON。 */
function stripFences(text) {
  return text.replace(/```(?:json)?/gi, '')
}

/** 摄入补丁带 pages，提问回答带 answer。二者都没有时才退回第一个对象。 */
function prefersPayload(value) {
  return Object.prototype.hasOwnProperty.call(value, 'pages') || Object.prototype.hasOwnProperty.call(value, 'answer')
}

/**
 * 发一次对话请求。思考关闭，避免占掉正文。
 * 密钥不会出现在返回的错误里。
 */
export async function complete(messages, options = {}) {
  const key = options.key ?? loadKey()
  if (!key) return { ok: false, code: 'NO_KEY' }
  const model = options.model ?? MODEL
  let response
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: options.maxTokens ?? 4096,
        thinking: { type: 'disabled' },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60000),
    })
  } catch (error) {
    return { ok: false, code: 'UPSTREAM', message: redact(error instanceof Error ? error.message : 'UPSTREAM', key) }
  }
  const raw = await response.text()
  if (!response.ok) return { ok: false, code: 'UPSTREAM', status: response.status, message: redact(raw, key) }
  let body
  try { body = JSON.parse(raw) } catch {
    return { ok: false, code: 'UPSTREAM', message: '响应不是 JSON' }
  }
  const choice = body.choices?.[0]
  const text = choice?.message?.content ?? ''
  if (!text.trim()) return { ok: false, code: 'EMPTY_MODEL' }
  if (choice?.finish_reason === 'length') return { ok: false, code: 'INCOMPLETE', model: body.model ?? model }
  return { ok: true, text, model: body.model ?? model }
}

/**
 * 通用 OpenAI 兼容对话。默认不发送 thinking。
 * 正文为空且只有 reasoning_content 时返回 THINKING_LEAKED，不把推理交给 JSON 解析。
 */
export async function completeCompatible(messages, options = {}) {
  const key = String(options.key ?? options.apiKey ?? '').trim()
  const baseUrl = String(options.baseUrl ?? '').trim()
  const model = String(options.model ?? '').trim()
  if (!key || !baseUrl || !model) {
    return {
      ok: false,
      code: 'NEED_LLM_CONFIG',
      message: '缺少 baseUrl、model 或 key。请配置 WIKI_OPENAI_BASE_URL、WIKI_OPENAI_MODEL 和 WIKI_OPENAI_API_KEY。',
    }
  }
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  const extra = options.extraBody && typeof options.extraBody === 'object' ? options.extraBody : {}
  const payload = {
    model,
    messages,
    max_tokens: options.maxTokens ?? 4096,
    temperature: 0,
    ...extra,
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 180000
  let response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (isTimeout(error)) return { ok: false, code: 'TIMEOUT', message: '模型请求超时' }
    const detail = error instanceof Error ? error.message : 'UPSTREAM'
    return { ok: false, code: 'UPSTREAM', message: `模型接口连不上。${redact(detail, key)}` }
  }
  const raw = await response.text()
  if (response.status === 401 || response.status === 403) {
    const hint = response.status === 401
      ? '模型接口拒绝访问（HTTP 401）。请检查 WIKI_OPENAI_API_KEY 是否与 WIKI_OPENAI_BASE_URL 匹配。'
      : '模型接口拒绝访问（HTTP 403）。请检查密钥权限与 WIKI_OPENAI_BASE_URL。'
    return { ok: false, code: 'UPSTREAM', status: response.status, message: redact(`${hint} ${raw}`, key) }
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'UPSTREAM',
      status: response.status,
      message: redact(`上游请求失败（HTTP ${response.status}）。${raw}`, key),
    }
  }
  let body
  try { body = JSON.parse(raw) } catch {
    return { ok: false, code: 'UPSTREAM', message: '响应不是 JSON' }
  }
  const choice = body.choices?.[0]
  const message = choice?.message ?? {}
  const { text, sawReasoning } = readContent(message)
  if (!text.trim() && (sawReasoning || reasoningOf(message))) {
    return { ok: false, code: 'THINKING_LEAKED', message: '模型只返回了推理内容，没有可用正文' }
  }
  const reason = choice?.finish_reason
  if (reason === 'length' || reason === 'max_tokens') {
    return { ok: false, code: 'INCOMPLETE', model: body.model ?? model, message: '模型输出被长度截断，已拒绝' }
  }
  if (!text.trim()) return { ok: false, code: 'EMPTY_MODEL', message: '模型没有返回正文' }
  return { ok: true, text, model: body.model ?? model }
}

/** 兼容字符串正文，以及由文本块组成的 content。推理块不拼进正文。 */
function readContent(message) {
  const content = message?.content
  if (typeof content === 'string') return { text: content, sawReasoning: false }
  if (!Array.isArray(content)) return { text: '', sawReasoning: false }
  const parts = []
  let sawReasoning = false
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (!block || typeof block !== 'object') continue
    const type = typeof block.type === 'string' ? block.type : 'text'
    if (type === 'reasoning' || type === 'thinking' || type === 'reasoning_text') {
      sawReasoning = true
      continue
    }
    if (typeof block.text === 'string') parts.push(block.text)
  }
  return { text: parts.join(''), sawReasoning }
}

/** reasoning_content 有内容时视为推理泄漏，调用方不应再解析这段文字。 */
function reasoningOf(message) {
  const value = message?.reasoning_content
  return typeof value === 'string' && value.trim().length > 0
}

/** AbortSignal.timeout 在当前 Node 里抛 TimeoutError，主动中止则是 AbortError。 */
function isTimeout(error) {
  const name = error?.name
  if (name === 'AbortError' || name === 'TimeoutError') return true
  return error?.code === 23 || error?.code === 'ABORT_ERR'
}
