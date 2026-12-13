// 落定率门禁：肘位不许 2 周期翻转（issue 010 Phase 3c）。
//
// 背景：fuzz 基体 case-23（seed 20261122 的第 24 例）一直不落定 —— 左臂每子步在两个
// 肘位之间来回翻（肩 12.7° / 肘 4.0° / 腕 25.9°），求解器永远到不了落定判据。
// 迟滞（分差要领先一截才换）挡不住「两个候选分数几乎相等、姿势微动就交替领先」。
//
// 修法是「翻转窗口」：换肘位后的 POLE_FLIP_WINDOW 个子步内，不许换回**刚离开**的那个
// 肘位（换到第三个不受限）。这里守三件事：
//   1) 那个用例现在落定，且落定后不再抖；
//   2) 规则不许把「该换的」压死：同一组意图下，换到第三个肘位仍然允许（预设门禁全绿是
//      它的旁证，见 targets / chair-sit / pose-geometry）；
//   3) 确定性：同目标两次求解逐位一致（窗口是子步计数的纯函数）。

import { describe, it, expect } from 'vitest'
import { loadRigFixture, fixtureMetrics } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { randomTargetOf, mulberry32 } from './helpers/pose-fuzz.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { poseTargets } from '../src/client/mannequin/targets.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)

/** fuzz 基体 seed 20261122 的第 24 例（0-based 23）：历史上永不落定的那一组意图。 */
function case23(): PoseTargets {
  const rng = mulberry32(20261122)
  let t = randomTargetOf(rng, metrics)
  for (let i = 1; i < 24; i++) t = randomTargetOf(rng, metrics)
  return t
}

function solve(targets: PoseTargets): { settled: boolean; joints: string; maxDeltaDeg: number } {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  const { settled } = solver.settle()
  const before = JSON.parse(JSON.stringify(solver.joints())) as Record<string, { x: number; y: number; z: number }>
  // 落定后再推一个子步：关节不该再动（否则就是极限环）
  solver.step(1)
  const after = JSON.parse(JSON.stringify(solver.joints())) as Record<string, { x: number; y: number; z: number }>
  let maxDelta = 0
  for (const k of Object.keys(before)) {
    for (const ax of ['x', 'y', 'z'] as const) {
      maxDelta = Math.max(maxDelta, Math.abs((before[k]?.[ax] ?? 0) - (after[k]?.[ax] ?? 0)))
    }
  }
  return { settled, joints: JSON.stringify(before), maxDeltaDeg: (maxDelta * 180) / Math.PI }
}

describe('落定率：肘位不许 2 周期翻转', () => {
  it('历史用例（fuzz 基体 case-23）现在落定，且落定后不再抖', () => {
    const r = solve(case23())
    console.info(`[settle-flip] case-23 settled=${r.settled}，落定后单子步最大关节变化 ${r.maxDeltaDeg.toFixed(5)}°`)
    expect(r.settled).toBe(true)
    expect(r.maxDeltaDeg).toBeLessThan(0.5)
  }, 120_000)

  it('确定性：同目标两次求解逐位一致', () => {
    const a = solve(case23())
    const b = solve(case23())
    expect(b.joints).toBe(a.joints)
  }, 120_000)

  it('没有把「该换的肘位」压死：8 个预设全部落定', () => {
    for (const id of ['a-pose', 't-pose', 'stand', 'hands-on-hips', 'walk', 'run', 'sit', 'kneel']) {
      const t = poseTargets(id, metrics)
      expect(t, `预设 ${id} 没有意图`).not.toBeNull()
      const r = solve(t!)
      expect(r.settled, `预设 ${id} 不落定`).toBe(true)
      expect(r.maxDeltaDeg, `预设 ${id} 落定后仍在抖`).toBeLessThan(0.5)
    }
  }, 120_000)
})
