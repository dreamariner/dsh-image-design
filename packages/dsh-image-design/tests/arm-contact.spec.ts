// 手臂链接触解析门禁（issue 010 Phase 3b）。
//
// 守的是「肘位穿模时在**关节空间**里让路」这件事真的在起作用，且不吃掉确定性：
//   1) 开着比关掉强：同一组意图，手臂链对躯干/腿的真网格穿深更浅；
//   2) 不该动的时候不动：手离身体很远（净空充足）时，开与关解出同一组关节；
//   3) 确定性：同目标两次求解逐位一致（扫掠是纯函数：给定 (链, 目标, pole) 必得同一结果）；
//   4) 落定：扫掠不许把求解器拖进「肘抖不落定」（fuzz 的落定率不许掉）。
//
// 口径提醒：解析器用**半径口径**（链净空 − 该处手臂半径，issue 010 Phase 3b 余项②）；
// 收回 / 方向扫掠的触发仍是轴口径。断言以相对量（开 vs 关）为主。

import { describe, it, expect } from 'vitest'
import { loadRigFixture, fixtureMetrics } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseContactJoints } from './helpers/pose-contact.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)

/** 求解并量手臂链对躯干/腿的真网格穿深（米；0 = 没穿）。 */
function solveAndMeasure(targets: PoseTargets, armContact: boolean): { pen: number; label: string; settled: boolean; joints: string } {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY, armContact })
  solver.setTargets(targets)
  const { joints, settled } = solver.settle()
  const arm = poseContactJoints(fx, joints)
  return { pen: arm.maxPen, label: arm.label, settled, joints: JSON.stringify(joints) }
}

/** 手贴在胸前、肘被迫贴肋骨的意图（默认 pole 下前臂/上臂会贴进躯干）。 */
const CLOSE: PoseTargets = {
  root: { x: 0, y: metrics.groundY + metrics.hipHeight, z: 0 },
  effectors: {
    handL: { pos: { x: 0.06, y: metrics.groundY + metrics.shoulderHeight - 0.22, z: 0.16 } },
    handR: { pos: { x: -0.06, y: metrics.groundY + metrics.shoulderHeight - 0.22, z: 0.16 } },
    footL: { pos: { x: metrics.hipHalf, y: metrics.groundY + metrics.ankleHeight, z: 0 } },
    footR: { pos: { x: -metrics.hipHalf, y: metrics.groundY + metrics.ankleHeight, z: 0 } },
  },
}

/** 手离身体很远的意图（净空充足 ⇒ 解析器不该触发）。 */
const FAR: PoseTargets = {
  root: { x: 0, y: metrics.groundY + metrics.hipHeight, z: 0 },
  effectors: {
    handL: { pos: { x: 0.55, y: metrics.groundY + metrics.shoulderHeight, z: 0.1 } },
    handR: { pos: { x: -0.55, y: metrics.groundY + metrics.shoulderHeight, z: 0.1 } },
    footL: { pos: { x: metrics.hipHalf, y: metrics.groundY + metrics.ankleHeight, z: 0 } },
    footR: { pos: { x: -metrics.hipHalf, y: metrics.groundY + metrics.ankleHeight, z: 0 } },
  },
}

describe('手臂链接触解析', () => {
  it('开着比关掉强：贴胸意图的手臂链穿深更浅', () => {
    const off = solveAndMeasure(CLOSE, false)
    const on = solveAndMeasure(CLOSE, true)
    console.info(`[arm-contact] 贴胸：关 ${(off.pen * 1000).toFixed(1)}mm（${off.label}）→ 开 ${(on.pen * 1000).toFixed(1)}mm（${on.label}）`)
    expect(on.pen).toBeLessThanOrEqual(off.pen + 1e-9)
    // 至少在一个用例上真的改善了（否则解析器等于没接）
    expect(on.pen).toBeLessThan(off.pen)
  }, 120_000)

  it('净空充足时不该动：开与关解出同一组关节', () => {
    const off = solveAndMeasure(FAR, false)
    const on = solveAndMeasure(FAR, true)
    expect(on.joints).toBe(off.joints)
  }, 120_000)

  it('确定性：同目标两次求解逐位一致', () => {
    const a = solveAndMeasure(CLOSE, true)
    const b = solveAndMeasure(CLOSE, true)
    expect(b.joints).toBe(a.joints)
    expect(b.pen).toBe(a.pen)
  }, 120_000)

  it('落定：扫掠不许把求解器拖进不落定', () => {
    const on = solveAndMeasure(CLOSE, true)
    expect(on.settled).toBe(true)
  }, 120_000)
})
