import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { h, type Bot, type Context, type Http } from '@luckylillia-dev/plugin-sdk'
import { resolvePath, type Sandbox } from '../tools/files/paths.js'

/** QQ Markdown media API limit (10 MB) */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/** Native `h.image()` limit (20 MB, matching QQ native image/GIF uploads) */
export const MAX_NATIVE_IMAGE_BYTES = 20 * 1024 * 1024
const FETCH_TIMEOUT = 20_000

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

const RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
}

interface OptionalPuppeteer {
  renderHtml?(html: string, options?: { selector?: string; width?: number; maxHeight?: number; maxBytes?: number; background?: string }): Promise<{ buffer: Buffer; width: number; height: number } | null>
}

interface QQMediaApi {
  prepareMediaImage(data: {
    file_name: string
    file_size: number
    content_type: string
    md5: string
    sha1: string
  }): Promise<{ upload_id: string; presigned_url: string }>
  completeMediaImage(data: { upload_id: string; md5: string }): Promise<{ image_id: string; url: string }>
  deleteMediaImage(imageId: string): Promise<unknown>
}

export interface ImageInfo {
  mime: string
  width?: number
  height?: number
}

/** Reads MIME type and pixel dimensions from PNG / JPEG / GIF / WebP headers without external dependencies */
export function inspectImage(buf: Buffer): ImageInfo | undefined {
  if (buf.length < 12) return undefined
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..24
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  // GIF: GIF87a / GIF89a, width/height little-endian at offset 6..10
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
  }
  // WebP: RIFF....WEBP
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    const chunk = buf.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
      const hVal = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
      return { mime: 'image/webp', width: w, height: hVal }
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21)
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    return { mime: 'image/webp' }
  }
  // JPEG: FF D8 FF, scan SOF0..SOF3 markers
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) break
      const marker = buf[offset + 1]
      if (marker === 0xd9 || marker === 0xda) break
      const segLen = buf.readUInt16BE(offset + 2)
      if (segLen < 2) break
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { mime: 'image/jpeg', height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) }
      }
      offset += 2 + segLen
    }
    return { mime: 'image/jpeg' }
  }
  return undefined
}

function hasQQMediaApi(bot: Bot): bot is Bot & { internal: QQMediaApi } {
  const api = bot.internal as Partial<QQMediaApi> | undefined
  return !!api
    && typeof api.prepareMediaImage === 'function'
    && typeof api.completeMediaImage === 'function'
    && typeof api.deleteMediaImage === 'function'
}

async function uploadQQMedia(
  ctx: Context,
  bot: Bot & { internal: QQMediaApi },
  buf: Buffer,
  mime: string,
): Promise<{ url: string; dispose: () => Promise<void> }> {
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('QQ Markdown image exceeds 10 MB')
  const md5 = createHash('md5').update(buf).digest('hex')
  const sha1 = createHash('sha1').update(buf).digest('hex')
  const ext = MIME_EXT[mime] ?? '.png'
  const prepared = await bot.internal.prepareMediaImage({
    file_name: `harness-${md5}${ext}`,
    file_size: buf.length,
    content_type: mime,
    md5,
    sha1,
  })
  if (!prepared?.upload_id || !/^https:\/\//i.test(prepared.presigned_url ?? '')) {
    throw new Error('QQ media API returned invalid presigned_url')
  }
  const http = ctx.get('std:http') as Http | undefined
  const response = http
    ? await http(prepared.presigned_url, {
        method: 'PUT',
        data: new Uint8Array(buf),
        headers: { 'Content-Type': mime },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
      })
    : await fetch(prepared.presigned_url, {
        method: 'PUT',
        body: new Uint8Array(buf),
        headers: { 'Content-Type': mime },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
      })
  if (!response.ok) throw new Error(`QQ media upload failed (${response.status})`)
  const uploadedMd5 = response.headers.get('etag')?.replace(/^"|"$/g, '').toLowerCase()
  if (uploadedMd5 && uploadedMd5 !== md5) throw new Error('QQ media upload ETag mismatch')

  const completed = await bot.internal.completeMediaImage({
    upload_id: prepared.upload_id,
    md5: uploadedMd5 || md5,
  })
  let disposed = false
  const dispose = async () => {
    if (disposed || !completed?.image_id) return
    disposed = true
    await bot.internal.deleteMediaImage(completed.image_id).catch(() => {})
  }
  if (!completed?.image_id || !/^qqbot-media:\/\/image\/v1\/[^\s()<>"']+$/.test(completed.url ?? '')) {
    await dispose()
    throw new Error('QQ media API returned invalid markdown image reference')
  }
  return { url: completed.url, dispose }
}

interface FoundImage {
  start: number
  end: number
  alt: string
  target: string
}

/** Finds `![alt](target)` image tags outside fenced code blocks and inline code spans */
export function findMarkdownImages(text: string): FoundImage[] {
  const results: FoundImage[] = []
  let i = 0
  let atLineStart = true
  while (i < text.length) {
    // Skip fenced code blocks (``` or ~~~)
    if (atLineStart) {
      let lead = i
      while (lead < text.length && text[lead] === ' ' && lead - i < 3) lead++
      const ch = text[lead]
      if (ch === '`' || ch === '~') {
        let count = 0
        while (lead + count < text.length && text[lead + count] === ch) count++
        if (count >= 3) {
          const fence = ch.repeat(count)
          let nl = text.indexOf('\n', lead + count)
          if (nl === -1) break
          i = nl + 1
          while (i < text.length) {
            const lineEnd = text.indexOf('\n', i)
            const line = text.slice(i, lineEnd === -1 ? text.length : lineEnd).trimStart()
            i = lineEnd === -1 ? text.length : lineEnd + 1
            if (line.startsWith(fence)) break
          }
          atLineStart = true
          continue
        }
      }
    }
    // Skip inline code spans
    if (text[i] === '`') {
      let ticks = 0
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++
      const close = text.indexOf('`'.repeat(ticks), i + ticks)
      if (close !== -1) {
        i = close + ticks
        atLineStart = false
        continue
      }
    }
    if (text[i] === '!' && text[i + 1] === '[') {
      const altEnd = text.indexOf(']', i + 2)
      if (altEnd !== -1 && text[altEnd + 1] === '(') {
        const parenEnd = text.indexOf(')', altEnd + 2)
        if (parenEnd !== -1) {
          const alt = text.slice(i + 2, altEnd)
          const inside = text.slice(altEnd + 2, parenEnd).trim()
          if (inside && !alt.includes('\n') && !inside.includes('\n')) {
            const target = inside.replace(/^<([^>]+)>$/, '$1').split(/\s+/)[0]
            if (target) {
              results.push({ start: i, end: parenEnd + 1, alt, target })
              i = parenEnd + 1
              atLineStart = false
              continue
            }
          }
        }
      }
    }
    atLineStart = text[i] === '\n'
    i++
  }
  return results
}

function isSvgBytes(buf: Buffer): boolean {
  const head = buf.subarray(0, 512).toString('utf8').trimStart()
  return /^<\?xml[\s\S]*?<svg\b/i.test(head) || /^<!DOCTYPE\s+svg\b/i.test(head) || /^<svg\b/i.test(head)
}

/** Rasterizes an SVG buffer into a PNG using optional `ctx.puppeteer`, since QQ rejects image/svg+xml */
async function rasterizeSvg(ctx: Context | undefined, svgBuf: Buffer): Promise<{ buf: Buffer; info: ImageInfo } | undefined> {
  const puppeteer = ctx?.get('puppeteer' as never) as OptionalPuppeteer | undefined
  if (!puppeteer?.renderHtml) return undefined
  const svgText = svgBuf.toString('utf8')
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; padding: 0; background: #ffffff; }
    .svg-wrap { display: inline-block; padding: 16px; background: #ffffff; }
    .svg-wrap svg { display: block; max-width: 1200px; height: auto; }
  </style></head><body><div class="svg-wrap">${svgText}</div></body></html>`
  try {
    const shot = await puppeteer.renderHtml(html, {
      selector: '.svg-wrap',
      width: 1280,
      maxHeight: 4000,
      maxBytes: 2 * 1024 * 1024,
      background: '#ffffff',
    })
    if (!shot?.buffer?.length) return undefined
    const info = inspectImage(shot.buffer) ?? { mime: 'image/png', width: shot.width, height: shot.height }
    return { buf: shot.buffer, info }
  } catch {
    return undefined
  }
}

/**
 * Rewrites user mentions (`<@userId>`, `<@!userId>`, `<at id="userId"/>`) outside code blocks/spans.
 * Never rewrites `all` / `everyone` to prevent group-wide mention abuse via prompt injection.
 */
const MENTION_TAG = /<@!?([a-zA-Z0-9_-]{3,64})>|<at\s+id=["']([a-zA-Z0-9_-]{3,64})["']\s*\/?>/g

function isBlockedMentionId(id: string): boolean {
  const lower = id.toLowerCase()
  return lower === 'all' || lower === 'everyone' || lower === 'here'
}

export function rewriteMarkdownMentions(text: string, bot: Bot): string {
  if (!text.includes('<@') && !text.includes('<at ')) return text
  const parts = splitOutsideCode(text)
  return parts.map((segment) => {
    if (segment.code) return segment.text
    return segment.text.replace(MENTION_TAG, (full, id1?: string, id2?: string) => {
      const id = id1 || id2 || ''
      if (!id || isBlockedMentionId(id)) return full
      if (bot.platform === 'qq') return `<qqbot-at-user id="${id}" />`
      return full
    })
  }).join('')
}

function splitPlainMentions(text: string): h[] {
  if (!text) return []
  const out: h[] = []
  let last = 0
  for (const match of text.matchAll(MENTION_TAG)) {
    const idx = match.index ?? 0
    const id = match[1] || match[2] || ''
    if (!id || isBlockedMentionId(id)) continue
    if (idx > last) out.push(h.text(text.slice(last, idx)))
    out.push(h.at(id))
    last = idx + match[0].length
  }
  if (last < text.length) out.push(h.text(text.slice(last)))
  return out
}

function splitOutsideCode(text: string): Array<{ text: string; code: boolean }> {
  const segments: Array<{ text: string; code: boolean }> = []
  let plainStart = 0
  let i = 0
  let atLineStart = true
  const flushPlain = (end: number) => {
    if (end > plainStart) segments.push({ text: text.slice(plainStart, end), code: false })
  }
  while (i < text.length) {
    if (atLineStart) {
      let lead = i
      while (lead < text.length && text[lead] === ' ' && lead - i < 3) lead++
      const ch = text[lead]
      if (ch === '`' || ch === '~') {
        let count = 0
        while (lead + count < text.length && text[lead + count] === ch) count++
        if (count >= 3) {
          const fence = ch.repeat(count)
          const nl = text.indexOf('\n', lead + count)
          flushPlain(i)
          if (nl === -1) {
            segments.push({ text: text.slice(i), code: true })
            plainStart = text.length
            break
          }
          let end = nl + 1
          while (end < text.length) {
            const lineEnd = text.indexOf('\n', end)
            const line = text.slice(end, lineEnd === -1 ? text.length : lineEnd).trimStart()
            end = lineEnd === -1 ? text.length : lineEnd + 1
            if (line.startsWith(fence)) break
          }
          segments.push({ text: text.slice(i, end), code: true })
          i = end
          plainStart = end
          atLineStart = true
          continue
        }
      }
    }
    if (text[i] === '`') {
      let ticks = 0
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++
      const close = text.indexOf('`'.repeat(ticks), i + ticks)
      if (close !== -1) {
        flushPlain(i)
        const end = close + ticks
        segments.push({ text: text.slice(i, end), code: true })
        i = end
        plainStart = end
        atLineStart = false
        continue
      }
    }
    atLineStart = text[i] === '\n'
    i++
  }
  flushPlain(text.length)
  return segments
}

/** Builds Satori elements for markdown output, lifting `<@id>` into `h.at(id)` on non-QQ platforms */
export function buildMarkdownFragment(markdown: string, bot: Bot): h.Fragment {
  if (bot.platform === 'qq' || (!markdown.includes('<@') && !markdown.includes('<at '))) {
    return h('markdown', {}, h.text(markdown))
  }
  const elements: h[] = []
  let mdBuf = ''
  const flushMd = () => {
    if (mdBuf) {
      elements.push(h('markdown', {}, h.text(mdBuf)))
      mdBuf = ''
    }
  }
  for (const segment of splitOutsideCode(markdown)) {
    if (segment.code) {
      mdBuf += segment.text
      continue
    }
    let last = 0
    for (const match of segment.text.matchAll(MENTION_TAG)) {
      const idx = match.index ?? 0
      const id = match[1] || match[2] || ''
      if (!id || isBlockedMentionId(id)) continue
      mdBuf += segment.text.slice(last, idx)
      flushMd()
      elements.push(h.at(id))
      last = idx + match[0].length
    }
    mdBuf += segment.text.slice(last)
  }
  flushMd()
  return elements.length === 1 ? elements[0] : elements
}

export interface MediaContext {
  ctx: Context
  sandbox?: Sandbox
  logger?: ReturnType<Context['logger']>
}

export interface PreparedMarkdown {
  /** Markdown text with local/remote images and mentions rewritten for the target platform (empty for standalone native image replies) */
  markdown: string
  /** Ready-to-send markdown Satori fragment (with native mentions), omitted when markdown is empty */
  markdownFragment?: h.Fragment
  /** Standalone native image elements (pure single-image replies, animated GIFs on QQ, or >10 MB images) */
  nativeImages: h[]
  /** Fallback Satori elements (text + h.at + h.image) when native markdown sending fails */
  plain: h.Fragment
  /** Cleans up any temporary QQ media uploads after sending */
  cleanup: () => Promise<void>
}

async function loadLocalImage(sandbox: Sandbox, target: string, maxBytes = MAX_NATIVE_IMAGE_BYTES): Promise<{ buf: Buffer; info: ImageInfo } | undefined> {
  try {
    const resolved = await resolvePath(sandbox, target, 'read')
    const st = await stat(resolved.real)
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) return undefined
    const buf = await readFile(resolved.real)
    const extMime = EXT_MIME[path.extname(resolved.real).toLowerCase()]
    const info = inspectImage(buf)
      ?? (isSvgBytes(buf) ? { mime: 'image/svg+xml' } : undefined)
      ?? (extMime ? { mime: extMime } : undefined)
    if (!info) return undefined
    return { buf, info }
  } catch {
    return undefined
  }
}

async function loadRemoteImage(ctx: Context, url: string, maxBytes = MAX_NATIVE_IMAGE_BYTES): Promise<{ buf: Buffer; info: ImageInfo } | undefined> {
  try {
    const http = ctx.get('std:http') as Http | undefined
    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT)
    const response = http ? await http(url, { signal: timeoutSignal }) : await fetch(url, { signal: timeoutSignal })
    if (!response.ok) return undefined
    const buf = Buffer.from(await response.arrayBuffer())
    if (!buf.length || buf.length > maxBytes) return undefined
    const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    const info = inspectImage(buf)
      ?? (isSvgBytes(buf) ? { mime: 'image/svg+xml' } : undefined)
      ?? (headerMime?.startsWith('image/') ? { mime: headerMime } : undefined)
    if (!info) return undefined
    return { buf, info }
  } catch {
    return undefined
  }
}

function parseDataUrl(url: string, maxBytes = MAX_NATIVE_IMAGE_BYTES): { buf: Buffer; info: ImageInfo } | undefined {
  const match = /^data:(image\/[a-z0-9+.-]+);base64,(.+)$/i.exec(url)
  if (!match) return undefined
  const buf = Buffer.from(match[2], 'base64')
  if (!buf.length || buf.length > maxBytes) return undefined
  const declared = match[1].toLowerCase()
  const info = inspectImage(buf)
    ?? (declared === 'image/svg+xml' || isSvgBytes(buf) ? { mime: 'image/svg+xml' } : { mime: declared })
  return { buf, info }
}

/** Loads a workspace-relative path, data: URL, or http(s):// image URL and rasterizes SVG to PNG when possible. */
export async function loadImageTarget(
  target: string,
  media?: MediaContext,
  maxBytes = MAX_NATIVE_IMAGE_BYTES,
): Promise<{ buf: Buffer; info: ImageInfo } | string> {
  const trimmed = target.trim()
  if (!trimmed) return '图片路径或地址不能为空'
  let loaded: { buf: Buffer; info: ImageInfo } | undefined
  if (trimmed.startsWith('data:')) {
    loaded = parseDataUrl(trimmed, maxBytes)
    if (!loaded) return '无效或过大的 data: 图片'
  } else if (/^https?:\/\//i.test(trimmed)) {
    if (!media?.ctx) return '无法下载远程图片'
    loaded = await loadRemoteImage(media.ctx, trimmed, maxBytes)
    if (!loaded) return `无法下载或识别远程图片（或超过 ${Math.round(maxBytes / (1024 * 1024))} MB）：${trimmed}`
  } else {
    if (!media?.sandbox) return '当前未配置开发区沙箱，无法读取本地图片'
    loaded = await loadLocalImage(media.sandbox, trimmed, maxBytes)
    if (!loaded) return `无法读取开发区图片（文件不存在、越界、格式不支持或超过 ${Math.round(maxBytes / (1024 * 1024))} MB）：${trimmed}`
  }
  if (loaded.info.mime === 'image/svg+xml') {
    const png = await rasterizeSvg(media?.ctx, loaded.buf)
    if (!png) return 'SVG 图片需要 Puppeteer 渲染为 PNG 才能发送，但当前不可用'
    loaded = png
  }
  if (!RASTER_MIMES.has(loaded.info.mime)) {
    return `不支持的图片格式：${loaded.info.mime}（仅支持 PNG/JPG/GIF/WebP）`
  }
  return loaded
}

/**
 * Rewrites `![alt](src)` images and user mentions inside a Markdown message:
 * - Standalone single-image replies, animated GIFs on QQ, and >10 MB images are emitted in `nativeImages` as native `h.image()`
 * - Rasterizes SVG (`image/svg+xml`) to PNG via `ctx.puppeteer` when available; otherwise omits unsupported SVG safely
 * - QQ official bot (`platform === 'qq'`): uploads static inline images via QQ media API with `#Wpx #Hpx`, and rewrites `<@id>` to `<qqbot-at-user id="..." />`
 * - Other platforms: converts local workspace images to `data:` URLs and lifts `<@id>` to `h.at(id)`
 * - Always builds a `plain` `[h.text, h.at, h.image, ...]` fallback fragment in case markdown delivery fails
 */
export async function prepareMarkdownMedia(
  text: string,
  bot: Bot,
  media?: MediaContext,
): Promise<PreparedMarkdown> {
  const found = findMarkdownImages(text)
  if (!found.length) {
    const rewritten = rewriteMarkdownMentions(text, bot)
    const plainList = splitPlainMentions(text)
    return {
      markdown: rewritten,
      markdownFragment: buildMarkdownFragment(rewritten, bot),
      nativeImages: [],
      plain: plainList.length === 1 ? plainList[0] : plainList.length ? plainList : h.text(text),
      cleanup: async () => {},
    }
  }

  const disposers: Array<() => Promise<void>> = []
  const nativeImages: h[] = []
  const isQQMarkdown = bot.platform === 'qq' && bot.features.includes('message.markdown') && hasQQMediaApi(bot)
  const isStandaloneImage = found.length === 1
    && !text.slice(0, found[0].start).trim()
    && !text.slice(found[0].end).trim()

  let markdownOut = ''
  const plainParts: h[] = []
  let cursor = 0

  for (const item of found) {
    const before = text.slice(cursor, item.start)
    markdownOut += before
    if (before) plainParts.push(...splitPlainMentions(before))
    cursor = item.end

    const { alt, target } = item
    let loaded: { buf: Buffer; info: ImageInfo } | undefined
    const isRemote = /^https?:\/\//i.test(target)
    const isData = target.startsWith('data:')
    const isQQMedia = target.startsWith('qqbot-media://')

    if (isData) {
      loaded = parseDataUrl(target)
    } else if (isRemote) {
      if ((isQQMarkdown || isStandaloneImage) && media?.ctx) loaded = await loadRemoteImage(media.ctx, target)
    } else if (!isQQMedia && media?.sandbox) {
      loaded = await loadLocalImage(media.sandbox, target)
    }

    // QQ and most chat platforms reject image/svg+xml: rasterize to PNG via puppeteer if installed
    if (loaded && loaded.info.mime === 'image/svg+xml') {
      const png = await rasterizeSvg(media?.ctx, loaded.buf)
      if (png) {
        loaded = png
      } else {
        media?.logger?.warn(`dropped unsupported SVG image (${alt || 'svg'}): puppeteer unavailable or render failed`)
        const note = `[${alt || '图片'}：SVG 格式暂不支持直接发送]`
        markdownOut += note
        plainParts.push(h.text(note))
        continue
      }
    }

    if (loaded && RASTER_MIMES.has(loaded.info.mime)) {
      const { buf, info } = loaded
      // Standalone single images, animated GIFs on QQ (QQ Markdown freezes GIFs), and >10MB images go out as native h.image()
      const preferNative = isStandaloneImage || (isQQMarkdown && (info.mime === 'image/gif' || buf.length > MAX_IMAGE_BYTES))
      if (preferNative) {
        nativeImages.push(h.image(buf, info.mime))
        plainParts.push(h.image(buf, info.mime))
        continue
      }

      const hasSizeTag = /#\d+px\s+#\d+px/.test(alt)
      const sizeSuffix = !hasSizeTag && info.width && info.height ? ` #${info.width}px #${info.height}px` : ''
      if (isQQMarkdown && media?.ctx && hasQQMediaApi(bot)) {
        try {
          const uploaded = await uploadQQMedia(media.ctx, bot, buf, info.mime)
          disposers.push(uploaded.dispose)
          const label = alt.trim() || 'image'
          markdownOut += `![${label}${sizeSuffix}](${uploaded.url})`
          plainParts.push(h.image(buf, info.mime))
          continue
        } catch (error) {
          media.logger?.warn(`QQ markdown image upload failed for ${target}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const dataUrl = `data:${info.mime};base64,${buf.toString('base64')}`
      markdownOut += `![${alt || 'image'}](${dataUrl})`
      plainParts.push(h.image(buf, info.mime))
      continue
    }

    // Keep remote URLs / qqbot-media URLs untouched; for unresolved local paths keep original text safely
    markdownOut += text.slice(item.start, item.end)
    if (isRemote && !/\.svg(?:$|\?)/i.test(target)) plainParts.push(h.image(target))
    else plainParts.push(h.text(text.slice(item.start, item.end)))
  }

  const tail = text.slice(cursor)
  markdownOut += tail
  if (tail) plainParts.push(...splitPlainMentions(tail))

  const trimmedMarkdown = markdownOut.trim()
  const rewritten = trimmedMarkdown ? rewriteMarkdownMentions(trimmedMarkdown, bot) : ''
  return {
    markdown: rewritten,
    ...rewritten ? { markdownFragment: buildMarkdownFragment(rewritten, bot) } : {},
    nativeImages,
    plain: plainParts.length === 1 ? plainParts[0] : plainParts.length ? plainParts : h.text(text),
    cleanup: async () => {
      for (const dispose of disposers) await dispose().catch(() => {})
    },
  }
}
