/**
 * ZCode 侧 hook 公共层：读写状态、生成/覆盖子智能体适配器、模型名识别。
 * 全部同步、零依赖 —— hook 是本地子进程，一行 JSON 进、退出码 + JSON 出。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export function zcodeHome() {
  const envHome = process.env.ZCODE_HOME?.trim()
  return envHome ? envHome : join(homedir(), '.zcode')
}

export function dataDir() {
  const envData = process.env.ZCODE_PLUGIN_DATA?.trim()
  const dir = envData ? envData : join(zcodeHome(), 'plugin-data', 'subagent-model-switch')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function stateFile() {
  return join(dataDir(), 'state.json')
}

export function readState() {
  try {
    const raw = readFileSync(stateFile(), 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 先写隐藏临时文件再改名，避免并发 hook 读到写一半的文件，也避免被 sm-*.md 扫描误收。 */
function writeFileAtomic(file, body) {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`)
  try {
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, file)
  } catch {
    try { unlinkSync(tmp) } catch { /* 临时文件不存在 */ }
    writeFileSync(file, body, 'utf8')
  }
}

export function writeState(state) {
  const file = stateFile()
  const body = JSON.stringify(state, null, 2) + '\n'
  writeFileAtomic(file, body)
  return state
}

export function clearState() {
  try {
    unlinkSync(stateFile())
  } catch {
    // 不存在即已清空
  }
}

export function log(message) {
  try {
    const dir = join(dataDir(), 'log')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'hooks.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8')
  } catch {
    // 日志失败不影响 hook 结果
  }
}

/** 读完 stdin 并把一行/多行 JSON 解出来；失败返回 {}。 */
export async function readHookInput() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  // Windows PowerShell 管道喂进来的 stdin 可能带 UTF-8 BOM，JSON.parse 会直接报错
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch (error) {
    log(`stdin parse failed: ${error?.message ?? error}`)
    return {}
  }
}

/** 输出 hook 结果对象并等待写入完成（没有内容就不输出，靠退出码表达成功）。 */
export function emit(payload) {
  if (payload === undefined || payload === null) return Promise.resolve()
  return new Promise(resolve => {
    process.stdout.write(JSON.stringify(payload), () => resolve())
  })
}

export function slugify(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

/** 稳定的 6 位 base36 短哈希（名字被截断 / 无法 ASCII 化时防撞名）。 */
function shortHash(seed) {
  let h = 5381
  for (const ch of String(seed)) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0
  return h.toString(36).padStart(6, '0').slice(-6)
}

/**
 * 生成 ZCode 子智能体适配器名：1–32 字符、字母开头、小写/数字/连字符。
 * @param {string} model
 * @param {{ readOnly?: boolean }} [options]
 */
export function adapterName(model, options = {}) {
  const tail = options.readOnly === true ? '-ro' : ''
  const slug = slugify(model)
  const core = slug === '' ? `sm-m-${shortHash(model)}` : `sm-${slug}`
  const max = 32 - tail.length
  if (core.length <= max) return core + tail
  // 超长：先留出 -ro 后缀再截断并补哈希，否则只读适配器会在截断时丢掉 -ro，与普通适配器撞名
  return `${core.slice(0, max - 7).replace(/-+$/, '')}-${shortHash(model)}${tail}`
}

export function agentsDir() {
  const dir = join(zcodeHome(), 'agents')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 确保某个模型的适配器定义文件存在且内容与当前模型/思考强度一致（内容不同才重写）。
 * 适配器名里不带 effort，所以不重写的话，第二次换 effort 时 thoughtLevel 会停留在旧值。
 * @param {string} model
 * @param {{ readOnly?: boolean, effort?: string }} [options]
 * @returns {{ name: string, file: string, created: boolean }}
 */
export function ensureAdapter(model, options = {}) {
  const name = adapterName(model, options)
  const file = join(agentsDir(), `${name}.md`)
  const readOnly = options.readOnly === true
  const lines = [
    '---',
    `name: ${name}`,
    `description: 由 subagent-model-switch 生成：固定运行在 ${model} 上的${readOnly ? '只读调查' : '通用'}子智能体；请勿手改，插件会按需重建。`,
    `model: ${model}`,
  ]
  if (options.effort !== undefined && options.effort !== '') lines.push(`thoughtLevel: ${options.effort}`)
  lines.push(`color: ${readOnly ? 'blue' : 'cyan'}`)
  if (readOnly) lines.push('tools: Read, Grep, Glob, WebFetch, WebSearch')
  lines.push('---')
  lines.push('')
  lines.push(`你是本次会话的子智能体，固定运行在模型 \`${model}\` 上。`)
  lines.push('')
  if (readOnly) {
    lines.push('你只做只读调查：定位文件、读代码、查文档、比对事实，不要修改任何文件，也不要执行会改变系统状态的命令。')
  } else {
    lines.push('按主智能体交下来的任务独立完成，动手前先确认范围。')
  }
  lines.push('结尾直接给出结果与关键证据（文件路径 + 行号、命令输出要点），主智能体看不到你的中间过程。')
  const content = lines.join('\n') + '\n'
  const existed = existsSync(file)
  if (existed) {
    try {
      if (readFileSync(file, 'utf8') === content) return { name, file, created: false }
    } catch {
      // 读不出来就当作需要重写
    }
  }
  writeFileAtomic(file, content)
  return { name, file, created: !existed }
}

/** 已知模型前缀：这些开头的 token 才当成模型名候选。 */
const MODEL_PREFIX = /^(?:glm|kimi|deepseek|gpt|claude|sonnet|opus|haiku|qwen|gemini|gemma|llama|minimax|vanchin|siliconflow|o[134](?:$|[-._]))/i

/** 一句话里是否在说子智能体的事。 */
export function mentionsSubagent(prompt) {
  return /子代理|子智能体|子agent|subagent|agent\b|派一个|派生|delegate/i.test(prompt)
}

/**
 * 从自然语言里抓模型名与思考强度。
 * @param {string} prompt
 * @returns {{ model?: string, effort?: string }}
 */
export function detectPreference(prompt) {
  const text = String(prompt ?? '')
  const marker = text.match(/\[\[zmodel:([^\]\n]*)\]\]/i)
  if (marker !== null) {
    const body = marker[1].trim()
    if (/^(off|clear|reset|none)$/i.test(body)) return { model: '__off__' }
    const parts = body.split(/[\s,]+/).filter(Boolean)
    const modelPart = parts.find(part => !/^(effort|think|思考)=/i.test(part)) ?? ''
    // 支持 glm-5.3@high 写法（与 lib/resolve.js 的 splitEffort 一致）
    const at = modelPart.lastIndexOf('@')
    const model = at > 0 ? modelPart.slice(0, at) : modelPart
    const atEffort = at > 0 ? modelPart.slice(at + 1) : undefined
    const effortPart = parts.find(part => /^(effort|think|思考)=/i.test(part))
    const rawEffort = effortPart === undefined ? atEffort : effortPart.split('=')[1]
    const effort = rawEffort === undefined || rawEffort === '' ? undefined : normalizeEffort(rawEffort)
    return {
      model: model === '' ? undefined : model,
      effort,
    }
  }
  if (!mentionsSubagent(text)) return {}
  // glm-5.3 / kimi-k3 / deepseek-v4.1-flash-1017 / claude-sonnet-4.5 …
  const tokens = text.match(/[a-z][a-z0-9]*(?:[.\-_][a-z0-9]+)*/gi) ?? []
  const models = tokens
    .map(token => token.replace(/[.,;:]+$/, ''))
    .filter(token => MODEL_PREFIX.test(token) && (token.length >= 3 || /^o[134]$/i.test(token)) && token.length <= 48)
  const model = models.length === 0 ? undefined : models[models.length - 1]
  const effortMatch = text.match(/(?:思考(?:强度|等级|档位)?(?:\s*[:：=]\s*|\s*(?:开到?|调到?|设为?|用)?\s*)|(?:thinking|effort|thoughtLevel)\s*[:：=]?\s*)(off|low|medium|high|xhigh|max|minimal|\u4f4e|\u4e2d|\u9ad8|\u5f3a|\u6df1|\u5feb|\u7701)/i)
  const effort = effortMatch === null ? undefined : normalizeEffort(effortMatch[1])
  return {
    model,
    effort,
  }
}

function normalizeEffort(value) {
  const map = { '低': 'low', '中': 'medium', '高': 'high', '强': 'high', '深': 'high', '快': 'low', '省': 'low' }
  const lower = String(value ?? '').toLowerCase()
  return Object.hasOwn(map, lower) ? map[lower] : lower
}
