// 求解器的测试宿主：用夹具实现 MannequinGeometry，再交给共享的 host.ts 组装 SolverHost。
//
// 共享的意义：运行时（three 的 SkinnedMesh）与测试（还原出来的夹具）走**同一套**
// 探针选取 / 体段代理 / 手部尺寸逻辑 —— 否则「离线调好的姿势，运行时不是那个姿势」。
//
// 体型 → 质量 / 能力同理（2026-12-10 补）：运行时 viewer 把 computeMassNow 接进
// MannequinGeometry，夹具侧必须给同一套数，否则求解器的质心（updateBalance 真的
// 会按它挪根位）与力矩 / 活动度在夹具上量的是另一套物理，门禁绿而实机不绿。
// 默认按夹具自己的网格 + DEFAULT_MACRO 算；`body: null` 显式声明「这个宿主没有
// 体型信息」（求解器退回 STANDARD_CAPABILITY 与 Winter 占比），只用于对照实验。

import * as THREE from 'three'
import { JOINT_BONES, JOINT_EXTRA_BONES, applyRigPose, type PoseExtras, type RigBinding } from '../../src/client/mannequin/rig.ts'
import { JOINT_NAMES, type JointName } from '../../src/client/mannequin/body.ts'
import { createSolverHost, type MannequinGeometry } from '../../src/client/mannequin/host.ts'
import { MeshSelfContact } from '../../src/client/mannequin/selfcontact.ts'
import type { JointRotations } from '../../src/client/mannequin/poses.ts'
import type { Vec3 } from '../../src/client/mannequin/solver.ts'
import { computeBodyMass, type BodyMass } from '../../src/client/mannequin/mass.ts'
import { computeCapability, type Capability } from '../../src/client/mannequin/capability.ts'
import { DEFAULT_MACRO, normalizeMacro } from '../../src/client/mannequin/shape3.ts'
import { fixtureMetrics, resetFixturePose, type RigFixture, type SolverHostBody } from './rig-fixture.ts'

export type { SolverHostBody }

export interface SolverHostFixture {
  host: ReturnType<typeof createSolverHost>
  /** 绑定姿态的顶点位置（模型空间），用于测半径。 */
  bindPositions: Float32Array
}

/** 顶点的归属骨名（主导骨）。 */
export function hostDominant(fx: RigFixture, i: number): string {
  let bw = 0, bj = 0
  for (let k = 0; k < 4; k++) {
    const w = fx.skinWeight.getComponent(i, k)
    if (w > bw) { bw = w; bj = fx.skinIndex.getComponent(i, k) }
  }
  return fx.boneList[bj]?.name ?? ''
}

/** 顶点的主导骨权重（退化混合顶点接近 0，真皮肤顶点通常 ≥ 0.5）。 */
export function hostDominantWeight(fx: RigFixture, i: number): number {
  let bw = 0
  for (let k = 0; k < 4; k++) {
    const w = fx.skinWeight.getComponent(i, k)
    if (w > bw) bw = w
  }
  return bw
}

/**
 * @param body 体型描述；缺省用夹具自己带的 `fx.body`（形变过的夹具由 morphedFixture
 *   填），再缺省就是 DEFAULT_MACRO。传 `null` = 显式声明「这个宿主没有体型信息」
 *   （宿主返回 null，求解器退回 STANDARD_CAPABILITY 与 Winter 占比），只用于对照实验。
 */
export function createSolverHostFixture(fx: RigFixture, body?: SolverHostBody | null): SolverHostFixture {
  const resolved: SolverHostBody | null = body === null ? null : (body ?? fx.body ?? {})
  // 骨架先摆回绑定姿态：下面的 restLocal / boneRestLocal 快照与 host 的派生量都要求
  // 「此刻是绑定姿态」，否则上一个用例的姿势会渗进来（用例之间不再独立）。
  resetFixturePose(fx)
  const zSign = fx.zSign
  const restLocal = new Map<JointName, THREE.Vector3>()
  const restWorld = new Map<JointName, THREE.Vector3>()
  for (const j of JOINT_NAMES) {
    const bone = fx.bones.get(j)
    if (bone !== undefined) {
      restLocal.set(j, bone.position.clone())
      restWorld.set(j, fx.bindWorld.get(bone.name)?.clone() ?? bone.getWorldPosition(new THREE.Vector3()))
    }
  }
  // boneRestLocal：腕/踝的 twist 轴要查子骨（HandEnd/ToeBase）的局部位置 ✓
  const boneRestLocal = new Map<string, THREE.Vector3>()
  for (const [name, obj] of fx.byName) boneRestLocal.set(name, obj.position.clone())
  const boneRestQuat = new Map<string, THREE.Quaternion>(fx.bindQuat)
  // 多骨关节（趾）：与 bindRig 同口径，一个关节驱动五根趾近节骨
  const extraBones = new Map<JointName, THREE.Object3D[]>()
  for (const [j, names] of Object.entries(JOINT_EXTRA_BONES) as [JointName, readonly string[]][]) {
    const list: THREE.Object3D[] = []
    for (const n of names) {
      const b = fx.byName.get(n)
      if (b !== undefined) list.push(b)
    }
    if (list.length > 0) extraBones.set(j, list)
  }

  const binding = {
    bones: fx.bones,
    extraBones,
    zSign,
    restLocal,
    restWorld,
    boneRestLocal,
    boneRestQuat,
    byName: fx.byName,
    boneRest: new Map(fx.bindWorld),
    boneAxis: new Map<string, THREE.Vector3>(),
    skeleton: { bones: fx.boneList, boneInverses: fx.boneInverses },
    jointGroups: fx.jointGroups,
    bodyVertexCount: fx.bodyVertexCount,
  } as unknown as RigBinding

  const bindPositions = new Float32Array(fx.position.count * 3)
  const bindNormals = new Float32Array(fx.normal.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    bindPositions[i * 3] = fx.position.getX(i)
    bindPositions[i * 3 + 1] = fx.position.getY(i)
    bindPositions[i * 3 + 2] = fx.position.getZ(i)
    bindNormals[i * 3] = fx.normal.getX(i)
    bindNormals[i * 3 + 1] = fx.normal.getY(i)
    bindNormals[i * 3 + 2] = fx.normal.getZ(i)
  }

  // 全身落地点候选（Phase 3c）：**不自己给**，用 host.ts 的缺省口径
  // （大腿 / 小腿全要 + 其余每 4 个取 1 个 + 剔掉足部）—— 夹具与运行时同源，
  // 「离线量出来的穿深，运行时就是那个穿深」才成立。

  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()

  // 体型 → 质量 / 能力：与运行时 viewer 的 computeMassNow 同口径（同样的
  // computeBodyMass + computeCapability，按需算一次后缓存）。`body: null` 时不接，
  // 宿主返回 null，求解器退回 STANDARD_CAPABILITY 与 Winter 占比（对照实验用）。
  let massCache: { mass: BodyMass; cap: Capability } | null = null
  const computeMassNow = (): { mass: BodyMass; cap: Capability } | null => {
    if (resolved === null) return null
    if (massCache !== null) return massCache
    const macro = normalizeMacro(resolved.macro ?? DEFAULT_MACRO)
    const mass = computeBodyMass({
      positions: bindPositions,
      index: fx.index,
      bodyVertexCount: fx.bodyVertexCount,
      dominantBone: (i: number) => hostDominant(fx, i),
      bonePos: (name: string) => fx.bindWorld.get(name)?.clone() ?? new THREE.Vector3(),
      muscle: macro.muscle,
      weight: macro.weight,
      heightM: resolved.heightM ?? 1.7,
    })
    const cap = computeCapability({
      mass,
      metrics: fixtureMetrics(fx),
      waistCircCm: resolved.waistCircCm ?? 78,
      muscle: macro.muscle,
      weight: macro.weight,
      age: macro.age,
    })
    massCache = { mass, cap }
    return massCache
  }

  // 网格级自碰撞窄相（issue 010 Phase 3 前置）：拓扑只算一次，跨姿势复用
  let selfContact: MeshSelfContact | null = null

  const geom: MannequinGeometry = {
    boneAt: (name: string) =>
      fx.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
    bindBoneAt: (name: string) => fx.bindWorld.get(name)?.clone() ?? new THREE.Vector3(),
    boneParentQuat: (name: string) => {
      const bone = fx.byName.get(name)
      if (bone === undefined || bone.parent === null) return new THREE.Quaternion()
      bone.parent.updateWorldMatrix(true, false)
      return bone.parent.getWorldQuaternion(new THREE.Quaternion())
    },
    boneQuat: (name: string) => {
      const bone = fx.byName.get(name)
      if (bone === undefined) return undefined
      bone.updateWorldMatrix(true, false)
      return bone.getWorldQuaternion(new THREE.Quaternion())
    },
    vertexCount: fx.position.count,
    bodyVertexCount: fx.bodyVertexCount,
    bindPositions,
    bindNormals,
    dominantBone: (i: number) => hostDominant(fx, i),
    dominantWeight: (i: number) => hostDominantWeight(fx, i),
    bodyMass: () => computeMassNow()?.mass ?? null,
    capability: () => computeMassNow()?.cap ?? null,
    applyPose: (joints: JointRotations, root: Vec3, verts: number[], extras?: PoseExtras): Float32Array => {
      const hips = fx.byName.get('mixamorigHips')
      if (hips !== undefined) hips.position.set(root.x, root.y, root.z)
      applyRigPose(binding, joints, extras)
      fx.root.updateMatrixWorld(true)
      const out = new Float32Array(verts.length * 3)
      for (let k = 0; k < verts.length; k++) {
        const i = verts[k]
        const px = fx.position.getX(i), py = fx.position.getY(i), pz = fx.position.getZ(i)
        let x = 0, y = 0, z = 0
        for (let b = 0; b < 4; b++) {
          const w = fx.skinWeight.getComponent(i, b)
          if (w === 0) continue
          const bi = fx.skinIndex.getComponent(i, b)
          const bone = fx.boneList[bi]
          if (bone === undefined) continue
          m.multiplyMatrices(bone.matrixWorld, fx.boneInverses[bi])
          v.set(px, py, pz).applyMatrix4(m)
          x += w * v.x; y += w * v.y; z += w * v.z
        }
        out[k * 3] = x; out[k * 3 + 1] = y; out[k * 3 + 2] = z
      }
      return out
    },
    selfContact: () => {
      if (selfContact === null) {
        selfContact = new MeshSelfContact({
          bindPositions,
          bindNormals,
          indices: Uint32Array.from(fx.index),
          skinIndex: fx.skinIndex.array,
          skinWeight: fx.skinWeight.array,
          boneNames: fx.boneList.map((b) => b.name),
          bodyVertexCount: fx.bodyVertexCount,
        })
      }
      return selfContact
    },
  }

  const host = createSolverHost(geom, binding)
  return { host, bindPositions }
}

/** 便捷：关节名 → 骨名（测试里写起来方便）。 */
export const BONE_OF = JOINT_BONES
