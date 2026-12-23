// 肩 / 髋环带塌陷门禁（issue 010 Phase 4）。
//
// 膝 / 肘有 1D 矫正场，肩 / 髋没有。实测（LBS + 现有矫正场，环带半径比，1.0 = 不塌）：
//   上臂根：stand 0.951 / hands-on-hips 0.910 / walk 0.921 / run 0.886
//   大腿根：sit 0.856 / kneel 0.928
// 都在膝门禁（≥ 0.90）的边缘或以下。DQS（双四元数蒙皮）不改任何矫正场就能把大部分补回来：
//   大腿根 sit 0.856 → 0.965、kneel 0.928 → 0.987；上臂根 run 0.886 → 0.933、叉腰 0.910 → 0.966。
// 所以这里钉两件事：① LBS 下肩 / 髋的塌陷量有界（不许更差）；② DQS 不比 LBS 差，且下界
// 明确（肩 ≥ 0.92、髋 ≥ 0.95）—— 这是「默认切 DQS」这个待办项的量化依据。
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { POSES, poseJoints } from '../src/client/mannequin/poses.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { loadRigFixture , snapshotPoseFor } from './helpers/rig-fixture.ts'
import { accumulateCorrective, bakeCorrective, ELBOW_CORRECTIVE_SPECS, KNEE_CORRECTIVE_SPECS, type CorrectiveInput } from '../src/client/mannequin/corrective.ts'
import { thighBones, upperArmBones, BONE } from '../src/client/mannequin/body.ts'
import { skinDualQuat } from '../src/client/mannequin/dqs.ts'

const fixture = loadRigFixture()
const binding = { bones: fixture.bones, zSign: fixture.zSign } as unknown as RigBinding

function bandVerts(centerBone: string, bones: string[], axisBone: string, lo: number, hi: number): number[] {
  const boneSet = new Set(bones)
  const obj = fixture.byName.get(centerBone)
  if (obj === undefined) return []
  const c = obj.getWorldPosition(new THREE.Vector3())
  const axis = fixture.byName.get(axisBone)!.getWorldPosition(new THREE.Vector3()).sub(c).normalize()
  const out: number[] = []
  const { position, skinIndex, skinWeight, boneList } = fixture
  for (let i = 0; i < fixture.bodyVertexCount; i++) {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = skinIndex.getComponent(i, k) }
    }
    if (!boneSet.has(boneList[bj]?.name ?? '')) continue
    const p = new THREE.Vector3(position.getX(i), position.getY(i), position.getZ(i))
    const t = p.sub(c).dot(axis)
    if (t < lo || t > hi) continue
    out.push(i)
  }
  return out
}

function ringRadius(band: number[], axis: THREE.Vector3, center: THREE.Vector3, skinned: Float32Array): number {
  let sum = 0
  for (const vi of band) {
    const p = new THREE.Vector3(skinned[vi * 3], skinned[vi * 3 + 1], skinned[vi * 3 + 2])
    const r = p.sub(center)
    const t = r.dot(axis)
    sum += Math.hypot(r.x - axis.x * t, r.y - axis.y * t, r.z - axis.z * t)
  }
  return sum / Math.max(1, band.length)
}

function skinAll(joints: ReturnType<typeof poseJoints>, corr?: Map<number, THREE.Vector3>): Float32Array {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  const { position, skinIndex, skinWeight, boneList, boneInverses } = fixture
  const out = new Float32Array(position.count * 3)
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  for (let i = 0; i < position.count; i++) {
    const c = corr?.get(i)
    const px = position.getX(i) + (c?.x ?? 0), py = position.getY(i) + (c?.y ?? 0), pz = position.getZ(i) + (c?.z ?? 0)
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w === 0) continue
      const b = skinIndex.getComponent(i, k)
      const bone = boneList[b]
      if (bone === undefined) continue
      m.multiplyMatrices(bone.matrixWorld, boneInverses[b])
      v.set(px, py, pz).applyMatrix4(m)
      x += v.x * w; y += v.y * w; z += v.z * w
    }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z
  }
  return out
}

const bindHipsPos = fixture.byName.get('mixamorigHips')!.position.clone()
const corrInput: CorrectiveInput = {
  position: Float32Array.from({ length: fixture.position.count * 3 }, (_, i) => fixture.position.array[i] as number),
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
  meshIndex: fixture.index,
}
const angleCtx = {
  bonePos: (name: string) => fixture.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
}

function skinAllDqs(joints: ReturnType<typeof poseJoints>, corr?: Map<number, THREE.Vector3>): Float32Array {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  const { position, skinIndex, skinWeight, boneList, boneInverses } = fixture
  const bind = new Float32Array(position.count * 3)
  for (let i = 0; i < position.count; i++) {
    const c = corr?.get(i)
    bind[i * 3] = position.getX(i) + (c?.x ?? 0)
    bind[i * 3 + 1] = position.getY(i) + (c?.y ?? 0)
    bind[i * 3 + 2] = position.getZ(i) + (c?.z ?? 0)
  }
  const mats = boneList.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, boneInverses[i]))
  return skinDualQuat(mats, skinIndex, skinWeight, bind, position.count)
}

describe('肩 / 髋环带不塌陷', () => {
  it('LBS 塌陷有界，且 DQS 不比 LBS 差', () => {
    const data = bakeCorrective(corrInput, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])
    const rings = [
      { name: '上臂根（左）', band: bandVerts('mixamorigLeftArm', upperArmBones('Left'), 'mixamorigLeftForeArm', 0.02, 0.07), center: 'mixamorigLeftArm', axisBone: 'mixamorigLeftForeArm' },
      { name: '上臂根（右）', band: bandVerts('mixamorigRightArm', upperArmBones('Right'), 'mixamorigRightForeArm', 0.02, 0.07), center: 'mixamorigRightArm', axisBone: 'mixamorigRightForeArm' },
      { name: '大腿根（左）', band: bandVerts('mixamorigLeftUpLeg', thighBones('Left'), 'mixamorigLeftLeg', 0.02, 0.08), center: 'mixamorigLeftUpLeg', axisBone: 'mixamorigLeftLeg' },
      { name: '大腿根（右）', band: bandVerts('mixamorigRightUpLeg', thighBones('Right'), 'mixamorigRightLeg', 0.02, 0.08), center: 'mixamorigRightUpLeg', axisBone: 'mixamorigRightLeg' },
    ]
    const lbsRows: { id: string; ratios: number[] }[] = []
    const zero = poseJoints('a-pose')
    const base = skinAll(zero)
    const baseR = rings.map((r) => {
      const c = fixture.byName.get(r.center)!.getWorldPosition(new THREE.Vector3())
      const ax = fixture.byName.get(r.axisBone)!.getWorldPosition(new THREE.Vector3()).sub(c).normalize()
      return ringRadius(r.band, ax, c, base)
    })
    console.log(`[sh] 环顶点数：${rings.map((r) => `${r.name}=${r.band.length}`).join(' ')}`)
    for (const pose of POSES) {
      const id = pose.id
      const joints = poseJoints(id)
      applyRigPose(binding, joints)
      fixture.root.updateMatrixWorld(true)
      const corr = new Map<number, THREE.Vector3>()
      accumulateCorrective(data, corr, angleCtx)
      const skinned = skinAll(joints, corr)
      const ratios = rings.map((r, k) => {
        const c = fixture.byName.get(r.center)!.getWorldPosition(new THREE.Vector3())
        const ax = fixture.byName.get(r.axisBone)!.getWorldPosition(new THREE.Vector3()).sub(c).normalize()
        return ringRadius(r.band, ax, c, skinned) / baseR[k]
      })
      lbsRows.push({ id, ratios })
      console.log(`[sh] ${id.padEnd(16)} ${ratios.map((v, k) => `${rings[k].name}=${v.toFixed(3)}`).join(' ')}`)
    }
    // DQS 口径（矫正场按 DQS 重烘）
    const dataDqs = bakeCorrective({ ...corrInput, skinMode: 'dqs' }, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])
    const dqsRows: { id: string; ratios: number[] }[] = []
    const maxOffsets: { id: string; maxOff: number; count: number }[] = []
    const baseDqs = skinAllDqs(zero)
    const baseRDqs = rings.map((r) => {
      const c = fixture.byName.get(r.center)!.getWorldPosition(new THREE.Vector3())
      const ax = fixture.byName.get(r.axisBone)!.getWorldPosition(new THREE.Vector3()).sub(c).normalize()
      return ringRadius(r.band, ax, c, baseDqs)
    })
    for (const pose of POSES) {
      const joints = poseJoints(pose.id)
      applyRigPose(binding, joints)
      fixture.root.updateMatrixWorld(true)
      const corr = new Map<number, THREE.Vector3>()
      accumulateCorrective(dataDqs, corr, angleCtx)
      const skinned = skinAllDqs(joints, corr)
      // 尖刺门禁：只看**球窝 2D 场**自己的位移（烘焙时每格封顶 45mm，插值权重和为 1）。
      // 不能量合并后的总位移：膝 / 肘的 1D 场在大屈曲下本来就有 45~110mm 的修正。
      const ballOnly = new Map<number, THREE.Vector3>()
      accumulateCorrective({ perJoint: new Map(), ball: dataDqs.ball }, ballOnly, angleCtx)
      let maxOff = 0
      for (const v of ballOnly.values()) maxOff = Math.max(maxOff, v.length())
      maxOffsets.push({ id: pose.id, maxOff, count: ballOnly.size })
      const ratios = rings.map((r, k) => {
        const c = fixture.byName.get(r.center)!.getWorldPosition(new THREE.Vector3())
        const ax = fixture.byName.get(r.axisBone)!.getWorldPosition(new THREE.Vector3()).sub(c).normalize()
        return ringRadius(r.band, ax, c, skinned) / baseRDqs[k]
      })
      dqsRows.push({ id: pose.id, ratios })
      console.log(`[sh-dqs] ${pose.id.padEnd(16)} ${ratios.map((v, k) => `${rings[k].name}=${v.toFixed(3)}`).join(' ')}`)
    }
    for (const row of maxOffsets) {
      console.log(`[sh-dqs] ${row.id.padEnd(16)} 球窝场位移顶点 ${String(row.count).padStart(5)} 个，最大 ${(row.maxOff * 1000).toFixed(1)}mm`)
      expect(row.maxOff, `${row.id} 矫正位移过大（尖刺）`).toBeLessThanOrEqual(0.045)
    }
    // ── 门禁 ──
    // 口径（2026-12-09 改）：球窝关节的 2D 矫正场**只在 DQS 下建**（LBS 下实测过矫：上臂根
    // 1.13~1.31、大腿根 1.38），所以两套口径分开钉：
    //   · LBS（无球窝场）：塌陷量有界，肩 ≥ 0.86、髋 ≥ 0.84（实测最差 0.886 / 0.856）；
    //   · DQS（含球窝场）：肩 ≥ 0.95、髋 ≥ 0.98（实测最差 0.962 / 0.996），且不许鼓
    //     （|比值 − 1| ≤ 3%）。
    const isShoulder = (k: number): boolean => rings[k].name.startsWith('上臂根')
    for (const row of lbsRows) {
      for (let k = 0; k < rings.length; k++) {
        expect(row.ratios[k], `LBS ${row.id} ${rings[k].name} 环带比 ${row.ratios[k].toFixed(3)}`)
          .toBeGreaterThanOrEqual(isShoulder(k) ? 0.86 : 0.84)
      }
    }
    for (const row of dqsRows) {
      for (let k = 0; k < rings.length; k++) {
        expect(row.ratios[k], `DQS ${row.id} ${rings[k].name} 环带比 ${row.ratios[k].toFixed(3)}`)
          .toBeGreaterThanOrEqual(isShoulder(k) ? 0.95 : 0.98)
        // 鼓包只管上界（比值 > 1 的方向）；下界由上一条断言管
        expect(row.ratios[k], `DQS ${row.id} ${rings[k].name} 鼓包 ${row.ratios[k].toFixed(3)}`)
          .toBeLessThanOrEqual(1.03)
      }
    }
  }, 300_000)
})
