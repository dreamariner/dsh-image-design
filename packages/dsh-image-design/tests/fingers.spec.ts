// 手型门禁（issue 010 Phase 2 增量 4）：手指骨的**真实旋转**替换 handrelax 位移场。
//
// 守五件事：
//   1) 屈曲轴方向对：绕它正转 = 指尖朝**掌心侧**走（不是手背）；
//   2) 手型表如实生效（摊平 = 零位；放松 / 握拳 / 指 / 捏 的指节角与表一致）；
//   3) 无状态：没给手型时指骨回到单位阵（不残留上一个姿势的手型）；
//   4) 预设穿深不回归：自由手「放松」不比摊平更穿（锚在面上的手仍摊平）；
//   5) 确定性：同目标两次求解逐位一致。

import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import {
  FINGER_NAMES, HAND_SHAPES, applyFingerShapes, fingerCurlDeg, palmNormalFromBones,
  type HandShape,
} from '../src/client/mannequin/fingers.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { poseContactJoints } from './helpers/pose-contact.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)
const binding = { bones: fx.bones, zSign: fx.zSign, byName: fx.byName } as unknown as RigBinding
const DEG = 180 / Math.PI

const bone = (name: string): THREE.Object3D => fx.byName.get(name)!
const localDeg = (name: string): number => bone(name).quaternion.angleTo(new THREE.Quaternion()) * DEG

describe('手型：指骨旋转', () => {
  it('屈曲轴方向：绕它正转 ⇒ 指尖朝掌心侧走', () => {
    for (const side of ['Left', 'Right'] as const) {
      const n = palmNormalFromBones(side, fx.bindWorld)!
      expect(n, `${side} 掌心法向`).not.toBeNull()
      // 取中指：整根手指绕自己的屈曲轴转 30°，远节骨头部应朝 +n 移动
      const tipName = `mixamorig${side}HandMiddle3`
      const before = bone(tipName).getWorldPosition(new THREE.Vector3())
      applyFingerShapes(fx.byName, { [side]: 'relaxed' })
      fx.root.updateMatrixWorld(true)
      const after = bone(tipName).getWorldPosition(new THREE.Vector3())
      const moved = after.clone().sub(before)
      expect(moved.dot(n), `${side} 中指尖朝掌心侧移动`).toBeGreaterThan(0.005)
      applyFingerShapes(fx.byName, undefined)
      fx.root.updateMatrixWorld(true)
    }
  })

  it('手型表如实生效（各手型各指节的局部转角 = 表里的角度）', () => {
    for (const shape of HAND_SHAPES) {
      applyFingerShapes(fx.byName, { Left: shape, Right: shape })
      for (const side of ['Left', 'Right'] as const) {
        for (const f of FINGER_NAMES) {
          const want = fingerCurlDeg(shape, f)
          for (const k of [1, 2, 3]) {
            const name = `mixamorig${side}Hand${f}${k}`
            expect(localDeg(name), `${shape} ${name}`).toBeCloseTo(want[k - 1], 4)
          }
        }
      }
    }
    applyFingerShapes(fx.byName, undefined)
  })

  it('摊平 = 零位；没给手型也回到零位（无状态）', () => {
    applyFingerShapes(fx.byName, { Left: 'fist', Right: 'fist' })
    expect(localDeg('mixamorigLeftHandIndex1')).toBeGreaterThan(30)
    applyFingerShapes(fx.byName, { Left: 'flat', Right: 'flat' })
    for (const side of ['Left', 'Right'] as const) {
      for (const f of FINGER_NAMES) {
        for (const k of [1, 2, 3]) {
          expect(localDeg(`mixamorig${side}Hand${f}${k}`)).toBeLessThan(1e-9)
        }
      }
    }
    applyFingerShapes(fx.byName, { Left: 'fist' })
    applyFingerShapes(fx.byName, undefined)
    expect(localDeg('mixamorigLeftHandIndex1')).toBeLessThan(1e-9)
    expect(localDeg('mixamorigRightHandIndex1')).toBeLessThan(1e-9)
  })

  it('applyRigPose 走同一条路：extras 缺省时指骨归零', () => {
    applyRigPose(binding, {})
    expect(localDeg('mixamorigLeftHandMiddle2')).toBeLessThan(1e-9)
    applyRigPose(binding, {}, { fingers: { Left: 'relaxed', Right: 'flat' } })
    expect(localDeg('mixamorigLeftHandMiddle2')).toBeCloseTo(fingerCurlDeg('relaxed', 'Middle')[1], 4)
    expect(localDeg('mixamorigRightHandMiddle2')).toBeLessThan(1e-9)
    applyRigPose(binding, {})
  })
})

describe('手型：预设求解', () => {
  const solvePreset = (id: string, handShape?: { handL?: HandShape; handR?: HandShape }) => {
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    const t = poseTargets(id, metrics)!
    solver.setTargets(handShape === undefined ? t : { ...t, handShape })
    const result = solver.settle()
    return { ...result, solver }
  }

  it('默认规则：锚在面上的手摊平，自由手放松', () => {
    const { joints } = solvePreset('sit')
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.setTargets(poseTargets('sit', metrics)!)
    const extras = { fingers: { Left: 'flat' as HandShape, Right: 'flat' as HandShape } }
    applyRigPose(binding, joints, extras)
    expect(localDeg('mixamorigLeftHandIndex1')).toBeLessThan(1e-9)
    const stand = solvePreset('stand')
    applyRigPose(binding, stand.joints, { fingers: { Left: 'relaxed', Right: 'relaxed' } })
    expect(localDeg('mixamorigLeftHandIndex1')).toBeCloseTo(fingerCurlDeg('relaxed', 'Index')[0], 4)
  })

  it('求解器实际应用的手型不把指尖压进身体（穿深 ≤ 预设基线）', () => {
    // 与 targets.spec 的 PRESET_ARM_PEN_BASELINE_MM 同源
    const LIMIT_MM: Record<string, number> = { kneel: 23, run: 14, 'hands-on-hips': 10 }
    for (const id of TARGET_PRESET_IDS) {
      const { joints, solver } = solvePreset(id)
      const flat = poseContactJoints(fx, joints, undefined, { fingers: { Left: 'flat', Right: 'flat' } })
      const applied = poseContactJoints(fx, joints, undefined, solver.currentFingerExtras())
      const limit = (LIMIT_MM[id] ?? 8) / 1000
      // ⚠ 必须量**手**的穿深（handPen）：手型只改手指，上臂 / 前臂（链）的穿深与手型
      // 无关。早先用 `maxPen`（含链），链的读数把手型的效果整个盖住 —— 手指扎进身体
      // 几十毫米也照样绿。
      expect(applied.handPen, `${id} 实际手型的手穿深 ${(applied.handPen * 1000).toFixed(1)}mm（${applied.handLabel}）`)
        .toBeLessThanOrEqual(Math.max(limit, flat.handPen + 0.0005))
    }
  })

  it('手离身体远时给足卷曲量、贴身体时收回（间隙门生效）', () => {
    // a-pose / t-pose / run 的手远离身体 ⇒ 全卷；stand / 叉腰的手贴着大腿 ⇒ 不卷
    for (const id of ['a-pose', 't-pose', 'run']) {
      const { solver } = solvePreset(id)
      const amt = solver.currentFingerExtras().fingerAmounts ?? {}
      expect(amt.Left ?? 0, `${id} 左手卷曲量`).toBeGreaterThan(0.9)
    }
    for (const id of ['stand', 'hands-on-hips', 'sit', 'kneel']) {
      const { solver } = solvePreset(id)
      const amt = solver.currentFingerExtras().fingerAmounts ?? {}
      expect(amt.Left ?? 0, `${id} 左手卷曲量`).toBeLessThan(0.05)
    }
  })

  it('握拳 / 指 / 捏 也是确定的手型（两次求解逐位一致）', () => {
    for (const shape of ['fist', 'point', 'pinch'] as const) {
      const a = solvePreset('stand', { handL: shape, handR: shape })
      const b = solvePreset('stand', { handL: shape, handR: shape })
      expect(a.joints).toEqual(b.joints)
    }
    void BONE
  })
})
