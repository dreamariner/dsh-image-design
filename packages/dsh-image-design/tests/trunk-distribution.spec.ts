// 躯干分摊门禁（issue 010 Phase 2 增量 3）。
//
// 姿势表只有 `spine`（→ Spine1）、`chest`（→ Spine3）、`neck`（→ Neck）三个躯干关节，
// 官方骨架的脊柱却有 5 段、颈椎 3 段。分摊要成立必须同时满足三件事：
//   1) 复合朝向逐位不变（只改「哪节骨转多少」，不改整段的朝向）；
//   2) 每节骨都真的转了（不再「弯曲集中在 spine1 而 spine2 未动」）；
//   3) 零姿势下所有躯干骨都是单位阵（不引入残余旋转）。

import { describe, it, expect, beforeEach } from 'vitest'
import * as THREE from 'three'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { loadRigFixture, type RigFixture } from './helpers/rig-fixture.ts'

const fx: RigFixture = loadRigFixture()
const binding = { bones: fx.bones, zSign: fx.zSign } as unknown as RigBinding

const DEG = 180 / Math.PI

function resetBind(): void {
  for (const o of fx.byName.values()) o.quaternion.identity()
  fx.root.updateMatrixWorld(true)
}

const localDeg = (name: string): number =>
  fx.byName.get(name)!.quaternion.angleTo(new THREE.Quaternion()) * DEG
const worldQuat = (name: string): THREE.Quaternion =>
  fx.byName.get(name)!.getWorldQuaternion(new THREE.Quaternion())

describe('躯干分摊', () => {
  beforeEach(() => { resetBind() })

  const table = (over: Record<string, { x: number; y: number; z: number }> = {}) => ({
    spine: { x: 0.5, y: 0.2, z: 0.1 },
    chest: { x: 0.4, y: -0.3, z: 0.2 },
    neck: { x: 0.3, y: 0.5, z: 0 },
    ...over,
  })

  it('复合朝向不变：各段末节骨与头的世界朝向与「不分布」时逐位一致', () => {
    // 参考：不分布 = 把段内其它骨钉成「不可写」是做不到的，这里改用对照法：
    // 先量「表里只驱动关节骨」时的末节朝向 —— 即把段内其它骨的局部旋转清零后重放，
    // 等价于旧行为（Spine / Spine2 / Neck1 / Neck2 恒等）。
    const watch = [BONE.spine1, BONE.spine3, BONE.neck2, BONE.head]
    resetBind()
    applyRigPose(binding, table())
    // 上面这次已经分摊；量「不分布」的参考：直接按表写关节骨、其余清零
    resetBind()
    for (const o of fx.byName.values()) o.quaternion.identity()
    const set = (name: string, r: { x: number; y: number; z: number }): void => {
      fx.byName.get(name)!.quaternion.setFromEuler(new THREE.Euler(r.x, r.y, r.z * fx.zSign, 'XYZ'))
    }
    const t = table()
    set(BONE.spine1, t.spine)
    set(BONE.spine3, t.chest)
    set(BONE.neck, t.neck)
    fx.root.updateMatrixWorld(true)
    const ref = new Map<string, THREE.Quaternion>()
    for (const n of watch) ref.set(n, worldQuat(n))

    resetBind()
    applyRigPose(binding, t)
    for (const [n, q] of ref) {
      expect(worldQuat(n).angleTo(q), `${n} 分布改变了世界朝向`).toBeLessThan(1e-9)
    }
  })

  it('每节骨都摊到份额：腰椎 / 胸椎各半，颈椎 0.4 / 0.3 / 0.3', () => {
    resetBind()
    const t = table()
    applyRigPose(binding, t)
    const total = (r: { x: number; y: number; z: number }): number =>
      new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z * fx.zSign, 'XYZ')).angleTo(new THREE.Quaternion()) * DEG
    const lumbar = total(t.spine)
    const thoracic = total(t.chest)
    const cervical = total(t.neck)
    expect(localDeg(BONE.spine)).toBeCloseTo(lumbar * 0.5, 6)
    expect(localDeg(BONE.spine1)).toBeCloseTo(lumbar * 0.5, 6)
    expect(localDeg(BONE.spine2)).toBeCloseTo(thoracic * 0.5, 6)
    expect(localDeg(BONE.spine3)).toBeCloseTo(thoracic * 0.5, 6)
    expect(localDeg(BONE.neck)).toBeCloseTo(cervical * 0.4, 6)
    expect(localDeg(BONE.neck1)).toBeCloseTo(cervical * 0.3, 6)
    expect(localDeg(BONE.neck2)).toBeCloseTo(cervical * 0.3, 6)
  })

  it('不再有「整段弯压在一节骨上」：单节最大局部转动 < 段总转动的 0.6 倍', () => {
    resetBind()
    applyRigPose(binding, table({ spine: { x: 0.9, y: 0, z: 0 } }))
    const seg = 0.9 * DEG
    for (const n of [BONE.spine, BONE.spine1]) {
      expect(localDeg(n), n).toBeLessThan(seg * 0.6)
    }
  })

  it('零姿势不产生任何躯干骨旋转', () => {
    resetBind()
    applyRigPose(binding, {})
    for (const n of [BONE.spine, BONE.spine1, BONE.spine2, BONE.spine3, BONE.neck, BONE.neck1, BONE.neck2]) {
      expect(fx.byName.get(n)!.quaternion.angleTo(new THREE.Quaternion()), n).toBeLessThan(1e-12)
    }
  })
})
