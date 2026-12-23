// 关节塌陷门禁：LBS 在大角度屈曲时会把关节处的体积压掉（膝盖「压扁」）。
//
// 判据：关节邻域（膝上方 2cm 的一圈顶点）到「骨轴线」的半径，
// 姿势态 / 绑定姿态。纯刚性蒙皮时这个比值恒为 1（半径随骨刚性转动），
// 掉下来就是关节被两骨权重平均拉扁了（糖果纸效应）。
//
// 实测（修权重前 → 修权重后）：
//   坐姿膝 0.82 → 0.98、跪坐膝 0.76 → 0.90、跑步摆动腿膝 0.86 → 0.98。
//
// 2026-11-18：根因是「距离权重」在关节处忽略轴向位置（膝上方 3cm 的顶点到
// 大腿段与小腿段的距离几乎相等 → 两骨各 50%）。修法是链向互补分配（见
// scripts/build-mannequin-body.mjs 的 4c 段）+ 前后解剖偏置。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { POSES, poseJoints } from '../src/client/mannequin/poses.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { loadRigFixture , snapshotPoseFor } from './helpers/rig-fixture.ts'
import { accumulateCorrective, bakeCorrective, ELBOW_CORRECTIVE_SPECS, KNEE_CORRECTIVE_SPECS, type CorrectiveInput } from '../src/client/mannequin/corrective.ts'
import { foreArmBones, shinBones, thighBones, upperArmBones } from '../src/client/mannequin/body.ts'

const fixture = loadRigFixture()
const binding = { bones: fixture.bones, zSign: fixture.zSign } as unknown as RigBinding

/** 关节邻域顶点（绑定姿态下按主导骨 + 距关节的轴向距离筛）。 */
function bandVerts(centerBone: string, bones: string[], axisBone: string, lo: number, hi: number): number[] {
  const boneSet = new Set(bones)
  const obj = fixture.byName.get(centerBone)
  if (obj === undefined) return []
  const c = obj.getWorldPosition(new THREE.Vector3())
  // 轴线取**父骨**（大腿）方向：膝环上的顶点属于大腿，半径要相对大腿轴量。
  // （用小腿轴会量到「沿腿的轴向偏移」，姿势一变就假性变化。）
  const axis = fixture.byName.get(axisBone)!.getWorldPosition(new THREE.Vector3()).sub(c).normalize()
  const out: number[] = []
  const { position, skinIndex, skinWeight, boneList } = fixture
  // 只看渲染顶点（helper / joint 立方体没有面，量半径没有意义）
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

/** 蒙皮后，band 顶点到「关节轴线」的平均半径（米）。 */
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
      x += w * v.x; y += w * v.y; z += w * v.z
    }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z
  }
  return out
}

// ── 矫正层（009 Phase 2）：夹具上烘焙膝位移场，蒙皮前叠加 ──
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
const corrective = bakeCorrective(corrInput, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])

const angleCtx = {
  bonePos: (name: string) => fixture.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
}

/** 蒙皮（含矫正层）：与实机同一事实源（viewer 的 overlay 同模块）。
 *  折叠角从摆好的骨骼量 —— 先摆姿势再累计（skinAll 内部会重摆，幂等）。 */
function skinAllCorrected(joints: ReturnType<typeof poseJoints>): Float32Array {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  const corr = new Map<number, THREE.Vector3>()
  accumulateCorrective(corrective, corr, angleCtx)
  return skinAll(joints, corr)
}

describe('关节不塌陷（膝盖压扁门禁）', () => {
  const KNEE_L = {
    center: 'mixamorigLeftLeg',
    // 官方权重下膝邻域的主导骨含扭转骨（UpLegTwist / LegTwist），只写两根主骨会
    // 把样本集滤空（实测 0 个顶点 → 门禁悄悄失效）。
    bones: [...thighBones('Left'), ...shinBones('Left')],
    axis: 'mixamorigLeftUpLeg',
  }
  // 取「膝上方 2–10cm」这一段（膝盖本体），而不是紧贴关节缝的 2cm：
  // 后者几乎全是过渡带顶点，量到的是混合权重本身，不是「膝盖看起来扁不扁」。
  // ⚠ 2026-11-23 符号修正：band 一直取的是 [−0.10,−0.02] = 膝**下**方小腿侧
  //   （沿大腿轴的负向），深屈曲时小腿已折走，那个度量对折走的顶点无意义 ——
  //   旧烘焙的发散毒顶点恰好把它撑到 ≥0.97 才「绿」（corrective.ts 头注）。
  //   翻到注释一直声称的膝上方（大腿侧）：大腿皮被权重泄漏拖进折弯才是真塌缩。
  const band = bandVerts(KNEE_L.center, KNEE_L.bones, KNEE_L.axis, 0.02, 0.10)
  const bindSkin = skinAll(poseJoints('a-pose'))
  const bindCenter = fixture.byName.get(KNEE_L.center)!.getWorldPosition(new THREE.Vector3())
  const bindAxis = fixture.byName.get(KNEE_L.axis)!.getWorldPosition(new THREE.Vector3()).sub(bindCenter).normalize()
  const base = ringRadius(band, bindAxis, bindCenter, bindSkin)

  it('膝邻域样本足够（别让门禁悄悄失效）', () => {
    expect(band.length, '膝环顶点样本').toBeGreaterThan(20)
  })

  for (const pose of POSES) {
    it(`${pose.id}（${pose.title}）：膝环半径不塌陷（矫正层全角度 ≥ 0.90）`, () => {
      // 裸 LBS 基准（矫正层不参与时的比值，打印对比用）
      const raw = skinAll(poseJoints(pose.id))
      const sk = skinAllCorrected(poseJoints(pose.id))
      const center = fixture.byName.get(KNEE_L.center)!.getWorldPosition(new THREE.Vector3())
      const axis = fixture.byName.get(KNEE_L.axis)!.getWorldPosition(new THREE.Vector3()).sub(center).normalize()
      const ratio = ringRadius(band, axis, center, sk) / base
      const rawRatio = ringRadius(band, axis, center, raw) / base
      console.log(`${pose.id}: 裸 LBS ${(rawRatio * 100).toFixed(1)}% → 矫正 ${(ratio * 100).toFixed(1)}%`)
      // 2026-11-23 矫正层重构后的诚实基线（阈值 0.90）：
      //   · 键 = 新增几何折叠（过渡态鲁棒：求解过渡态的欧拉分量不可信，
      //     2026-11-22 尖刺事故根因之一）；
      //   · 理想目标 = 半径保持（bind 时到归属骨段轴线的垂直距离），不再是
      //     「刚体位」—— 权重泄漏 48% 的顶点被拉去刚体位要移 150mm，目标跨
      //     邻居不连续会撕裂网格（跪坐实渲染踩过）；
      //   · 烘焙映射 = 混合蒙皮 B=ΣwᵢRᵢ 的精确逆（旧 R_dom⁻¹ 近似 + Matrix3
      //     单位阵初始值没清零，发散出 100~700mm 毒顶点 = 运行时尖刺的真正
      //     根因，环带门禁一直量不到它们）。
      //   实测：sit 80.5→93.7、kneel 81.0→91.8、run 95.4→99.3。剩余缺口是
      //   1D bin 跨姿势方向的固有近似（bin 姿势的轴向与实机姿势不同）。
      expect(ratio, `${pose.id} 膝环半径比 ${(ratio * 100).toFixed(1)}%（裸 LBS ${(rawRatio * 100).toFixed(1)}%）`)
        .toBeGreaterThanOrEqual(0.90)
    })
  }
})

describe('关节不塌陷（肘部压扁门禁，009 实机「叉腰关节压扁」）', () => {
  const ELBOW_L = {
    center: 'mixamorigLeftForeArm',
    // 同膝：肘邻域的主导骨含扭转骨（ArmTwist / ForeArmTwist）。
    bones: [...upperArmBones('Left'), ...foreArmBones('Left')],
    axis: 'mixamorigLeftArm',
  }
  // 与膝同款：取「肘上方 2–10cm」一段（上臂侧，沿臂轴正向；符号教训见膝环注）
  const band = bandVerts(ELBOW_L.center, ELBOW_L.bones, ELBOW_L.axis, 0.02, 0.10)
  const bindSkin = skinAll(poseJoints('a-pose'))
  const bindCenter = fixture.byName.get(ELBOW_L.center)!.getWorldPosition(new THREE.Vector3())
  const bindAxis = fixture.byName.get(ELBOW_L.axis)!.getWorldPosition(new THREE.Vector3()).sub(bindCenter).normalize()
  const base = ringRadius(band, bindAxis, bindCenter, bindSkin)

  it('肘邻域样本足够（别让门禁悄悄失效）', () => {
    expect(band.length, '肘环顶点样本').toBeGreaterThan(20)
  })

  for (const pose of POSES) {
    it(`${pose.id}（${pose.title}）：肘环半径不塌陷`, () => {
      const raw = skinAll(poseJoints(pose.id))
      const sk = skinAllCorrected(poseJoints(pose.id))
      const center = fixture.byName.get(ELBOW_L.center)!.getWorldPosition(new THREE.Vector3())
      const axis = fixture.byName.get(ELBOW_L.axis)!.getWorldPosition(new THREE.Vector3()).sub(center).normalize()
      const ratio = ringRadius(band, axis, center, sk) / base
      const rawRatio = ringRadius(band, axis, center, raw) / base
      console.log(`${pose.id}: 肘裸 LBS ${(rawRatio * 100).toFixed(1)}% → 矫正 ${(ratio * 100).toFixed(1)}%`)
      // 2026-11-23 肘矫正上线（ELBOW_CORRECTIVE_SPECS，屈曲轴 = 欧拉 z 实证）。
      // 阈值按首轮实测定：叉腰（折叠最深 ~120°）裸 LBS 最低，矫正后须守住
      // 0.95；浅折叠姿势（<bin 下限）矫正不参与，比值 = 裸 LBS ≈ 1。
      expect(ratio, `${pose.id} 肘环半径比 ${(ratio * 100).toFixed(1)}%（裸 LBS ${(rawRatio * 100).toFixed(1)}%）`)
        .toBeGreaterThanOrEqual(0.95)
    })
  }
})
