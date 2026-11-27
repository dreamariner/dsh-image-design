// @dreamariner/dsh-image-design :: bundle 形态自守护栏（client / full 变体）
//
// 本包是「一包既是 bundle 又是 plugin」的自挂载形态（官方 decoration 模板同款）。
// 这类包最容易犯的两类错都不报错、只是插件静默消失：
//   ① 装载断链：cordis.patch.yml 在，但 manifest 漏了 dsh.bundle 声明
//      → profile 的 bundles 列表里没有它 → 那份 patch 永远不被读 → 插件不加载；
//   ② 分发缺文件：patch 没进 files 白名单 → npm 包里没有它 → 装完 bundle 是空的。
// 本包还有 client 半边，dsh.client 声明漏了同样静默（浏览器模块不被发现）。
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
// full 布局：本 spec 在根 vitest 下跑（cwd = 仓根），插件包在 packages/<id>/；
// host / client 单包布局时 packages/dsh-image-design 为空串（join 忽略空段，即 ROOT 自身）。
const PKG = join(ROOT, 'packages/dsh-image-design')
const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))
const NAME = '@dreamariner/dsh-image-design'
const ROW_ID = 'dsh-image-design'

describe('bundle 形态自守', () => {
  it('manifest 声明 dsh.bundle 指向本包 patch（漏声明 = 装载断链，插件静默消失）', () => {
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(existsSync(join(PKG, 'cordis.patch.yml'))).toBe(true)
  })

  it('client 声明在：dsh.client.platform = web（漏了 = 浏览器模块不被发现）', () => {
    expect(pkg.dsh?.client?.platform).toBe('web')
  })

  it('patch 与运行时文件都在 files 白名单里（漏了 = npm 包里没有，装完是空壳）', () => {
    for (const f of ['cordis.patch.yml', 'lib', 'locale', 'icon.svg']) {
      expect(pkg.files, `files 白名单必须收录 ${f}`).toContain(f)
    }
  })

  it('自挂载行存在且挂的是本包（- insert: 新增；行 id/name 与包名一致）', () => {
    const text = readFileSync(join(PKG, 'cordis.patch.yml'), 'utf8')
    const insertBlock = text.slice(text.indexOf('- insert:'))
    expect(insertBlock).toMatch(new RegExp(`- id: ${ROW_ID}\\s*$`, 'm'))
    expect(insertBlock).toMatch(new RegExp(`name: ["']?${NAME}`))
    // 顶层（顶格）不得出现本插件的行：那是「给已存在行打补丁」的写法，对本行是静默空操作
    expect(text).not.toMatch(new RegExp(`^- id: ${ROW_ID}\\s*$`, 'm'))
  })

  it('engines.dsh 声明了支持的 DSH 版本范围', () => {
    expect(pkg.engines?.dsh).toMatch(/^>=/)
  })

  it('client 构建不得开 sourcemap（发布面不含 src：map 的 sourcesContent 会带源码全文）', () => {
    // files 白名单收的是 lib 整个目录，client.js.map 会跟着进 npm 包。map 的
    // sourcesContent 把 src/**/*.tsx 连同内联进来的 node_modules（zod 等）全文带上，
    // 2026-11-27 实测两个仓分别是 1.3MB / 4.3MB。脚手架模板（create-dsh-plugin 的
    // full / client 两个 client.ts.tpl）同期改为 sourcemap: false。
    const cfg = readFileSync(join(PKG, 'tsdown.client.config.ts'), 'utf8')
    expect(cfg).toMatch(/sourcemap:\s*false/)
    expect(cfg).not.toMatch(/sourcemap:\s*true/)
  })
})
