import type { Context, Session } from '@luckylillia-dev/plugin-sdk'
import { pluginsOf } from '../tools/framework/plugins.js'

// The framework has no public "is this an owner" call. The owners are the command settings' (design §10): read
// where the command service keeps them, else from the builtin:commands entry's settings. test/compat checks both.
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

  async is(session: Session): Promise<boolean> {
    return matchesOwner(await this.list(), session.platform, session.userId)
  }
}
