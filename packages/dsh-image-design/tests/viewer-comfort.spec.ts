// 视口的舒适度读数（issue 009 Phase 4 的 UI 增量）：面板的「接近限位的关节」提示读它。
//
// 守两件事：① 读数与求解器同源（不是面板自己另算一套）；② 取值在 0..1，
// 预设姿势落定后确实有读数（不是空表）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createViewer, type Viewer } from '../src/client/mannequin/viewer.ts'
import { DEFAULT_ORBIT } from '../src/client/mannequin/camera.ts'
import { DEFAULT_BREAST, DEFAULT_MACRO, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')

const params: PreciseBodyParams = {
  measurementsCm: {},
  sculpt: {},
  macro: { ...DEFAULT_MACRO },
  breast: { ...DEFAULT_BREAST },
  height: 170,
}

function headlessContainer(): HTMLDivElement {
  return { clientWidth: 800, clientHeight: 600, appendChild: () => {} } as unknown as HTMLDivElement
}

describe('视口舒适度读数', () => {
  let viewer: Viewer

  beforeAll(async () => {
    viewer = createViewer(
      headlessContainer(),
      params,
      DEFAULT_ORBIT,
      'full',
      {
        glb: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-body.glb'))),
        morphJson: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-morphs.json'))),
        morphBin: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin'))),
      },
      {},
      { headless: true },
    )
    await viewer.ready
  })

  afterAll(() => { viewer.dispose() })

  it('预设落定后有读数，取值在 0..1，且与求解器同源', () => {
    expect(viewer.applyPreset('run')).toBe(true)
    viewer.step(400)
    const c = viewer.comfort()
    const solver = viewer.debug().solver!
    expect(c).toEqual(solver.debugComfort())
    const keys = Object.keys(c)
    expect(keys.length).toBeGreaterThan(5)
    for (const k of keys) {
      const v = c[k]!
      expect(Number.isFinite(v.swing) && Number.isFinite(v.twist)).toBe(true)
      expect(v.swing).toBeGreaterThanOrEqual(0)
      expect(v.twist).toBeGreaterThanOrEqual(0)
      // 求解器夹取后利用率封顶 1（jointComfort 的口径）
      expect(Math.max(v.swing, v.twist)).toBeLessThanOrEqual(1.0001)
    }
  })
})
