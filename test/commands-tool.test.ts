import { h } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp, type TestBot } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSession, type ChatBinding } from '../src/agent/session.js'
import type { ToolCall } from '../src/ai.js'
import { ToolExecutor, ToolRegistry, type ToolSettings } from '../src/tools-service/index.js'
import {
  HARNESS_COMMANDS,
  parseChatKey,
  pickOwnerId,
  registerCommandTools,
  VIRTUAL_SESSION,
} from '../src/tools/commands/index.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

function makeCall(args: unknown = {}, id = 'call-1'): ToolCall {
  return {
    id,
    name: 'run_command',
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  }
}

interface HarnessTestFixture {
  app: TestApp
  bot: TestBot
  tools: ToolExecutor
  session: AgentSession
  approve: ReturnType<typeof vi.fn<ChatBinding['approve']>>
}

async function setup(options: { withBot?: boolean; owners?: string[]; chat?: string } = {}): Promise<HarnessTestFixture> {
  const app = await createTestApp()
  cleanups.push(() => app.dispose())

  const bot = options.withBot === false ? undefined : app.bot({ platform: 'test', selfId: 'bot1' })
  if (options.owners) app.commands.owners.push(...options.owners)

  const settings: { current: ToolSettings } = {
    current: { policies: {}, outputLimit: 20_000 },
  }
  if (!app.ctx.get('tools', false)) await app.ctx.plugin(ToolRegistry)
  registerCommandTools(app.ctx)

  app.ctx.command('greet <who:string>', '打招呼')
    .alias('hi')
    .action((_argv, who) => `你好，${who}`)

  app.ctx.command('secret_op [msg:text]', '仅主人可执行', { authority: 'owner' })
    .action(async ({ session }, msg) => {
      await session.send(`已收到：${msg ?? '无'}`)
      return '操作完成'
    })

  app.ctx.command('show_img', '返回图片')
    .action(() => [h.text('图表'), h.image('data:image/png;base64,AAAA')])

  app.ctx.command('status', '模拟 Harness 自身状态指令')
    .action(() => 'should not be callable')

  const approve = vi.fn<ChatBinding['approve']>(async () => ({ allowed: true }))
  const binding: ChatBinding = {
    send: vi.fn(async () => {}),
    approve,
  }
  const chat = options.chat ?? 'test:bot1/private:owner1'
  const session = new AgentSession(chat, '/tmp/workspace', 'fake/model', binding)

  return {
    app,
    bot: bot!,
    tools: new ToolExecutor(app.ctx, () => app.ctx.get('tools'), settings),
    session,
    approve,
  }
}

describe('parseChatKey', () => {
  it('parses platform, selfId, sid, and channelId', () => {
    expect(parseChatKey('test:bot1/private:owner1')).toEqual({
      sid: 'test:bot1',
      platform: 'test',
      selfId: 'bot1',
      channelId: 'private:owner1',
    })
    expect(parseChatKey('ntqq:10001/group/sub')).toEqual({
      sid: 'ntqq:10001',
      platform: 'ntqq',
      selfId: '10001',
      channelId: 'group/sub',
    })
    expect(parseChatKey('test:bot1/')).toEqual({
      sid: 'test:bot1',
      platform: 'test',
      selfId: 'bot1',
      channelId: '',
    })
  })
})

describe('pickOwnerId', () => {
  it('picks matching platform owner, maps luckylillia to ntqq, or falls back to bare id', () => {
    expect(pickOwnerId(['discord:u1', 'test:owner1'], 'test')).toBe('owner1')
    expect(pickOwnerId(['luckylillia:12345'], 'ntqq')).toBe('12345')
    expect(pickOwnerId(['ntqq:67890'], 'luckylillia')).toBe('67890')
    expect(pickOwnerId(['discord:u1', 'bare99'], 'test')).toBe('bare99')
    expect(pickOwnerId(['discord:u1'], 'test')).toBeUndefined()
  })
})

describe('run_command tool', () => {
  it('lists available commands excluding harness commands without triggering approval', async () => {
    const { tools, session, approve } = await setup()
    const result = await tools.execute(session, makeCall({ command: '' }), new AbortController().signal)

    expect(result.isError).toBeFalsy()
    expect(approve).not.toHaveBeenCalled()
    expect(typeof result.content).toBe('string')
    const text = result.content as string
    expect(text).toContain('greet <who>')
    expect(text).toContain('打招呼')
    expect(text).toContain('secret_op [msg:text]')
    expect(text).toContain('[owner]')
    expect(text).toContain('show_img')
    expect(text).not.toContain('status')
    expect(HARNESS_COMMANDS.has('status')).toBe(true)
  })

  it('requires approval, executes public command, captures reply, and never sends to TestBot', async () => {
    const { tools, session, approve, bot } = await setup()
    const result = await tools.execute(
      session,
      makeCall({ command: 'greet', args: '世界' }),
      new AbortController().signal,
    )

    expect(approve).toHaveBeenCalledTimes(1)
    expect(approve.mock.calls[0][0].text).toContain('/greet 世界')
    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('你好，世界')
    expect(bot.sent).toEqual([])
  })

  it('supports aliases and strips leading command prefix', async () => {
    const { tools, session } = await setup()
    const result = await tools.execute(
      session,
      makeCall({ command: '/hi', args: 'Harness' }),
      new AbortController().signal,
    )

    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('你好，Harness')
  })

  it('executes owner-only command as owner when configured in app.commands.owners', async () => {
    const { tools, session, bot } = await setup({ owners: ['test:owner1'] })
    const result = await tools.execute(
      session,
      makeCall({ command: 'secret_op', args: '重启缓存' }),
      new AbortController().signal,
    )

    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('已收到：重启缓存\n操作完成')
    expect(bot.sent).toEqual([])
  })

  it('returns image replies as ChatPart[] with text and image parts', async () => {
    const { tools, session, bot } = await setup()
    const result = await tools.execute(
      session,
      makeCall({ command: 'show_img' }),
      new AbortController().signal,
    )

    expect(result.isError).toBeFalsy()
    expect(result.content).toEqual([
      { type: 'text', text: '图表' },
      { type: 'image', url: 'data:image/png;base64,AAAA' },
    ])
    expect(bot.sent).toEqual([])
  })

  it('rejects harness own commands and unknown commands with isError', async () => {
    const { tools, session } = await setup()

    const statusRes = await tools.execute(session, makeCall({ command: 'status' }), new AbortController().signal)
    expect(statusRes.isError).toBe(true)
    expect(statusRes.content).toContain('Harness')

    const newRes = await tools.execute(session, makeCall({ command: '/new' }), new AbortController().signal)
    expect(newRes.isError).toBe(true)
    expect(newRes.content).toContain('Harness')

    const unknownRes = await tools.execute(session, makeCall({ command: 'does_not_exist' }), new AbortController().signal)
    expect(unknownRes.isError).toBe(true)
    expect(unknownRes.content).toContain('does_not_exist')
    expect(unknownRes.content).toContain('greet')
  })

  it('captures direct bot.sendMessage calls and tags virtual session with VIRTUAL_SESSION', async () => {
    const { app, tools, session, bot } = await setup()
    let sawVirtualTag = false

    app.ctx.command('direct_send', '直接调 bot.sendMessage')
      .action(async ({ session: s }) => {
        sawVirtualTag = (s as any)[VIRTUAL_SESSION] === true
        await s.bot.sendMessage(s.channelId!, '来自 bot.sendMessage')
      })

    const result = await tools.execute(
      session,
      makeCall({ command: 'direct_send' }),
      new AbortController().signal,
    )

    expect(sawVirtualTag).toBe(true)
    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('来自 bot.sendMessage')
    expect(bot.sent).toEqual([])
  })

  it('returns fallback notice when command produces no output', async () => {
    const { app, tools, session } = await setup()
    let ran = false
    app.ctx.command('silent', '静默执行').action(() => { ran = true })

    const result = await tools.execute(
      session,
      makeCall({ command: 'silent' }),
      new AbortController().signal,
    )

    expect(ran).toBe(true)
    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('指令已执行，但没有返回文本内容')
  })

  it('respects bare-only command settings and works when no bots are registered', async () => {
    const { app, tools, session } = await setup({ withBot: false, owners: ['owner99'] })
    app.commands.prefixes = []
    app.commands.bare = true

    const result = await tools.execute(
      session,
      makeCall({ command: 'secret_op', args: '无 bot 测试' }),
      new AbortController().signal,
    )

    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('已收到：无 bot 测试\n操作完成')
  })

  it('does not execute command when owner denies approval', async () => {
    const { app, tools, session, approve } = await setup()
    let ran = false
    app.ctx.command('danger', '危险操作').action(() => {
      ran = true
      return 'done'
    })
    approve.mockResolvedValueOnce({ allowed: false, reason: '拒绝执行' })

    const result = await tools.execute(
      session,
      makeCall({ command: 'danger' }),
      new AbortController().signal,
    )

    expect(ran).toBe(false)
    expect(result.isError).toBe(true)
    expect(result.content).toBe('拒绝执行')
  })
})
