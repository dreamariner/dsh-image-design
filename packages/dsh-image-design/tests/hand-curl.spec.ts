// 手指卷曲层门禁（2026-11-23）：HM08 的四指伸直张开 ⇒ 手像耙子
// （用户：「哪个人的手可以这样扭曲，你告诉我」）。这一层在 bind 空间把四指
// 卷成放松的手，只给**自由手**（跑/走/站/叉腰），锚在面上的手不卷
// （坐/跪的手搭大腿：指尖本来就贴面，再卷会扎进腿面 —— 实测会把那个临界
// 接触推翻：坐姿右手掌心翻成手背、跪姿掌心陷腿 3.5mm、求解器在接触上打摆子）。
//
// 门禁：
//   ① 卷指位移有界（不撕网格）：单点位移 ≤ 50mm（实测指尖 46mm：绕指根轴按距离递增转 30° 的位移量级）；
//   ② 自由手卷起来后，指尖不扎进躯干/腿（穿深 ≤ 8mm，与其它姿势门禁同阈）；
//   ③ 锚在面上的手**不卷**（位移场不得叠到锚定手）。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { computeBodyMetrics, poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { computeFingerCurl } from '../src/client/mannequin/handrelax.ts'
import { poseContactJoints } from './helpers/pose-contact.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = computeBodyMetrics((n) => fx.bindWorld.get(n)?.clone() ?? new THREE.Vector3())

/** 与运行时同口径的卷曲场（自由手才叠）。 */
const curlField = computeFingerCurl({
  position: fx.position.array as Float32Array,
  vertexCount: fx.position.count,
  dominantBoneOf: (vi: number) => {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(vi, k)
      if (w > bw) { bw = w; bj = fx.skinIndex.getComponent(vi, k) }
    }
    return fx.boneList[bj]?.name ?? ''
  },
  boneRest: (name: string) => fx.boneRest?.get(name) ?? fx.bindWorld.get(name),
  palmNormalOf: (side) => host.restHandFrame(side).normal.clone(),
})

/** 某姿势下要叠的卷曲位移（自由手才有）。 */
function curlOffsetsFor(poseId: string): Map<number, THREE.Vector3> {
  const out = new Map<number, THREE.Vector3>()
  const eff = poseTargets(poseId, metrics)?.effectors ?? {}
  for (const [side, curl] of curlField) {
    const id = side === 'Left' ? 'handL' : 'handR'
    if (eff[id]?.anchor !== undefined) continue
    for (const [vi, d] of curl.delta) out.set(vi, d)
  }
  return out
}

describe('手指卷曲层', () => {
  it('两只手都有卷曲场（否则这层没生效）', () => {
    expect([...curlField.keys()].sort()).toEqual(['Left', 'Right'])
    for (const curl of curlField.values()) {
      expect(curl.delta.size, '卷指顶点数').toBeGreaterThan(200)
    }
  })

  it('单点卷曲位移有界（不撕网格）', () => {
    for (const curl of curlField.values()) {
      for (const [, d] of curl.delta) {
        expect(d.length(), '单点卷曲位移 mm').toBeLessThanOrEqual(0.050)
        expect(Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.z)).toBe(true)
      }
    }
  })

  it('锚在面上的手不卷（坐/跪：指尖本来就贴面）', () => {
    for (const id of ['sit', 'kneel']) {
      expect(curlOffsetsFor(id).size, `${id} 不该有卷指位移`).toBe(0)
    }
  })

  it('自由手卷起来后指尖不扎进躯干/腿（穿深 ≤ 8mm）', () => {
    for (const id of TARGET_PRESET_IDS) {
      const offsets = curlOffsetsFor(id)
      if (offsets.size === 0) continue
      const solver = new PoseSolver(host)
      solver.setTargets(poseTargets(id, metrics)!)
      const result = solver.settle()
      const contact = poseContactJoints(fx, result.joints, offsets)
      const plain = poseContactJoints(fx, result.joints)
      expect(
        contact.maxPen,
        `${id} 卷指后穿深 ${(contact.maxPen * 1000).toFixed(1)}mm（${contact.label}；未卷 ${(plain.maxPen * 1000).toFixed(1)}mm）`,
      ).toBeLessThanOrEqual(0.008)
    }
  })
})
