import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import { errorText, fail } from '../../tools-service/index.js'
import type { ToolResult } from '../../types.js'
import type { Sandbox } from '../files/paths.js'
import { runNode } from './run.js'
import { prepareWorkspace, resolveCompiler, resolveToolchain, ToolchainError, type Compiler, type Toolchain } from './toolchain.js'

/** A workspace directory, and the `@harness/<name>` package it becomes */
export const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,49}$/
export const HARNESS_SCOPE = '@harness/'

const CREATE_TIMEOUT = 60_000
const BUILD_TIMEOUT = 180_000
const TEST_TIMEOUT = 300_000

export interface DevOptions {
  /** Swapped by tests */
  toolchain?: () => Toolchain
  compiler?: () => Compiler
}

const nameParam = () => Schema.string().pattern(PLUGIN_NAME).required()
  .description('开发区里的插件名：小写字母、数字和 -，例如 hello-world；包名是 @harness/<name>')

/** The workspace plugin `name`, or a tool error */
export async function workspacePlugin(sandbox: Sandbox, name: string): Promise<string | ToolResult> {
  const dir = path.join(sandbox.workspace, name)
  if (!existsSync(path.join(dir, 'package.json'))) return fail(`开发区里没有插件 ${name}；先用 plugin_create 创建`)
  return dir
}

export function registerDevTools(ctx: Context, sandbox: Sandbox, options: DevOptions = {}) {
  const toolchainOf = options.toolchain ?? resolveToolchain
  const compilerOf = options.compiler ?? resolveCompiler

  ctx.tool({
    name: 'plugin_create',
    description: '用 plugin-sdk 的官方模板在开发区创建一个插件：<name>/ 下有 package.json（包名 @harness/<name>）、src/index.ts、test/index.test.ts、tsconfig.json 和 vitest.config.ts。创建后先读这几个文件，再按需求改 src 和 test。',
    parameters: Schema.object({
      name: nameParam(),
      description: Schema.string().default('').description('一句话说明插件做什么，写进 package.json'),
    }),
    policy: 'allow',
    timeout: CREATE_TIMEOUT + 30_000,
    async execute({ name, description }, { signal }) {
      try {
        const toolchain = toolchainOf()
        const dir = path.join(sandbox.workspace, name)
        if (existsSync(dir) && (await readdir(dir)).length) return fail(`开发区里已经有 ${name} 了，换个名字，或者直接改它`)
        const args = [toolchain.scaffold, 'create', dir, '--name', `${HARNESS_SCOPE}${name}`, '--author', 'harness']
        if (description.trim()) args.push('--description', description.trim())
        const run = await runNode(args, { cwd: sandbox.workspace, timeout: CREATE_TIMEOUT, signal })
        if (run.aborted) return fail('已取消')
        if (run.code !== 0) return fail(`创建失败：\n${run.output}`)
        await prepareWorkspace(dir, toolchain)
        return {
          content: `已创建 ${name}/（包名 ${HARNESS_SCOPE}${name}）。文件：package.json、src/index.ts、test/index.test.ts、tsconfig.json、vitest.config.ts。改完用 plugin_build 构建、plugin_test 测试。`,
          details: { dir: name },
        }
      } catch (error) {
        return fail(error instanceof ToolchainError ? error.message : `创建失败：${errorText(error)}`)
      }
    },
  })

  ctx.tool({
    name: 'plugin_build',
    description: '构建开发区里的一个插件：在它的目录里执行 tsc -p .，把 src 编译到 lib。返回编译器的输出，有类型错误时会列出文件和行号。部署之前必须构建成功。',
    parameters: Schema.object({ name: nameParam() }),
    policy: 'allow',
    timeout: BUILD_TIMEOUT + 30_000,
    execute: ({ name }, { signal }) => compile(name, 'build', signal),
  })

  ctx.tool({
    name: 'plugin_test',
    description: '测试开发区里的一个插件：在它的目录里执行 vitest run，跑 test/ 下的测试（模板的测试用 createTestApp() 模拟收发消息）。返回测试输出。',
    parameters: Schema.object({ name: nameParam() }),
    policy: 'allow',
    timeout: TEST_TIMEOUT + 30_000,
    execute: ({ name }, { signal }) => compile(name, 'test', signal),
  })

  async function compile(name: string, kind: 'build' | 'test', signal: AbortSignal): Promise<ToolResult> {
    const dir = await workspacePlugin(sandbox, name)
    if (typeof dir !== 'string') return dir
    let compiler: Compiler
    try {
      compiler = compilerOf()
      // A harness update moves the packages: links are checked every time
      await prepareWorkspace(dir, toolchainOf())
    } catch (error) {
      return fail(error instanceof ToolchainError ? error.message : `准备工具链失败：${errorText(error)}`)
    }
    const label = kind === 'build' ? '构建' : '测试'
    const args = kind === 'build' ? [compiler.tsc, '-p', '.'] : [compiler.vitest, 'run']
    const timeout = kind === 'build' ? BUILD_TIMEOUT : TEST_TIMEOUT
    const run = await runNode(args, { cwd: dir, timeout, signal })
    if (run.aborted) return fail('已取消')
    const output = run.output || '（没有输出）'
    const details = { name, code: run.code }
    if (run.timedOut) return fail(`${label}超时：${timeout / 1000} 秒内没有完成\n${output}`, details)
    if (run.code !== 0) return fail(`${label}失败（退出码 ${run.code}）：\n${output}`, details)
    return { content: `${label}通过。\n${output}`, details }
  }
}

