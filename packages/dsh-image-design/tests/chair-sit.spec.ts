// 椅子坐姿验收（issue 009 Phase 3b）：外部 collider 参与求解的三件事。
//
//   1. 根位支撑：座面盒（rootDrop 语义）托住髋骨，骨盆不沉进座面
//   2. 不穿座：全身蒙皮顶点对座面盒的穿深在容差内
//   3. COM 平衡：质心 xz 落在支撑多边形（双脚 + 座面）内
//   4. 支撑语义的独立验证：意图把骨盆压进座面也要被托出来（拖拽手感）
//
// 座面落差（buttDrop）由**解出来的坐姿**网格实测：座面脚印内最低顶点相对
// 髋骨的偏移。不能从站立姿态量（量到的是裆部，−118mm，坐下时裆部随大腿
// 前折上移，不是接触点）✗。同目标两次求解逐位一致延续确定性约定。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { dominantBone, handThighContact, skinPositions } from './helpers/pose-contact.ts'
import { chairBoxes, chairSeatHalf, poseTargets } from '../src/client/mannequin/targets.ts'
import { footBones } from '../src/client/mannequin/body.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { boxDistance } from '../src/client/mannequin/external.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)
/** 求解器的地面高度与 metrics 同源（实测脚底）。 */
const SOLVER_CFG = { groundY: metrics.groundY }

/** 座面脚印过滤（与 chairSeatHalf 同宽深；z 前缘略收 2cm 容盒沿）。 */
function inSeatFootprint(x: number, z: number): boolean {
  const half = chairSeatHalf(metrics)
  return Math.abs(x) <= half.x && z >= -half.z * 0.9 && z <= half.z * 1.1 - 0.02
}

/** 解普通坐姿（无盒），量座面落差（座面脚印内最低顶点相对坐姿髋骨）。 */
function measureSeatDrop(): number {
  const sitHipsY = metrics.groundY + metrics.shinLen + metrics.ankleHeight
  const solver = new PoseSolver(host, SOLVER_CFG)
  solver.setTargets(poseTargets('sit', metrics)!)
  const { joints } = solver.settle()
  const posed = skinPositions(fx, joints)
  let min = Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (!inSeatFootprint(posed[i * 3], posed[i * 3 + 2])) continue
    min = Math.min(min, posed[i * 3 + 1])
  }
  return min - sitHipsY
}

let cachedDrop: number | null = null
function seatDrop(): number {
  if (cachedDrop === null) cachedDrop = measureSeatDrop()
  return cachedDrop
}

/** 解一次椅子坐姿（sit 意图 + 座面盒）。 */
function solveChair(): { solver: PoseSolver; joints: ReturnType<PoseSolver['joints']>; settled: boolean } {
  const solver = new PoseSolver(host, SOLVER_CFG)
  solver.externalColliders = chairBoxes(metrics, seatDrop())
  solver.setTargets(poseTargets('sit', metrics)!)
  const result = solver.settle()
  return { solver, joints: result.joints, settled: result.settled }
}

describe('椅子坐姿（外部 collider）', () => {
  it('座面落差实测为负且不触地（量级随体型自适应）', () => {
    const drop = seatDrop()
    expect(drop, `落差 ${(drop * 1000).toFixed(1)}mm`).toBeLessThan(0)
    // 关系式下界：座面不能贴到地面（留 5cm 悬空），否则是量到了脚/地
    const sitHipsY = metrics.groundY + metrics.shinLen + metrics.ankleHeight
    expect(drop, `落差 ${(drop * 1000).toFixed(1)}mm 触地（量错部位）`)
      .toBeGreaterThan(-(sitHipsY - 0.05))
  })

  it('根位支撑：座面脚印内最低点贴住座面，不沉也不悬', () => {
    const { joints } = solveChair()
    const posed = skinPositions(fx, joints)
    const top = metrics.groundY + metrics.shinLen + metrics.ankleHeight + seatDrop()
    let min = Infinity
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      if (!inSeatFootprint(posed[i * 3], posed[i * 3 + 2])) continue
      min = Math.min(min, posed[i * 3 + 1])
    }
    expect(min - top, `最低点相对座面 ${((min - top) * 1000).toFixed(1)}mm`)
      .toBeGreaterThanOrEqual(-0.01)
    expect(min - top, `最低点不该悬空 ${((min - top) * 1000).toFixed(1)}mm`)
      .toBeLessThanOrEqual(0.01)
  })

  it('不穿座：全身蒙皮对座面盒穿深 ≤ 12mm', () => {
    const { solver, joints } = solveChair()
    const posed = skinPositions(fx, joints)
    let worst = 0
    let worstIdx = -1
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      const p = new THREE.Vector3(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
      for (const collider of solver.externalColliders) {
        if (collider.kind === 'plane' || collider.kind === 'cylinder') continue
        const d = boxDistance(p, collider)
        if (d < worst) {
          worst = d
          worstIdx = i
        }
      }
    }
    expect(worst * 1000, `最深 ${(worst * 1000).toFixed(1)}mm @ 顶点 ${worstIdx}`)
      .toBeGreaterThanOrEqual(-12)
  })

  it('双脚仍平放地面、手仍搭大腿（椅子不破坏 sit 的语义）', () => {
    const { joints } = solveChair()
    const posed = skinPositions(fx, joints)
    let minY = Infinity
    const footSet = new Set([...footBones('Left'), ...footBones('Right')])
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      if (!footSet.has(dominantBone(fx, i))) continue
      minY = Math.min(minY, posed[i * 3 + 1])
    }
    expect(minY - metrics.groundY, `脚底离地 ${((minY - metrics.groundY) * 1000).toFixed(1)}mm`)
      .toBeGreaterThanOrEqual(-0.002)
    for (const side of ['Left', 'Right'] as const) {
      const c = handThighContact(fx, joints, side, host.restHandFrame(side))
      expect(c.gap, `${side} 手-腿间隙 ${(c.gap * 1000).toFixed(1)}mm`).toBeLessThanOrEqual(0.01)
      expect(c.gap, `${side} 手-腿间隙 ${(c.gap * 1000).toFixed(1)}mm`).toBeGreaterThanOrEqual(-0.005)
    }
  })

  it('COM 平衡：质心落在支撑多边形内（双脚 + 座面）', () => {
    const { solver, joints } = solveChair()
    skinPositions(fx, joints) // 刷新骨位到椅子姿势（settle 已刷，这行防依赖顺序）
    const { margin, support } = solver.debugCenterOfMass()
    expect(support.length, '支撑点应含双脚与座面').toBeGreaterThanOrEqual(3)
    expect(margin, `COM 支撑裕度 ${(margin * 100).toFixed(1)}cm`).toBeGreaterThanOrEqual(-0.02)
  })

  it('支撑语义：意图把骨盆压进座面也要被托出来（拖拽不穿座）', () => {
    const solver = new PoseSolver(host, SOLVER_CFG)
    solver.externalColliders = chairBoxes(metrics, seatDrop())
    const targets = poseTargets('sit', metrics)!
    targets.root.y -= 0.15 // 意图：骨盆沉进座面 15cm
    solver.setTargets(targets)
    const { joints } = solver.settle()
    const posed = skinPositions(fx, joints)
    const top = metrics.groundY + metrics.shinLen + metrics.ankleHeight + seatDrop()
    let min = Infinity
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      if (!inSeatFootprint(posed[i * 3], posed[i * 3 + 2])) continue
      min = Math.min(min, posed[i * 3 + 1])
    }
    expect(min - top, `压进座面后最低点 ${((min - top) * 1000).toFixed(1)}mm`)
      .toBeGreaterThanOrEqual(-0.02)
  })

  it('确定性：同目标两次求解逐位一致', () => {
    const a = solveChair()
    const b = solveChair()
    expect(JSON.stringify(b.joints)).toBe(JSON.stringify(a.joints))
  })
})
