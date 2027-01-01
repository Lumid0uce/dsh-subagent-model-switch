#!/usr/bin/env node
/**
 * 自检脚本：不碰真机配置，全部在临时目录里跑。
 *   node test/selftest.mjs
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const hooks = join(root, 'zcode', 'hooks')

const home = mkdtempSync(join(tmpdir(), 'smsw-home-'))
const data = join(home, 'plugin-data', 'subagent-model-switch')
const env = { ...process.env, ZCODE_HOME: home, ZCODE_PLUGIN_DATA: data }

let failures = 0
function check(label, condition, extra = '') {
  const ok = Boolean(condition)
  if (!ok) failures += 1
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || extra === '' ? '' : `  <- ${extra}`}\n`)
}

function runHook(file, payload) {
  const out = execFileSync(process.execPath, [join(hooks, file)], {
    input: JSON.stringify(payload) + '\n',
    env,
    encoding: 'utf8',
  })
  const text = out.trim()
  return text === '' ? undefined : JSON.parse(text)
}

// ---------- 1. resolve.js ----------
const resolveModule = await import(pathToFileURL(join(root, 'lib', 'resolve.js')).href)
const rows = [
  { provider: 'wb', model: 'cn:glm-5.3-flash', name: 'GLM-5.3 Flash' },
  { provider: 'wb', model: 'cn:kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
  { provider: 'wb', model: 'cn:deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
  { provider: 'ali', model: 'deepseek-v4.1-flash-1017', name: 'deepseek-v4.1-flash-1017' },
  { provider: 'xiaomi', model: 'kimi-k3', name: 'kimi-k3' },
]
const r1 = resolveModule.matchRoute('glm', rows)
check('matchRoute 别名 glm', r1.route?.model === 'cn:glm-5.3-flash', JSON.stringify(r1))
const r2 = resolveModule.matchRoute('wb/cn:kimi-k3.1-pro', rows)
check('matchRoute provider/model 精确', r2.route?.provider === 'wb' && r2.route?.model === 'cn:kimi-k3.1-pro', JSON.stringify(r2))
const r3 = resolveModule.matchRoute('kimi', rows)
check('matchRoute 别名命中 kimi 系模型', /kimi/i.test(r3.route?.model ?? ''), JSON.stringify(r3))
const r3b = resolveModule.matchRoute('flash', rows)
check('同分多候选要求精确指定而不是瞎选', typeof r3b.error === 'string', JSON.stringify(r3b))
const r4 = resolveModule.matchRoute('deepseek@high', rows)
check('matchRoute @effort 拆分', r4.effort === 'high' && typeof r4.route?.model === 'string', JSON.stringify(r4))
const r5 = resolveModule.matchRoute('不存在的模型xyz', rows)
check('matchRoute 未命中给错', typeof r5.error === 'string', JSON.stringify(r5))
check('adapterName 合规', /^[a-z][a-z0-9-]{0,31}$/.test(resolveModule.adapterName('wb', 'cn:glm-5.3-flash')),
  resolveModule.adapterName('wb', 'cn:glm-5.3-flash'))

// ---------- 2. ZCode hooks ----------
const started = runHook('session-start.mjs', { session_id: 's1', source: 'startup', hook_event_name: 'SessionStart' })
check('SessionStart 无输出且不崩', started === undefined)

const submitted = runHook('user-prompt-submit.mjs', {
  session_id: 's1',
  hook_event_name: 'UserPromptSubmit',
  prompt: '用 glm-5.3 开个子代理去查一下这个目录结构',
})
const context = submitted?.hookSpecificOutput?.additionalContext ?? ''
check('UserPromptSubmit 认出模型并注入提醒', /glm-5\.3/.test(context) && /sm-glm-5-3/.test(context), context)
const statePath = join(data, 'state.json')
check('状态落盘含 model/adapter', existsSync(statePath) && JSON.parse(readFileSync(statePath, 'utf8')).model === 'glm-5.3')
check('适配器文件已生成', existsSync(join(home, 'agents', 'sm-glm-5-3.md')))

const rewritten = runHook('pre-tool-use.mjs', {
  session_id: 's1',
  hook_event_name: 'PreToolUse',
  tool_name: 'Agent',
  tool_input: { description: '查目录', prompt: '列出目录', subagent_type: 'general-purpose' },
})
const updated = rewritten?.hookSpecificOutput?.updatedInput ?? {}
check('PreToolUse 把 subagent_type 换成适配器', updated.subagent_type === 'sm-glm-5-3', JSON.stringify(rewritten))
check('PreToolUse 保留其它参数', updated.prompt === '列出目录' && updated.description === '查目录')

const exploreCall = runHook('pre-tool-use.mjs', {
  session_id: 's1',
  hook_event_name: 'PreToolUse',
  tool_name: 'Agent',
  tool_input: { description: '搜索', prompt: '找一下', subagent_type: 'Explore' },
})
check('Explore 走只读适配器', exploreCall?.hookSpecificOutput?.updatedInput?.subagent_type === 'sm-glm-5-3-ro',
  JSON.stringify(exploreCall))
const roFile = join(home, 'agents', 'sm-glm-5-3-ro.md')
check('只读适配器带 tools 白名单', existsSync(roFile) && /tools: Read, Grep, Glob/.test(readFileSync(roFile, 'utf8')))

const cleared = runHook('user-prompt-submit.mjs', {
  session_id: 's1',
  hook_event_name: 'UserPromptSubmit',
  prompt: '[[zmodel:off]]',
})
check('/zmodel off 清空偏好', /取消/.test(cleared?.hookSpecificOutput?.additionalContext ?? ''),
  JSON.stringify(cleared))
const afterOff = runHook('pre-tool-use.mjs', {
  session_id: 's1',
  hook_event_name: 'PreToolUse',
  tool_name: 'Agent',
  tool_input: { subagent_type: 'general-purpose' },
})
check('清空后不再改写', afterOff === undefined, JSON.stringify(afterOff))

const marker = runHook('user-prompt-submit.mjs', {
  session_id: 's2',
  hook_event_name: 'UserPromptSubmit',
  prompt: '[[zmodel:glm-4.6 effort=high]]',
})
check('确定式标记也能设模型', /glm-4\.6/.test(marker?.hookSpecificOutput?.additionalContext ?? ''),
  JSON.stringify(marker))
check('标记里的 effort 写进适配器', /thoughtLevel: high/.test(readFileSync(join(home, 'agents', 'sm-glm-4-6.md'), 'utf8')))

const plain = runHook('user-prompt-submit.mjs', {
  session_id: 's3',
  hook_event_name: 'UserPromptSubmit',
  prompt: '帮我把这个函数重命名一下',
})
check('没提子代理的普通请求不动状态', plain === undefined, JSON.stringify(plain))

// ---------- 3. 安装器 dry-run ----------
const dryHome = mkdtempSync(join(tmpdir(), 'smsw-dry-'))
const dryEnv = { ...process.env, ZCODE_HOME: dryHome }
const dryOut = execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs'), '--dry-run'], {
  env: dryEnv,
  encoding: 'utf8',
})
check('installer dry-run 正常退出并打印计划', /\[dry-run\]/.test(dryOut) && /hooks\.enabled/.test(dryOut))

execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs')], {
  env: dryEnv,
  encoding: 'utf8',
})
const dryConfig = JSON.parse(readFileSync(join(dryHome, 'cli', 'config.json'), 'utf8'))
check('installer 写入 hooks.enabled=true', dryConfig.hooks?.enabled === true, JSON.stringify(dryConfig.hooks?.enabled))
check('installer 写入三个事件', ['SessionStart', 'UserPromptSubmit', 'PreToolUse'].every(event => Array.isArray(dryConfig.hooks?.[event])))
check('installer 复制了插件目录', existsSync(join(dryHome, 'plugins', 'subagent-model-switch', '.zcode-plugin', 'plugin.json')))
check('installer 预生成适配器', existsSync(join(dryHome, 'agents', 'sm-glm-5-3.md')))

execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs')], { env: dryEnv, encoding: 'utf8' })
const twice = JSON.parse(readFileSync(join(dryHome, 'cli', 'config.json'), 'utf8'))
check('重复安装不产生重复 hook 条目', twice.hooks.PreToolUse.length === 1, JSON.stringify(twice.hooks.PreToolUse.length))

execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs'), '--uninstall'], { env: dryEnv, encoding: 'utf8' })
const afterUninstall = JSON.parse(readFileSync(join(dryHome, 'cli', 'config.json'), 'utf8'))
check('卸载移除 hook 条目', (afterUninstall.hooks?.PreToolUse ?? []).length === 0 || afterUninstall.hooks?.PreToolUse === undefined,
  JSON.stringify(afterUninstall.hooks))
check('卸载删除插件目录', !existsSync(join(dryHome, 'plugins', 'subagent-model-switch')))

// ---------- 4. 回归检查 ----------
const longModel = 'deepseek-v4.1-flash-reasoner-1017-preview'
const sharedModule = await import(pathToFileURL(join(hooks, '_shared.mjs')).href)
const nameRw = sharedModule.adapterName(longModel)
const nameRo = sharedModule.adapterName(longModel, { readOnly: true })
check('超长模型名的只读适配器名仍带 -ro 且不撞名且合规',
  nameRo !== nameRw && nameRo.endsWith('-ro') && /^[a-z][a-z0-9-]{0,31}$/.test(nameRo) && /^[a-z][a-z0-9-]{0,31}$/.test(nameRw), `${nameRw} / ${nameRo}`)
const dshRo = resolveModule.adapterName('wb', longModel, { readOnly: true })
check('lib adapterName 超长时保留 -ro', dshRo.endsWith('-ro') && dshRo.length <= 32 && dshRo !== resolveModule.adapterName('wb', longModel), dshRo)
check('normalizeEffort 不吃原型属性', resolveModule.normalizeEffort('constructor') === 'constructor')
const rQwen = resolveModule.matchRoute('qwen-max', [
  { provider: 'p', model: 'minimax-m2', name: 'MiniMax M2' },
  { provider: 'p', model: 'qwen-plus', name: 'Qwen Plus' },
])
check('别名不能把 qwen-max 路由到 minimax', rQwen.route === undefined, JSON.stringify(rQwen))
const rScoped = resolveModule.matchRoute('ali/glm-9', [
  { provider: 'ali', model: 'kimi-k3' },
  { provider: 'wb', model: 'glm-9' },
])
check('指定 provider 后不会落到别的 provider 的同名模型', rScoped.route?.provider !== 'wb', JSON.stringify(rScoped))
const rAmb = resolveModule.matchRoute('glm5.3', [
  { provider: 'wb', model: 'GLM-5.3' },
  { provider: 'wb', model: 'glm-5.3' },
  { provider: 'ali', model: 'glm.5.3' },
])
check('归一化后相等的多个不同 id 要求精确指定', typeof rAmb.error === 'string', JSON.stringify(rAmb))

// provider/model 精确与歧义与不存在的 provider
const rCaseExact = resolveModule.matchRoute('wb/glm-5.3', [
  { provider: 'wb', model: 'GLM-5.3' },
  { provider: 'wb', model: 'glm-5.3' },
])
check('provider/model 区分大小写精确匹配优先于归一化命中', rCaseExact.route?.model === 'glm-5.3', JSON.stringify(rCaseExact))
const rProvAmb = resolveModule.matchRoute('wb/glm5.3', [
  { provider: 'wb', model: 'GLM-5.3' },
  { provider: 'wb', model: 'glm.5.3' },
])
check('provider/model 归一化多候选报歧义', typeof rProvAmb.error === 'string' && rProvAmb.ambiguous === true, JSON.stringify(rProvAmb))
check('provider/ 空模型名报错', typeof resolveModule.matchRoute('wb/', rows).error === 'string')
const rMissingProv = resolveModule.matchRoute('nonexistent/glm-5.3', [
  { provider: 'wb', model: 'glm-5.3' },
  { provider: 'sf', model: 'deepseek-ai/DeepSeek-V3' },
])
check('不存在的 provider 不会悄悄落到其它 provider', rMissingProv.route === undefined, JSON.stringify(rMissingProv))
const rTypoSlash = resolveModule.matchRoute('typo/deepseek-v3', [
  { provider: 'sf', model: 'deepseek-ai/DeepSeek-V3' },
])
check('不存在的 provider 不会借别名落到带 / 的模型', rTypoSlash.route === undefined, JSON.stringify(rTypoSlash))
const rOrgModel = resolveModule.matchRoute('deepseek-ai/DeepSeek-V3', [
  { provider: 'sf', model: 'deepseek-ai/DeepSeek-V3' },
  { provider: 'wb', model: 'DeepSeek-V3' },
])
check('本身含 / 的 org/model id 仍可匹配', rOrgModel.route?.provider === 'sf' && rOrgModel.route?.model === 'deepseek-ai/DeepSeek-V3', JSON.stringify(rOrgModel))
const vertexRows = [{ provider: 'vertex', model: 'claude-3-5-sonnet@20240620' }]
const rAtExact = resolveModule.matchRoute('vertex/claude-3-5-sonnet@20240620', vertexRows)
check('含 @ 的真实模型 id 不被误拆为 effort', rAtExact.route?.model === 'claude-3-5-sonnet@20240620' && rAtExact.effort === undefined, JSON.stringify(rAtExact))
const rAtWithEffort = resolveModule.matchRoute('vertex/claude-3-5-sonnet@20240620@high', vertexRows)
check('含 @ 的模型 id 仍可叠加 @effort', rAtWithEffort.route?.model === 'claude-3-5-sonnet@20240620' && rAtWithEffort.effort === 'high', JSON.stringify(rAtWithEffort))

// 超长模型名在 UserPromptSubmit 里也要生成正确的 -ro 适配器并在提示里引用合规名字
const longSubmitted = runHook('user-prompt-submit.mjs', {
  session_id: 's-long',
  prompt: `[[zmodel:${longModel} effort=high]]`,
})
const longCtx = longSubmitted?.hookSpecificOutput?.additionalContext ?? ''
check('超长模型名 UserPromptSubmit 给出真实合法的 -ro 适配器名并落盘',
  longCtx.includes(`\`${nameRo}\``) && !longCtx.includes(`${nameRw}-ro`)
  && existsSync(join(home, 'agents', `${nameRo}.md`))
  && /thoughtLevel: high/.test(readFileSync(join(home, 'agents', `${nameRo}.md`), 'utf8')),
  longCtx)

// PreToolUse 遇到 model: "inherit" 时改写 subagent_type 并清除 inherit
const inheritCall = runHook('pre-tool-use.mjs', {
  session_id: 's-long',
  hook_event_name: 'PreToolUse',
  tool_name: 'Agent',
  tool_input: { subagent_type: 'general-purpose', model: 'inherit', prompt: 'hi' },
})
check('PreToolUse 改写时移除 model: inherit 防止覆盖适配器模型',
  inheritCall?.hookSpecificOutput?.updatedInput?.subagent_type === nameRw
  && !('model' in (inheritCall?.hookSpecificOutput?.updatedInput ?? {})),
  JSON.stringify(inheritCall))

// 自然语言思考强度与 o3/o365 边界
const nlHigh = sharedModule.detectPreference('用 GLM-5.3 开个子代理，思考开高一点')
check('自然语言识别「思考开高一点」', nlHigh.model === 'GLM-5.3' && nlHigh.effort === 'high', JSON.stringify(nlHigh))
const nlO3 = sharedModule.detectPreference('用 o3 开个子代理查一下')
check('自然语言可识别 o3', nlO3.model === 'o3', JSON.stringify(nlO3))
const nlO365 = sharedModule.detectPreference('派一个子代理检查 o365 和 o2o 配置')
check('o365 / o2o 不误识别为模型名', nlO365.model === undefined, JSON.stringify(nlO365))

// 空环境变量 ZCODE_PLUGIN_DATA="" 不崩溃且回退到默认目录
const emptyDataOut = execFileSync(process.execPath, [join(hooks, 'user-prompt-submit.mjs')], {
  input: JSON.stringify({ session_id: 's-empty-env', prompt: '[[zmodel:glm-5.3]]' }),
  env: { ...process.env, ZCODE_HOME: home, ZCODE_PLUGIN_DATA: '' },
  encoding: 'utf8',
})
check('空 ZCODE_PLUGIN_DATA 回退默认目录不崩溃', /glm-5\.3/.test(emptyDataOut), emptyDataOut)

// index.js 工具行为：subagent_models(provider + query) 与 subagent_model(provider + 含/模型)
const pluginModule = await import(pathToFileURL(join(root, 'index.js')).href)
const registeredTools = new Map()
let lastActivation = null
const mockRows = {
  wb: [{ id: 'cn:glm-5.3-flash', name: 'GLM-5.3 Flash' }],
  siliconflow: [{ id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3' }],
  openrouter: [{ id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3' }],
}
const mockCtx = {
  tools: { register: tool => { registeredTools.set(tool.name, tool); return () => {} } },
  subagents: {
    getProvider: () => ({ capabilities: { agentOptions: true } }),
    startActivation: async opts => { lastActivation = opts; return { name: 'sub-1' } },
  },
  effect: fn => fn(),
  get: name => name !== 'llm' ? undefined : {
    listProviders: async () => Object.keys(mockRows).map(id => ({ id, name: id })),
    listModels: async id => mockRows[id] ?? [],
    resolveModelInfo: async (provider, model) => {
      if (!(mockRows[provider] ?? []).some(m => m.id === model)) throw new Error('not found')
      return { description: 'desc', reasoning: { efforts: [{ id: 'high' }] } }
    },
    resolveCallConfig: async () => ({}),
  },
}
pluginModule.apply(mockCtx, { injectPrompt: false })
const discOut = await registeredTools.get('subagent_models').execute({ provider: 'wb', query: 'glm' }, {})
check('subagent_models 同时传 provider 与 query 时按 query 过滤', discOut === '最佳匹配：wb/cn:glm-5.3-flash', discOut)
const discInfo = await registeredTools.get('subagent_models').execute({ provider: 'wb', model: 'cn:glm-5.3-flash' }, {})
check('subagent_models 缺 defaultEffort 时不输出 undefined', !/undefined/.test(discInfo), discInfo)
await registeredTools.get('subagent_model').execute(
  { provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-V3', description: 't', prompt: 'p' },
  { agent: {} },
)
check('subagent_model 传 provider + 含/模型 id 时保留指定 provider',
  lastActivation?.agentOptions?.provider === 'siliconflow' && lastActivation?.agentOptions?.model === 'deepseek-ai/DeepSeek-V3',
  JSON.stringify(lastActivation?.agentOptions))
await registeredTools.get('subagent_model').execute(
  { provider: 'wb', model: 'glm@high', description: 't', prompt: 'p' },
  { agent: {} },
)
check('subagent_model 传 provider + 别名@effort 时在指定 provider 内解析',
  lastActivation?.agentOptions?.provider === 'wb'
  && lastActivation?.agentOptions?.model === 'cn:glm-5.3-flash'
  && lastActivation?.agentOptions?.reasoningEffort === 'high',
  JSON.stringify(lastActivation?.agentOptions))

// 安装器：--plugin-dir 指向源目录的父目录（如仓库根或磁盘根）时必须中止而不写坏配置
const overlapHome = mkdtempSync(join(tmpdir(), 'smsw-ov-'))
let parentOverlapAborted = false
try {
  execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs'), '--plugin-dir', root, '--no-agents'], {
    env: { ...process.env, ZCODE_HOME: overlapHome }, encoding: 'utf8', stdio: 'pipe',
  })
} catch {
  parentOverlapAborted = true
}
check('plugin-dir 为源目录父目录时中止且不写 config.json',
  parentOverlapAborted && !existsSync(join(overlapHome, 'cli', 'config.json')))
let rootDriveAborted = false
const fsRoot = resolve(root).match(/^[a-zA-Z]:\\/)?.[0] ?? '/'
try {
  execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs'), `--plugin-dir=${fsRoot}`, '--dry-run', '--no-agents'], {
    env: { ...process.env, ZCODE_HOME: overlapHome }, encoding: 'utf8', stdio: 'pipe',
  })
} catch {
  rootDriveAborted = true
}
check('plugin-dir 为根目录时也被识别为与源目录重叠并中止', rootDriveAborted)
rmSync(overlapHome, { recursive: true, force: true })

runHook('user-prompt-submit.mjs', { session_id: 's4', prompt: '[[zmodel:glm-4.6@low]]' })
check('标记支持 model@effort', /thoughtLevel: low/.test(readFileSync(join(home, 'agents', 'sm-glm-4-6.md'), 'utf8')))
runHook('user-prompt-submit.mjs', { session_id: 's4', prompt: '[[zmodel:glm-4.6 effort=HIGH]]' })
check('换 effort 后已存在的适配器会更新 thoughtLevel',
  /thoughtLevel: high/.test(readFileSync(join(home, 'agents', 'sm-glm-4-6.md'), 'utf8')))
runHook('user-prompt-submit.mjs', { session_id: 's4', prompt: '[[zmodel:glm-4.6]]' })
check('去掉 effort 后 thoughtLevel 也被移除',
  !/thoughtLevel/.test(readFileSync(join(home, 'agents', 'sm-glm-4-6.md'), 'utf8')))
const bomOut = execFileSync(process.execPath, [join(hooks, 'user-prompt-submit.mjs')], {
  input: '\uFEFF' + JSON.stringify({ session_id: 's5', prompt: '[[zmodel:glm-5.3]]' }),
  env,
  encoding: 'utf8',
})
check('stdin 带 BOM 也能解析', /glm-5\.3/.test(bomOut), bomOut)

// 安装器：config.json 不是合法 JSON 时必须中止而不是覆盖
const badHome = mkdtempSync(join(tmpdir(), 'smsw-bad-'))
mkdirSync(join(badHome, 'cli'), { recursive: true })
const badConfig = join(badHome, 'cli', 'config.json')
writeFileSync(badConfig, '{ // jsonc comment\n  "keep": true,\n}\n', 'utf8')
let installerAborted = false
try {
  execFileSync(process.execPath, [join(root, 'zcode', 'bin', 'install-zcode.mjs'), '--no-agents'], {
    env: { ...process.env, ZCODE_HOME: badHome }, encoding: 'utf8', stdio: 'pipe',
  })
} catch {
  installerAborted = true
}
check('config.json 非法时安装器中止且不覆盖原文件', installerAborted && /keep/.test(readFileSync(badConfig, 'utf8')))
rmSync(badHome, { recursive: true, force: true })

rmSync(home, { recursive: true, force: true })
rmSync(dryHome, { recursive: true, force: true })

process.stdout.write(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)
