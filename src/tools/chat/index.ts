import { Context, h, Schema } from '@luckylillia-dev/plugin-sdk'
import type { ReasoningEffort } from '../../ai.js'
import { formatCacheSummary, formatTokens, type DailyBudget } from '../../agent/budget.js'
import type { SessionManager } from '../../agent/index.js'
import { runTurn } from '../../agent/loop.js'
import type { OwnerNotesStore } from '../../agent/owner-notes.js'
import { AgentSession, type ChatBinding } from '../../agent/session.js'
import { DEFAULT_BG_TIMEOUT_MS, type BackgroundTaskManager } from '../../agent/tasks.js'
import { loadImageTarget } from '../../chat/media.js'
import { assertHarnessSession } from '../../tools-service/guard.js'
import { errorText, fail } from '../../tools-service/index.js'
import type { Sandbox } from '../files/paths.js'

export interface ChatToolsDeps {
  daily?: DailyBudget
  manager?: SessionManager
  model?: () => string
  ownerNotes?: OwnerNotesStore
  tasks?: BackgroundTaskManager
  sandbox?: Sandbox
}

export interface ResolvedModelTarget {
  ai: string
  model: string
  label: string
}

/** Resolves `(ai, model)` or `"ai/model"` or bare `"model"` against `ctx.ai.list()`. */
export function resolveModelTarget(
  ctx: Context,
  rawAi?: string,
  rawModel?: string,
): ResolvedModelTarget | string {
  const aiService = ctx.get('ai')
  if (!aiService || typeof aiService.list !== 'function') {
    return 'AI 服务当前不可用'
  }
  const services = aiService.list()
  if (!services.length) return '当前没有配置任何 AI 服务'

  let aiInput = rawAi?.trim() || ''
  let modelInput = rawModel?.trim() || ''

  // Accept "Service/model" passed in either parameter
  if (aiInput && !modelInput && aiInput.includes('/')) {
    const slash = aiInput.indexOf('/')
    const left = aiInput.slice(0, slash).trim()
    const right = aiInput.slice(slash + 1).trim()
    if (services.some(s => s.name.toLowerCase() === left.toLowerCase())) {
      aiInput = left
      modelInput = right
    }
  } else if (!aiInput && modelInput.includes('/')) {
    const slash = modelInput.indexOf('/')
    const left = modelInput.slice(0, slash).trim()
    const right = modelInput.slice(slash + 1).trim()
    if (services.some(s => s.name.toLowerCase() === left.toLowerCase())) {
      aiInput = left
      modelInput = right
    }
  }

  if (aiInput) {
    const found = services.find(s => s.name === aiInput)
      ?? services.find(s => s.name.toLowerCase() === aiInput.toLowerCase())
    if (!found) {
      return `找不到 AI 服务「${aiInput}」。可用服务：${services.map(s => s.name).join('、')}`
    }
    const chosenModel = modelInput || found.models[0] || found.model || ''
    if (!chosenModel) return `服务「${found.name}」还没有配置任何模型`
    return { ai: found.name, model: chosenModel, label: `${found.name}/${chosenModel}` }
  }

  if (modelInput) {
    // Match exact service name first if user wrote just a service name
    const asService = services.find(s => s.name.toLowerCase() === modelInput.toLowerCase())
    if (asService) {
      const first = asService.models[0] || asService.model || ''
      if (!first) return `服务「${asService.name}」还没有配置任何模型`
      return { ai: asService.name, model: first, label: `${asService.name}/${first}` }
    }
    const exactOwner = services.find(s => s.models.includes(modelInput))
    if (exactOwner) {
      return { ai: exactOwner.name, model: modelInput, label: `${exactOwner.name}/${modelInput}` }
    }
    const lower = modelInput.toLowerCase()
    for (const s of services) {
      const matched = s.models.find(m => m.toLowerCase() === lower)
      if (matched) return { ai: s.name, model: matched, label: `${s.name}/${matched}` }
    }
    const def = aiService.get()
    if (def) return { ai: def.name, model: modelInput, label: `${def.name}/${modelInput}` }
  }

  return '请提供目标 AI 服务名（ai）或模型名（model），可先用 ai_list 查看可用模型'
}

export function registerChatTools(ctx: Context, deps: ChatToolsDeps = {}) {
  ctx.tool({
    name: 'reply',
    description: '往当前聊天发一条消息或单独发送一张原生图片/GIF 动图（不走 Markdown，GIF 可保持动态）。普通最终文字回答不要用它：轮次结束时会自动发出；需要中途报进度或单独穿插原生图片/GIF 时再用。',
    parameters: Schema.object({
      text: Schema.string().max(2000).description('可选：要发的文字'),
      image: Schema.string().description('可选：单独发送一张原生图片/GIF（开发区相对路径如 draw/a.gif 或 http(s):// 地址，最大 20 MB）'),
    }),
    policy: 'allow',
    async execute({ text, image }, { session }) {
      assertHarnessSession(session)
      const trimmedText = text?.trim() || ''
      const trimmedImg = image?.trim() || ''
      if (!trimmedText && !trimmedImg) return fail('请提供 text 或 image 至少一项')
      if (trimmedText) await session.send(trimmedText)
      if (trimmedImg) {
        if (!(session instanceof AgentSession)) return fail('当前会话不支持原生图片发送')
        const loaded = await loadImageTarget(trimmedImg, { ctx, sandbox: deps.sandbox })
        if (typeof loaded === 'string') return fail(loaded)
        await session.sendMedia(h.image(loaded.buf, loaded.info.mime))
        return { content: trimmedText ? `已发送文字和原生图片 ${trimmedImg}（${loaded.info.mime}, ${loaded.buf.length} 字节）` : `已发送原生图片 ${trimmedImg}（${loaded.info.mime}, ${loaded.buf.length} 字节）` }
      }
      return { content: '已发送' }
    },
  })

  if (deps.daily && deps.manager) {
    const { daily, manager } = deps
    ctx.tool({
      name: 'harness_usage',
      description: '查看 Harness 当前的 AI Token 用量与提示词缓存统计，包括今日总用量、缓存命中/写入与命中率、各模型消耗明细、预算限额、当前会话与全部活跃会话的用量（数值已转换为 K/M/B 人类可读单位）。',
      parameters: Schema.object({}),
      readonly: true,
      policy: 'allow',
      async execute(_, { session }) {
        assertHarnessSession(session)
        const snap = await daily.snapshot()
        const lines: string[] = [`Harness AI 用量统计（${snap.day}）`]

        const currentModel = session instanceof AgentSession ? session.displayModel() : deps.model?.()
        if (currentModel) lines.push(`- 当前模型：${currentModel}`)

        const dailyCache = formatCacheSummary(snap.input, snap.cacheRead, snap.cacheWrite)
        const detailText = snap.calls > 0
          ? `（已记录明细：输入 ${formatTokens(snap.input)} / 输出 ${formatTokens(snap.output)}${dailyCache}，${snap.calls} 次调用）`
          : ''
        lines.push(`- 今日总用量：${formatTokens(snap.total)} tokens${detailText}`)

        if (snap.limit > 0) {
          const pct = Math.min(999, (snap.total / snap.limit) * 100).toFixed(1)
          lines.push(`- 今日预算：${formatTokens(snap.total)} / ${formatTokens(snap.limit)}（${pct}%）`)
        } else {
          lines.push('- 今日预算：不限')
        }

        const modelEntries = Object.entries(snap.models).sort((a, b) => b[1].total - a[1].total)
        if (modelEntries.length) {
          lines.push('- 今日各模型用量：')
          for (const [modelName, stats] of modelEntries) {
            const mCache = formatCacheSummary(stats.input, stats.cacheRead, stats.cacheWrite)
            lines.push(`  - ${modelName}：${formatTokens(stats.total)}（输入 ${formatTokens(stats.input)} / 输出 ${formatTokens(stats.output)}${mCache}，${stats.calls} 次）`)
          }
        }

        if (session instanceof AgentSession) {
          const curTotal = session.usage.input + session.usage.output
          const curCache = formatCacheSummary(session.usage.input, session.usage.cacheRead ?? 0, session.usage.cacheWrite ?? 0)
          lines.push(`- 当前会话：${formatTokens(curTotal)}（输入 ${formatTokens(session.usage.input)} / 输出 ${formatTokens(session.usage.output)}${curCache}）`)
        }

        const all = manager.all()
        const running = all.filter(item => !!item.turn).length
        const memInput = all.reduce((sum, item) => sum + item.usage.input, 0)
        const memOutput = all.reduce((sum, item) => sum + item.usage.output, 0)
        const memCacheRead = all.reduce((sum, item) => sum + (item.usage.cacheRead ?? 0), 0)
        const memCacheWrite = all.reduce((sum, item) => sum + (item.usage.cacheWrite ?? 0), 0)
        const memCache = formatCacheSummary(memInput, memCacheRead, memCacheWrite)
        lines.push(`- 活跃会话：共 ${all.length} 个（运行中 ${running} 个），内存累计 ${formatTokens(memInput + memOutput)}（输入 ${formatTokens(memInput)} / 输出 ${formatTokens(memOutput)}${memCache}）`)

        return { content: lines.join('\n') }
      },
    })

    ctx.tool({
      name: 'model_switch',
      description: '动态切换当前会话使用的 AI 服务、模型或思考等级（从下一步起立即生效并持续到本会话结束，完整保留上下文与所有 Harness 工具能力）。传 reset: true 可恢复默认模型。仅限主人发言时调用。',
      parameters: Schema.object({
        ai: Schema.string().description('目标 AI 服务名称（来自 ai_list，例如 OpenAI、Gemini、Claude；省略时按 model 自动匹配）'),
        model: Schema.string().description('目标模型名称（例如 gpt-6.3-astra、gemini-4-neon、claude-fable-5-2）'),
        reasoningEffort: Schema.union([
          Schema.const('none').description('关闭思考'),
          Schema.const('low').description('低'),
          Schema.const('medium').description('中'),
          Schema.const('high').description('高'),
          Schema.const('xhigh').description('极高'),
        ]).description('可选：同时调整本会话思考等级'),
        reset: Schema.boolean().default(false).description('是否恢复为 Harness 默认配置的模型'),
      }),
      readonly: false,
      policy: 'allow',
      async execute({ ai, model, reasoningEffort, reset }, { session }) {
        assertHarnessSession(session)
        if (!(session instanceof AgentSession)) return fail('当前会话不支持切换模型')
        if (session.turn?.byOwner === false) return fail('只有机器人主人可以切换当前会话的模型')
        if (reset) {
          session.modelOverride = undefined
          return { content: `已恢复本会话默认模型（${deps.model?.() || session.model}），从下一步起生效。` }
        }
        const resolved = resolveModelTarget(ctx, ai, model)
        if (typeof resolved === 'string') return fail(resolved)
        session.modelOverride = {
          ai: resolved.ai,
          model: resolved.model,
          ...reasoningEffort ? { reasoningEffort: reasoningEffort as ReasoningEffort } : {},
        }
        const effortNote = reasoningEffort ? `（思考等级：${reasoningEffort}）` : ''
        return { content: `已将本会话切换为 ${resolved.label}${effortNote}，从下一步开始由该模型接管继续执行。` }
      },
    })

    ctx.tool({
      name: 'delegate_agent',
      description: '派发一个完整的子 Harness Agent 使用指定模型独立干活（具备当前会话允许的全部工具能力，如读写代码、构建测试插件、联网搜索、浏览器、查群聊等）。耗时较长的任务（如高思考等级画图、写插件、深度调研）请传 background: true 放到后台并行运行，主对话立即返回保持 QQ 聊天流畅，后台会自动在 25%/50%/75% 汇报精简进度（≤30字）并在完成后发回最终结果。',
      parameters: Schema.object({
        task: Schema.string().required().min(1).max(16_000).description('交给子代理完成的明确任务描述与必要背景上下文'),
        ai: Schema.string().description('目标 AI 服务名称（来自 ai_list，例如 OpenAI、Gemini、Claude；省略时按 model 自动匹配）'),
        model: Schema.string().description('目标模型名称（例如 gpt-6.3-astra、gemini-4-neon；省略则用该服务的首个模型）'),
        reasoningEffort: Schema.union([
          Schema.const('none').description('关闭思考'),
          Schema.const('low').description('低'),
          Schema.const('medium').description('中'),
          Schema.const('high').description('高'),
          Schema.const('xhigh').description('极高'),
        ]).description('可选：子代理的思考等级'),
        maxSteps: Schema.natural().min(1).max(50).description('可选：子代理最多执行的步数（默认不超过 15 步）'),
        background: Schema.boolean().default(false).description('是否放到后台并行运行（长任务强烈建议 true：主对话不阻塞，自动在 25%/50%/75% 上报≤30字进度，完成后主动发回结果）'),
        estimatedSeconds: Schema.natural().min(5).max(900).description('可选：后台任务预估耗时（秒，默认 180），用于长思考阶段自动按 25%/50%/75% 报进度'),
      }),
      readonly: false,
      policy: 'allow',
      timeout: DEFAULT_BG_TIMEOUT_MS,
      async execute({ task, ai, model, reasoningEffort, maxSteps, background, estimatedSeconds }, { session, signal, progress }) {
        assertHarnessSession(session)
        if (!(session instanceof AgentSession)) return fail('当前会话不支持派发子代理')
        if (session.isSubagent) return fail('子代理不能再次嵌套派发 delegate_agent，请直接用现有工具完成任务')
        const resolved = resolveModelTarget(ctx, ai, model)
        if (typeof resolved === 'string') return fail(resolved)

        if (background && deps.tasks) {
          const started = deps.tasks.start({
            parent: session,
            ai: resolved.ai,
            model: resolved.model,
            label: resolved.label,
            task,
            reasoningEffort: reasoningEffort as ReasoningEffort | undefined,
            maxSteps,
            timeoutMs: DEFAULT_BG_TIMEOUT_MS,
            estimatedMs: estimatedSeconds ? estimatedSeconds * 1000 : undefined,
            deps: manager.deps,
          })
          return {
            content: `已启动后台任务 #${started.id}（${resolved.label}），主对话不阻塞；后台会在 25% / 50% / 75% 汇报进度并在完成后直接发回结果。`,
            details: { taskId: started.id, model: resolved.label, background: true },
          }
        }

        const childController = new AbortController()
        const onParentAbort = () => childController.abort(signal.reason ?? new Error('stopped'))
        if (signal.aborted) return fail('已取消')
        signal.addEventListener('abort', onParentAbort, { once: true })

        const childBinding: ChatBinding = {
          send: (text, reply) => session.send(text, reply ?? session.turn?.reply),
          sendMedia: (fragment, reply) => session.sendMedia(fragment, reply ?? session.turn?.reply),
          approve: request => session.approve(request),
        }

        const child = new AgentSession(session.chat, session.workspace, resolved.label, childBinding, {
          isGroup: session.isGroup,
          isSubagent: true,
          onProgress: text => progress?.(`[${resolved.label}] ${text}`),
        })
        child.origin = session.origin ? { ...session.origin } : undefined
        child.modelOverride = {
          ai: resolved.ai,
          model: resolved.model,
          ...reasoningEffort ? { reasoningEffort: reasoningEffort as ReasoningEffort } : {},
        }
        child.turn = {
          controller: childController,
          step: 0,
          tokens: 0,
          byOwner: session.turn?.byOwner ?? true,
          userId: session.turn?.userId,
          userName: session.turn?.userName,
          reply: session.turn?.reply,
        }
        child.log({ type: 'user', content: task.trim() })

        const baseDeps = manager.deps
        const subDeps = {
          ...baseDeps,
          settings: () => {
            const base = baseDeps.settings()
            const cap = maxSteps ?? Math.min(15, base.maxSteps)
            return { ...base, maxSteps: Math.max(1, Math.min(50, cap)) }
          },
        }

        progress?.(`子代理 ${resolved.label} 开始执行`)
        try {
          const outcome = await runTurn(child, subDeps)
          session.usage.input += child.usage.input
          session.usage.output += child.usage.output
          if (child.usage.cacheRead) session.usage.cacheRead = (session.usage.cacheRead ?? 0) + child.usage.cacheRead
          if (child.usage.cacheWrite) session.usage.cacheWrite = (session.usage.cacheWrite ?? 0) + child.usage.cacheWrite
          const header = `[子代理 ${resolved.label} | ${outcome.steps} 步 · ${formatTokens(outcome.tokens)} tokens · 状态: ${outcome.reason}]`
          return {
            content: `${header}\n\n${outcome.text}`,
            isError: outcome.reason === 'error' || outcome.reason === 'stopped',
            details: {
              ai: resolved.ai,
              model: resolved.model,
              steps: outcome.steps,
              tokens: outcome.tokens,
              reason: outcome.reason,
            },
          }
        } catch (error) {
          return fail(`子代理 ${resolved.label} 执行失败：${errorText(error)}`)
        } finally {
          child.turn = undefined
          child.closed = true
          signal.removeEventListener('abort', onParentAbort)
        }
      },
    })

    if (deps.tasks) {
      const taskManager = deps.tasks
      ctx.tool({
        name: 'task_list',
        description: '查看当前运行中和近期完成的后台并行任务列表（含编号、模型、进度百分比、当前阶段和耗时）。',
        parameters: Schema.object({}),
        readonly: true,
        policy: 'allow',
        async execute(_, { session }) {
          assertHarnessSession(session)
          const list = taskManager.list()
          if (!list.length) return { content: '当前没有运行中或近期的后台任务。' }
          const lines = list.map((item) => {
            const elapsed = Math.max(1, Math.round(((item.finishedAt ?? Date.now()) - item.startedAt) / 1000))
            return `- #${item.id} [${item.status}] ${item.model} | ${item.progress}%（${item.phase}）| ${elapsed}s | ${item.task}`
          })
          return { content: lines.join('\n') }
        },
      })

      ctx.tool({
        name: 'task_cancel',
        description: '取消一个正在后台运行的任务（传任务编号 id）。仅限主人调用。',
        parameters: Schema.object({
          id: Schema.string().required().min(1).description('要取消的后台任务编号，例如 1'),
        }),
        readonly: false,
        policy: 'allow',
        async execute({ id }, { session }) {
          assertHarnessSession(session)
          if (session instanceof AgentSession && session.turn?.byOwner === false) {
            return fail('只有机器人主人可以取消后台任务')
          }
          const cancelled = taskManager.cancel(id)
          if (!cancelled) return fail(`没有正在运行的后台任务 #${id.trim().replace(/^#/, '')}`)
          return { content: `已取消后台任务 #${cancelled.id}（${cancelled.model}）。` }
        },
      })
    }
  }

  if (deps.ownerNotes) {
    const notes = deps.ownerNotes
    ctx.tool({
      name: 'owner_notes_list',
      description: '列出所有已持久保存的主人长期要求（含编号与内容）。',
      parameters: Schema.object({}),
      readonly: true,
      policy: 'allow',
      async execute(_, { session }) {
        assertHarnessSession(session)
        return { content: notes.formatList() }
      },
    })

    ctx.tool({
      name: 'owner_notes_manage',
      description: '新增、修改、删除或清空主人的长期要求（持久化保存，所有会话共享，不会随上下文压缩或重启丢失）。仅限主人发言时调用。',
      parameters: Schema.object({
        action: Schema.union([
          Schema.const('add').description('新增一条长期要求'),
          Schema.const('update').description('修改指定编号的要求'),
          Schema.const('remove').description('删除指定编号的要求'),
          Schema.const('clear').description('清空全部要求'),
        ]).required().description('操作类型'),
        content: Schema.string().max(500).description('要求内容（add 或 update 时必填，简洁明确）'),
        id: Schema.string().description('要求编号，例如 1（update 或 remove 时必填）'),
      }),
      readonly: false,
      policy: 'allow',
      async execute({ action, content, id }, { session }) {
        assertHarnessSession(session)
        // Hard security boundary: never allow non-owners to modify persistent owner requirements
        if (session instanceof AgentSession && session.turn?.byOwner === false) {
          return fail('只有机器人主人可以修改长期要求')
        }
        if (action === 'add') {
          const added = await notes.add(content ?? '')
          if (typeof added === 'string') return fail(added)
          return { content: `已记住主人要求 #${added.id}：${added.content}` }
        }
        if (action === 'update') {
          const updated = await notes.update(id ?? '', content ?? '')
          if (typeof updated === 'string') return fail(updated)
          return { content: `已更新主人要求 #${updated.id}：${updated.content}` }
        }
        if (action === 'remove') {
          if (!id?.trim()) return fail('请提供要删除的要求编号 id')
          const removed = await notes.remove(id)
          if (!removed) return fail(`找不到编号为 #${id.trim().replace(/^#/, '')} 的主人要求`)
          return { content: `已删除主人要求 #${removed.id}：${removed.content}` }
        }
        const count = await notes.clear()
        return { content: count ? `已清空全部 ${count} 条主人长期要求。` : '当前没有保存的主人长期要求。' }
      },
    })
  }
}
