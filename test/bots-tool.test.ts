import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { h } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp, type TestBot } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSession, type ChatBinding } from '../src/agent/session.js'
import { detectMeaninglessMessage, parseClassifierResponse } from '../src/chat/meaningless.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'
import { formatDuration, registerBotTools, type AutoMuteSetting } from '../src/tools/bots/index.js'
import type { Sandbox } from '../src/tools/files/paths.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function setupBotToolsEnv(options: {
  owners?: string[]
  autoMute?: () => AutoMuteSetting
  defaultPolicy?: 'default' | 'allow' | 'ask'
  sandbox?: Sandbox
} = {}) {
  const app: TestApp = await createTestApp()
  cleanups.push(() => app.dispose())
  app.commands.owners = options.owners ?? ['qq:owner1']

  const bot: TestBot = app.bot({ platform: 'qq', selfId: 'bot1' })
  if (!app.ctx.get('tools', false)) await app.ctx.plugin(ToolRegistry)
  const tools = new ToolExecutor(app.ctx, () => app.ctx.get('tools'), {
    current: {
      defaultPolicy: options.defaultPolicy ?? 'allow',
      policies: {},
      outputLimit: 50_000,
    },
  })
  registerBotTools(app.ctx, { autoMute: options.autoMute, sandbox: options.sandbox })

  const approvals: string[] = []
  const binding: ChatBinding = {
    send: async () => {},
    approve: async (req) => {
      approvals.push(`${req.tool.name}:${req.text}`)
      return { allowed: true }
    },
  }
  const session = new AgentSession('qq:bot1/group-100#u:userA', '/tmp/ws', 'fake/model', binding, { isGroup: true })
  session.origin = {
    botSid: 'qq:bot1',
    platform: 'qq',
    selfId: 'bot1',
    channelId: 'group-100',
    guildId: 'group-100',
  }
  session.turn = {
    controller: new AbortController(),
    step: 1,
    tokens: 0,
    byOwner: true,
    userId: 'owner1',
  }

  const call = (name: string, args: Record<string, unknown> = {}) =>
    tools.execute(session, { id: `call_${name}`, name, arguments: JSON.stringify(args) }, new AbortController().signal)

  return { app, bot, tools, session, approvals, call }
}

describe('tools/bots (universal ctx.bots tools)', () => {
  it('formats durations cleanly', () => {
    expect(formatDuration(0)).toBe('0 秒')
    expect(formatDuration(30_000)).toBe('30 秒')
    expect(formatDuration(600_000)).toBe('10 分钟')
    expect(formatDuration(90_000)).toBe('1 分钟 30 秒')
    expect(formatDuration(3_600_000)).toBe('1 小时')
    expect(formatDuration(86_400_000)).toBe('1 天')
  })

  it('lists registered bots, capabilities, and current session context via bot_list', async () => {
    const env = await setupBotToolsEnv()
    env.bot.getGuildList = vi.fn(async () => ({ data: [] }))
    env.bot.muteGuildMember = vi.fn(async () => {})

    const res = await env.call('bot_list')
    expect(res.isError).toBeFalsy()
    expect(res.content).toContain('qq:bot1')
    expect(res.content).toContain('[当前会话]')
    expect(res.content).toContain('guild_list')
    expect(res.content).toContain('mute')
    expect(res.content).toContain('guildId=group-100')
  })

  it('fetches guild_list, guild_members (single & filtered), and chat_history using current session defaults', async () => {
    const env = await setupBotToolsEnv()
    env.bot.getGuildList = vi.fn(async () => ({
      data: [{ id: 'group-100', name: '测试群' }, { id: 'group-200', name: '开发群' }],
    }))
    env.bot.getGuildMemberList = vi.fn(async () => ({
      data: [
        { user: { id: 'u1', name: 'Alice' }, nick: '群主大大', roles: [{ id: 'owner', name: 'owner' }] },
        { user: { id: 'u2', name: 'Bob' }, nick: '群友B', roles: [] },
      ],
    }))
    env.bot.getGuildMember = vi.fn(async (_gid, uid) => ({
      user: { id: uid, name: 'Alice' },
      nick: '群主大大',
      roles: [{ id: 'owner', name: 'owner' }],
    }))
    env.bot.getMessageList = vi.fn(async () => ({
      data: [
        { id: 'm1', created_at: Date.UTC(2026, 0, 1, 12, 0, 0), user: { id: 'u2', name: 'Bob' }, content: '大家好 <img src="x.png"/>' },
      ],
    }))

    const guilds = await env.call('guild_list')
    expect(guilds.isError).toBeFalsy()
    expect(guilds.content).toContain('group-100 | 测试群')
    expect(guilds.content).toContain('group-200 | 开发群')

    const ownersOnly = await env.call('guild_members', { query: 'owner' })
    expect(ownersOnly.isError).toBeFalsy()
    expect(ownersOnly.content).toContain('u1 | 群主大大 (Alice) [角色: owner]')
    expect(ownersOnly.content).not.toContain('u2')
    expect(env.bot.getGuildMemberList).toHaveBeenCalledWith('group-100', undefined)

    const single = await env.call('guild_members', { userId: 'u1' })
    expect(single.isError).toBeFalsy()
    expect(single.content).toContain('群主大大')
    expect(env.bot.getGuildMember).toHaveBeenCalledWith('group-100', 'u1')

    const history = await env.call('chat_history', { limit: 10, includeIds: true })
    expect(history.isError).toBeFalsy()
    expect(history.content).toContain('#m1')
    expect(history.content).toContain('Bob(u2)')
    expect(history.content).toContain('大家好 [含图片]')
    expect(env.bot.getMessageList).toHaveBeenCalledWith('group-100', undefined, 'before', 10)
  })

  it('falls back to persisted webqq_official_messages and then in-memory bot/session archive when getMessageList is unavailable', async () => {
    const env = await setupBotToolsEnv()
    // Ensure native getMessageList is NOT present (just like qq-official)
    expect(env.bot.getMessageList).toBeUndefined()

    // Tier 3: in-memory archive populated via bot/session
    await env.bot.receive('凌晨聊了 Docker 部署', { userId: 'u1', name: '张三', guildId: 'group-100' })
    await env.bot.receive('后来解决了权限问题', { userId: 'u2', name: '李四', guildId: 'group-100' })

    const fromMem = await env.call('chat_history', { limit: 10 })
    expect(fromMem.isError).toBeFalsy()
    expect(fromMem.content).toContain('张三: 凌晨聊了 Docker 部署')
    expect(fromMem.content).toContain('李四: 后来解决了权限问题')

    // Tier 2: shared database table webqq_official_messages takes priority over memory when present
    const dbGet = vi.fn(async (_table: string, query: Record<string, unknown>, opts: Record<string, unknown>) => {
      expect(query.botSid).toBe('qq:bot1')
      expect(query.channelId).toBe('group-100')
      expect(opts.limit).toBe(3)
      return [
        { id: '3', msgId: 'm3', senderId: 'u2', senderName: '李四', timestamp: 3000, content: '第三条', recalled: false },
        { id: '2', msgId: 'm2', senderId: 'u1', senderName: '张三', timestamp: 2000, content: '第二条', recalled: false },
        { id: '1', msgId: 'm1', senderId: 'u1', senderName: '张三', timestamp: 1000, content: '第一条', recalled: false },
      ]
    })
    env.app.ctx.provide('database' as any, { get: dbGet })

    const fromDb = await env.call('chat_history', { limit: 2 })
    expect(fromDb.isError).toBeFalsy()
    // Returned chronologically (oldest -> newest) with next cursor pointing to oldest returned timestamp
    const content = String(fromDb.content)
    expect(content.indexOf('张三: 第二条')).toBeGreaterThan(-1)
    expect(content.indexOf('李四: 第三条')).toBeGreaterThan(content.indexOf('张三: 第二条'))
    expect(content).toContain('next: ts:2000')
  })

  it('mutes and unmutes members via guild_mute while protecting owners and self', async () => {
    const env = await setupBotToolsEnv()
    const muteSpy = vi.fn(async () => {})
    env.bot.muteGuildMember = muteSpy

    // Default 600s (10 min) -> 600_000 ms
    const ok = await env.call('guild_mute', { userId: 'spammer1', reason: '刷屏' })
    expect(ok.isError).toBeFalsy()
    expect(ok.content).toContain('10 分钟')
    expect(muteSpy).toHaveBeenCalledWith('group-100', 'spammer1', 600_000)

    // Unmute with durationSeconds: 0
    const unmute = await env.call('guild_mute', { userId: 'spammer1', durationSeconds: 0 })
    expect(unmute.isError).toBeFalsy()
    expect(unmute.content).toContain('已解除')
    expect(muteSpy).toHaveBeenLastCalledWith('group-100', 'spammer1', 0)

    // Never mute owner
    const ownerRes = await env.call('guild_mute', { userId: 'owner1', durationSeconds: 60 })
    expect(ownerRes.isError).toBe(true)
    expect(ownerRes.content).toContain('不能禁言机器人主人')

    // Never mute self
    const selfRes = await env.call('guild_mute', { userId: 'bot1', durationSeconds: 60 })
    expect(selfRes.isError).toBe(true)
    expect(selfRes.content).toContain('不能禁言机器人自己')
  })

  it('skips approval on guild_mute only for auto-mute targeting the current non-owner group sender', async () => {
    const env = await setupBotToolsEnv({
      defaultPolicy: 'default',
      autoMute: () => ({ duration: 300_000 }),
    })
    env.bot.muteGuildMember = vi.fn(async () => {})
    env.session.turn = {
      controller: new AbortController(),
      step: 1,
      tokens: 0,
      byOwner: false,
      userId: 'spammer9',
    }

    // Auto-mute targeting current sender runs without approval
    const selfMute = await env.call('guild_mute', { userId: 'spammer9', durationSeconds: 300 })
    expect(selfMute.isError).toBeFalsy()
    expect(env.approvals).toHaveLength(0)

    // Trying to mute someone else still triggers owner approval
    const otherMute = await env.call('guild_mute', { userId: 'innocent', durationSeconds: 300 })
    expect(otherMute.isError).toBeFalsy()
    expect(env.approvals).toHaveLength(1)
    expect(env.approvals[0]).toContain('guild_mute')
  })

  it('supports bot_send (channel and private), guild_kick (with owner protection), and message_delete', async () => {
    const env = await setupBotToolsEnv()
    const sendSpy = vi.spyOn(env.bot, 'sendMessage')
    env.bot.sendPrivateMessage = vi.fn(async () => [{ id: 'dm-1' }])
    env.bot.kickGuildMember = vi.fn(async () => {})
    env.bot.deleteMessage = vi.fn(async () => {})

    const chSend = await env.call('bot_send', { text: '群通知', quote: 'm9' })
    expect(chSend.isError).toBeFalsy()
    expect(sendSpy).toHaveBeenCalledWith('group-100', expect.anything(), { quote: 'm9' })

    const dmSend = await env.call('bot_send', { userId: 'u7', text: '私信内容' })
    expect(dmSend.isError).toBeFalsy()
    expect(dmSend.content).toContain('dm-1')
    expect(env.bot.sendPrivateMessage).toHaveBeenCalledWith('u7', expect.anything(), undefined)

    const kickOwner = await env.call('guild_kick', { userId: 'owner1' })
    expect(kickOwner.isError).toBe(true)
    expect(kickOwner.content).toContain('不能移出机器人主人')

    const kickMember = await env.call('guild_kick', { userId: 'troll', permanent: true, reason: '广告' })
    expect(kickMember.isError).toBeFalsy()
    expect(env.bot.kickGuildMember).toHaveBeenCalledWith('group-100', 'troll', true)

    const del = await env.call('message_delete', { messageId: 'm42' })
    expect(del.isError).toBeFalsy()
    expect(env.bot.deleteMessage).toHaveBeenCalledWith('group-100', 'm42')
  })

  it('sends voice with bot_send: addresses as they are, workspace files as data, nothing outside the workspace', async () => {
    const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'harness-voice-')))
    cleanups.push(() => rm(workspace, { recursive: true, force: true }))
    await writeFile(path.join(workspace, 'hello.mp3'), Buffer.from('ID3fake-mp3'))
    await writeFile(path.join(workspace, 'notes.txt'), 'text')
    const env = await setupBotToolsEnv({ sandbox: { workspace, readable: [], readonly: [] } })
    const sendSpy = vi.spyOn(env.bot, 'sendMessage')

    const remote = await env.call('bot_send', { audio: 'https://example.com/voice.ogg' })
    expect(remote.isError).toBeFalsy()
    expect(sendSpy).toHaveBeenLastCalledWith('group-100', h.audio('https://example.com/voice.ogg'), undefined)

    // text first, then the voice as a message of its own; the quote goes with the first
    const local = await env.call('bot_send', { text: '听听这个', audio: 'hello.mp3', quote: 'm1' })
    expect(local.isError).toBeFalsy()
    const [first, second] = sendSpy.mock.calls.slice(-2)
    expect(first[2]).toEqual({ quote: 'm1' })
    const voice = second[1] as h
    expect(voice.type).toBe('audio')
    expect(String(voice.attrs.src)).toBe(`data:audio/mpeg;base64,${Buffer.from('ID3fake-mp3').toString('base64')}`)
    expect(second[2]).toBeUndefined()

    const sends = sendSpy.mock.calls.length
    for (const audio of ['notes.txt', '../outside.mp3', 'missing.mp3']) {
      const refused = await env.call('bot_send', { audio })
      expect(refused.isError, audio).toBe(true)
    }
    expect(sendSpy.mock.calls.length).toBe(sends)
  })

  it('detectMeaninglessMessage catches pure punctuation, spam, and empty pokes without flagging real questions or media/quotes', () => {
    expect(detectMeaninglessMessage('？？？')).toBe('纯标点或符号')
    expect(detectMeaninglessMessage('...!?')).toBe('纯标点或符号')
    expect(detectMeaninglessMessage('111111')).toBe('纯数字刷屏')
    expect(detectMeaninglessMessage('啊啊啊啊')).toBe('重复字符刷屏')
    expect(detectMeaninglessMessage('asdfgh')).toBe('乱码刷屏')
    expect(detectMeaninglessMessage('在吗？')).toBe('无意义水群或空洞消息')
    expect(detectMeaninglessMessage('测试')).toBe('无意义水群或空洞消息')
    expect(detectMeaninglessMessage('嗯')).toBe('无意义单字')
    // mentions do not count as content either way
    expect(detectMeaninglessMessage('@12345 111111')).toBe('纯数字刷屏')
    expect(detectMeaninglessMessage('@张三(12345) 嗯')).toBe('无意义单字')
    expect(detectMeaninglessMessage('@OPENID123')).toBe('空消息')
    expect(detectMeaninglessMessage('@张三(12345) 帮我看下这个报错')).toBeUndefined()

    // Valid questions, quotes, and images must NOT be fast-muted
    expect(detectMeaninglessMessage('帮我解释一下量子纠缠')).toBeUndefined()
    expect(detectMeaninglessMessage('本群群主是谁')).toBeUndefined()
    expect(detectMeaninglessMessage('[引用消息 · 张三]\n物理题\n\n？')).toBeUndefined()
    expect(detectMeaninglessMessage([{ type: 'image', url: 'data:image/png;base64,AAA' }])).toBeUndefined()
  })

  it('parseClassifierResponse handles raw JSON, fenced JSON, and safely rejects malformed output', () => {
    expect(parseClassifierResponse('{"mute":true,"reason":"非技术闲聊"}')).toEqual({ mute: true, reason: '非技术闲聊' })
    expect(parseClassifierResponse('```json\n{"mute": true, "reason": "辱骂调戏"}\n```')).toEqual({ mute: true, reason: '辱骂调戏' })
    expect(parseClassifierResponse('{"mute":false}')).toEqual({ mute: false })
    expect(parseClassifierResponse('not json at all')).toBeUndefined()
    expect(parseClassifierResponse('{"mute":"yes"}')).toBeUndefined()
  })
})
