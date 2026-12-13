// 外部碰撞体的形状（issue 010 Phase 3）：盒之外的**斜面**与**圆柱**。
//
// 为什么要有：Phase 3 的意图层扩展写的是「外部碰撞体（盒 / 平面 / 斜面 / 圆柱）」，
// 而此前只有盒。斜面 = 半空间（法向朝外），圆柱 = 竖直轴的凳面 / 柱。
// 三个原语与盒同口径：带符号距离、最小平移外推、脚印判定（根位支撑用）、支撑面高度。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { skinPositions } from './helpers/pose-contact.ts'
import { poseTargets } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import {
  colliderDistance, colliderFootprintContains, colliderPushOut, colliderTopY,
  type ExternalCylinder, type ExternalPlane,
} from '../src/client/mannequin/external.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)
const v = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z)

describe('外部碰撞体：原语', () => {
  const plane: ExternalPlane = { kind: 'plane', point: { x: 0, y: 0.5, z: 0 }, normal: { x: 0, y: 1, z: 0 } }
  const slope: ExternalPlane = { kind: 'plane', point: { x: 0, y: 0.5, z: 0 }, normal: { x: 0, y: 0.966, z: 0.259 } }
  const cyl: ExternalCylinder = { kind: 'cylinder', center: { x: 0, y: 0.22, z: 0 }, radius: 0.2, halfHeight: 0.22 }

  it('斜面：面上为 0、法向一侧为正、实体一侧为负；外推沿法向', () => {
    expect(colliderDistance(v(0, 0.5, 0), plane)).toBeCloseTo(0, 9)
    expect(colliderDistance(v(0, 0.6, 0), plane)).toBeCloseTo(0.1, 9)
    expect(colliderDistance(v(0, 0.4, 0), plane)).toBeCloseTo(-0.1, 9)
    const push = colliderPushOut(v(0, 0.4, 0), plane, 0.004)
    expect(push.y).toBeCloseTo(0.104, 6)
    expect(push.x).toBeCloseTo(0, 9)
    expect(colliderPushOut(v(0, 0.6, 0), plane, 0.004).length()).toBe(0)
  })

  it('斜面的支撑面高度随 xz 走（15° 坡：z 每走 1m 升 0.268m）', () => {
    expect(colliderTopY(slope, 0, 0)).toBeCloseTo(0.5, 6)
    expect(colliderTopY(slope, 0, 1)).toBeCloseTo(0.5 - 0.259 / 0.966, 4)
    expect(colliderFootprintContains(v(5, 0, 5), slope, 0.06)).toBe(true)
  })

  it('圆柱：顶面 / 侧面 / 体内；外推取穿透最浅的那一面', () => {
    expect(colliderDistance(v(0, 0.5, 0), cyl)).toBeCloseTo(0.06, 6) // 顶面之上 6cm
    expect(colliderDistance(v(0.3, 0.22, 0), cyl)).toBeCloseTo(0.1, 6) // 侧面外 10cm
    expect(colliderDistance(v(0.15, 0.40, 0), cyl)).toBeCloseTo(-0.04, 6) // 体内，离顶面 4cm
    // 靠近顶面：从顶面推出去
    expect(colliderPushOut(v(0.15, 0.40, 0), cyl, 0.002).y).toBeCloseTo(0.042, 6)
    // 靠近侧面：从侧面推出去
    const side = colliderPushOut(v(0.19, 0.22, 0), cyl, 0.002)
    expect(side.x).toBeCloseTo(0.012, 6)
    expect(side.y).toBeCloseTo(0, 9)
    expect(colliderFootprintContains(v(0.25, 0, 0), cyl, 0.06)).toBe(true)
    expect(colliderFootprintContains(v(0.3, 0, 0), cyl, 0.06)).toBe(false)
    expect(colliderTopY(cyl, 0.1, 0.1)).toBeCloseTo(0.44, 9)
  })
})

describe('外部碰撞体：求解器里真的托得住', () => {
  /** 全身蒙皮顶点对碰撞体的最大穿深（米；正 = 陷进去）。 */
  function bodyPenetration(joints: ReturnType<PoseSolver['joints']>, c: ExternalPlane | ExternalCylinder): number {
    const posed = skinPositions(fx, joints)
    let deepest = 0
    const p = new THREE.Vector3()
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      p.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
      const d = colliderDistance(p, c)
      if (-d > deepest) deepest = -d
    }
    return deepest
  }

  it('坐在圆柱凳面上：根位被托住、全身不穿凳面', () => {
    const sitHipsY = metrics.groundY + metrics.shinLen + metrics.ankleHeight
    const cyl: ExternalCylinder = {
      kind: 'cylinder', center: { x: 0, y: sitHipsY - 0.22, z: 0 }, radius: 0.2, halfHeight: 0.22,
      rootDrop: -0.1,
    }
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.externalColliders = [cyl]
    solver.setTargets(poseTargets('sit', metrics)!)
    const { joints, settled } = solver.settle()
    expect(settled).toBe(true)
    expect(bodyPenetration(joints, cyl), '全身对凳面的穿深').toBeLessThan(0.006)
  })

  it('站在 15° 的斜坡上（斜面当地形）：脚被顶到坡面上、全身不穿坡面', () => {
    // 斜面当地形：过脚下那一点、朝 +z 方向上升 15°。脚尖在 +z 侧，比脚跟处高 3~5cm，
    // 脚目标被投影到坡面上，全身接触再把根位顶到不穿。
    //（斜面当**座面**是不成立的：半空间没有边界，座面一斜就把前方的脚埋进去了。）
    const slope: ExternalPlane = {
      kind: 'plane', point: { x: 0, y: metrics.groundY - 0.005, z: 0 }, normal: { x: 0, y: 0.966, z: -0.259 },
    }
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.externalColliders = [slope]
    solver.setTargets(poseTargets('stand', metrics)!)
    const { joints, settled } = solver.settle()
    expect(settled).toBe(true)
    expect(bodyPenetration(joints, slope), '全身对坡面的穿深').toBeLessThan(0.006)
  })

  it('意图把骨盆压进圆柱也要被托出来（拖拽手感）', () => {
    const cyl: ExternalCylinder = { kind: 'cylinder', center: { x: 0, y: 0.3, z: 0 }, radius: 0.25, halfHeight: 0.2, rootDrop: 0 }
    const t = poseTargets('sit', metrics)!
    const pressed = { ...t, root: { x: 0, y: 0.3 + 0.2 - 0.12, z: 0 } } // 髋骨压进凳面 12cm
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.externalColliders = [cyl]
    solver.setTargets(pressed)
    const { joints, settled } = solver.settle()
    expect(settled).toBe(true)
    expect(bodyPenetration(joints, cyl), '压进去也要被托出来').toBeLessThan(0.006)
  })
})
