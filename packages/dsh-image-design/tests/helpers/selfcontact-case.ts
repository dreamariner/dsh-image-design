// 窄相门禁的用例构造（selfcontact.spec.ts 与临时对拍脚本共用）。
import * as THREE from 'three'
import { applyRigPose, type RigBinding } from '../../src/client/mannequin/rig.ts'
import type { JointRotations } from '../../src/client/mannequin/poses.ts'
import { MeshSelfContact, type SelfContactAnchors, type SkinFn } from '../../src/client/mannequin/selfcontact.ts'
import { fixtureMetrics, loadRigFixture, type RigFixture } from './rig-fixture.ts'
import { createSolverHostFixture } from './solver-host.ts'
import { mulberry32, morphedFixture, randomBodyParams, randomTargetOf, runFuzzCase } from './pose-fuzz.ts'
import type { BodyCloud } from '../../src/client/mannequin/sphere-cloud.ts'

const fx = loadRigFixture()

export const mm = (v: number): string => (v * 1000).toFixed(2)

export function geometryOf(f: RigFixture) {
  return {
    bindPositions: f.position.array as Float32Array,
    bindNormals: f.normal.array as Float32Array,
    indices: Uint32Array.from(f.index),
    skinIndex: f.skinIndex.array,
    skinWeight: f.skinWeight.array,
    boneNames: f.boneList.map((b) => b.name),
    bodyVertexCount: f.bodyVertexCount,
  }
}

/** 与审计的 `skinPositions` 同一套蒙皮算术（只蒙皮指定的顶点）。 */
export function poseSkin(f: RigFixture, joints: JointRotations): SkinFn {
  applyRigPose({ bones: f.bones, zSign: f.zSign, byName: f.byName } as unknown as RigBinding, joints)
  f.root.updateMatrixWorld(true)
  const mats = f.boneList.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, f.boneInverses[i]!))
  const v = new THREE.Vector3()
  return (verts) => {
    const out = new Float32Array(verts.length * 3)
    for (let k = 0; k < verts.length; k++) {
      const i = verts[k]!
      let x = 0, y = 0, z = 0
      for (let c = 0; c < 4; c++) {
        const w = f.skinWeight.getComponent(i, c)
        if (w === 0) continue
        const b = f.skinIndex.getComponent(i, c)
        v.set(f.position.getX(i), f.position.getY(i), f.position.getZ(i)).applyMatrix4(mats[b]!)
        x += w * v.x; y += w * v.y; z += w * v.z
      }
      out[k * 3] = x; out[k * 3 + 1] = y; out[k * 3 + 2] = z
    }
    return out
  }
}

export function anchorsOf(f: RigFixture): SelfContactAnchors {
  const at = (name: string) => f.byName.get(name)!.getWorldPosition(new THREE.Vector3())
  return {
    hips: at('mixamorigHips'), spine3: at('mixamorigSpine3'), neck: at('mixamorigNeck'), headTop: at('mixamorigHeadTop'),
    hipL: at('mixamorigLeftUpLeg'), kneeL: at('mixamorigLeftLeg'), ankleL: at('mixamorigLeftFoot'),
    hipR: at('mixamorigRightUpLeg'), kneeR: at('mixamorigRightLeg'), ankleR: at('mixamorigRightFoot'),
  }
}

export interface Case {
  id: string
  fixture: RigFixture
  joints: JointRotations
  targets: ReturnType<typeof randomTargetOf>
  metrics: ReturnType<typeof fixtureMetrics>
  host: ReturnType<typeof createSolverHostFixture>['host']
  audit: ReturnType<typeof runFuzzCase>['armPen']
  sc: MeshSelfContact
  cloud: BodyCloud
}

/** 一组 fuzz 用例（前半基体型、后半随机体型），都解一遍并带上窄相量具。 */
export function buildCases(n: number, seed: number): Case[] {
  const rng = mulberry32(seed)
  const bodyRng = mulberry32(seed * 31 + 7)
  const out: Case[] = []
  for (let i = 0; i < n; i++) {
    const fixture = i % 2 === 1 ? morphedFixture(fx, randomBodyParams(rng, bodyRng)) : fx
    const { host } = createSolverHostFixture(fixture)
    const m = fixtureMetrics(fixture)
    const targets = randomTargetOf(rng, m)
    const res = runFuzzCase(fixture, host, m, `case-${i}`, targets)
    out.push({
      id: `case-${i}`, fixture, joints: res.joints, targets, metrics: m, host, audit: res.armPen,
      sc: new MeshSelfContact(geometryOf(fixture)), cloud: host.cloud(),
    })
  }
  return out
}


