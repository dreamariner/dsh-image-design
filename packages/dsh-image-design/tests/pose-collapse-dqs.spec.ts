// 关节塌陷门禁的 **DQS 版**（issue 010 Phase 4）。
//
// 为什么要有这一份：`tests/dqs-eval.spec.ts` 量出「DQS 单独 ≈ LBS+矫正」且修掉扭转塌陷，
// 但把按 LBS 烘焙的矫正场叠在 DQS 上会过矫（跪坐膝 1.054 = 鼓 5%）。运行时切 DQS 之前
// 必须回答两个问题：
//   1) 矫正场按 **DQS** 重烘之后，收紧后的环带门禁（膝 / 肘均 ≥ 0.97，issue 009
//      Phase 2 与 010 Phase 2 的验收线）还守得住吗？
//   2) 重烘出来的场是不是比 LBS 场小（残余塌陷更少 ⇒ 少动皮肤）？
// 这两件事都在这里量。运行时切换（viewer 的蒙皮公式）与实机目检是下一步。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { POSES, poseJoints, type JointRotations } from '../src/client/mannequin/poses.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { loadRigFixture , snapshotPoseFor } from './helpers/rig-fixture.ts'
import {
  accumulateCorrective, bakeCorrective, ELBOW_CORRECTIVE_SPECS, KNEE_CORRECTIVE_SPECS, type CorrectiveInput,
} from '../src/client/mannequin/corrective.ts'
import { skinDualQuat } from '../src/client/mannequin/dqs.ts'
import { foreArmBones, shinBones, thighBones, upperArmBones } from '../src/client/mannequin/body.ts'

const fixture = loadRigFixture()
const binding = { bones: fixture.bones, zSign: fixture.zSign } as unknown as RigBinding
const bindPos = Float32Array.from(fixture.position.array as Float32Array)
const SPECS = [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS]

function boneMatrices(joints: JointRotations): THREE.Matrix4[] {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  return fixture.boneList.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, fixture.boneInverses[i]))
}

function skinDqs(joints: JointRotations, corr?: Map<number, THREE.Vector3>): Float32Array {
  const pos = Float32Array.from(bindPos)
  if (corr !== undefined) {
    for (const [i, d] of corr) {
      pos[i * 3] += d.x
      pos[i * 3 + 1] += d.y
      pos[i * 3 + 2] += d.z
    }
  }
  return skinDualQuat(boneMatrices(joints), fixture.skinIndex, fixture.skinWeight, pos, fixture.position.count)
}

const bindHipsPos = fixture.byName.get('mixamorigHips')!.position.clone()
const corrInputBase: CorrectiveInput = {
  position: bindPos,
  vertexCount: fixture.position.count,
  skinIndex: fixture.skinIndex,
  skinWeight: fixture.skinWeight,
  boneIndex: (name) => fixture.boneList.findIndex((b) => b.name === name),
  bindBonePos: (idx) => fixture.bindWorld.get(fixture.boneList[idx].name)?.clone() ?? new THREE.Vector3(),
  skinMatrixOf: (idx) => new THREE.Matrix4()
    .multiplyMatrices(fixture.boneList[idx].matrixWorld, fixture.boneInverses[idx]),
  poseTo: (joints) => {
    const hips = fixture.byName.get('mixamorigHips')
    if (hips !== undefined) hips.position.copy(bindHipsPos)
    applyRigPose(binding, joints)
    fixture.root.updateMatrixWorld(true)
  },
  snapshotPose: snapshotPoseFor(fixture),
}
const correctiveLbs = bakeCorrective(corrInputBase, SPECS)
const correctiveDqs = bakeCorrective({ ...corrInputBase, skinMode: 'dqs' }, SPECS)

const angleCtx = {
  bonePos: (name: string) => fixture.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
}

function corrOf(data: ReturnType<typeof bakeCorrective>, joints: JointRotations): Map<number, THREE.Vector3> {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  const out = new Map<number, THREE.Vector3>()
  accumulateCorrective(data, out, angleCtx)
  return out
}

/** 关节邻域顶点（绑定姿态下按主导骨 + 距关节的轴向距离筛；与 pose-collapse 同口径）。 */
function bandVerts(centerBone: string, bones: string[], axisBone: string, lo: number, hi: number): number[] {
  const boneSet = new Set(bones)
  const c = fixture.bindWorld.get(centerBone)
  const a = fixture.bindWorld.get(axisBone)
  if (c === undefined || a === undefined) return []
  const axis = a.clone().sub(c).normalize()
  const out: number[] = []
  for (let i = 0; i < fixture.bodyVertexCount; i++) {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = fixture.skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = fixture.skinIndex.getComponent(i, k) }
    }
    if (!boneSet.has(fixture.boneList[bj]?.name ?? '')) continue
    const p = new THREE.Vector3(bindPos[i * 3], bindPos[i * 3 + 1], bindPos[i * 3 + 2])
    const t = p.sub(c).dot(axis)
    if (t < lo || t > hi) continue
    out.push(i)
  }
  return out
}

function ringRadius(band: number[], center: THREE.Vector3, axis: THREE.Vector3, skinned: Float32Array): number {
  let sum = 0
  for (const vi of band) {
    const r = new THREE.Vector3(skinned[vi * 3], skinned[vi * 3 + 1], skinned[vi * 3 + 2]).sub(center)
    const t = r.dot(axis)
    sum += Math.hypot(r.x - axis.x * t, r.y - axis.y * t, r.z - axis.z * t)
  }
  return sum / Math.max(1, band.length)
}

/** 关节环带定义（与 pose-collapse 同口径：膝 / 肘上方 2–10cm）。 */
const JOINTS = [
  {
    id: '膝', gate: 0.97,
    center: 'mixamorigLeftLeg', axis: 'mixamorigLeftUpLeg',
    bones: [...thighBones('Left'), ...shinBones('Left')],
  },
  {
    id: '肘', gate: 0.97,
    center: 'mixamorigLeftForeArm', axis: 'mixamorigLeftArm',
    bones: [...upperArmBones('Left'), ...foreArmBones('Left')],
  },
]

describe('关节不塌陷（DQS 版）', () => {
  it('DQS 重烘的矫正场比 LBS 场小（残余塌陷更少 ⇒ 少动皮肤）', () => {
    const meanAbs = (data: ReturnType<typeof bakeCorrective>): number => {
      let sum = 0, n = 0
      for (const field of data.perJoint.values()) {
        for (const layer of field.layers) {
          for (let k = 0; k < layer.offsets.length; k++) { sum += Math.abs(layer.offsets[k]); n++ }
        }
      }
      return n > 0 ? sum / n : 0
    }
    const lbs = meanAbs(correctiveLbs)
    const dqs = meanAbs(correctiveDqs)
    console.info(`[dqs-corrective] 平均 |Δbind|：LBS 场 ${(lbs * 1000).toFixed(2)}mm → DQS 场 ${(dqs * 1000).toFixed(2)}mm`)
    expect(dqs).toBeLessThan(lbs)
  }, 120_000)

  it('烘焙确定性：同输入两次烘焙逐位一致', () => {
    const again = bakeCorrective({ ...corrInputBase, skinMode: 'dqs' }, SPECS)
    expect(again.perJoint.size).toBe(correctiveDqs.perJoint.size)
    for (const [joint, field] of correctiveDqs.perJoint) {
      const other = again.perJoint.get(joint)!
      expect(other.bins).toEqual(field.bins)
      for (let l = 0; l < field.layers.length; l++) {
        expect(Array.from(other.layers[l].offsets)).toEqual(Array.from(field.layers[l].offsets))
      }
    }
  }, 120_000)

  for (const j of JOINTS) {
    describe(`${j.id}环带（门禁 ≥ ${j.gate}）`, () => {
      const band = bandVerts(j.center, j.bones, j.axis, 0.02, 0.10)
      const bindSkin = skinDqs(poseJoints('a-pose'))
      const bindCenter = fixture.bindWorld.get(j.center)!.clone()
      const bindAxis = fixture.bindWorld.get(j.axis)!.clone().sub(bindCenter).normalize()
      const base = ringRadius(band, bindCenter, bindAxis, bindSkin)

      it('样本足够（别让门禁悄悄失效）', () => {
        expect(band.length).toBeGreaterThan(20)
      })

      for (const pose of POSES) {
        it(`${pose.id}：DQS + DQS 重烘矫正 ≥ ${j.gate}，且不过矫（≤ 1.03）`, () => {
          const joints = poseJoints(pose.id)
          const raw = skinDqs(joints)
          const sk = skinDqs(joints, corrOf(correctiveDqs, joints))
          const center = fixture.byName.get(j.center)!.getWorldPosition(new THREE.Vector3())
          const axis = fixture.byName.get(j.axis)!.getWorldPosition(new THREE.Vector3()).sub(center).normalize()
          const rawRatio = ringRadius(band, center, axis, raw) / base
          const ratio = ringRadius(band, center, axis, sk) / base
          console.info(`[dqs-corrective] ${j.id} ${pose.id}: 裸 DQS ${(rawRatio * 100).toFixed(1)}% → 矫正 ${(ratio * 100).toFixed(1)}%`)
          expect(ratio, `${pose.id} ${j.id}环带 ${(ratio * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(j.gate)
          // 过矫保护：LBS 场叠在 DQS 上会鼓 3~5%（跪坐膝 1.054）；重烘之后不许再鼓
          expect(ratio, `${pose.id} ${j.id}环带过矫 ${(ratio * 100).toFixed(1)}%`).toBeLessThanOrEqual(1.03)
        }, 120_000)
      }
    })
  }
})
