// 支撑声明（issue 010 Phase 3 的意图层扩展）：质心裕度按「谁在承重」取支撑多边形。
//
// 为什么要有：旧口径一律把**双脚**都算进支撑多边形。摆动腿、抬起的脚、单脚站立都不是
// 支撑，于是质心裕度被高估，「质心落在支撑多边形内」对单脚姿势形同虚设。
// 声明了 `support` 之后：只有声明的脚 / 髋（被外部体托住）/ 手进多边形。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { poseTargets } from '../src/client/mannequin/targets.ts'
import { toRefTargets, fromRefTargets } from '../src/client/mannequin/archive.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)

function solve(t: PoseTargets): PoseSolver {
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(t)
  solver.settle()
  return solver
}

/** 单脚站立：右脚抬到髋高（不承重）。 */
function oneLeg(support?: PoseTargets['support']): PoseTargets {
  const t = JSON.parse(JSON.stringify(poseTargets('stand', metrics)!)) as PoseTargets
  t.effectors.footR = { pos: { x: -metrics.hipHalf, y: metrics.groundY + metrics.hipHeight * 0.8, z: 0.1 } }
  if (support !== undefined) t.support = support
  return t
}

describe('支撑声明', () => {
  it('缺省 = 双脚都算（与旧版逐位一致）', () => {
    const a = solve(oneLeg())
    const b = solve(oneLeg(undefined))
    expect(JSON.stringify(a.joints())).toBe(JSON.stringify(b.joints()))
    expect(a.debugCenterOfMass().support.length).toBe(b.debugCenterOfMass().support.length)
  })

  it('只声明左脚：支撑多边形只剩左脚，裕度与双脚口径不同', () => {
    const both = solve(oneLeg()).debugCenterOfMass()
    const left = solve(oneLeg(['footL'])).debugCenterOfMass()
    // 支撑点是凸包顶点（双脚 8 个角里落在包内的会被剔掉）
    expect(left.support.length).toBeLessThan(both.support.length)
    // 抬起的右脚不该撑地：左脚多边形的 x 范围只在 +x 侧
    for (const p of left.support) expect(p.x).toBeGreaterThan(0)
    for (const p of both.support) expect(Math.abs(p.x)).toBeGreaterThan(0)
    // 支撑声明只改平衡判据，不改解（意图没声明静态平衡 ⇒ 姿势逐位不变）
    expect(left.margin).not.toBe(both.margin)
    expect(JSON.stringify(solve(oneLeg(['footL'])).joints())).toBe(JSON.stringify(solve(oneLeg()).joints()))
  })

  it('声明髋（被凳面托住）：凳面顶进支撑多边形', () => {
    const t = JSON.parse(JSON.stringify(poseTargets('sit', metrics)!)) as PoseTargets
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.externalColliders = [{
      kind: 'cylinder', center: { x: 0, y: metrics.groundY + metrics.shinLen + metrics.ankleHeight - 0.22, z: 0 },
      radius: 0.2, halfHeight: 0.22, rootDrop: -0.1,
    }]
    t.support = ['footL', 'footR', 'hip']
    solver.setTargets(t)
    solver.settle()
    const withHip = solver.debugCenterOfMass()
    const t2 = { ...t, support: ['footL', 'footR'] as PoseTargets['support'] }
    const s2 = new PoseSolver(host, { groundY: metrics.groundY })
    s2.externalColliders = solver.externalColliders
    s2.setTargets(t2)
    s2.settle()
    const noHip = s2.debugCenterOfMass()
    expect(withHip.support.length).toBe(noHip.support.length + 1)
    // 多出来的那一点在髋正下方、凳面高度上
    const top = metrics.groundY + metrics.shinLen + metrics.ankleHeight
    const extra = withHip.support.find((p) => !noHip.support.some((q) => q.distanceTo(p) < 1e-9))!
    expect(extra.y).toBeCloseTo(top, 3)
    expect(Math.abs(extra.x)).toBeLessThan(0.05)
  })

  it('声明手撑：手的位置进支撑多边形', () => {
    const t = JSON.parse(JSON.stringify(poseTargets('stand', metrics)!)) as PoseTargets
    t.support = ['footL', 'footR', 'handL']
    const s = solve(t)
    const com = s.debugCenterOfMass()
    const plain = solve({ ...t, support: ['footL', 'footR'] }).debugCenterOfMass()
    expect(com.support.length).toBe(plain.support.length + 1)
    // 多出来的那一点就是左手
    const hand = fx.byName.get('mixamorigLeftHand')!.getWorldPosition(new THREE.Vector3())
    expect(com.support.some((p) => p.distanceTo(hand) < 1e-6)).toBe(true)
  })

  it('归档往返带 support（wire v4）', () => {
    const t = oneLeg(['footL'])
    const back = fromRefTargets(toRefTargets(t))!
    expect(back.support).toEqual(['footL'])
  })

  it('确定性：同样的声明两次求解逐位一致', () => {
    const a = solve(oneLeg(['footL']))
    const b = solve(oneLeg(['footL']))
    expect(JSON.stringify(a.joints())).toBe(JSON.stringify(b.joints()))
  })
})
