// 白名单 ↔ npm 包内容对拍（2026-12-11 审查发现：动捕 BVH 在 host 的 readAsset
// 白名单里、在面板的片段下拉里、也在 tests/ 里被读，但 package.json 的 `files`
// 没有 assets/mocap —— 也就是说**装出来的插件里根本没有这三个文件**，选动捕片段
// 必然失败，而仓库里的测试全绿，因为测试是从源码树读文件的。
//
// 这条门禁把「代码里声明要发的资产」与「实际会被 npm 打包的文件」绑在一起：
// 白名单加一条而 files 忘了加，这条测试就红。

import { describe, expect, it } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ASSET_ALLOWLIST } from '../src/asset-allowlist.ts'

const PKG_DIR = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as { files: string[] }

/** npm `files` 的匹配口径：精确路径，或目录前缀。 */
function shipped(rel: string): boolean {
  return pkg.files.some((f) => f === rel || rel.startsWith(`${f.replace(/\/$/, '')}/`))
}

describe('随包资产', () => {
  it('白名单里的每个资产都在 npm files 里', () => {
    const missing = [...ASSET_ALLOWLIST.keys()].map((n) => `assets/${n}`).filter((rel) => !shipped(rel))
    expect(missing).toEqual([])
  })

  it('白名单里的每个资产在源码树里真实存在', () => {
    const missing = [...ASSET_ALLOWLIST.keys()].filter((n) => !existsSync(join(PKG_DIR, 'assets', n)))
    expect(missing).toEqual([])
  })
})
