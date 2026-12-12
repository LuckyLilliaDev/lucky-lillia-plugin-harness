// Copies plugin-sdk's scaffold (bin/luckylillia-plugin.mjs and template/) into vendor/plugin-sdk for the published
// package: the bot's own copy of the SDK has only lib/, and the market never installs the SDK into a plugin
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sdk = path.dirname(createRequire(import.meta.url).resolve('@luckylillia-dev/plugin-sdk/package.json'))
const target = path.join(root, 'vendor', 'plugin-sdk')

rmSync(target, { recursive: true, force: true })
mkdirSync(path.join(target, 'bin'), { recursive: true })
cpSync(path.join(sdk, 'bin', 'luckylillia-plugin.mjs'), path.join(target, 'bin', 'luckylillia-plugin.mjs'))
// The README of the template is left out: the scaffolded plugin does without one
cpSync(path.join(sdk, 'template'), path.join(target, 'template'), {
  recursive: true,
  filter: source => path.basename(source) !== 'README.md',
})
// The bin reads the SDK version from here
const { name, version } = JSON.parse(readFileSync(path.join(sdk, 'package.json'), 'utf8'))
writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name, version, private: true }, null, 2) + '\n')
console.log(`vendored ${name}@${version} scaffold into ${path.relative(root, target)}`)
