// DQS 评估门禁（issue 010 Phase 4）：双四元数蒙皮 vs LBS，同姿势同尺子对拍。
//
// 目的不是「换上去」，而是**先量出来**：LBS 在扭转处压体积（糖果纸），DQS 在扭转处保体积
// 但屈曲处可能鼓包。尺子两条：
//   · 环带半径比（姿势态 / 绑定态）：1 = 体积守恒，< 1 = 被压扁；
//   · 网格体积比（姿势态 / 绑定态）：整体保体积程度。
// 两者都用**同一份权重、同一份 bind 位置**（矫正位移不在这一层：评估的是混合公式本身）。
//
// 判据（评估结论，不是产品门禁）：
//   · 扭转姿势（腕 / 髋 / 肩绕骨轴转）DQS 的环带半径比不低于 LBS；
//   · 屈曲姿势（坐 / 跪 / 跑）DQS 不比 LBS 差 5% 以上；
//   · 体积比 DQS 不低于 LBS。

import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { poseJoints } from '../src/client/mannequin/poses.ts'
import { skinDualQuat } from '../src/client/mannequin/dqs.ts'
import { loadRigFixture, type RigFixture , snapshotPoseFor } from './helpers/rig-fixture.ts'
import {
  accumulateCorrective, bakeCorrective, ELBOW_CORRECTIVE_SPECS, KNEE_CORRECTIVE_SPECS, type CorrectiveInput,
} from '../src/client/mannequin/corrective.ts'
import { skinPositions } from './helpers/pose-contact.ts'
import {
  BONE, foreArmBones, shinBones, thighBones, upperArmBones,
} from '../src/client/mannequin/body.ts'
import type { JointRotations } from '../src/client/mannequin/poses.ts'

const fx: RigFixture = loadRigFixture()
const binding = { bones: fx.bones, zSign: fx.zSign } as unknown as RigBinding

const bindPos = Float32Array.from(fx.position.array as Float32Array)

/** 摆姿势后的骨蒙皮矩阵（boneWorld · boneInverse）。 */
function boneMatrices(joints: JointRotations): THREE.Matrix4[] {
  applyRigPose(binding, joints)
  fx.root.updateMatrixWorld(true)
  return fx.boneList.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, fx.boneInverses[i]))
}

function dqsSkin(joints: JointRotations): Float32Array {
  return skinDualQuat(boneMatrices(joints), fx.skinIndex, fx.skinWeight, bindPos, fx.position.count)
}

/** 渲染顶点的网格体积（有向四面体求和，米³）。 */
function meshVolume(pos: Float32Array): number {
  let vol = 0
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const cr = new THREE.Vector3()
  for (let t = 0; t < fx.index.length; t += 3) {
    const i0 = fx.index[t], i1 = fx.index[t + 1], i2 = fx.index[t + 2]
    if (i0 >= fx.bodyVertexCount || i1 >= fx.bodyVertexCount || i2 >= fx.bodyVertexCount) continue
    a.set(pos[i0 * 3], pos[i0 * 3 + 1], pos[i0 * 3 + 2])
    b.set(pos[i1 * 3], pos[i1 * 3 + 1], pos[i1 * 3 + 2])
    c.set(pos[i2 * 3], pos[i2 * 3 + 1], pos[i2 * 3 + 2])
    vol += a.dot(cr.crossVectors(b, c)) / 6
  }
  return Math.abs(vol)
}

const bindVolume = meshVolume(bindPos)

/** 绑定姿态下选环带顶点：主导骨 ∈ bones，且沿 axisBone 方向相对 centerBone 的距离 ∈ [lo, hi]。 */
function bandVerts(centerBone: string, bones: string[], axisBone: string, lo: number, hi: number): number[] {
  const set = new Set(bones)
  const c = fx.bindWorld.get(centerBone)
  const a = fx.bindWorld.get(axisBone)
  if (c === undefined || a === undefined) return []
  const axis = a.clone().sub(c).normalize()
  const out: number[] = []
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = skinIndexOf(i, k) }
    }
    if (!set.has(fx.boneList[bj]?.name ?? '')) continue
    const p = new THREE.Vector3(bindPos[i * 3], bindPos[i * 3 + 1], bindPos[i * 3 + 2])
    const t = p.sub(c).dot(axis)
    if (t < lo || t > hi) continue
    out.push(i)
  }
  return out
}

function skinIndexOf(i: number, k: number): number {
  return fx.skinIndex.getComponent(i, k)
}

/** 环带顶点到「轴线」的平均半径（轴 = axisBone − centerBone；位置取当前骨位）。 */
function ringRadius(band: number[], centerBone: string, axisBone: string, pos: Float32Array, posed: boolean): number {
  const center = posed
    ? fx.byName.get(centerBone)!.getWorldPosition(new THREE.Vector3())
    : fx.bindWorld.get(centerBone)!.clone()
  const axisEnd = posed
    ? fx.byName.get(axisBone)!.getWorldPosition(new THREE.Vector3())
    : fx.bindWorld.get(axisBone)!.clone()
  const axis = axisEnd.sub(center).normalize()
  let sum = 0
  for (const vi of band) {
    const r = new THREE.Vector3(pos[vi * 3], pos[vi * 3 + 1], pos[vi * 3 + 2]).sub(center)
    const t = r.dot(axis)
    sum += Math.hypot(r.x - axis.x * t, r.y - axis.y * t, r.z - axis.z * t)
  }
  return sum / Math.max(1, band.length)
}

interface Ring { name: string; band: number[]; center: string; axis: string }

/** 四个环带：膝（大腿侧）、肘（上臂侧）、前臂中段、大腿中段。 */
const RINGS: Ring[] = [
  { name: '左膝', center: BONE.legL, axis: BONE.upLegL, band: bandVerts(BONE.legL, [...thighBones('Left'), ...shinBones('Left')], BONE.upLegL, 0.02, 0.10) },
  { name: '左肘', center: BONE.foreArmL, axis: BONE.armL, band: bandVerts(BONE.foreArmL, [...upperArmBones('Left'), ...foreArmBones('Left')], BONE.armL, 0.02, 0.10) },
  { name: '左前臂中段', center: BONE.foreArmTwistL, axis: BONE.foreArmL, band: bandVerts(BONE.foreArmTwistL, foreArmBones('Left'), BONE.foreArmL, -0.04, 0.04) },
  { name: '左大腿中段', center: BONE.upLegTwistL, axis: BONE.upLegL, band: bandVerts(BONE.upLegTwistL, thighBones('Left'), BONE.upLegL, -0.05, 0.05) },
]
for (const r of RINGS) expect(r.band.length, `${r.name} 环带为空`).toBeGreaterThan(20)

const bindRadius = new Map<string, number>()
for (const r of RINGS) bindRadius.set(r.name, ringRadius(r.band, r.center, r.axis, bindPos, false))

interface Case { id: string; kind: 'bend' | 'twist'; joints: JointRotations }

const aPose = poseJoints('a-pose')
const CASES: Case[] = [
  { id: '坐姿', kind: 'bend', joints: poseJoints('sit') },
  { id: '跪坐', kind: 'bend', joints: poseJoints('kneel') },
  { id: '奔跑', kind: 'bend', joints: poseJoints('run') },
  { id: '行走', kind: 'bend', joints: poseJoints('walk') },
  { id: '腕扭转 80°', kind: 'twist', joints: { ...aPose, wristL: { x: 0, y: 1.4, z: 0 }, wristR: { x: 0, y: -1.4, z: 0 } } },
  { id: '髋扭转 50°', kind: 'twist', joints: { ...aPose, hipL: { x: 0, y: 0.87, z: 0 }, hipR: { x: 0, y: -0.87, z: 0 } } },
  { id: '肩扭转 70°', kind: 'twist', joints: { ...aPose, shoulderL: { x: 0, y: 1.22, z: 0 }, shoulderR: { x: 0, y: -1.22, z: 0 } } },
]

// ── 矫正层（与 pose-collapse 同口径：夹具上烘焙膝 / 肘位移场，蒙皮前叠加）──
const bindHipsPos = fx.byName.get('mixamorigHips')!.position.clone()
const corrInput: CorrectiveInput = {
  position: bindPos,
  vertexCount: fx.position.count,
  skinIndex: fx.skinIndex,
  skinWeight: fx.skinWeight,
  boneIndex: (name) => fx.boneList.findIndex((b) => b.name === name),
  bindBonePos: (idx) => fx.bindWorld.get(fx.boneList[idx].name)?.clone() ?? new THREE.Vector3(),
  skinMatrixOf: (idx) => new THREE.Matrix4()
    .multiplyMatrices(fx.boneList[idx].matrixWorld, fx.boneInverses[idx]),
  poseTo: (joints) => {
    const hips = fx.byName.get('mixamorigHips')
    if (hips !== undefined) hips.position.copy(bindHipsPos)
    applyRigPose(binding, joints)
    fx.root.updateMatrixWorld(true)
  },
  snapshotPose: snapshotPoseFor(fx),
  meshIndex: fx.index,
}
const corrective = bakeCorrective(corrInput, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])
const angleCtx = {
  bonePos: (name: string) => fx.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
}

/** 该姿势下的矫正位移（绑定空间，米）。 */
function corrOffsets(joints: JointRotations): Map<number, THREE.Vector3> {
  applyRigPose(binding, joints)
  fx.root.updateMatrixWorld(true)
  const out = new Map<number, THREE.Vector3>()
  accumulateCorrective(corrective, out, angleCtx)
  return out
}

/** 绑定位置 + 矫正位移（xyz 连续）。 */
function bindWithCorr(offsets: Map<number, THREE.Vector3>): Float32Array {
  const out = Float32Array.from(bindPos)
  for (const [i, d] of offsets) {
    out[i * 3] += d.x
    out[i * 3 + 1] += d.y
    out[i * 3 + 2] += d.z
  }
  return out
}

describe('DQS 评估：扭转保体积 vs 屈曲鼓包', () => {
  it('同输入口径：LBS 与 DQS 在绑定姿态下逐位一致（混合公式之外没有别的差异）', () => {
    const lbs = skinPositions(fx, {})
    const dqs = dqsSkin({})
    let maxd = 0
    for (let i = 0; i < fx.bodyVertexCount * 3; i++) maxd = Math.max(maxd, Math.abs(lbs[i] - dqs[i]))
    console.info(`[dqs] 绑定姿态 LBS vs DQS 最大差 ${maxd.toExponential(2)}m`)
    expect(maxd).toBeLessThan(1e-6)
  })

  it('扭转姿势：DQS 的环带半径比不低于 LBS', () => {
    const rows: string[] = []
    for (const c of CASES.filter((x) => x.kind === 'twist')) {
      const lbs = skinPositions(fx, c.joints)
      const dqs = dqsSkin(c.joints)
      // 摆回姿势再量（ringRadius 用当前骨位）
      boneMatrices(c.joints)
      for (const r of RINGS) {
        const base = bindRadius.get(r.name)!
        const rl = ringRadius(r.band, r.center, r.axis, lbs, true) / base
        const rd = ringRadius(r.band, r.center, r.axis, dqs, true) / base
        rows.push(`  ${c.id} / ${r.name}: LBS ${rl.toFixed(3)}  DQS ${rd.toFixed(3)}`)
        expect(rd, `${c.id} ${r.name}：DQS 比 LBS 差`).toBeGreaterThanOrEqual(rl - 1e-6)
      }
    }
    console.info(`[dqs] 扭转\n${rows.join('\n')}`)
  }, 120_000)

  it('与矫正层的关系：LBS / LBS+矫正 / DQS / DQS+矫正 四路对拍（膝 / 肘）', () => {
    const rows: string[] = []
    for (const c of CASES.filter((x) => x.kind === 'bend')) {
      const off = corrOffsets(c.joints)
      const lbs = skinPositions(fx, c.joints)
      const lbsCorr = skinPositions(fx, c.joints, off)
      const dqs = dqsSkin(c.joints)
      const dqsCorr = skinDualQuat(boneMatrices(c.joints), fx.skinIndex, fx.skinWeight, bindWithCorr(off), fx.position.count)
      boneMatrices(c.joints)
      for (const r of RINGS.slice(0, 2)) {
        const base = bindRadius.get(r.name)!
        const v = (p: Float32Array): string => (ringRadius(r.band, r.center, r.axis, p, true) / base).toFixed(3)
        rows.push(`  ${c.id} / ${r.name}: LBS ${v(lbs)}  LBS+矫正 ${v(lbsCorr)}  DQS ${v(dqs)}  DQS+矫正 ${v(dqsCorr)}`)
      }
    }
    console.info(`[dqs] 矫正层对拍\n${rows.join('\n')}`)
  }, 120_000)

  it('屈曲姿势：DQS 不比 LBS 差 5% 以上；体积比不低于 LBS', () => {
    const rows: string[] = []
    for (const c of CASES) {
      const lbs = skinPositions(fx, c.joints)
      const dqs = dqsSkin(c.joints)
      boneMatrices(c.joints)
      for (const r of RINGS) {
        const base = bindRadius.get(r.name)!
        const rl = ringRadius(r.band, r.center, r.axis, lbs, true) / base
        const rd = ringRadius(r.band, r.center, r.axis, dqs, true) / base
        if (c.kind === 'bend') {
          expect(rd, `${c.id} ${r.name}：DQS 比 LBS 差 5% 以上（${rl.toFixed(3)} → ${rd.toFixed(3)}）`)
            .toBeGreaterThanOrEqual(rl - 0.05)
        }
      }
      const vl = meshVolume(lbs) / bindVolume
      const vd = meshVolume(dqs) / bindVolume
      rows.push(`  ${c.id}: 体积比 LBS ${vl.toFixed(4)}  DQS ${vd.toFixed(4)}`)
      expect(vd, `${c.id}：DQS 体积比低于 LBS`).toBeGreaterThanOrEqual(vl - 1e-6)
    }
    console.info(`[dqs] 体积\n${rows.join('\n')}`)
  }, 120_000)
})
