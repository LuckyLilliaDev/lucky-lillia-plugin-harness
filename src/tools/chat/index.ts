import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import { assertHarnessSession } from '../../tools-service/guard.js'

export function registerChatTools(ctx: Context) {
  ctx.tool({
    name: 'reply',
    description: '往当前聊天发一条进度消息，例如开始一个耗时的步骤前说一声。最终回答不要用它：轮次结束时你的回复会自动发出。别频繁调用。',
    parameters: Schema.object({
      text: Schema.string().required().min(1).max(2000).description('要发的话'),
    }),
    policy: 'allow',
    async execute({ text }, { session }) {
      assertHarnessSession(session)
      await session.send(text)
      return { content: '已发送' }
    },
  })
}
