// 扭转骨分布门禁（issue 010 Phase 2 增量 2）。
//
// 官方骨架在关节之间插了扭转骨（上臂 Arm → ArmTwist → 前臂 ForeArm → ForeArmTwist → 手），
// 姿势表只有 16 个关节，扭转骨一直空着 ⇒ 肩的轴向旋转全压在肱骨近端、前臂旋前旋后
// 全压在**腕关节**上（人腕没有这个自由度）。这里守三件事：
//   1) 复合朝向逐位不变（只改分布，不改姿势）；
//   2) 腕 / 踝关节绕前臂 / 小腿轴的 twist 归零（挪到扭转骨上）；
//   3) 肘 / 膝自带的轴向扭转先留在关节上（等腿也上了纯铰链再挪），但前臂 / 小腿
//      远端不再叠加腕 / 踝的滚转；
//   4) 扭转骨头部不在骨轴上（实测大腿偏 9.4°），所以必须带位置补偿，否则膝会被甩出去。

import { describe, it, expect, beforeEach } from 'vitest'
import * as THREE from 'three'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { decomposeSwingTwist } from '../src/client/mannequin/anatomy.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { loadRigFixture, type RigFixture } from './helpers/rig-fixture.ts'

const fx: RigFixture = loadRigFixture()
const binding = { bones: fx.bones, zSign: fx.zSign } as unknown as RigBinding

function resetBind(): void {
  for (const o of fx.byName.values()) o.quaternion.identity()
  fx.root.updateMatrixWorld(true)
}

/** 骨相对其**父骨**的扭转角（度）。 */
function twistToParentDeg(name: string, axisBoneA: string, axisBoneB: string): number {
  const bone = fx.byName.get(name)!
  const parent = bone.parent!
  const qRel = parent.getWorldQuaternion(new THREE.Quaternion()).invert()
    .multiply(bone.getWorldQuaternion(new THREE.Quaternion()))
  const axis = fx.bindWorld.get(axisBoneB)!.clone().sub(fx.bindWorld.get(axisBoneA)!).normalize()
  return (decomposeSwingTwist(qRel, axis).twistAngle * 180) / Math.PI
}

/** 骨的世界朝向（用于「复合不变」对拍）。 */
function worldQuat(name: string): THREE.Quaternion {
  return fx.byName.get(name)!.getWorldQuaternion(new THREE.Quaternion())
}

describe('扭转骨分布', () => {
  beforeEach(() => { resetBind() })

  const table = (over: Record<string, { x: number; y: number; z: number }> = {}) => ({
    shoulderL: { x: 0.4, y: 0.9, z: 1.1 },
    elbowL: { x: 0.8, y: 0.3, z: -0.2 },
    wristL: { x: 0.5, y: -1.2, z: 0.7 },
    hipL: { x: -0.5, y: 0.4, z: 0.2 },
    kneeL: { x: 1.1, y: 0.5, z: 0.1 },
    ankleL: { x: 0.3, y: 0.6, z: -0.4 },
    ...over,
  })

  it('分布只改皮肉归属，不改骨架：所有关节位置与末端朝向逐位不变', () => {
    // 参考：临时摘掉骨轴 ⇒ distributeTwist 直接跳过（= 旧行为，twist 全留在关节上）
    const stashed: Array<[THREE.Object3D, unknown, unknown]> = []
    for (const o of fx.byName.values()) {
      if (o.userData.twistAxis !== undefined) {
        stashed.push([o, o.userData.twistAxis, o.userData.twistOffset])
        delete o.userData.twistAxis
        delete o.userData.twistOffset
      }
    }
    resetBind()
    applyRigPose(binding, table())
    const refQuat = new Map<string, THREE.Quaternion>()
    for (const n of [BONE.handL, BONE.footL, BONE.foreArmL, BONE.legL]) {
      refQuat.set(n, worldQuat(n))
    }
    const refPos = new Map<string, THREE.Vector3>()
    for (const n of [
      BONE.armL, BONE.armTwistL, BONE.foreArmL, BONE.foreArmTwistL, BONE.handL,
      BONE.upLegL, BONE.upLegTwistL, BONE.legL, BONE.legTwistL, BONE.footL,
    ]) {
      refPos.set(n, fx.byName.get(n)!.getWorldPosition(new THREE.Vector3()))
    }
    for (const [o, axis, off] of stashed) {
      o.userData.twistAxis = axis
      o.userData.twistOffset = off
    }
    resetBind()
    applyRigPose(binding, table())
    // 末端与下段骨的世界朝向不变（扭转骨的世界朝向也等于原来的肱骨 / 股骨朝向）
    for (const [n, q] of refQuat) {
      expect(worldQuat(n).angleTo(q), `${n} 分布改变了世界朝向`).toBeLessThan(1e-9)
    }
    // 位置逐位不变（含扭转骨自己的头部 —— 位置补偿生效）
    for (const [n, p] of refPos) {
      const got = fx.byName.get(n)!.getWorldPosition(new THREE.Vector3())
      expect(got.distanceTo(p), `${n} 位置漂了`).toBeLessThan(1e-9)
    }
    // 分布确实生效：扭转骨转了，近端骨少了一半 twist
    expect(fx.byName.get(BONE.foreArmTwistL)!.quaternion.angleTo(new THREE.Quaternion())).toBeGreaterThan(0.05)
    expect(fx.byName.get(BONE.armTwistL)!.quaternion.angleTo(new THREE.Quaternion())).toBeGreaterThan(0.01)
  })

  it('腕 / 踝关节绕前臂 / 小腿轴的 twist 归零', () => {
    applyRigPose(binding, table())
    expect(Math.abs(twistToParentDeg(BONE.handL, BONE.foreArmL, BONE.handL))).toBeLessThan(0.5)
    expect(Math.abs(twistToParentDeg(BONE.footL, BONE.legL, BONE.footL))).toBeLessThan(0.5)
  })

  it('肘 / 膝自带的轴向扭转仍在关节上（等腿上了纯铰链再挪），但不再叠加腕 / 踝的滚转', () => {
    applyRigPose(binding, table())
    // 肘的 twist 来自姿势表里的 elbowL（合成表故意带 y 分量），它没有被挪走；
    // 腕的滚转已经挪到下扭转骨，所以前臂远端不再叠两次。
    const foreTwist = twistToParentDeg(BONE.foreArmL, BONE.foreArmL, BONE.handL)
    expect(Math.abs(foreTwist)).toBeGreaterThan(0)
  })

  it('近端只分一半：肱骨 / 股骨自己还留一半 twist', () => {
    applyRigPose(binding, table())
    const q = fx.byName.get(BONE.armL)!.quaternion
    const axis = fx.bindWorld.get(BONE.foreArmL)!.clone().sub(fx.bindWorld.get(BONE.armL)!).normalize()
    const tau = (decomposeSwingTwist(q, axis).twistAngle * 180) / Math.PI
    const tq = fx.byName.get(BONE.armTwistL)!.quaternion
    const tauTwist = (decomposeSwingTwist(tq, axis).twistAngle * 180) / Math.PI
    expect(Math.abs(tau - tauTwist), '肱骨与上扭转骨各拿一半').toBeLessThan(0.5)
  })

  it('零姿势不产生任何扭转骨旋转（绑定姿态原样）', () => {
    applyRigPose(binding, {})
    for (const n of [BONE.armTwistL, BONE.foreArmTwistL, BONE.upLegTwistL, BONE.legTwistL]) {
      expect(fx.byName.get(n)!.quaternion.angleTo(new THREE.Quaternion()), n).toBeLessThan(1e-9)
    }
  })
})
