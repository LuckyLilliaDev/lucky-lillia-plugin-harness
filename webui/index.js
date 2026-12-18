// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, Fragment, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, PathInput, SchemaSettings, SelectInput, StatusNotice, usePluginConfig, usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'

// Shown before harness runs (e.g. configuring while disabled) and used for Chinese labels of built-in tools.
const BUILTIN_TOOLS = [
  { name: 'read', label: '读文件', defaultPolicy: 'allow', readonly: true },
  { name: 'write', label: '新建或覆盖文件', defaultPolicy: 'ask', readonly: false },
  { name: 'edit', label: '修改文件片段', defaultPolicy: 'ask', readonly: false },
  { name: 'list', label: '列出目录', defaultPolicy: 'allow', readonly: true },
  { name: 'glob', label: '按模式找文件', defaultPolicy: 'allow', readonly: true },
  { name: 'grep', label: '正则搜索内容', defaultPolicy: 'allow', readonly: true },
  { name: 'todo', label: '任务清单', defaultPolicy: 'allow', readonly: true },
  { name: 'plugin_create', label: '创建插件', defaultPolicy: 'allow', readonly: false },
  { name: 'plugin_build', label: '构建插件', defaultPolicy: 'allow', readonly: false },
  { name: 'plugin_test', label: '测试插件', defaultPolicy: 'allow', readonly: false },
  { name: 'plugin_list', label: '列出插件', defaultPolicy: 'allow', readonly: true },
  { name: 'plugin_details', label: '查看插件详情', defaultPolicy: 'allow', readonly: true },
  { name: 'plugin_deploy', label: '部署插件', defaultPolicy: 'ask', readonly: false },
  { name: 'plugin_rollback', label: '回滚插件', defaultPolicy: 'ask', readonly: false },
  { name: 'plugin_enable', label: '启用插件', defaultPolicy: 'ask', readonly: false },
  { name: 'plugin_disable', label: '停用插件', defaultPolicy: 'ask', readonly: false },
  { name: 'plugin_config_get', label: '读取插件配置', defaultPolicy: 'allow', readonly: true },
  { name: 'plugin_config_set', label: '修改插件配置', defaultPolicy: 'ask', readonly: false },
  { name: 'logs_read', label: '读取日志', defaultPolicy: 'allow', readonly: true },
  { name: 'reply', label: '发送进度消息', defaultPolicy: 'allow', readonly: false },
  { name: 'harness_usage', label: '查看 AI 用量统计', defaultPolicy: 'allow', readonly: true },
  { name: 'model_switch', label: '切换当前会话模型', defaultPolicy: 'allow', readonly: false },
  { name: 'delegate_agent', label: '派发指定模型子代理', defaultPolicy: 'allow', readonly: false },
  { name: 'task_list', label: '查看后台任务列表', defaultPolicy: 'allow', readonly: true },
  { name: 'task_cancel', label: '取消后台任务', defaultPolicy: 'allow', readonly: false },
  { name: 'owner_notes_list', label: '查看主人长期要求', defaultPolicy: 'allow', readonly: true },
  { name: 'owner_notes_manage', label: '记录或修改主人长期要求', defaultPolicy: 'allow', readonly: false },
  { name: 'ai_list', label: '列出可用 AI 模型', defaultPolicy: 'allow', readonly: true },
  { name: 'ai_chat', label: '单次调用其他模型', defaultPolicy: 'allow', readonly: true },
  { name: 'chat_log_query', label: '查询持久聊天记录', defaultPolicy: 'allow', readonly: true },
  { name: 'chat_log_search', label: '搜索历史聊天记录', defaultPolicy: 'allow', readonly: true },
  { name: 'chat_log_channels', label: '查看聊天频道与排行', defaultPolicy: 'allow', readonly: true },
  { name: 'chat_log_media', label: '读取历史聊天媒体', defaultPolicy: 'allow', readonly: true },
  { name: 'sticker_search', label: '检索表情包库', defaultPolicy: 'allow', readonly: true },
  { name: 'sticker_send', label: '发送原生表情包', defaultPolicy: 'allow', readonly: true },
  { name: 'exec', label: '执行开发命令', defaultPolicy: 'ask', readonly: false },
  { name: 'deps_add', label: '安装插件依赖', defaultPolicy: 'ask', readonly: false },
  { name: 'web_fetch', label: '读取网页', defaultPolicy: 'ask', readonly: true },
  { name: 'run_command', label: '调用框架指令', defaultPolicy: 'ask', readonly: false },
  { name: 'bot_list', label: '列出机器人', defaultPolicy: 'allow', readonly: true },
  { name: 'guild_list', label: '列出群组', defaultPolicy: 'allow', readonly: true },
  { name: 'guild_members', label: '查看群成员', defaultPolicy: 'allow', readonly: true },
  { name: 'chat_history', label: '读取聊天记录', defaultPolicy: 'allow', readonly: true },
  { name: 'bot_send', label: '发送消息', defaultPolicy: 'ask', readonly: false },
  { name: 'guild_mute', label: '禁言或解禁群成员', defaultPolicy: 'ask', readonly: false },
  { name: 'guild_kick', label: '移出群成员', defaultPolicy: 'ask', readonly: false },
  { name: 'message_delete', label: '撤回或删除消息', defaultPolicy: 'ask', readonly: false },
]

const BUILTIN_LABELS = new Map(BUILTIN_TOOLS.map(item => [item.name, item.label]))

const POLICY_LABELS = {
  allow: '自动放行',
  ask: '每次确认',
  deny: '禁止调用',
}

const POLICY_OPTIONS = [
  { value: 'allow', label: '自动放行' },
  { value: 'ask', label: '每次确认' },
  { value: 'deny', label: '禁止调用' },
]

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 }
const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const mutedStyle = { fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere' }
const errorStyle = { color: 'rgb(239 68 68)', fontSize: 12, overflowWrap: 'anywhere' }
const nowrapBtn = { flexShrink: 0, whiteSpace: 'nowrap' }

function shortDescription(text) {
  if (typeof text !== 'string') return ''
  const first = text.split(/[。！？\n]/)[0].trim()
  return first.length > 18 ? `${first.slice(0, 18)}…` : first
}

function useAvailableTools() {
  const ctx = usePluginContext()
  const [tools, setTools] = useState(BUILTIN_TOOLS)
  useEffect(() => {
    let alive = true
    ctx.api('/api/harness/tools').then(
      (data) => {
        if (!alive || !Array.isArray(data?.tools) || !data.tools.length) return
        const merged = data.tools.map(item => ({
          name: item.name,
          label: BUILTIN_LABELS.get(item.name) || shortDescription(item.description) || item.name,
          defaultPolicy: item.defaultPolicy || (item.readonly ? 'allow' : 'ask'),
          readonly: !!item.readonly,
        }))
        setTools(merged)
      },
      () => {
        // Harness may be disabled while editing settings: keep the built-in list.
      },
    )
    return () => { alive = false }
  }, [ctx])
  return tools
}

function toolOptionLabel(item) {
  const defaultText = POLICY_LABELS[item.defaultPolicy] || item.defaultPolicy
  return `${item.label}（${item.name} · 默认${defaultText}）`
}

function PoliciesField({ value, onChange, error }) {
  const tools = useAvailableTools()
  const current = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const entries = Object.entries(current)
  const byName = new Map(tools.map(item => [item.name, item]))

  const availableToAdd = tools.filter(item => !(item.name in current))

  const updatePolicy = (name, policy) => {
    onChange({ ...current, [name]: policy })
  }

  const renameTool = (from, to) => {
    if (!to || to === from || to in current) return
    onChange(Object.fromEntries(entries.map(([key, val]) => [key === from ? to : key, val])))
  }

  const removeTool = (name) => {
    onChange(Object.fromEntries(entries.filter(([key]) => key !== name)))
  }

  const addTool = () => {
    const next = availableToAdd[0]
    if (!next) return
    const nextPolicy = next.defaultPolicy === 'ask' ? 'allow' : 'ask'
    onChange({ ...current, [next.name]: nextPolicy })
  }

  return h('div', { style: stack },
    entries.length === 0 && h('span', { className: 'text-theme-muted', style: mutedStyle },
      '未设置单个工具覆盖规则，全部工具遵循上方的全局默认策略。'),
    entries.map(([name, policy]) => {
      const options = tools
        .filter(item => item.name === name || !(item.name in current))
        .map(item => ({ value: item.name, label: toolOptionLabel(item) }))
      if (!byName.has(name)) {
        options.unshift({ value: name, label: `${name}（扩展工具）` })
      }
      return h('div', { key: name, style: row },
        h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
          h(SelectInput, {
            value: name,
            options,
            onChange: next => renameTool(name, next),
          }),
        ),
        h('div', { style: { flex: '0 0 124px' } },
          h(SelectInput, {
            value: policy,
            options: POLICY_OPTIONS,
            onChange: next => updatePolicy(name, next),
          }),
        ),
        h('button', {
          type: 'button',
          className: 'btn-glass text-xs text-red-500',
          style: nowrapBtn,
          onClick: () => removeTool(name),
          'aria-label': `恢复 ${name} 为默认策略`,
        }, '删除'),
      )
    }),
    h('div', { style: row },
      h('button', {
        type: 'button',
        className: 'btn-glass text-sm',
        style: nowrapBtn,
        disabled: availableToAdd.length === 0,
        onClick: addTool,
      }, availableToAdd.length === 0 ? '已全部配置' : '添加工具规则'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

function ReadonlyDirsField({ value, onChange, error }) {
  const dirs = Array.isArray(value) ? value : []
  const update = (index, next) => onChange(dirs.map((item, i) => (i === index ? next : item)))
  const remove = index => onChange(dirs.filter((_, i) => i !== index))
  const add = () => onChange([...dirs, ''])

  return h('div', { style: stack },
    dirs.length === 0 && h('span', { className: 'text-theme-muted', style: mutedStyle },
      '未配置额外只读目录（AI 始终可读写自己的开发区，并可只读查看 plugin-sdk 类型声明）。'),
    dirs.map((dir, index) => h('div', { key: index, style: row },
      h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
        h(PathInput, {
          value: dir ?? '',
          select: 'directory',
          placeholder: '选择或输入目录绝对路径',
          title: '选择只读目录',
          onChange: next => update(index, next),
        }),
      ),
      h('button', {
        type: 'button',
        className: 'btn-glass text-xs text-red-500',
        style: nowrapBtn,
        onClick: () => remove(index),
      }, '删除'),
    )),
    h('div', { style: row },
      h('button', {
        type: 'button',
        className: 'btn-glass text-sm',
        style: nowrapBtn,
        onClick: add,
      }, '添加只读目录'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

function useOwnersCount() {
  const ctx = usePluginContext()
  const [count, setCount] = useState(null)

  useEffect(() => {
    let alive = true
    ctx.api('/api/harness/status').then(
      (data) => {
        if (alive && typeof data?.ownersCount === 'number') setCount(data.ownersCount)
      },
      () => {},
    )
    return () => { alive = false }
  }, [ctx])

  return count
}

function OwnerOnlyField({ value, onChange }) {
  const ownersCount = useOwnersCount()
  const checked = value !== false
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', justifyContent: 'flex-end' } },
    h('span', { className: 'text-theme-muted', style: mutedStyle },
      ownersCount === 0 ? '尚未配置，' : ownersCount > 0 ? `已配置 ${ownersCount} 位，` : '',
      h('a', {
        href: '#commands',
        className: 'text-pink-500 underline underline-offset-2',
      }, '设置主人'),
    ),
    h('input', {
      type: 'checkbox',
      className: 'switch-toggle',
      checked,
      onChange: event => onChange(event.target.checked),
    }),
  )
}

function DangerConfirmDialog({ onCancel, onConfirm }) {
  const ctx = usePluginContext()
  const titleId = useId()

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCancel()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = prevOverflow
    }
  }, [onCancel])

  return createPortal(
    h('div', {
      'data-plugin-ui': ctx.plugin.name,
      style: {
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: 'rgba(0, 0, 0, 0.45)',
        WebkitBackdropFilter: 'blur(4px)',
        backdropFilter: 'blur(4px)',
      },
      onMouseDown: (event) => {
        if (event.target === event.currentTarget) onCancel()
      },
    },
      h('div', {
        role: 'alertdialog',
        'aria-modal': true,
        'aria-labelledby': titleId,
        className: 'card glass-thick',
        style: {
          width: 460,
          maxWidth: '100%',
          display: 'grid',
          gap: 16,
          padding: 20,
          border: '1px solid rgba(239, 68, 68, 0.45)',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Icon, { name: 'alert-triangle', size: 22, className: 'text-red-500' }),
          h('h3', { id: titleId, className: 'text-base font-semibold text-red-500', style: { margin: 0 } }, '高危操作警告：确认关闭只读限制？'),
        ),
        h('div', { className: 'text-sm text-theme-secondary', style: { display: 'grid', gap: 8, lineHeight: 1.65 } },
          h('p', { style: { margin: 0 } }, '关闭「非主人仅允许调用只读工具」相当危险！'),
          h('p', { style: { margin: 0 } }, '当「仅响应主人消息」关闭时，任意非主人用户都可以驱动 AI 读写文件、执行命令、安装依赖、修改插件配置，甚至编写并部署任意代码到 Bot 进程中运行。'),
          h('p', { style: { margin: 0, color: 'rgb(239 68 68)', fontWeight: 500 } }, '插件与 Bot 拥有同等权限，极易导致服务器被控、API Key 与账号信息泄露或数据破坏。强烈建议保持此开关开启。'),
        ),
        h('div', { style: { ...row, justifyContent: 'flex-end', marginTop: 4 } },
          h('button', {
            type: 'button',
            className: 'btn-primary text-sm',
            style: nowrapBtn,
            autoFocus: true,
            onClick: onCancel,
          }, '保持开启（推荐）'),
          h('button', {
            type: 'button',
            className: 'btn-glass text-sm text-red-500',
            style: nowrapBtn,
            onClick: onConfirm,
          }, '已知晓风险，确认关闭'),
        ),
      ),
    ),
    document.body,
  )
}

function NonOwnerReadonlyField({ value, onChange }) {
  const config = usePluginConfig()
  const ownerOnly = config.value?.ownerOnly !== false
  const checked = value !== false
  const [confirming, setConfirming] = useState(false)

  const handleToggle = (event) => {
    const next = event.target.checked
    if (!next && checked) {
      setConfirming(true)
      return
    }
    onChange(true)
  }

  return h(Fragment, null,
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', justifyContent: 'flex-end' } },
      !checked
        ? h('span', { style: { ...errorStyle, fontWeight: 500 } }, '高危：允许非主人调用写/执行工具')
        : h('span', { className: 'text-theme-muted', style: mutedStyle },
          ownerOnly ? '允许非主人时生效' : '已生效：非主人仅限只读'),
      h('input', {
        type: 'checkbox',
        className: 'switch-toggle',
        checked,
        onChange: handleToggle,
      }),
    ),
    confirming && h(DangerConfirmDialog, {
      onCancel: () => setConfirming(false),
      onConfirm: () => {
        setConfirming(false)
        onChange(false)
      },
    }),
  )
}

const PLATFORM_LABELS = {
  ntqq: 'NTQQ',
  qq: 'QQ 官方机器人',
  qqguild: 'QQ 频道',
}

const SCOPE_MODES = [
  { value: 'all', label: '全部' },
  { value: 'allow', label: '仅限指定' },
  { value: 'deny', label: '排除指定' },
]

const SCOPE_COMBINATORS = [
  { value: 'or', label: '满足任一规则（OR）', hint: '任意一条规则命中即生效' },
  { value: 'and', label: '满足全部规则（AND）', hint: '所有规则同时满足才生效' },
]

function flatScopeFields(scope) {
  if (!scope || typeof scope !== 'object') return {}
  const flat = {}
  if (Array.isArray(scope.platforms) && scope.platforms.length) flat.platforms = scope.platforms
  if (Array.isArray(scope.bots) && scope.bots.length) flat.bots = scope.bots
  if (scope.guilds) flat.guilds = scope.guilds
  if (scope.users) flat.users = scope.users
  if (scope.direct === false) flat.direct = false
  return flat
}

function cleanScope(scope) {
  if (!scope || typeof scope !== 'object') return undefined
  const result = {}
  if (Array.isArray(scope.platforms) && scope.platforms.length) result.platforms = scope.platforms
  if (Array.isArray(scope.bots) && scope.bots.length) result.bots = scope.bots
  if (scope.guilds && (scope.guilds.mode === 'allow' || scope.guilds.ids?.length)) result.guilds = scope.guilds
  if (scope.users && (scope.users.mode === 'allow' || scope.users.ids?.length)) result.users = scope.users
  if (scope.direct === false) result.direct = false
  const hasFlat = Object.keys(result).length > 0
  if (Array.isArray(scope.rules) && scope.rules.length) {
    const cleanedRules = scope.rules.map(cleanScope).filter(Boolean)
    if (cleanedRules.length === 1 && !hasFlat) return cleanedRules[0]
    if (cleanedRules.length >= 1) {
      result.match = scope.match === 'and' ? 'and' : 'or'
      result.rules = cleanedRules
    }
  }
  return Object.keys(result).length ? result : undefined
}

function summarizeScope(scope) {
  const cleaned = cleanScope(scope)
  if (!cleaned) return '全部范围'
  const parts = []
  if (cleaned.platforms?.length) {
    parts.push(`平台: ${cleaned.platforms.map(p => PLATFORM_LABELS[p] || p).join('、')}`)
  }
  if (cleaned.bots?.length) parts.push(`账号 ${cleaned.bots.length} 个`)
  if (cleaned.guilds) {
    parts.push(`群${cleaned.guilds.mode === 'allow' ? '仅限' : '排除'} ${cleaned.guilds.ids.length} 个`)
  }
  if (cleaned.users) {
    parts.push(`用户${cleaned.users.mode === 'allow' ? '仅限' : '排除'} ${cleaned.users.ids.length} 个`)
  }
  if (cleaned.direct === false) parts.push('关闭私聊')
  if (cleaned.rules?.length) {
    const sub = cleaned.rules.map(summarizeScope).filter(s => s && s !== '全部范围')
    if (sub.length) {
      const joiner = cleaned.match === 'and' ? ' 且 ' : ' 或 '
      parts.push(sub.length > 1 ? sub.map(s => `(${s})`).join(joiner) : sub[0])
    }
  }
  return parts.join(' · ') || '全部范围'
}

function toggledList(list, item, on) {
  const rest = (list || []).filter(other => other !== item)
  return on ? [...rest, item] : rest
}

function parseFilterIds(raw) {
  return raw.split(/[\s,，]+/).map(id => id.trim()).filter(Boolean)
}

function ScopeFilterInput({ label, hint, value, onChange, syncKey }) {
  const mode = value?.mode || 'all'
  const [text, setText] = useState(value?.ids?.join('\n') || '')

  useEffect(() => {
    setText(value?.ids?.join('\n') || '')
  }, [syncKey])

  useEffect(() => {
    if (!value) setText('')
  }, [value])

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
    h('div', { className: 'flex items-center gap-3 flex-wrap' },
      h('span', { className: 'text-sm text-theme w-12 flex-shrink-0', style: { lineHeight: 1.6 } }, label),
      h('div', { className: 'flex flex-wrap', style: { gap: 8 } },
        SCOPE_MODES.map(option => h('button', {
          key: option.value,
          type: 'button',
          onClick: () => onChange(option.value === 'all' ? undefined : { mode: option.value, ids: parseFilterIds(text) }),
          className: `px-3 py-1 rounded-full text-xs whitespace-nowrap transition-colors ${mode === option.value ? 'gradient-primary text-white' : 'bg-theme-item text-theme-secondary hover:text-theme'}`,
        }, option.label)),
      ),
    ),
    mode !== 'all' && h('textarea', {
      value: text,
      onChange: (event) => {
        const nextText = event.target.value
        setText(nextText)
        onChange({ mode, ids: parseFilterIds(nextText) })
      },
      rows: 3,
      placeholder: hint,
      className: 'input-field font-mono text-sm resize-y',
      style: { minHeight: '84px', lineHeight: 1.5 },
    }),
  )
}

function ScopeRuleFields({ value, onChange, bots, syncKey }) {
  const scope = value || {}
  const setPatch = patch => onChange({ ...scope, ...patch })
  const platforms = [...new Set(['ntqq', 'qq', ...bots.map(bot => bot.platform).filter(Boolean), ...(scope.platforms || [])])]
  const accounts = [...new Set([...bots.map(bot => bot.sid).filter(Boolean), ...(scope.bots || [])])]
  const chipClass = on => `px-3 py-1 rounded-full text-xs whitespace-nowrap max-w-full truncate transition-colors ${on ? 'gradient-primary text-white' : 'bg-theme-item text-theme-secondary hover:text-theme'}`

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
    h('div', { className: 'flex items-center gap-3 flex-wrap' },
      h('span', { className: 'text-sm text-theme w-12 flex-shrink-0', style: { lineHeight: 1.6 } }, '平台'),
      h('div', { className: 'flex flex-wrap flex-1 min-w-0 items-center', style: { gap: 8 } },
        platforms.map(platform => h('button', {
          key: platform,
          type: 'button',
          className: chipClass(!!scope.platforms?.includes(platform)),
          onClick: () => setPatch({ platforms: toggledList(scope.platforms, platform, !scope.platforms?.includes(platform)) }),
        }, PLATFORM_LABELS[platform] || platform)),
        h('span', { className: 'text-xs text-theme-hint ml-1', style: { lineHeight: 1.6 } }, '不选则默认全部平台'),
      ),
    ),
    accounts.length > 1 && h('div', { className: 'flex items-center gap-3 flex-wrap' },
      h('span', { className: 'text-sm text-theme w-12 flex-shrink-0', style: { lineHeight: 1.6 } }, '账号'),
      h('div', { className: 'flex flex-wrap flex-1 min-w-0 items-center', style: { gap: 8 } },
        accounts.map((sid) => {
          const bot = bots.find(other => other.sid === sid)
          return h('button', {
            key: sid,
            type: 'button',
            className: chipClass(!!scope.bots?.includes(sid)),
            onClick: () => setPatch({ bots: toggledList(scope.bots, sid, !scope.bots?.includes(sid)) }),
          }, bot?.name ? `${bot.name}（${bot.selfId}）` : sid)
        }),
        h('span', { className: 'text-xs text-theme-hint ml-1', style: { lineHeight: 1.6 } }, '不选则默认全部账号'),
      ),
    ),
    h(ScopeFilterInput, {
      label: '群',
      hint: '群号（官方机器人填群 openid），每行一个或用逗号分隔；指定单平台可写为 平台:群号',
      value: scope.guilds,
      onChange: guilds => setPatch({ guilds }),
      syncKey,
    }),
    h(ScopeFilterInput, {
      label: '用户',
      hint: 'QQ 号（官方机器人填用户 openid），每行一个或用逗号分隔',
      value: scope.users,
      onChange: users => setPatch({ users }),
      syncKey,
    }),
    h('label', { className: 'flex flex-wrap items-center gap-x-3 gap-y-1.5 cursor-pointer' },
      h('span', { className: 'text-sm text-theme w-12 flex-shrink-0', style: { lineHeight: 1.6 } }, '私聊'),
      h('input', {
        type: 'checkbox',
        className: 'switch-toggle',
        checked: scope.direct !== false,
        onChange: event => setPatch({ direct: event.target.checked ? undefined : false }),
      }),
      h('span', { className: 'text-xs text-theme-hint', style: { lineHeight: 1.6 } }, '关闭后不向 Harness 分发私聊消息'),
    ),
  )
}

function ScopeSection() {
  const ctx = usePluginContext()
  const [entryId, setEntryId] = useState(null)
  const [savedScope, setSavedScope] = useState(undefined)
  const [draft, setDraft] = useState(undefined)
  const [bots, setBots] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [syncKey, setSyncKey] = useState(0)

  useEffect(() => {
    let alive = true
    Promise.all([
      ctx.api('/api/plugins'),
      ctx.api('/api/bots').catch(() => []),
    ]).then(
      ([pluginsList, botsList]) => {
        if (!alive) return
        const list = Array.isArray(pluginsList) ? pluginsList : []
        const entry = list.find(item => item?.name === ctx.plugin.name)
        if (!entry) {
          setLoadError('未找到当前插件实例')
        } else {
          setEntryId(entry.id)
          setSavedScope(entry.scope || undefined)
          setDraft(entry.scope || undefined)
          setSyncKey(k => k + 1)
        }
        setBots(Array.isArray(botsList) ? botsList : [])
        setLoading(false)
      },
      (error) => {
        if (!alive) return
        setLoadError(error instanceof Error ? error.message : String(error))
        setLoading(false)
      },
    )
    return () => { alive = false }
  }, [ctx])

  const scope = draft || {}
  const isMulti = Array.isArray(scope.rules) && scope.rules.length > 0
  const baseFlat = flatScopeFields(scope)
  const hasBaseFlat = Object.keys(baseFlat).length > 0
  const match = scope.match === 'and' ? 'and' : 'or'
  const rules = isMulti ? scope.rules : []
  const cleanedDraft = cleanScope(draft)
  const cleanedSaved = cleanScope(savedScope)
  const dirty = JSON.stringify(cleanedDraft ?? null) !== JSON.stringify(cleanedSaved ?? null)
  const chipClass = on => `px-3 py-1 rounded-full text-xs whitespace-nowrap transition-colors ${on ? 'gradient-primary text-white' : 'bg-theme-item text-theme-secondary hover:text-theme'}`

  const saveScope = async () => {
    if (!entryId || saving) return
    setSaving(true)
    try {
      const updated = await ctx.api(`/api/plugins/${encodeURIComponent(entryId)}/scope`, {
        method: 'PUT',
        body: { scope: cleanedDraft ?? null },
      })
      const next = updated?.scope || cleanedDraft
      setSavedScope(next || undefined)
      setDraft(next || undefined)
      setSyncKey(k => k + 1)
      ctx.toast('生效范围已保存并立即生效', 'success')
    } catch (error) {
      ctx.toast(error instanceof Error ? error.message : '保存生效范围失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const resetAll = () => {
    setDraft(undefined)
    setSyncKey(k => k + 1)
  }

  const enableMulti = () => {
    setDraft({ match: 'or', rules: [flatScopeFields(scope), {}] })
    setSyncKey(k => k + 1)
  }

  const updateRule = (index, nextRule) => {
    const nextRules = rules.map((item, i) => (i === index ? nextRule : item))
    setDraft({ ...baseFlat, match, rules: nextRules })
  }

  const removeRule = (index) => {
    const nextRules = rules.filter((_, i) => i !== index)
    if (nextRules.length <= 1 && !hasBaseFlat) {
      setDraft(nextRules[0] || undefined)
    } else {
      setDraft({ ...baseFlat, match, rules: nextRules })
    }
    setSyncKey(k => k + 1)
  }

  const addRule = () => {
    setDraft({ ...baseFlat, match, rules: [...rules, {}] })
  }

  const activeCombinator = SCOPE_COMBINATORS.find(item => item.value === match) || SCOPE_COMBINATORS[0]
  const ruleCardStyle = {
    padding: 14,
    borderRadius: 12,
    border: '1px solid var(--hairline, rgba(128,128,128,0.22))',
    background: 'var(--fill-quiet, rgba(128,128,128,0.05))',
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
  }

  return h('div', { className: 'card p-4 sm:p-6 mb-4' },
    h('details', { className: 'group' },
      h('summary', {
        className: 'flex items-center justify-between gap-3 list-none cursor-pointer [&::-webkit-details-marker]:hidden',
      },
        h('div', { className: 'flex items-center gap-2 min-w-0' },
          h(Icon, { name: 'sliders', size: 17, className: 'text-pink-500 flex-shrink-0' }),
          h('span', { className: 'text-sm font-semibold text-theme' }, '生效范围（过滤器）'),
          dirty && h('span', { className: 'text-xs px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400' }, '未保存'),
        ),
        h('span', { className: 'text-xs text-theme-muted truncate' },
          loading ? '加载中…' : loadError ? '加载失败' : summarizeScope(draft)),
      ),
      h('div', { style: { marginTop: 16, display: 'flex', flexDirection: 'column', gap: 16 } },
        h('p', { className: 'text-xs text-theme-muted', style: { margin: 0, lineHeight: 1.65 } },
          '范围外的消息、事件与指令不会分发给 Harness。支持单条规则或多规则组 AND / OR 组合，保存后立即生效，无需重启。'),
        loadError && h('p', { style: errorStyle }, loadError),
        !loading && !loadError && !isMulti && h(Fragment, null,
          h(ScopeRuleFields, { value: scope, onChange: next => setDraft(next), bots, syncKey }),
          h('div', { style: { ...row, justifyContent: 'space-between', paddingTop: 4 } },
            h('button', {
              type: 'button',
              className: 'btn-glass text-xs',
              style: nowrapBtn,
              disabled: saving,
              onClick: enableMulti,
            }, '+ 添加规则组（AND / OR 组合）'),
            h('div', { style: row },
              cleanedDraft && h('button', {
                type: 'button',
                className: 'btn-glass text-xs',
                style: nowrapBtn,
                disabled: saving,
                onClick: resetAll,
              }, '重置为全部'),
              h('button', {
                type: 'button',
                className: dirty ? 'btn-primary text-sm' : 'btn-glass text-sm',
                style: nowrapBtn,
                disabled: !dirty || saving,
                onClick: saveScope,
              }, saving ? '保存中…' : '保存生效范围'),
            ),
          ),
        ),
        !loading && !loadError && isMulti && h(Fragment, null,
          hasBaseFlat && h('div', { style: ruleCardStyle },
            h('span', { className: 'text-xs font-medium text-theme-secondary' }, '基础公共条件（与下方规则组为 AND 关系）'),
            h(ScopeRuleFields, {
              value: baseFlat,
              onChange: nextFlat => setDraft({ ...flatScopeFields(nextFlat), match, rules }),
              bots,
              syncKey,
            }),
          ),
          h('div', { style: { ...row, justifyContent: 'space-between' } },
            h('div', { className: 'flex items-center flex-wrap', style: { gap: 8 } },
              SCOPE_COMBINATORS.map(option => h('button', {
                key: option.value,
                type: 'button',
                className: chipClass(match === option.value),
                onClick: () => setDraft({ ...baseFlat, match: option.value, rules }),
              }, option.label)),
              h('span', { className: 'text-xs text-theme-hint ml-1', style: { lineHeight: 1.6 } }, activeCombinator.hint),
            ),
            h('button', {
              type: 'button',
              className: 'btn-glass text-xs',
              style: nowrapBtn,
              disabled: saving,
              onClick: addRule,
            }, '+ 添加规则'),
          ),
          rules.map((rule, index) => {
            const preview = cleanScope(rule) ? summarizeScope(rule) : '（未填写，保存时将忽略）'
            return h('div', { key: `${syncKey}-${index}`, style: ruleCardStyle },
              h('div', { style: { ...row, justifyContent: 'space-between' } },
                h('div', { className: 'flex items-center gap-2 min-w-0' },
                  h('span', { className: 'text-xs font-semibold text-theme' }, `规则 ${index + 1}`),
                  h('span', { className: 'text-xs text-theme-hint truncate' }, preview),
                ),
                h('button', {
                  type: 'button',
                  className: 'btn-glass text-xs text-red-500',
                  style: nowrapBtn,
                  disabled: saving,
                  onClick: () => removeRule(index),
                }, '删除'),
              ),
              h(ScopeRuleFields, {
                value: rule,
                onChange: nextRule => updateRule(index, nextRule),
                bots,
                syncKey,
              }),
            )
          }),
          h('div', { style: { ...row, justifyContent: 'flex-end', paddingTop: 4 } },
            cleanedDraft && h('button', {
              type: 'button',
              className: 'btn-glass text-xs',
              style: nowrapBtn,
              disabled: saving,
              onClick: resetAll,
            }, '重置为全部'),
            h('button', {
              type: 'button',
              className: dirty ? 'btn-primary text-sm' : 'btn-glass text-sm',
              style: nowrapBtn,
              disabled: !dirty || saving,
              onClick: saveScope,
            }, saving ? '保存中…' : '保存生效范围'),
          ),
        ),
      ),
    ),
  )
}

function HarnessPage() {
  const ownersCount = useOwnersCount()
  const config = usePluginConfig()
  const ownerOnly = config.value?.ownerOnly !== false

  return h(Fragment, null,
    ownersCount === 0 && ownerOnly && h(StatusNotice, null,
      '还没有配置机器人主人，Harness 目前不会响应任何消息。请先',
      h('a', { href: '#commands', className: 'text-pink-500 underline underline-offset-2' }, '设置主人'),
      '（NTQQ 填 QQ 号，QQ 官方机器人填用户 OpenID），或关闭下方的「仅响应主人消息」。',
    ),
    h(ScopeSection),
    h(SchemaSettings),
  )
}

function ToolListField({ value, onChange, error }) {
  const allTools = useAvailableTools()
  // Read-only tools are already allowed for non-owners; list non-readonly tools as selectable choices.
  const writeTools = allTools.filter(item => !item.readonly)
  const byName = new Map(allTools.map(item => [item.name, item]))
  const selected = Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()) : []
  const selectedSet = new Set(selected)
  const availableToAdd = writeTools.filter(item => !selectedSet.has(item.name))

  const replaceAt = (index, nextName) => {
    if (!nextName || (selectedSet.has(nextName) && selected[index] !== nextName)) return
    onChange(selected.map((item, i) => (i === index ? nextName : item)))
  }

  const removeAt = index => onChange(selected.filter((_, i) => i !== index))

  const addOne = () => {
    const next = availableToAdd[0]
    if (!next) return
    onChange([...selected, next.name])
  }

  const labelOf = (item) => `${item.label}（${item.name}）`

  return h('div', { style: stack },
    selected.length === 0 && h('span', { className: 'text-theme-muted', style: mutedStyle },
      '未额外开放任何非只读工具（只读工具默认已允许；若同时开启「群聊仅开放只读工具」，群内仍仅限只读）。'),
    selected.map((name, index) => {
      const options = writeTools
        .filter(item => item.name === name || !selectedSet.has(item.name))
        .map(item => ({ value: item.name, label: labelOf(item) }))
      if (!options.some(opt => opt.value === name)) {
        const known = byName.get(name)
        options.unshift({ value: name, label: known ? `${known.label}（${name}）` : `${name}（扩展工具）` })
      }
      return h('div', { key: `${name}-${index}`, style: row },
        h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
          h(SelectInput, {
            value: name,
            options,
            onChange: next => replaceAt(index, next),
          }),
        ),
        h('button', {
          type: 'button',
          className: 'btn-glass text-xs text-red-500',
          style: nowrapBtn,
          onClick: () => removeAt(index),
          'aria-label': `移除 ${name}`,
        }, '删除'),
      )
    }),
    h('div', { style: row },
      h('button', {
        type: 'button',
        className: 'btn-glass text-sm',
        style: nowrapBtn,
        disabled: availableToAdd.length === 0,
        onClick: addOne,
      }, availableToAdd.length === 0 ? '已全部添加' : '添加允许的工具'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

function SystemPromptField({ value, onChange, meta, error }) {
  const ctx = usePluginContext()
  const defaultPrompt = typeof meta?.default === 'string' ? meta.default : ''
  const [migrated, setMigrated] = useState(false)
  const checkedRef = useRef(false)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  // Schema forms prefill missing fields with meta.default, so check once on mount for legacy `persona` migration.
  useEffect(() => {
    if (checkedRef.current) return
    checkedRef.current = true
    const current = value === undefined ? '' : String(value)
    if (current && current.trim() !== defaultPrompt.trim()) return
    let alive = true
    ctx.api('/api/harness/prompt').then(
      (data) => {
        if (!alive) return
        if (data?.migratedFromPersona && typeof data.template === 'string' && data.template.trim()) {
          setMigrated(true)
          onChangeRef.current(data.template)
        }
      },
      () => {},
    )
    return () => { alive = false }
  }, [ctx, defaultPrompt, value])

  const text = value === undefined ? defaultPrompt : String(value)
  const isDefault = text.trim() === defaultPrompt.trim()

  return h('div', { style: stack },
    h('textarea', {
      value: text,
      rows: 14,
      onChange: (event) => {
        if (migrated) setMigrated(false)
        onChange(event.target.value)
      },
      className: `input-field resize-y${error ? ' border-red-400 focus:ring-red-500' : ''}`,
      style: { minHeight: '300px', lineHeight: 1.55 },
      placeholder: defaultPrompt,
    }),
    h('div', { style: { ...row, justifyContent: 'space-between' } },
      h('span', { className: 'text-theme-muted', style: mutedStyle },
        migrated
          ? '已自动带入原「人设与补充提示词」并合并到末尾，直接修改后点击保存即可。'
          : text.trim()
            ? '支持占位符 {{workspace}}（开发区路径）、{{readonlyDirs}}（只读目录），保存后立即生效。'
            : '当前为空，保存后将自动恢复默认内置提示词。'),
      defaultPrompt && !isDefault && h('button', {
        type: 'button',
        className: 'btn-glass text-xs',
        style: nowrapBtn,
        onClick: () => {
          setMigrated(false)
          onChange(defaultPrompt)
        },
      }, '恢复默认提示词'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

function MutePromptField({ value, onChange, meta, error }) {
  const defaultPrompt = typeof meta?.default === 'string' ? meta.default : ''
  // Show the built-in default text when the saved config predates the prompt field (value === undefined)
  const text = value === undefined ? defaultPrompt : String(value)
  const isDefault = text.trim() === defaultPrompt.trim()

  return h('div', { style: stack },
    h('textarea', {
      value: text,
      rows: 7,
      onChange: event => onChange(event.target.value),
      className: `input-field resize-y${error ? ' border-red-400 focus:ring-red-500' : ''}`,
      style: { minHeight: '160px', lineHeight: 1.55 },
      placeholder: defaultPrompt,
    }),
    h('div', { style: { ...row, justifyContent: 'space-between' } },
      h('span', { className: 'text-theme-muted', style: mutedStyle },
        text.trim() ? '直接在上方修改判定规则，保存后立即生效。' : '当前为空，保存后将自动使用默认严格规则。'),
      defaultPrompt && !isDefault && h('button', {
        type: 'button',
        className: 'btn-glass text-xs',
        style: nowrapBtn,
        onClick: () => onChange(defaultPrompt),
      }, '恢复默认规则'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

export default function apply(ctx) {
  ctx.field('harness-system-prompt', SystemPromptField)
  ctx.field('harness-owner-only', OwnerOnlyField)
  ctx.field('harness-non-owner-readonly', NonOwnerReadonlyField)
  ctx.field('harness-mute-prompt', MutePromptField)
  ctx.field('harness-policies', PoliciesField)
  ctx.field('harness-tool-list', ToolListField)
  ctx.field('harness-dirs', ReadonlyDirsField)
  ctx.page({ id: 'settings', title: 'Harness', icon: 'bot', component: HarnessPage, settings: true })
}
