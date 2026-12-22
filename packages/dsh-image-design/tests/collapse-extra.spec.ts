// 腕 / 踝 / 脊柱的环带半径比（issue 010 Phase 4 余项「corrective 扩展到腕 / 脊柱 / 踝」的量测）。
//
// 判据与 tests/pose-collapse.spec.ts 同款：关节近端 2cm 以上一圈顶点到骨轴的平均半径，
// 姿势态 / 绑定态。纯刚性蒙皮恒为 1，掉下来就是关节被两骨权重平均拉扁了。
//
// 结论（2026-12-16 实测，裸 LBS / DQS）：这三处在**求解器允许的量程内**最差约 95%，
// 不值得为它们单独烘矫正场（膝 / 肘大屈曲时掉到 0.80~0.90，肩 / 髋更差，那几处才有）。
//   · 腕：三轴各 ±40°（掌屈 / 偏折量程）LBS ≥ 96.4%，DQS ≥ 99.4%；±60° 最差 91.9%。
//   · 踝：背屈 20°（求解器夹取量程）LBS 94.9% / DQS 95.5%；跖屈 20° 反而鼓 3.1% / 3.9%。
//   · 腰：单关节三轴各 ±40° LBS ≥ 96.1%，DQS ≥ 97.0%。
// 所以这里只做**回归门禁**（量程内不许变差），不做矫正。
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { loadRigFixture } from './helpers/rig-fixture.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { skinDualQuat } from '../src/client/mannequin/dqs.ts'
import {
  BONE, JOINT_NAMES, foreArmBones, handBones, shinBones, footBones, TORSO_BONE_SET, type JointName,
} from '../src/client/mannequin/body.ts'
import type { JointRotations } from '../src/client/mannequin/poses.ts'

const fx = loadRigFixture()
const binding = { bones: fx.bones, zSign: fx.zSign, byName: fx.byName } as unknown as RigBinding
const DEG = Math.PI / 180

function zero(): JointRotations {
  const t: JointRotations = {}
  for (const j of JOINT_NAMES) t[j] = { x: 0, y: 0, z: 0 }
  return t
}

function bonePos(name: string): THREE.Vector3 {
  return fx.byName.get(name)!.getWorldPosition(new THREE.Vector3())
}

/** 摆姿势并蒙皮一遍（LBS 与 DQS）。 */
function skin(joints: JointRotations): { lbs: Float32Array; dqs: Float32Array } {
  applyRigPose(binding, joints)
  fx.root.updateMatrixWorld(true)
  const mats = fx.boneList.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, fx.boneInverses[i]!))
  const lbs = new Float32Array(fx.position.count * 3)
  const v = new THREE.Vector3()
  for (let i = 0; i < fx.position.count; i++) {
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(i, k)
      if (w === 0) continue
      const b = fx.skinIndex.getComponent(i, k)
      v.set(fx.position.getX(i), fx.position.getY(i), fx.position.getZ(i)).applyMatrix4(mats[b]!)
      x += w * v.x; y += w * v.y; z += w * v.z
    }
    lbs[i * 3] = x; lbs[i * 3 + 1] = y; lbs[i * 3 + 2] = z
  }
  const dqs = skinDualQuat(mats, fx.skinIndex, fx.skinWeight, fx.position.array as Float32Array, fx.position.count)
  return { lbs, dqs }
}

interface BandSpec {
  label: string
  center: string
  /** 环带沿哪根骨的方向（从关节中心指向它）。 */
  axisBone: string
  /** 环带顶点的主导骨集合。 */
  bones: string[]
  lo: number
  hi: number
}

const BANDS: Record<'wrist' | 'ankle' | 'waist', BandSpec> = {
  wrist: { label: '腕（左）', center: BONE.handL, axisBone: BONE.foreArmL, bones: [...foreArmBones('Left'), ...handBones('Left')], lo: 0.02, hi: 0.08 },
  ankle: { label: '踝（左）', center: BONE.footL, axisBone: BONE.legL, bones: [...shinBones('Left'), ...footBones('Left')], lo: 0.02, hi: 0.10 },
  waist: { label: '腰（脊柱）', center: BONE.spine, axisBone: BONE.spine2, bones: [...TORSO_BONE_SET], lo: 0.02, hi: 0.12 },
}

/** 关节近端 lo~hi 米的一圈顶点（绑定姿态下按主导骨 + 轴向距离筛）。 */
function bandVerts(spec: BandSpec): number[] {
  const set = new Set(spec.bones)
  const c = bonePos(spec.center)
  const axis = bonePos(spec.axisBone).sub(c).normalize()
  const out: number[] = []
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = fx.skinIndex.getComponent(i, k) }
    }
    if (!set.has(fx.boneList[bj]?.name ?? '')) continue
    const p = new THREE.Vector3(fx.position.getX(i), fx.position.getY(i), fx.position.getZ(i))
    const t = p.sub(c).dot(axis)
    if (t < spec.lo || t > spec.hi) continue
    out.push(i)
  }
  return out
}

function ringRadius(band: number[], axis: THREE.Vector3, center: THREE.Vector3, skinned: Float32Array): number {
  let sum = 0
  for (const vi of band) {
    const p = new THREE.Vector3(skinned[vi * 3]!, skinned[vi * 3 + 1]!, skinned[vi * 3 + 2]!)
    const r = p.sub(center)
    const t = r.dot(axis)
    sum += Math.hypot(r.x - axis.x * t, r.y - axis.y * t, r.z - axis.z * t)
  }
  return sum / Math.max(1, band.length)
}

interface Probe {
  band: number[]
  baseLbs: number
  baseDqs: number
}

function probeOf(key: keyof typeof BANDS): Probe {
  const spec = BANDS[key]
  const band = bandVerts(spec)
  applyRigPose(binding, zero())
  fx.root.updateMatrixWorld(true)
  const c = bonePos(spec.center)
  const axis = bonePos(spec.axisBone).sub(c).normalize()
  const { lbs, dqs } = skin(zero())
  return { band, baseLbs: ringRadius(band, axis, c, lbs), baseDqs: ringRadius(band, axis, c, dqs) }
}

/** 摆「只动一个关节」的目标并量环带半径比。 */
function ratioOf(key: keyof typeof BANDS, p: Probe, joint: JointName, axis: 'x' | 'y' | 'z', deg: number): { lbs: number; dqs: number } {
  const spec = BANDS[key]
  const j = zero()
  j[joint][axis] = deg * DEG
  applyRigPose(binding, j)
  fx.root.updateMatrixWorld(true)
  const c = bonePos(spec.center)
  const ax = bonePos(spec.axisBone).sub(c).normalize()
  const { lbs, dqs } = skin(j)
  return { lbs: ringRadius(p.band, ax, c, lbs) / p.baseLbs, dqs: ringRadius(p.band, ax, c, dqs) / p.baseDqs }
}

const pct = (v: number): string => (v * 100).toFixed(1) + '%'

describe('腕 / 踝 / 脊柱环带半径比', () => {
  const wrist = probeOf('wrist')
  const ankle = probeOf('ankle')
  const waist = probeOf('waist')

  it('环带样本足够（别让门禁悄悄失效）', () => {
    expect(wrist.band.length, '腕环顶点').toBeGreaterThan(20)
    expect(ankle.band.length, '踝环顶点').toBeGreaterThan(20)
    expect(waist.band.length, '腰环顶点').toBeGreaterThan(20)
  })

  it('腕：三轴各 ±40°（掌屈 / 偏折量程）不塌（裸 LBS ≥ 95%）', () => {
    let worst = Infinity
    for (const axis of ['x', 'y', 'z'] as const) {
      for (const deg of [-40, 40]) {
        const r = ratioOf('wrist', wrist, 'wristL', axis, deg)
        worst = Math.min(worst, r.lbs)
        console.log(`[塌陷] 腕 ${axis} ${deg > 0 ? '+' : ''}${deg}°：LBS ${pct(r.lbs)}  DQS ${pct(r.dqs)}`)
      }
    }
    expect(worst).toBeGreaterThanOrEqual(0.95)
  })

  it('踝：背屈 20°（求解器夹取量程）不塌（≥ 93%），跖屈 20° 不鼓（≤ 106%）', () => {
    const dorsi = ratioOf('ankle', ankle, 'ankleL', 'x', -20)
    const plantar = ratioOf('ankle', ankle, 'ankleL', 'x', 20)
    console.log(`[塌陷] 踝 背屈 20°：LBS ${pct(dorsi.lbs)}  DQS ${pct(dorsi.dqs)}；跖屈 20°：LBS ${pct(plantar.lbs)}  DQS ${pct(plantar.dqs)}`)
    expect(dorsi.lbs).toBeGreaterThanOrEqual(0.93)
    expect(plantar.lbs).toBeLessThanOrEqual(1.06)
  })

  it('腰：单关节三轴各 ±40° 不塌（裸 LBS ≥ 94%）', () => {
    let worst = Infinity
    for (const axis of ['x', 'y', 'z'] as const) {
      for (const deg of [-40, 40]) {
        const r = ratioOf('waist', waist, 'spine', axis, deg)
        worst = Math.min(worst, r.lbs)
        console.log(`[塌陷] 腰 ${axis} ${deg > 0 ? '+' : ''}${deg}°：LBS ${pct(r.lbs)}  DQS ${pct(r.dqs)}`)
      }
    }
    expect(worst).toBeGreaterThanOrEqual(0.94)
  })
})
