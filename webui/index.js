// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, Fragment, useEffect, useState } from 'react'
import { PathInput, SchemaSettings, SelectInput, StatusNotice, usePluginConfig, usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'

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
  { name: 'exec', label: '执行开发命令', defaultPolicy: 'ask', readonly: false },
  { name: 'deps_add', label: '安装插件依赖', defaultPolicy: 'ask', readonly: false },
  { name: 'web_fetch', label: '读取网页', defaultPolicy: 'ask', readonly: true },
  { name: 'run_command', label: '调用框架指令', defaultPolicy: 'ask', readonly: false },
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
    h(SchemaSettings),
  )
}

export default function apply(ctx) {
  ctx.field('harness-owner-only', OwnerOnlyField)
  ctx.field('harness-policies', PoliciesField)
  ctx.field('harness-dirs', ReadonlyDirsField)
  ctx.page({ id: 'settings', title: 'Harness', icon: 'bot', component: HarnessPage, settings: true })
}
