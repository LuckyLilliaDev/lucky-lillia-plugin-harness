import type { Context, Session } from '@luckylillia-dev/plugin-sdk'
import { pluginsOf } from '../tools/framework/plugins.js'

// The owners are the command settings' (design §10). Whether someone is one: ctx.commands.isOwner() where the bot
// has it, else the same rule over the list. The list: where the command service keeps it, else from the
// builtin:commands entry's settings. test/compat checks both.
const COMMANDS_ENTRY = 'builtin:commands'
const REFRESH = 30_000

/** As the bot's src/common/platform.ts: NTQQ's platform was called luckylillia once */
const normalizePlatform = (platform: string) => platform === 'luckylillia' ? 'ntqq' : platform
const normalizePlatformId = (id: string) => id.startsWith('luckylillia:') ? `ntqq:${id.slice('luckylillia:'.length)}` : id

/** The bot's rule (src/universal/commands.ts isOwner): `platform:userId`, or a user id on every platform */
export function matchesOwner(owners: readonly string[], platform: string, userId: string | undefined): boolean {
  if (!userId) return false
  const id = `${normalizePlatform(platform)}:${userId}`
  return owners.some(owner => owner === userId || normalizePlatformId(owner) === id)
}

export class Owners {
  private cached: string[] = []
  private fetched = 0
  private refreshing?: Promise<void>

  constructor(private readonly ctx: Context) {}

  /** The owners as the command service has them, in place: changes show at once */
  private live(): string[] | undefined {
    const owners = (this.ctx.get('commands') as any)?.settings?.current?.owners
    return Array.isArray(owners) && owners.every(owner => typeof owner === 'string') ? owners : undefined
  }

  private async refresh() {
    try {
      const plugins = pluginsOf(this.ctx)
      const entry = plugins.list().find(status => status.name === COMMANDS_ENTRY || status.id === COMMANDS_ENTRY)
      if (!entry) return
      const owners = (await plugins.describe(entry.id)).effective as { owners?: unknown }
      if (Array.isArray(owners?.owners)) this.cached = owners.owners.filter((owner): owner is string => typeof owner === 'string')
    } catch {}
    this.fetched = Date.now()
  }

  async list(): Promise<string[]> {
    const live = this.live()
    if (live) return live
    if (Date.now() - this.fetched > REFRESH) await (this.refreshing ??= this.refresh().finally(() => this.refreshing = undefined))
    return this.cached
  }

  /** The command service's own check (bot with commands.isOwner), so harness and owner-only commands always agree */
  private native(): ((user: { platform: string; userId?: string }) => boolean) | undefined {
    // Typed here: the SDK harness builds against may predate Commands.isOwner
    const commands = this.ctx.get('commands') as { isOwner?: (user: { platform: string; userId?: string }) => boolean } | undefined
    return typeof commands?.isOwner === 'function' ? commands.isOwner.bind(commands) : undefined
  }

  async is(session: Session): Promise<boolean> {
    return this.isUser(session.platform, session.userId)
  }

  async isUser(platform: string, userId: string | undefined): Promise<boolean> {
    const native = this.native()
    if (native) return !!userId && native({ platform, userId })
    return matchesOwner(await this.list(), platform, userId)
  }
}
