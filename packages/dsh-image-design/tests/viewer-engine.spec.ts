// viewer 引擎模式回归门禁（issue 011 M5）：无头 viewer 走 `ViewerEnv.solver = 'engine'`，
// 验预设能落定、引擎物理层零失败、穿深有界、舒适度读数与渲染关节表同源。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createViewer } from '../src/client/mannequin/viewer.ts'
import { DEFAULT_ORBIT } from '../src/client/mannequin/camera.ts'
import { DEFAULT_BREAST, DEFAULT_MACRO, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'
import type { EnginePoseSolver } from '../src/client/mannequin/engine/index.ts'
import type { PoseTargets } from '../src/client/mannequin/solver.ts'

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

describe('viewer 引擎模式回归', () => {
  it('无头 viewer 走 engine：预设落定、零失败、穿深有界、关节表与求解器一致', async () => {
    const viewer = createViewer(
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
      { headless: true, solver: 'engine' },
    )
    await viewer.ready
    expect(viewer.applyPreset('stand')).toBe(true)
    let frames = 0
    for (let i = 0; i < 400 && !viewer.settled(); i++) {
      viewer.step(8)
      frames++
    }
    const solver = viewer.debug().solver
    expect(solver).not.toBeNull()
    expect(typeof (solver as EnginePoseSolver).engineAdapter).toBe('function')
    const adapter = (solver as EnginePoseSolver).engineAdapter()!
    expect(viewer.settled()).toBe(true)
    expect(frames).toBeLessThan(400)
    expect(adapter.engine.stats.failures).toBe(0)
    expect(adapter.engine.stats.maxPenetration).toBeLessThan(0.002)
    const shown = viewer.currentJoints() as Record<string, { x: number; y: number; z: number }>
    const solved = solver!.joints() as Record<string, { x: number; y: number; z: number }>
    expect(Object.keys(shown).sort()).toEqual(Object.keys(solved).sort())
    let maxDelta = 0
    for (const k of Object.keys(shown)) {
      for (const axis of ['x', 'y', 'z'] as const) {
        maxDelta = Math.max(maxDelta, Math.abs(shown[k]![axis] - solved[k]![axis]))
      }
    }
    expect(maxDelta).toBeLessThan(1e-9)
    const c = viewer.comfort()
    expect(Object.keys(c).length).toBeGreaterThan(5)
    for (const v of Object.values(c)) {
      expect(Number.isFinite(v.swing) && Number.isFinite(v.twist)).toBe(true)
    }
    viewer.dispose()
  }, 60000)

  it('交互拖动单帧求解耗时：单跑预算 60fps 一帧（16.7ms）', async () => {
    // 取当前线程 CPU 时间（process.threadCpuUsage），取 3 批各 20 帧里最好的一批。
    // 全量并行时同进程多 worker 抢缓存 / 降频会把单帧从 14.5ms 推到 22ms 左右，
    // 所以全量默认只做 35ms 回归护栏；设 PERF_STRICT=1 单跑时按 16.7ms 硬预算判定：
    //   PERF_STRICT=1 npx vitest run packages/dsh-image-design/tests/viewer-engine.spec.ts
    const viewer = createViewer(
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
      { headless: true, solver: 'engine' },
    )
    await viewer.ready
    viewer.applyPreset('stand')
    for (let i = 0; i < 400 && !viewer.settled(); i++) viewer.step(8)
    expect(viewer.settled()).toBe(true)
    const solver = viewer.debug().solver as EnginePoseSolver
    const base = solver.getTargets() as PoseTargets
    const hand = base.effectors.handL?.pos
    expect(hand).toBeDefined()
    const cpuMs = (): number => {
      const usage = (process as unknown as { threadCpuUsage: () => { user: number; system: number } }).threadCpuUsage()
      return (usage.user + usage.system) / 1000
    }
    const stepOnce = (i: number): void => {
      const t = JSON.parse(JSON.stringify(base)) as PoseTargets
      t.root.x += (i + 1) * 0.002
      t.effectors.handL!.pos!.x += (i + 1) * 0.003
      solver.setTargets(t, { reset: false })
      viewer.step(8)
    }
    for (let i = 0; i < 5; i++) stepOnce(i)
    let bestCpu = Infinity
    let bestWall = Infinity
    for (let trial = 0; trial < 3; trial++) {
      const c0 = cpuMs()
      const w0 = performance.now()
      for (let i = 0; i < 20; i++) stepOnce(i)
      const perFrameCpu = (cpuMs() - c0) / 20
      const perFrameWall = (performance.now() - w0) / 20
      bestCpu = Math.min(bestCpu, perFrameCpu)
      bestWall = Math.min(bestWall, perFrameWall)
    }
    const strict = process.env.PERF_STRICT === '1'
    console.log(`EPERF drag cpu=${bestCpu.toFixed(2)}ms wall=${bestWall.toFixed(2)}ms limit=${strict ? 16.7 : 35}ms`)
    expect(bestCpu).toBeLessThan(strict ? 16.7 : 35)
    viewer.dispose()
  }, 60000)
})
