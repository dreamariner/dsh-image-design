// 运行时矫正对拍（009 Phase 2 复开条件，2026-11-23 立）：
//
//   运行时矫正叠加曾因「坐姿尖刺、切回 A-pose 不消退」被禁用（ca9b1c3）。
//   当时怀疑烘焙蒙皮矩阵链与实机 SkinnedMesh 的 bindMatrix / holder 世界链
//   不同构。本文件把 viewer 的真实链路在夹具上复现，与夹具参考路径对拍：
//
//   A. 烘焙对拍：viewer 的 CorrectiveInput（modelInv = model.matrixWorld⁻¹
//      前置共轭 + holder 缩放/位移 + **故意不刷新 holder 的陈旧世界链**）烘焙
//      出的位移场，必须与夹具路径（bone.matrixWorld × boneInverses）逐顶点一致。
//      viewer 里 holder 在烘焙时被重置但从未 updateMatrixWorld，poseTo 内部的
//      updateMatrixWorld(true) 用陈旧父链 —— 代数上 holder 因子应恰好消掉，
//      这里验证它真的消掉（浮点误差 ≤ 1e-6 m）。
//
//   B. 蒙皮对拍：矫正位移写进 position 属性后，实机着色器的蒙皮公式是
//        final = meshWorld · bindMatrixInverse · Σ wₖ (boneWorldₖ · ibmₖ) · bindMatrix · (v+d)
//      （bindMode attached：bindMatrixInverse 每帧 = meshWorld⁻¹，与 meshWorld
//      相消；GLTFLoader 在 parse 时刻 bind，彼时 mesh 节点恒等 ⇒ bindMatrix = I）。
//      夹具参考是模型空间的 Σ wₖ (Mₖ) (v+d)。本组验证两个公式在 holder 任意
//      缩放/位移下逐顶点一致 —— 位移 d 不能被世界链缩放/旋转。
//
//   两组全绿 = 夹具验证过的烘焙数学（pose-collapse.spec.ts）与运行时是同一
//   事实源，运行时叠加可以复开。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { POSES, poseJoints, type JointRotations } from '../src/client/mannequin/poses.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { loadRigFixture , snapshotPoseFor } from './helpers/rig-fixture.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import {
  accumulateCorrective,
  bakeCorrective,
  KNEE_CORRECTIVE_SPECS,
  type CorrectiveData,
  type CorrectiveInput,
} from '../src/client/mannequin/corrective.ts'

const fixture = loadRigFixture()
const binding = { bones: fixture.bones, zSign: fixture.zSign } as unknown as RigBinding
const bindHipsLocal = fixture.byName.get(BONE.hips)!.position.clone()

function resetToBind(): void {
  fixture.byName.get(BONE.hips)!.position.copy(bindHipsLocal)
  applyRigPose(binding, poseJoints('a-pose'))
  fixture.root.updateMatrixWorld(true)
}

/** 夹具参考链路的 CorrectiveInput（= pose-collapse.spec.ts 的口径）。 */
function fixtureInput(position: Float32Array): CorrectiveInput {
  return {
    position,
    vertexCount: position.length / 3,
    skinIndex: fixture.skinIndex,
    skinWeight: fixture.skinWeight,
    boneIndex: (name) => fixture.boneList.findIndex((b) => b.name === name),
    bindBonePos: (idx) => fixture.bindWorld.get(fixture.boneList[idx].name)?.clone() ?? new THREE.Vector3(),
    skinMatrixOf: (idx) => new THREE.Matrix4()
      .multiplyMatrices(fixture.boneList[idx].matrixWorld, fixture.boneInverses[idx]),
    poseTo: (joints) => {
      fixture.byName.get(BONE.hips)!.position.copy(bindHipsLocal)
      applyRigPose(binding, joints)
      fixture.root.updateMatrixWorld(true)
    },
    snapshotPose: snapshotPoseFor(fixture),
    meshIndex: fixture.index,
  }
}

/**
 * viewer 链路的 CorrectiveInput：model（fixture.root）挂在 holder 下，holder
 * 带缩放与位移，且**烘焙前不刷新 holder 世界矩阵**（复现 applyBody 调用序：
 * holder 重置 → 写几何 → bakeCorrectives，其间没有 updateMatrixWorld，
 * poseTo 内部的刷新吃到陈旧父链）。
 */
function viewerInput(position: Float32Array): CorrectiveInput {
  const model = fixture.root
  const modelInv = new THREE.Matrix4()
  return {
    position,
    vertexCount: position.length / 3,
    skinIndex: fixture.skinIndex,
    skinWeight: fixture.skinWeight,
    boneIndex: (name) => fixture.boneList.findIndex((b) => b.name === name),
    bindBonePos: (idx) => fixture.bindWorld.get(fixture.boneList[idx].name)?.clone() ?? new THREE.Vector3(),
    skinMatrixOf: (idx) => {
      modelInv.copy(model.matrixWorld).invert()
      return new THREE.Matrix4()
        .multiplyMatrices(modelInv, fixture.boneList[idx].matrixWorld)
        .multiply(fixture.boneInverses[idx])
    },
    poseTo: (joints) => {
      fixture.byName.get(BONE.hips)!.position.copy(bindHipsLocal)
      applyRigPose(binding, joints)
      model.updateMatrixWorld(true)
    },
    meshIndex: fixture.index,
  }
}

/** 位移场逐 bin 对比：索引集完全一致，offset 数值 ≤ tol。 */
function expectSameField(a: CorrectiveData, b: CorrectiveData, tol: number, label: string): void {
  const namesA = [...a.perJoint.keys()].sort()
  const namesB = [...b.perJoint.keys()].sort()
  expect(namesB, `${label} 关节集`).toEqual(namesA)
  for (const [joint, { bins, layers }] of a.perJoint) {
    const other = b.perJoint.get(joint)!
    expect(other.bins, `${label} ${joint} bins`).toEqual(bins)
    for (let bi = 0; bi < layers.length; bi++) {
      expect(Array.from(other.layers[bi].indices), `${label} ${joint} bin${bins[bi]} 索引`)
        .toEqual(Array.from(layers[bi].indices))
      const oa = layers[bi].offsets
      const ob = other.layers[bi].offsets
      let worst = 0
      for (let k = 0; k < oa.length; k++) worst = Math.max(worst, Math.abs(oa[k] - ob[k]))
      expect(worst, `${label} ${joint} bin${bins[bi]} offset 最大差`).toBeLessThanOrEqual(tol)
    }
  }
}

/** 手动蒙皮一个顶点（夹具口径：模型空间，bone.matrixWorld × ibm）。 */
function skinVertexRef(
  i: number, bx: number, by: number, bz: number, out: THREE.Vector3,
): void {
  const { skinIndex, skinWeight, boneList, boneInverses } = fixture
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  out.set(0, 0, 0)
  for (let k = 0; k < 4; k++) {
    const w = skinWeight.getComponent(i, k)
    if (w === 0) continue
    const b = skinIndex.getComponent(i, k)
    m.multiplyMatrices(boneList[b].matrixWorld, boneInverses[b])
    out.addScaledVector(v.set(bx, by, bz).applyMatrix4(m), w)
  }
}

describe('运行时矫正对拍（复开条件）', () => {
  it('A. viewer 链路烘焙（holder 缩放/位移 + 陈旧父链）= 夹具烘焙', () => {
    resetToBind()
    const basePos = new Float32Array(fixture.position.array as Float32Array)
    const refData = bakeCorrective(fixtureInput(new Float32Array(basePos)), KNEE_CORRECTIVE_SPECS)

    // viewer 链路：先建一次正常链，再故意只改不刷（模拟 applyBody 的调用序）
    const holder = new THREE.Group()
    const scene = new THREE.Group()
    scene.add(holder)
    holder.add(fixture.root)
    holder.scale.setScalar(1.07)
    holder.position.set(0, 0.03, 0)
    fixture.root.updateMatrixWorld(true)
    holder.scale.setScalar(1.13)
    holder.position.set(0.02, 0.11, -0.05) // 陈旧父链：matrixWorld 还是 1.07/0.03 时代的

    const rtData = bakeCorrective(viewerInput(new Float32Array(basePos)), KNEE_CORRECTIVE_SPECS)

    holder.remove(fixture.root)
    scene.remove(holder)
    resetToBind()

    expectSameField(rtData, refData, 1e-6, 'viewer vs 夹具')
  })

  for (const pose of POSES) {
    it(`B. ${pose.id}：shader 公式（bindMatrix 共轭 + holder 变换）= 夹具蒙皮`, () => {
      resetToBind()
      const joints = poseJoints(pose.id)
      const basePos = new Float32Array(fixture.position.array as Float32Array)

      // 夹具参考：holder 恒等下摆姿势 + 矫正场累计 + 手动蒙皮（模型空间）
      const data = bakeCorrective(fixtureInput(new Float32Array(basePos)), KNEE_CORRECTIVE_SPECS)
      applyRigPose(binding, joints)
      fixture.root.updateMatrixWorld(true)
      const corr = new Map<number, THREE.Vector3>()
      accumulateCorrective(data, corr, {
        bonePos: (name) => fixture.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
      })
      const ref = new Float32Array(basePos.length)
      {
        const v = new THREE.Vector3()
        for (let i = 0; i < fixture.position.count; i++) {
          const c = corr.get(i)
          skinVertexRef(
            i,
            basePos[i * 3] + (c?.x ?? 0),
            basePos[i * 3 + 1] + (c?.y ?? 0),
            basePos[i * 3 + 2] + (c?.z ?? 0),
            v,
          )
          ref[i * 3] = v.x; ref[i * 3 + 1] = v.y; ref[i * 3 + 2] = v.z
        }
      }

      // 运行时复刻：SkinnedMesh 挂 holder（缩放 1.07 + 位移）。bind 在恒等时刻
      // 做（= GLTFLoader parse 时刻的语义，彼时 mesh 节点恒等 ⇒ bindMatrix = I）。
      const holder = new THREE.Group()
      const scene = new THREE.Group()
      scene.add(holder)
      holder.add(fixture.root)
      holder.scale.setScalar(1.07)
      holder.position.set(0, 0.02, 0.01)

      const geom = new THREE.BufferGeometry()
      geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(basePos), 3))
      geom.setAttribute('skinIndex', fixture.skinIndex.clone() as unknown as THREE.BufferAttribute)
      geom.setAttribute('skinWeight', fixture.skinWeight.clone() as unknown as THREE.BufferAttribute)
      // fixture 的骨是普通 Object3D 冒充（loadRigFixture 用 new THREE.Object3D() 建层级），
  // three 的 Skeleton 只读 matrixWorld / matrix，运行时合法；类型面按本文件既有风格收窄。
      const skeleton = new THREE.Skeleton(fixture.boneList as unknown as THREE.Bone[], fixture.boneInverses)
      const mesh = new THREE.SkinnedMesh(geom, new THREE.MeshBasicMaterial())
      mesh.frustumCulled = false
      fixture.root.add(mesh)
      fixture.root.updateMatrixWorld(true)
      mesh.bind(skeleton, new THREE.Matrix4()) // parse 时刻 mesh.matrixWorld = I

      // 摆姿势（holder 变换下），按 shader 公式蒙皮
      applyRigPose(binding, joints)
      fixture.root.updateMatrixWorld(true)

      // bindMode attached ⇒ bindMatrixInverse = meshWorld⁻¹ 每帧刷新，与 meshWorld
      // 相消 ⇒ final_world = Σ wₖ (boneWorldₖ · ibmₖ) · bindMatrix · (v+d)
      const bm = mesh.bindMatrix
      const m = new THREE.Matrix4()
      const bv = new THREE.Vector3()
      const acc = new THREE.Vector3()
      const out = new THREE.Vector3()
      const invHolder = holder.matrixWorld.clone().invert()
      const posAttr = geom.getAttribute('position') as THREE.BufferAttribute
      let worst = 0
      for (let i = 0; i < posAttr.count; i++) {
        const c = corr.get(i)
        bv.set(
          basePos[i * 3] + (c?.x ?? 0),
          basePos[i * 3 + 1] + (c?.y ?? 0),
          basePos[i * 3 + 2] + (c?.z ?? 0),
        ).applyMatrix4(bm)
        acc.set(0, 0, 0)
        for (let k = 0; k < 4; k++) {
          const w = (geom.getAttribute('skinWeight') as THREE.BufferAttribute).getComponent(i, k)
          if (w === 0) continue
          const b = (geom.getAttribute('skinIndex') as THREE.BufferAttribute).getComponent(i, k)
          m.multiplyMatrices(fixture.boneList[b].matrixWorld, fixture.boneInverses[b])
          acc.addScaledVector(out.copy(bv).applyMatrix4(m), w)
        }
        out.copy(acc).applyMatrix4(invHolder) // 世界 → holder 局部 = 参考口径
        const dx = out.x - ref[i * 3]
        const dy = out.y - ref[i * 3 + 1]
        const dz = out.z - ref[i * 3 + 2]
        worst = Math.max(worst, Math.hypot(dx, dy, dz))
      }
      expect(worst * 1000, `${pose.id} shader vs 夹具最大差`).toBeLessThanOrEqual(0.02)

      fixture.root.remove(mesh)
      skeleton.dispose()
      holder.remove(fixture.root)
      scene.remove(holder)
      resetToBind()
    })
  }
})
