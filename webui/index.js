// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, Fragment, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import * as webuiSdk from '@luckylillia-dev/plugin-sdk/webui'
import {
  Icon, PathInput, PluginIcon, SchemaForm, SelectInput, StatusNotice,
  usePluginConfig, usePluginContext, usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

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

// Hardcoded owner-only tools in backend (src/index.ts); never offer them in nonOwnerAllowedTools.
const STRICT_OWNER_ONLY_TOOLS = new Set(['owner_notes_manage', 'model_switch', 'task_cancel'])
const BUILTIN_LABELS = new Map(BUILTIN_TOOLS.map(item => [item.name, item.label]))

const DEFAULT_QUEUE_NOTICE = '已收到，会在下一步一并处理'
const DEFAULT_GROUP_CONTEXT_MAX = 30
const DEFAULT_PROACTIVE_PROBABILITY = 0.1
const DEFAULT_PROACTIVE_COOLDOWN = 60_000
const DEFAULT_RATE_LIMIT_COOLDOWN = 0
const DEFAULT_RATE_LIMIT_MAX_REPLIES = 5
const DEFAULT_RATE_LIMIT_WINDOW = 600_000
const DEFAULT_MUTE_DURATION = 600_000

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

const DEFAULT_POLICY_OPTIONS = [
  { value: 'default', label: '按工具默认（只读自动放行，修改和部署每次确认）' },
  { value: 'allow', label: '全部默认放行（免确认）' },
  { value: 'ask', label: '全部每次确认' },
  { value: 'deny', label: '全部禁止（白名单模式）' },
]

const TABS = [
  { id: 'model', label: '模型与提示词' },
  { id: 'group', label: '群聊与范围' },
  { id: 'permissions', label: '权限与工具' },
  { id: 'advanced', label: '高级设置' },
]

const PLATFORM_LABELS = {
  ntqq: 'NTQQ',
  qq: 'QQ 官方机器人',
  qqguild: 'QQ 频道',
}

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 }
const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const mutedStyle = { fontSize: 12, lineHeight: 1.55, overflowWrap: 'anywhere', margin: 0 }
const errorStyle = { color: 'rgb(239 68 68)', fontSize: 12, overflowWrap: 'anywhere', margin: 0 }
const nowrapBtn = { flexShrink: 0, whiteSpace: 'nowrap' }

function shortDescription(text) {
  if (typeof text !== 'string') return ''
  const first = text.split(/[。！？\n]/)[0].trim()
  return first.length > 18 ? `${first.slice(0, 18)}…` : first
}

function schemaDefault(schema, path) {
  if (!schema || typeof schema !== 'object') return undefined
  const refs = schema.refs
  if (!refs || typeof schema.uid === 'undefined') return undefined
  let node = refs[schema.uid]
  for (const key of path) {
    if (!node) return undefined
    if (node.type === 'union' && Array.isArray(node.list)) {
      const objUid = node.list.find(uid => refs[uid]?.type === 'object')
      node = objUid !== undefined ? refs[objUid] : undefined
    }
    if (!node?.dict || !(key in node.dict)) return undefined
    node = refs[node.dict[key]]
  }
  return node?.meta?.default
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
      () => {},
    )
    return () => { alive = false }
  }, [ctx])
  return tools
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

function fallbackCleanScope(scope) {
  if (!scope || typeof scope !== 'object') return undefined
  const result = {}
  if (Array.isArray(scope.platforms) && scope.platforms.length) result.platforms = scope.platforms
  if (Array.isArray(scope.bots) && scope.bots.length) result.bots = scope.bots
  if (scope.guilds && (scope.guilds.mode === 'allow' || scope.guilds.ids?.length)) result.guilds = scope.guilds
  if (scope.users && (scope.users.mode === 'allow' || scope.users.ids?.length)) result.users = scope.users
  if (scope.direct === false) result.direct = false
  const hasFlat = Object.keys(result).length > 0
  if (Array.isArray(scope.rules) && scope.rules.length) {
    const cleanedRules = scope.rules.map(fallbackCleanScope).filter(Boolean)
    if (cleanedRules.length === 1 && !hasFlat) return cleanedRules[0]
    if (cleanedRules.length >= 1) {
      result.match = scope.match === 'and' ? 'and' : 'or'
      result.rules = cleanedRules
    }
  }
  return Object.keys(result).length ? result : undefined
}

const cleanScope = scope => (typeof webuiSdk.cleanScope === 'function' ? webuiSdk.cleanScope(scope) : fallbackCleanScope(scope))

function scopeHasAllowedGuilds(scope) {
  const cleaned = cleanScope(scope)
  if (!cleaned) return false
  if (cleaned.guilds?.mode === 'allow' && cleaned.guilds.ids?.length > 0) return true
  if (Array.isArray(cleaned.rules)) return cleaned.rules.some(scopeHasAllowedGuilds)
  return false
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

function SectionCard({ title, description, children }) {
  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { padding: 'clamp(14px, 3vw, 18px)', display: 'grid', gap: 14, minWidth: 0 },
  },
    h('div', { style: { display: 'grid', gap: 3 } },
      h('h4', { className: 'text-sm font-semibold text-theme', style: { margin: 0 } }, title),
      description && h('p', { className: 'text-theme-muted', style: mutedStyle }, description),
    ),
    children,
  )
}

function SwitchRow({ label, hint, checked, onChange, extra }) {
  return h('div', {
    style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, minWidth: 0 },
  },
    h('div', { style: { display: 'grid', gap: 2, minWidth: 0, flex: 1 } },
      h('span', { className: 'text-sm font-medium text-theme' }, label),
      hint && h('span', { className: 'text-theme-muted', style: mutedStyle }, hint),
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 } },
      extra,
      h('input', {
        type: 'checkbox',
        className: 'switch-toggle',
        checked: !!checked,
        onChange: event => onChange(event.target.checked),
      }),
    ),
  )
}

function NumberField({ label, hint, value, onChange, min = 0, max, step = 1, error }) {
  return h('label', { style: { display: 'grid', gap: 5, minWidth: 0 } },
    h('span', { className: 'text-xs font-medium text-theme-secondary' }, label),
    h('input', {
      type: 'number',
      className: `input-field text-sm${error ? ' border-red-400' : ''}`,
      value: Number.isFinite(value) ? value : 0,
      min,
      ...(max !== undefined ? { max } : {}),
      step,
      onChange: event => {
        const num = Number(event.target.value)
        if (Number.isFinite(num)) onChange(num)
      },
    }),
    hint && h('span', { className: 'text-theme-muted', style: mutedStyle }, hint),
    error && h('span', { style: errorStyle }, error),
  )
}

function SecondsField({ label, hint, valueMs, onChangeMs, minSec = 0, maxSec, error }) {
  const seconds = Number.isFinite(valueMs) ? Math.max(minSec, Math.round(valueMs / 1000)) : minSec
  return h('label', { style: { display: 'grid', gap: 5, minWidth: 0 } },
    h('span', { className: 'text-xs font-medium text-theme-secondary' }, label),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
      h('input', {
        type: 'number',
        className: `input-field text-sm${error ? ' border-red-400' : ''}`,
        style: { flex: 1, minWidth: 0 },
        value: seconds,
        min: minSec,
        ...(maxSec !== undefined ? { max: maxSec } : {}),
        step: 1,
        onChange: event => {
          const raw = event.target.value
          if (raw === '') {
            onChangeMs(minSec * 1000)
            return
          }
          const num = Number(raw)
          if (!Number.isFinite(num)) return
          const clamped = Math.max(minSec, maxSec !== undefined ? Math.min(maxSec, Math.floor(num)) : Math.floor(num))
          onChangeMs(clamped * 1000)
        },
      }),
      h('span', { className: 'text-xs text-theme-muted', style: { flexShrink: 0 } }, '秒'),
    ),
    hint && h('span', { className: 'text-theme-muted', style: mutedStyle }, hint),
    error && h('span', { style: errorStyle }, error),
  )
}

function DangerConfirmDialog({ onCancel, onConfirm }) {
  const ctx = usePluginContext()
  const titleId = useId()

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prevOverflow }
  }, [])

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCancel()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onCancel])

  return createPortal(
    h('div', {
      'data-plugin-ui': ctx.plugin.name,
      style: {
        position: 'fixed', inset: 0, zIndex: 10000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 16, background: 'rgba(0, 0, 0, 0.45)',
        WebkitBackdropFilter: 'blur(4px)', backdropFilter: 'blur(4px)',
      },
      onMouseDown: (event) => { if (event.target === event.currentTarget) onCancel() },
    },
      h('div', {
        role: 'alertdialog', 'aria-modal': true, 'aria-labelledby': titleId,
        className: 'card glass-thick',
        style: { width: 460, maxWidth: '100%', display: 'grid', gap: 16, padding: 20, border: '1px solid rgba(239, 68, 68, 0.45)' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Icon, { name: 'alert-triangle', size: 22, className: 'text-red-500' }),
          h('h3', { id: titleId, className: 'text-base font-semibold text-red-500', style: { margin: 0 } }, '高危操作警告：确认关闭只读限制？'),
        ),
        h('div', { className: 'text-sm text-theme-secondary', style: { display: 'grid', gap: 8, lineHeight: 1.65 } },
          h('p', { style: { margin: 0 } }, '关闭非主人仅允许调用只读工具相当危险。'),
          h('p', { style: { margin: 0 } }, '在关闭仅响应主人消息的情况下，任意非主人用户都可以驱动 AI 读写文件、执行命令、安装依赖、修改插件配置，甚至编写并部署任意代码到 Bot 进程运行。'),
          h('p', { style: { margin: 0, color: 'rgb(239 68 68)', fontWeight: 500 } }, '插件与 Bot 拥有同等权限，极易导致服务器被控或数据泄露，强烈建议保持开启。'),
        ),
        h('div', { style: { ...row, justifyContent: 'flex-end', marginTop: 4 } },
          h('button', { type: 'button', className: 'btn-primary text-sm', style: nowrapBtn, autoFocus: true, onClick: onCancel }, '保持开启（推荐）'),
          h('button', { type: 'button', className: 'btn-glass text-sm text-red-500', style: nowrapBtn, onClick: onConfirm }, '已知晓风险，确认关闭'),
        ),
      ),
    ),
    document.body,
  )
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

  const updatePolicy = (name, policy) => onChange({ ...current, [name]: policy })
  const renameTool = (from, to) => {
    if (!to || to === from || to in current) return
    onChange(Object.fromEntries(entries.map(([key, val]) => [key === from ? to : key, val])))
  }
  const removeTool = (name) => onChange(Object.fromEntries(entries.filter(([key]) => key !== name)))
  const addTool = () => {
    const next = availableToAdd[0]
    if (!next) return
    onChange({ ...current, [next.name]: next.defaultPolicy === 'ask' ? 'allow' : 'ask' })
  }

  return h('div', { style: stack },
    entries.length === 0 && h('span', { className: 'text-theme-muted', style: mutedStyle },
      '未设置单个工具覆盖规则，全部工具遵循上方的全局默认策略。'),
    entries.map(([name, policy]) => {
      const options = tools
        .filter(item => item.name === name || !(item.name in current))
        .map(item => ({ value: item.name, label: toolOptionLabel(item) }))
      if (!byName.has(name)) options.unshift({ value: name, label: `${name}（扩展工具）` })
      return h('div', { key: name, style: row },
        h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
          h(SelectInput, { value: name, options, onChange: next => renameTool(name, next) }),
        ),
        h('div', { style: { flex: '0 0 124px' } },
          h(SelectInput, { value: policy, options: POLICY_OPTIONS, onChange: next => updatePolicy(name, next) }),
        ),
        h('button', {
          type: 'button', className: 'btn-glass text-xs text-red-500', style: nowrapBtn,
          onClick: () => removeTool(name), 'aria-label': `恢复 ${name} 为默认策略`,
        }, '删除'),
      )
    }),
    h('div', { style: row },
      h('button', {
        type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
        disabled: availableToAdd.length === 0, onClick: addTool,
      }, availableToAdd.length === 0 ? '已全部配置' : '添加工具规则'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

function ToolListField({ value, onChange, error }) {
  const allTools = useAvailableTools()
  // Exclude read-only tools (already allowed) and hardcoded owner-only tools (would never apply to non-owners).
  const selectableTools = allTools.filter(item => !item.readonly && !STRICT_OWNER_ONLY_TOOLS.has(item.name))
  const byName = new Map(allTools.map(item => [item.name, item]))
  const selected = Array.isArray(value)
    ? value.filter(item => typeof item === 'string' && item.trim() && !STRICT_OWNER_ONLY_TOOLS.has(item))
    : []
  const selectedSet = new Set(selected)
  const availableToAdd = selectableTools.filter(item => !selectedSet.has(item.name))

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

  return h('div', { style: stack },
    selected.length === 0 && h('span', { className: 'text-theme-muted', style: mutedStyle },
      '未额外开放任何非只读工具，非主人仅可使用只读工具。'),
    selected.map((name, index) => {
      const options = selectableTools
        .filter(item => item.name === name || !selectedSet.has(item.name))
        .map(item => ({ value: item.name, label: `${item.label}（${item.name}）` }))
      if (!options.some(opt => opt.value === name)) {
        const known = byName.get(name)
        options.unshift({ value: name, label: known ? `${known.label}（${name}）` : `${name}（扩展工具）` })
      }
      return h('div', { key: `${name}-${index}`, style: row },
        h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
          h(SelectInput, { value: name, options, onChange: next => replaceAt(index, next) }),
        ),
        h('button', {
          type: 'button', className: 'btn-glass text-xs text-red-500', style: nowrapBtn,
          onClick: () => removeAt(index), 'aria-label': `移除 ${name}`,
        }, '删除'),
      )
    }),
    h('div', { style: row },
      h('button', {
        type: 'button', className: 'btn-glass text-sm', style: nowrapBtn,
        disabled: availableToAdd.length === 0, onClick: addOne,
      }, availableToAdd.length === 0 ? '已全部添加' : '添加允许的工具'),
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
          value: dir ?? '', select: 'directory',
          placeholder: '选择或输入目录绝对路径', title: '选择只读目录',
          onChange: next => update(index, next),
        }),
      ),
      h('button', {
        type: 'button', className: 'btn-glass text-xs text-red-500', style: nowrapBtn,
        onClick: () => remove(index),
      }, '删除'),
    )),
    h('div', { style: row },
      h('button', { type: 'button', className: 'btn-glass text-sm', style: nowrapBtn, onClick: add }, '添加只读目录'),
    ),
    error && h('span', { style: errorStyle }, error),
  )
}

function SystemPromptEditor({ value, onChange, defaultPrompt, error }) {
  const ctx = usePluginContext()
  const [expanded, setExpanded] = useState(false)
  const [migrated, setMigrated] = useState(false)
  const checkedRef = useRef(false)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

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
          setExpanded(true)
          onChangeRef.current(data.template)
        }
      },
      () => {},
    )
    return () => { alive = false }
  }, [ctx, defaultPrompt, value])

  const text = value === undefined ? defaultPrompt : String(value)
  const isDefault = !text.trim() || text.trim() === defaultPrompt.trim()

  return h(SectionCard, {
    title: '系统提示词',
    description: isDefault
      ? `当前使用默认内置提示词（约 ${defaultPrompt.length} 字），需要调整语气或补充规则时再展开编辑`
      : `已自定义提示词（${text.trim().length} 字），支持 {{workspace}} 和 {{readonlyDirs}} 占位符`,
  },
    h('div', { style: { ...row, justifyContent: 'space-between' } },
      h('button', {
        type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
        onClick: () => setExpanded(prev => !prev),
      }, expanded ? '收起提示词' : '展开编辑提示词'),
      defaultPrompt && !isDefault && h('button', {
        type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
        onClick: () => { setMigrated(false); onChange(defaultPrompt) },
      }, '恢复默认提示词'),
    ),
    expanded && h('div', { style: stack },
      h('textarea', {
        value: text,
        rows: 14,
        onChange: event => { if (migrated) setMigrated(false); onChange(event.target.value) },
        className: `input-field resize-y${error ? ' border-red-400 focus:ring-red-500' : ''}`,
        style: { minHeight: '280px', lineHeight: 1.55 },
        placeholder: defaultPrompt,
      }),
      h('span', { className: 'text-theme-muted', style: mutedStyle },
        migrated
          ? '已自动带入原人设提示词并合并到末尾，修改后点击底部保存即可。'
          : text.trim()
            ? '支持占位符 {{workspace}}（开发区路径）和 {{readonlyDirs}}（只读目录），保存后立即生效。'
            : '当前为空，保存后将自动恢复默认内置提示词。'),
      error && h('span', { style: errorStyle }, error),
    ),
  )
}

function HarnessPage() {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const ownersCount = useOwnersCount()
  const config = usePluginConfig()
  const HostScopeEditor = webuiSdk.ScopeEditor

  const [tab, setTab] = useState('model')
  const [confirmDanger, setConfirmDanger] = useState(false)
  const [mutePromptOpen, setMutePromptOpen] = useState(false)
  const [limitsOpen, setLimitsOpen] = useState(false)

  // Scope state merged into the unified save flow
  const [entryId, setEntryId] = useState(null)
  const [savedScope, setSavedScope] = useState(undefined)
  const [scopeDraft, setScopeDraft] = useState(undefined)
  const [scopeLoading, setScopeLoading] = useState(true)
  const [scopeError, setScopeError] = useState('')
  const [savingAll, setSavingAll] = useState(false)

  // Track initial config JSON to detect dirty state accurately
  const [savedConfigSnap, setSavedConfigSnap] = useState(null)

  useEffect(() => {
    if (config.value !== null && savedConfigSnap === null) {
      setSavedConfigSnap(JSON.stringify(config.value))
    }
  }, [config.value, savedConfigSnap])

  useEffect(() => {
    let alive = true
    ctx.api('/api/plugins').then(
      (pluginsList) => {
        if (!alive) return
        const list = Array.isArray(pluginsList) ? pluginsList : []
        const entry = list.find(item => item?.name === ctx.plugin.name)
        if (!entry) {
          setScopeError('未找到当前插件实例')
        } else {
          setEntryId(entry.id)
          setSavedScope(entry.scope || undefined)
          setScopeDraft(entry.scope || undefined)
        }
        setScopeLoading(false)
      },
      (error) => {
        if (!alive) return
        setScopeError(error instanceof Error ? error.message : String(error))
        setScopeLoading(false)
      },
    )
    return () => { alive = false }
  }, [ctx])

  const value = config.value
  const defaultSystemPrompt = useMemo(() => String(schemaDefault(config.schema, ['systemPrompt']) ?? ''), [config.schema])
  const defaultMutePrompt = useMemo(() => String(schemaDefault(config.schema, ['muteMeaningless', 'prompt']) ?? ''), [config.schema])

  const cleanedScopeDraft = cleanScope(scopeDraft)
  const cleanedScopeSaved = cleanScope(savedScope)
  const scopeDirty = JSON.stringify(cleanedScopeDraft ?? null) !== JSON.stringify(cleanedScopeSaved ?? null)
  const configDirty = value !== null && savedConfigSnap !== null && JSON.stringify(value) !== savedConfigSnap
  const anyDirty = configDirty || scopeDirty

  const patch = (partial) => {
    if (!value) return
    config.setValue({ ...value, ...partial })
  }

  const patchAdvanced = (partial) => {
    if (!value) return
    config.setValue({ ...value, advanced: { ...(value.advanced || {}), ...partial } })
  }

  const patchLimits = (partial) => {
    if (!value) return
    const adv = value.advanced || {}
    config.setValue({
      ...value,
      advanced: { ...adv, limits: { ...(adv.limits || {}), ...partial } },
    })
  }

  const saveAll = async () => {
    if (!value || savingAll || config.saving) return
    setSavingAll(true)
    try {
      let ok = true
      if (configDirty || !scopeDirty) {
        ok = await config.save(value, { message: scopeDirty ? undefined : '设置已保存' })
        if (ok) setSavedConfigSnap(JSON.stringify(value))
      }
      if (ok && scopeDirty && entryId) {
        const updated = await ctx.api(`/api/plugins/${encodeURIComponent(entryId)}/scope`, {
          method: 'PUT',
          body: { scope: cleanedScopeDraft ?? null },
        })
        const nextScope = updated?.scope || cleanedScopeDraft
        setSavedScope(nextScope || undefined)
        setScopeDraft(nextScope || undefined)
        if (!configDirty) ctx.toast('生效范围已保存', 'success')
      }
    } catch (error) {
      ctx.toast(error instanceof Error ? error.message : '保存失败', 'error')
    } finally {
      setSavingAll(false)
    }
  }

  const ownerOnly = value ? value.ownerOnly !== false : true
  const nonOwnerReadonly = value ? value.nonOwnerReadonly !== false : true
  const allowGroups = value ? Boolean(value.allowGroups) : false
  const atReplyProbability = typeof value?.atReplyProbability === 'number' && Number.isFinite(value.atReplyProbability)
    ? Math.min(1, Math.max(0, value.atReplyProbability))
    : 1
  const adv = value?.advanced || {}
  const limits = adv.limits || {}
  const groupReadonly = adv.groupReadonly !== false
  const proactiveConfig = value?.proactiveReply && typeof value.proactiveReply === 'object' ? value.proactiveReply : null
  const rateLimitConfig = value?.groupRateLimit && typeof value.groupRateLimit === 'object' ? value.groupRateLimit : null
  const groupContextOn = Boolean(value?.groupContext && typeof value.groupContext === 'object')
  const muteConfig = value?.muteMeaningless && typeof value.muteMeaningless === 'object' ? value.muteMeaningless : null
  const queueOn = adv.queueNotice !== false
  const queueText = typeof adv.queueNotice === 'object' && adv.queueNotice !== null
    ? String(adv.queueNotice.text ?? DEFAULT_QUEUE_NOTICE)
    : DEFAULT_QUEUE_NOTICE
  const hasGuildScopeConflict = !allowGroups && scopeHasAllowedGuilds(scopeDraft)
  const nonOwnerExtraTools = Array.isArray(adv.nonOwnerAllowedTools)
    ? adv.nonOwnerAllowedTools.filter(item => typeof item === 'string' && item.trim() && !STRICT_OWNER_ONLY_TOOLS.has(item))
    : []
  const hasGroupReadonlyConflict = !ownerOnly && nonOwnerReadonly && allowGroups && groupReadonly && nonOwnerExtraTools.length > 0

  return h('div', { style: { display: 'grid', gap: 16, minWidth: 0 } },
    ownersCount === 0 && ownerOnly && h(StatusNotice, null,
      '还没有配置机器人主人，Harness 目前不会响应任何消息。请先',
      h('a', { href: '#commands', className: 'text-pink-500 underline underline-offset-2' }, '设置主人'),
      '（NTQQ 填 QQ 号，QQ 官方机器人填用户 OpenID），或关闭权限与工具中的仅响应主人消息。',
    ),

    h('div', { className: 'card p-4 sm:p-6', style: { display: 'grid', gap: 18, minWidth: 0 } },
      // Header
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 } },
        plugin
          ? h(PluginIcon, { plugin, className: 'w-11 h-11 sm:w-12 sm:h-12 rounded-xl', fill: 'gradient-primary-br text-white', size: 22 })
          : h('div', { className: 'w-11 h-11 sm:w-12 sm:h-12 rounded-xl gradient-primary-br flex-shrink-0' }),
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('h3', { className: 'text-base sm:text-lg font-semibold text-theme', style: { margin: 0 } }, 'Harness'),
          h('p', { className: 'text-xs sm:text-sm text-theme-secondary', style: { margin: '2px 0 0' } },
            '幸运莉莉娅 AI 助手设置，按模型、群聊、权限与高级选项分类管理。'),
        ),
      ),

      // Tabs
      h('div', {
        role: 'tablist',
        className: 'border-b border-theme-divider',
        style: { display: 'flex', gap: 6, flexWrap: 'wrap', paddingBottom: 10 },
      },
        TABS.map(item => h('button', {
          key: item.id,
          type: 'button',
          role: 'tab',
          'aria-selected': tab === item.id,
          onClick: () => setTab(item.id),
          className: tab === item.id ? 'btn-primary text-xs sm:text-sm' : 'btn-glass text-xs sm:text-sm',
          style: { ...nowrapBtn, padding: '6px 14px' },
        }, item.label)),
      ),

      // Loading / error
      config.error
        ? h('p', { style: errorStyle }, `加载配置失败：${config.error}`)
        : value === null
          ? h('div', { className: 'text-sm text-theme-muted', style: { padding: '28px 0', textAlign: 'center' } }, '正在加载配置…')
          : h(Fragment, null,
              // Tab 1: Model & System Prompt
              tab === 'model' && h('div', { style: { display: 'grid', gap: 16, minWidth: 0 } },
                h(SectionCard, {
                  title: '模型配置',
                  description: '选择 Harness 使用的 AI 服务、模型及推理思考等级',
                },
                  h(SchemaForm, {
                    schema: config.schema,
                    value,
                    onChange: config.setValue,
                    errors: config.errors,
                    fields: ['model', 'reasoningEffort'],
                    onClearSecret: config.clearSecret,
                  }),
                ),
                h(SystemPromptEditor, {
                  value: value.systemPrompt,
                  defaultPrompt: defaultSystemPrompt,
                  onChange: next => patch({ systemPrompt: next }),
                  error: config.errors?.systemPrompt,
                }),
              ),

              // Tab 2: Group & Scope
              tab === 'group' && h('div', { style: { display: 'grid', gap: 16, minWidth: 0 } },
                h(SectionCard, {
                  title: '群聊触发与行为',
                  description: '控制 Harness 在群聊中的响应方式、频次限制与上下文策略',
                },
                  h(SwitchRow, {
                    label: '允许群聊触发',
                    hint: '开启后允许在群聊中响应消息，默认需 @ 机器人触发；关闭时仅响应私聊',
                    checked: allowGroups,
                    onChange: next => patch({ allowGroups: next }),
                  }),
                  hasGuildScopeConflict && h('div', {
                    className: 'rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300',
                    style: { padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 12 },
                  },
                    h('span', null, '你在下方生效范围中指定了放行群，但允许群聊触发当前处于关闭状态，群内不会响应消息。'),
                    h('button', {
                      type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                      onClick: () => patch({ allowGroups: true }),
                    }, '立即开启群聊触发'),
                  ),
                  allowGroups && h('div', {
                    className: 'border-t border-theme-divider',
                    style: { paddingTop: 14, display: 'grid', gap: 14 },
                  },
                    // Independent @bot reply probability (works whether proactive reply is on or off)
                    h('label', { style: { display: 'grid', gap: 6 } },
                      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                        h('span', { className: 'text-sm font-medium text-theme' }, '被 @ 时回复概率'),
                        h('span', { className: 'text-xs font-semibold text-pink-500 font-mono' },
                          atReplyProbability >= 1
                            ? '100%（必回）'
                            : atReplyProbability <= 0
                              ? '0%（不响应）'
                              : `${Math.round(atReplyProbability * 100)}%`),
                      ),
                      h('input', {
                        type: 'range',
                        min: 0,
                        max: 1,
                        step: 0.01,
                        value: atReplyProbability,
                        className: 'accent-pink-500',
                        onChange: event => patch({ atReplyProbability: Number(event.target.value) }),
                      }),
                      h('span', { className: 'text-theme-muted', style: mutedStyle },
                        '群内被 @ 时的回复概率，100% 为必回，0% 为忽略普通 @ 消息（主人的停止、新会话和审批命令始终生效）'),
                    ),

                    // Proactive reply without @bot
                    h('div', { style: { display: 'grid', gap: 10 } },
                      h(SwitchRow, {
                        label: '无需 @ 主动发言',
                        hint: '不 @ 机器人时也按设定概率随机参与群聊（跳过命令和正在执行任务的群）',
                        checked: !!proactiveConfig,
                        onChange: next => patch({
                          proactiveReply: next
                            ? { probability: DEFAULT_PROACTIVE_PROBABILITY, cooldown: DEFAULT_PROACTIVE_COOLDOWN }
                            : false,
                        }),
                      }),
                      proactiveConfig && h('div', {
                        className: 'rounded-lg bg-theme-item',
                        style: { padding: '12px 14px', display: 'grid', gap: 12 },
                      },
                        h('label', { style: { display: 'grid', gap: 6 } },
                          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                            h('span', { className: 'text-xs font-medium text-theme-secondary' }, '主动发言概率'),
                            h('span', { className: 'text-xs font-semibold text-pink-500 font-mono' },
                              `${Math.round((proactiveConfig.probability ?? DEFAULT_PROACTIVE_PROBABILITY) * 100)}%`),
                          ),
                          h('input', {
                            type: 'range',
                            min: 0.01,
                            max: 1,
                            step: 0.01,
                            value: proactiveConfig.probability ?? DEFAULT_PROACTIVE_PROBABILITY,
                            className: 'accent-pink-500',
                            onChange: event => patch({
                              proactiveReply: { ...proactiveConfig, probability: Number(event.target.value) },
                            }),
                          }),
                        ),
                        h(SecondsField, {
                          label: '主动发言最小间隔（0 表示不限）',
                          valueMs: proactiveConfig.cooldown ?? DEFAULT_PROACTIVE_COOLDOWN,
                          minSec: 0,
                          onChangeMs: cooldown => patch({
                            proactiveReply: { ...proactiveConfig, cooldown },
                          }),
                        }),
                      ),
                    ),

                    // Global group reply rate limit (covers both passive @bot and proactive replies)
                    h('div', { style: { display: 'grid', gap: 10 } },
                      h(SwitchRow, {
                        label: '群聊发言频次限制',
                        hint: '同时限制主动发言和被动 @ 回复的频率，防止群内刷屏或消耗过多额度',
                        checked: !!rateLimitConfig,
                        onChange: next => patch({
                          groupRateLimit: next
                            ? {
                                cooldown: DEFAULT_RATE_LIMIT_COOLDOWN,
                                maxReplies: DEFAULT_RATE_LIMIT_MAX_REPLIES,
                                window: DEFAULT_RATE_LIMIT_WINDOW,
                                exemptOwner: true,
                              }
                            : false,
                        }),
                      }),
                      rateLimitConfig && h('div', {
                        className: 'rounded-lg bg-theme-item',
                        style: { padding: '12px 14px', display: 'grid', gap: 12 },
                      },
                        h(SecondsField, {
                          label: '同群最小发言间隔（0 表示不限）',
                          valueMs: rateLimitConfig.cooldown ?? DEFAULT_RATE_LIMIT_COOLDOWN,
                          minSec: 0,
                          onChangeMs: cooldown => patch({
                            groupRateLimit: { ...rateLimitConfig, cooldown },
                          }),
                        }),
                        h(NumberField, {
                          label: '时间窗口内最多发言次数（0 表示不限）',
                          value: rateLimitConfig.maxReplies ?? DEFAULT_RATE_LIMIT_MAX_REPLIES,
                          min: 0,
                          onChange: maxReplies => patch({
                            groupRateLimit: { ...rateLimitConfig, maxReplies },
                          }),
                        }),
                        (rateLimitConfig.maxReplies ?? DEFAULT_RATE_LIMIT_MAX_REPLIES) > 0 && h(SecondsField, {
                          label: '统计时间窗口',
                          valueMs: rateLimitConfig.window ?? DEFAULT_RATE_LIMIT_WINDOW,
                          minSec: 1,
                          onChangeMs: window => patch({
                            groupRateLimit: { ...rateLimitConfig, window: Math.max(1000, window) },
                          }),
                        }),
                        h(SwitchRow, {
                          label: '主人不受频次限制',
                          hint: '开启时主人随时可正常触发；关闭后主人的普通群消息也会一起受限（停止/新会话/审批命令始终不受影响）',
                          checked: rateLimitConfig.exemptOwner !== false,
                          onChange: exemptOwner => patch({
                            groupRateLimit: { ...rateLimitConfig, exemptOwner },
                          }),
                        }),
                      ),
                    ),

                    // Group context toggle + sub-option
                    h('div', { style: { display: 'grid', gap: 10 } },
                      h(SwitchRow, {
                        label: '群聊非 @ 消息也进入上下文',
                        hint: '缓存近期群聊普通消息，被 @ 提问时作为背景参考',
                        checked: groupContextOn,
                        onChange: next => patch({ groupContext: next ? { maxMessages: DEFAULT_GROUP_CONTEXT_MAX } : false }),
                      }),
                      groupContextOn && h('div', { className: 'rounded-lg bg-theme-item', style: { padding: '10px 12px' } },
                        h(NumberField, {
                          label: '每个群最多保留的近期非 @ 消息条数（0 表示不限）',
                          value: value.groupContext?.maxMessages ?? DEFAULT_GROUP_CONTEXT_MAX,
                          min: 0,
                          onChange: maxMessages => patch({ groupContext: { maxMessages } }),
                        }),
                      ),
                    ),

                    // Meaningless message filter: only relevant when non-owners can talk in groups
                    ownerOnly
                      ? h('p', { className: 'text-theme-muted', style: mutedStyle },
                          '当前处于仅响应主人消息模式，普通群成员不会被触发，因此已自动隐藏无意义群聊拦截设置。')
                      : h('div', { style: { display: 'grid', gap: 10 } },
                          h(SwitchRow, {
                            label: '拦截无意义的群聊消息',
                            hint: '自动过滤普通群成员的纯水群/闲聊提问（跳过主人和群管理员）',
                            checked: !!muteConfig,
                            onChange: next => patch({
                              muteMeaningless: next
                                ? { mute: false, duration: DEFAULT_MUTE_DURATION, notify: true, prompt: defaultMutePrompt }
                                : false,
                            }),
                          }),
                          muteConfig && h('div', {
                            className: 'rounded-lg bg-theme-item',
                            style: { padding: '12px 14px', display: 'grid', gap: 12 },
                          },
                            h(SwitchRow, {
                              label: '拦截后回复提示此消息无意义',
                              hint: '关闭则静默跳过，不发送提示',
                              checked: muteConfig.notify !== false,
                              onChange: notify => patch({ muteMeaningless: { ...muteConfig, notify } }),
                            }),
                            h(SwitchRow, {
                              label: '同时禁言发言人',
                              hint: '默认仅跳过不处理；开启后会对违规发言人执行禁言',
                              checked: !!muteConfig.mute,
                              onChange: mute => patch({ muteMeaningless: { ...muteConfig, mute } }),
                            }),
                            muteConfig.mute && h(SecondsField, {
                              label: '禁言时长（1 ~ 2592000 秒）',
                              valueMs: muteConfig.duration ?? DEFAULT_MUTE_DURATION,
                              minSec: 1,
                              maxSec: 2_592_000,
                              onChangeMs: duration => patch({ muteMeaningless: { ...muteConfig, duration } }),
                            }),
                            h('div', { style: { display: 'grid', gap: 8 } },
                              h('div', { style: { ...row, justifyContent: 'space-between' } },
                                h('button', {
                                  type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                                  onClick: () => setMutePromptOpen(prev => !prev),
                                }, mutePromptOpen ? '收起判定规则' : '自定义判定规则提示词'),
                                defaultMutePrompt && (muteConfig.prompt || '').trim() !== defaultMutePrompt.trim() && h('button', {
                                  type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                                  onClick: () => patch({ muteMeaningless: { ...muteConfig, prompt: defaultMutePrompt } }),
                                }, '恢复默认规则'),
                              ),
                              mutePromptOpen && h('textarea', {
                                value: muteConfig.prompt ?? defaultMutePrompt,
                                rows: 7,
                                className: 'input-field resize-y text-sm',
                                style: { minHeight: '150px', lineHeight: 1.55 },
                                onChange: event => patch({ muteMeaningless: { ...muteConfig, prompt: event.target.value } }),
                              }),
                            ),
                          ),
                        ),

                    h(SwitchRow, {
                      label: '群聊仅开放只读工具',
                      hint: '防范群消息提示注入，开启后群内只能查询和回答问题，修改或部署请私聊执行',
                      checked: groupReadonly,
                      onChange: next => patchAdvanced({ groupReadonly: next }),
                    }),
                  ),
                ),

                h(SectionCard, {
                  title: '生效范围过滤器',
                  description: `当前生效范围：${scopeLoading ? '加载中…' : scopeError ? '加载失败' : summarizeScope(scopeDraft)}。范围外的消息与事件不会分发给 Harness。`,
                },
                  scopeError && h('p', { style: errorStyle }, scopeError),
                  !scopeLoading && !scopeError && (HostScopeEditor
                    ? h(Fragment, null,
                        h(HostScopeEditor, { value: scopeDraft, onChange: setScopeDraft }),
                        cleanedScopeDraft && h('div', { style: { ...row, justifyContent: 'flex-end' } },
                          h('button', {
                            type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                            onClick: () => setScopeDraft(undefined),
                          }, '重置为全部范围'),
                        ),
                      )
                    : h('p', { className: 'text-theme-muted', style: mutedStyle },
                        '当前版本未提供内嵌过滤器组件，请前往',
                        h('a', { href: '#plugins', className: 'text-pink-500 underline underline-offset-2 mx-1' }, '插件页'),
                        '配置生效范围。')),
                ),
              ),

              // Tab 3: Permissions & Tools
              tab === 'permissions' && h('div', { style: { display: 'grid', gap: 16, minWidth: 0 } },
                h(SectionCard, {
                  title: '访问权限',
                  description: '控制谁能和 Harness 对话以及非主人的工具访问边界',
                },
                  h(SwitchRow, {
                    label: '仅响应主人消息',
                    hint: '开启时忽略所有非主人用户的消息',
                    checked: ownerOnly,
                    onChange: next => patch({ ownerOnly: next }),
                    extra: h('span', { className: 'text-theme-muted', style: mutedStyle },
                      ownersCount === 0 ? '尚未配置，' : ownersCount > 0 ? `已配置 ${ownersCount} 位，` : '',
                      h('a', { href: '#commands', className: 'text-pink-500 underline underline-offset-2' }, '设置主人'),
                    ),
                  }),
                  !ownerOnly && h('div', {
                    className: 'border-t border-theme-divider',
                    style: { paddingTop: 14, display: 'grid', gap: 14 },
                  },
                    h(SwitchRow, {
                      label: '非主人仅允许调用只读工具',
                      hint: nonOwnerReadonly
                        ? '已开启：非主人只能查询和回答问题，不能修改文件、执行命令或部署插件'
                        : '高危：非主人可驱动 AI 执行写文件、命令与插件部署',
                      checked: nonOwnerReadonly,
                      onChange: next => {
                        if (!next && nonOwnerReadonly) setConfirmDanger(true)
                        else patch({ nonOwnerReadonly: true })
                      },
                    }),
                    nonOwnerReadonly && h('div', { style: { display: 'grid', gap: 8 } },
                      h('span', { className: 'text-xs font-medium text-theme-secondary' }, '允许非主人额外调用的非只读工具'),
                      h(ToolListField, {
                        value: adv.nonOwnerAllowedTools,
                        onChange: next => patchAdvanced({ nonOwnerAllowedTools: next }),
                        error: config.errors?.['advanced.nonOwnerAllowedTools'],
                      }),
                      hasGroupReadonlyConflict && h('div', {
                        className: 'rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300',
                        style: { padding: '9px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 12 },
                      },
                        h('span', null, '当前开启了群聊仅开放只读工具，上方额外开放的非只读工具在群聊内仍会被拦截（仅私聊生效）。'),
                        h('button', {
                          type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                          onClick: () => setTab('group'),
                        }, '前往群聊设置'),
                      ),
                    ),
                  ),
                ),

                h(SectionCard, {
                  title: '工具审批策略',
                  description: '生效顺序：只读限制 > 单个工具覆盖规则 > 全局默认策略',
                },
                  h('div', { style: { display: 'grid', gap: 6 } },
                    h('span', { className: 'text-xs font-medium text-theme-secondary' }, '全部工具的默认策略'),
                    h(SelectInput, {
                      value: adv.defaultPolicy || 'default',
                      options: DEFAULT_POLICY_OPTIONS,
                      onChange: next => patchAdvanced({ defaultPolicy: next }),
                    }),
                  ),
                  h('div', { style: { display: 'grid', gap: 6 } },
                    h('span', { className: 'text-xs font-medium text-theme-secondary' }, '单个工具覆盖策略'),
                    h(PoliciesField, {
                      value: adv.policies,
                      onChange: next => patchAdvanced({ policies: next }),
                      error: config.errors?.['advanced.policies'],
                    }),
                  ),
                ),
              ),

              // Tab 4: Advanced
              tab === 'advanced' && h('div', { style: { display: 'grid', gap: 16, minWidth: 0 } },
                h(SectionCard, {
                  title: '会话与交互',
                  description: '控制排队提示、工具确认等待时长和并发会话数',
                },
                  h('div', { style: { display: 'grid', gap: 10 } },
                    h(SwitchRow, {
                      label: '任务运行中插话时发送排队提示',
                      hint: '当前会话仍在执行任务时，回复一条提示告知消息已排队',
                      checked: queueOn,
                      onChange: next => patchAdvanced({ queueNotice: next ? { text: queueText || DEFAULT_QUEUE_NOTICE } : false }),
                    }),
                    queueOn && h('div', { className: 'rounded-lg bg-theme-item', style: { padding: '10px 12px', display: 'grid', gap: 5 } },
                      h('span', { className: 'text-xs font-medium text-theme-secondary' }, '提示语内容'),
                      h('input', {
                        className: 'input-field text-sm',
                        value: queueText,
                        placeholder: DEFAULT_QUEUE_NOTICE,
                        onChange: event => patchAdvanced({ queueNotice: { text: event.target.value } }),
                      }),
                    ),
                  ),
                  h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 } },
                    h(SecondsField, {
                      label: '等待主人确认的超时时间（最少 10 秒）',
                      valueMs: adv.approvalTimeout ?? 600_000,
                      minSec: 10,
                      onChangeMs: approvalTimeout => patchAdvanced({ approvalTimeout }),
                    }),
                    h(NumberField, {
                      label: '同时运行的会话数上限（1 ~ 50）',
                      value: adv.maxConcurrentSessions ?? 6,
                      min: 1, max: 50,
                      onChange: maxConcurrentSessions => patchAdvanced({ maxConcurrentSessions }),
                    }),
                  ),
                ),

                h(SectionCard, {
                  title: '额外只读目录',
                  description: '允许 AI 只读访问的额外本地路径',
                },
                  h(ReadonlyDirsField, {
                    value: adv.readonlyDirs,
                    onChange: readonlyDirs => patchAdvanced({ readonlyDirs }),
                    error: config.errors?.['advanced.readonlyDirs'],
                  }),
                ),

                h(SectionCard, {
                  title: '步数、Token 与压缩限制',
                  description: `每轮最多 ${limits.maxSteps ?? 30} 步 · 上下文窗口 ${limits.contextWindow ?? 128000} · 保留近期会话 ${limits.maxStoredSessions ?? 10} 个`,
                },
                  h('div', { style: row },
                    h('button', {
                      type: 'button', className: 'btn-glass text-xs', style: nowrapBtn,
                      onClick: () => setLimitsOpen(prev => !prev),
                    }, limitsOpen ? '收起参数' : '展开调整参数'),
                  ),
                  limitsOpen && h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 } },
                    h(NumberField, { label: '每轮最多执行步数（1 ~ 200）', value: limits.maxSteps ?? 30, min: 1, max: 200, onChange: maxSteps => patchLimits({ maxSteps }) }),
                    h(NumberField, { label: '每轮 Token 上限（0 表示不限）', value: limits.turnTokenBudget ?? 2_000_000, min: 0, onChange: turnTokenBudget => patchLimits({ turnTokenBudget }) }),
                    h(NumberField, { label: '每天 Token 上限（0 表示不限）', value: limits.dailyTokenBudget ?? 10_000_000, min: 0, onChange: dailyTokenBudget => patchLimits({ dailyTokenBudget }) }),
                    h(NumberField, { label: '单次工具输出最大字符数', value: limits.toolOutputLimit ?? 30_000, min: 1000, onChange: toolOutputLimit => patchLimits({ toolOutputLimit }) }),
                    h(NumberField, { label: '模型上下文窗口大小（token）', value: limits.contextWindow ?? 128_000, min: 4000, onChange: contextWindow => patchLimits({ contextWindow }) }),
                    h(NumberField, { label: '磁盘保留近期会话数（0 表示纯内存）', value: limits.maxStoredSessions ?? 10, min: 0, max: 100, onChange: maxStoredSessions => patchLimits({ maxStoredSessions }) }),
                    h('label', { style: { display: 'grid', gap: 5, gridColumn: '1 / -1' } },
                      h('span', { className: 'text-xs font-medium text-theme-secondary' },
                        `自动压缩触发比例：${Math.round((limits.compactAt ?? 0.75) * 100)}%（0% 表示关闭）`),
                      h('input', {
                        type: 'range', min: 0, max: 1, step: 0.05,
                        value: limits.compactAt ?? 0.75,
                        className: 'accent-pink-500',
                        onChange: event => patchLimits({ compactAt: Number(event.target.value) }),
                      }),
                    ),
                  ),
                ),
              ),

              // Unified footer save bar
              h('div', {
                className: 'border-t border-theme-divider',
                style: { paddingTop: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
              },
                h('span', { className: 'text-xs text-theme-muted' },
                  anyDirty
                    ? (scopeDirty && configDirty ? '有未保存的配置和生效范围修改' : scopeDirty ? '有未保存的生效范围修改' : '有未保存的配置修改')
                    : '所有设置均已保存'),
                h('button', {
                  type: 'button',
                  className: anyDirty ? 'btn-primary text-sm' : 'btn-glass text-sm',
                  style: nowrapBtn,
                  disabled: savingAll || config.saving,
                  onClick: saveAll,
                }, savingAll || config.saving ? '保存中…' : '保存设置'),
              ),
            ),
    ),

    confirmDanger && h(DangerConfirmDialog, {
      onCancel: () => setConfirmDanger(false),
      onConfirm: () => {
        setConfirmDanger(false)
        patch({ nonOwnerReadonly: false })
      },
    }),
  )
}

export default function apply(ctx) {
  ctx.page({ id: 'settings', title: 'Harness', icon: 'bot', component: HarnessPage, settings: true })
}
