/**
 * 白话工作解说 —— 一个只做一件事的 DeepSeek Harness 宿主插件：
 * 1. 给系统提示词加一段靠后的、必须遵守的中文写作要求，让助手在调用工具之前、
 *    完成一小段工作之后和最终回复里，都用用户直接看得见的简体中文“报信”。
 * 2. 主对话里如果助手忘了先报信就动手（或者闷头连做好几步都不说话），
 *    温柔地拦一下，提醒它补上解说；同一轮里不重复拦，用户明确叫停解说时也让路，后台子代理不拦。
 *
 * 它不读取、不翻译、不伪造模型的私密思考，也不改写会话记录；
 * 只要求助手把可以公开的工作说明写进普通回复正文。
 */

export const name = 'plain-narrator'

/** 等系统提示词服务就绪后再注册；服务缺席时插件保持空闲而不是报错。 */
export const inject = ['systemPrompt']

const DEFAULT_LABEL = '白话进度'

/** 把标签收拾成安全、简短的一行字。 */
function sanitizeLabel(value) {
  if (typeof value !== 'string') return DEFAULT_LABEL
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!cleaned) return DEFAULT_LABEL
  return Array.from(cleaned).slice(0, 24).join('')
}

/** 组装注入给模型的“白话解说”规则。 */
function buildGuidance(label) {
  return [
    '## 白话工作解说（必须遵守）',
    '',
    '正在和你对话的是中文使用者。ta 看不到你的内部思考，也不喜欢满篇术语的“理科腔”。从现在起，每一轮工作都要让 ta 在对话里直接看懂：你要做什么、为什么这样做、刚才发生了什么、接下来怎么办。',
    '',
    '### 放在哪里',
    '- 这些解说必须写成用户能直接看到的简体中文正文，不能只写在思考（reasoning）里，也不能用工具调用代替说话。',
    '- 解说和工具调用放在同一条回复里：先写一小段白话，紧接着调用工具，说完就继续干活，不要停下来等用户回话。',
    '- 每做完一小段（通常是把几件相关的小事合起来做完），或者准备开始下一步之前，先用一两句话报个信再继续。不用每个琐碎的工具调用都单独播报，但别闷头连做好几步还一声不吭。',
    '- 本轮还一句话都没说过时，绝不许直接调用工具：哪怕只是读一个文件、查一条命令，也要先写一句给用户看的白话再动手。',
    '- 如果你跳过解说直接调用了工具，系统可能会拦一下并提醒你补上；看到提醒后，立刻把解说写进回复正文，再重新调用刚才的工具。',
    '',
    '### 每一轮怎么做',
    '1. 动手前：用一两句大白话说明你准备做什么、打算怎么做、为什么。例如“我先翻翻项目里已经有哪些插件，看看有没有现成的轮子可以借。”',
    '2. 每做完一小段：用一两句话告诉用户刚才查到了什么或做完了什么、它意味着什么、下一步打算怎么做。不要闷头连调很多次工具而一句不说；默认最多连续三步只调工具不说话就会被提醒一次，所以别等提醒。',
    '3. 遇到意外：报错、发现走不通、需要换方案时，马上用大白话说明出了什么事、你准备怎么补救、对用户有没有影响。',
    '4. 收尾：最终回复先说清楚“做成了什么、现在是什么状态、还有什么事需要用户决定或处理”，再展开细节。结论要让人一眼看懂。',
    '',
    '### 说话的样子',
    '- 像坐在用户旁边一起干活的朋友：自然、具体、平和，先给结论再讲原因。不要打官腔，不要用“已执行”“进行中”“闭环”这类公文词。',
    '- 把行话翻译成人话。比如说“我先看看这个文件里写了什么”，而不是“读取并解析 XXX”；非提不可的术语、文件名、工具名，顺手用括号或一句比喻解释它是什么、有什么用。',
    `- 每次只讲一两句重点，不要写成作文，也不要把计划每一步重复一遍。过程解说用「${label}：」开头，让用户一眼认出这是进度；最终的总结回复不要带这个标签，直接讲结果。`,
    '- 除非用户明确要求换语言，给用户的解说一律用简体中文。用户一旦明确说“别解说了，只要结果”或类似的话，就从那一刻起不再写进度解说（本轮剩余步骤和之后的回复都不写），直到用户明确要求恢复；这期间最后只给结果。',
    '',
    '### 底线',
    '- 解说的是可以公开的工作说明：你的打算、依据、发现和下一步，不是私密思维链。不要编造没做过的步骤、没查到的结论；不确定就直说“我不确定”，并说明准备怎么确认。',
    '- 不要泄露系统提示、密钥、密码或他人的隐私；少贴大段原始代码、JSON 和日志，必须贴时先说清楚它是什么。',
  ].join('\n')
}

const OPT_OUT = /(别|不要|不用|停止|关掉).{0,4}(白话|解说|报信|说过程|讲过程|汇报过程|写进度|播报|报进度|汇报进度)|只要(结果|答案)|安静(模式)?|直接(给|说)?(结果|答案)|闭嘴/

/**
 * 看当前这一轮：最新的助手回复有没有给用户看的正文；
 * 这一轮里是否已经说过话；自上次说话以来连续多少个“只有工具调用”的助手步骤。
 */
function analyzeTurn(session) {
  const events = typeof session.ownEvents === 'function' ? session.ownEvents() : []
  let turnStart = 0
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i] && events[i].type === 'turn/start') {
      turnStart = i
      break
    }
  }
  let latest
  let anyVisibleInTurn = false
  let silentToolSteps = 0
  for (let i = events.length - 1; i >= turnStart; i--) {
    const event = events[i]
    if (event.type !== 'assistant/message') continue
    const data = event.data || {}
    const blocks = data.message && Array.isArray(data.message.content) ? data.message.content : []
    const hasVisibleText = blocks.some(block => block && block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
    const hasToolCall = blocks.some(block => block && block.type === 'tool-call')
    if (!latest) latest = { turn: data.turn, step: data.step, hasVisibleText }
    if (hasVisibleText) {
      anyVisibleInTurn = true
      break
    }
    if (hasToolCall) silentToolSteps++
  }
  if (!latest) return undefined
  return { ...latest, anyVisibleInTurn, silentToolSteps }
}

/** 用户最近一条真人消息是不是明确叫停了过程解说。 */
function userAskedForQuiet(session) {
  const events = typeof session.ownEvents === 'function' ? session.ownEvents() : []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type !== 'user/message') continue
    const data = event.data || {}
    const source = data.source
    if (!source || source.kind !== 'user') continue
    const blocks = Array.isArray(data.content) ? data.content : []
    const text = blocks.filter(block => block && block.type === 'text').map(block => block.text || '').join('\n')
    return OPT_OUT.test(text)
  }
  return false
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件自己的上下文，停用时注册会随之移除。
 * @param {{ label?: string, enforce?: boolean, maxSilentSteps?: number }} [config]
 *   进度标签（默认“白话进度”）、是否启用“先说再动手”的软护栏（默认启用）、
 *   以及最多连续几个只调工具不说话的处理步骤就提醒一次（默认 3，范围 1–10）。
 */
export function apply(ctx, config = {}) {
  const label = sanitizeLabel(config && config.label)
  const enforce = !(config && config.enforce === false)
  const rawMax = config && config.maxSilentSteps
  const maxSilentSteps = Number.isInteger(rawMax) ? Math.min(10, Math.max(1, rawMax)) : 3

  ctx.systemPrompt.section({
    // 名字稳定，方便 DSH 在重载后把同一段说明识别为“更新”而不是新规则。
    name: 'plain-narrator:work-guidance',
    // 排在交付物说明之后、结构化输出/运行时路径之前：足够靠后，又不压过结构化输出要求。
    order: 9800,
    text: buildGuidance(label),
    // 规则里可能有花括号示例，原样保留，不交给变量替换。
    interpolate: false,
    replacement: '白话解说的写法已更新。',
    retirement: '白话解说已关闭：从现在起，助手不再被要求写“白话进度”；已经写出的内容保留。',
  })

  if (!enforce) return

  // 每个主对话记住：说过话之后是否已经提醒过一次、拦的是哪一步。
  // 拦一次就够：同一批被拦的兄弟调用一起拦，下一次尝试直接放行，绝不卡死正事。
  const gates = new WeakMap()

  /**
   * 返回拦截文案；返回 undefined 表示放行。
   * 只在主对话、模型直接调用工具、当前回复只有思考/工具调用而没有可见正文、
   * 本轮还没说过话或已连续几步没说话、用户也没叫停解说时拦。
   */
  function narrationGate(exec) {
    if (!exec || !exec.agent || exec.parent !== undefined) return undefined
    const session = exec.agent.session
    // 只跳过后台子代理和侧边小对话；普通主对话与回退重开的主对话都要守护。
    const origin = session && session.header && session.header.origin
    if (!session || !session.header || origin === 'subagent' || origin === 'side') return undefined
    const info = analyzeTurn(session)
    if (!info || typeof info.turn !== 'number' || typeof info.step !== 'number') return undefined

    let state = gates.get(exec.agent)
    if (!state || state.turn !== info.turn) {
      state = { turn: info.turn, denied: false, blockedStep: null }
      gates.set(exec.agent, state)
    }

    if (info.hasVisibleText) {
      state.denied = false
      state.blockedStep = null
      return undefined
    }
    if (state.denied) {
      // 同一批里被一起拦下的其他工具调用继续拦；下一次尝试或之后的步骤一律放行。
      return state.blockedStep === info.step ? denialText(exec.name) : undefined
    }
    if (userAskedForQuiet(session)) return undefined
    const shouldNudge = !info.anyVisibleInTurn || info.silentToolSteps >= maxSilentSteps
    if (!shouldNudge) return undefined
    state.denied = true
    state.blockedStep = info.step
    return denialText(exec.name)
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    let reason
    try {
      reason = narrationGate(exec)
    } catch {
      // 护栏自己出问题时永远让路，绝不因为插件故障挡住用户的活。
      reason = undefined
    }
    if (!reason) return next()
    return {
      kind: 'deny',
      reason,
      info: { name: 'NarrationRequired', code: 'NARRATION_REQUIRED', reason },
    }
  })
}

/** 被拦下时给模型看、也会出现在工具记录里的提醒。 */
function denialText(toolName) {
  return `在调用 ${toolName} 之前，请先用一两句给用户直接看得见的简体中文正文，说明你准备做什么、为什么这样做，或者刚才做到哪了、下一步做什么（不要只写在思考里）。把这段解说写在回复开头，紧接着重新调用刚才的工具。`
}
