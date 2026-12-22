// issue 011 M5：意图适配层门禁（参考姿势 ↔ 引擎 16 体段 ↔ 21 关节表）。
// 参考姿势仍由现有 PoseSolver 给出（意图 → 关节表），引擎负责接触、摩擦、限位与
// 驱动跟踪；这里验桥接可逆、8 预设追踪 / 穿深 / 落定、以及同目标两次求解逐位一致。
import { describe, expect, it } from 'vitest'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import {
  EnginePoseAdapter,
  bodyStateToPose,
  buildAdapterModel,
  jointLocalQuat,
  poseToBodyState,
  tableQuat,
  type PoseState,
} from '../src/client/mannequin/engine/index.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)
const model = buildAdapterModel(host)
if (model === null) throw new Error('适配层模型构建失败')

function referenceOf(id: string): PoseState {
  const targets = poseTargets(id, metrics)
  if (targets === null) throw new Error(`缺预设 ${id}`)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  const res = solver.settle()
  if (!res.settled) throw new Error(`参考求解未落定：${id}`)
  return { root: solver.effectiveRoot(), joints: res.joints }
}

function measureSkin(ref: PoseState, out: PoseState, count = 300): { mean: number; max: number } {
  const pts = Array.from({ length: count }, (_, k) => Math.floor((k * fx.bodyVertexCount) / count))
  const a = host.applyPose(ref.joints, ref.root, pts)
  const b = host.applyPose(out.joints, out.root, pts)
  let maxD = 0
  let sum = 0
  for (let k = 0; k < pts.length; k++) {
    const d = Math.hypot(
      a[k * 3]! - b[k * 3]!,
      a[k * 3 + 1]! - b[k * 3 + 1]!,
      a[k * 3 + 2]! - b[k * 3 + 2]!,
    )
    maxD = Math.max(maxD, d)
    sum += d
  }
  return { mean: sum / pts.length, max: maxD }
}

describe('engine M5 意图适配层', () => {
  it('桥接往返：8 预设的 21 关节表与根位还原回参考（四元数级一致）', () => {
    for (const id of TARGET_PRESET_IDS) {
      const ref = referenceOf(id)
      const bs = poseToBodyState(model, ref, fx.zSign)
      const out = bodyStateToPose(model, bs.x, bs.d, ref.joints, fx.zSign)
      const rootD = Math.hypot(out.root.x - ref.root.x, out.root.y - ref.root.y, out.root.z - ref.root.z)
      expect(rootD).toBeLessThan(1e-9)
      let maxEulerDeg = 0
      for (const j of Object.keys(ref.joints)) {
        for (const k of ['x', 'y', 'z'] as const) {
          const d = Math.abs(out.joints[j]![k] - ref.joints[j]![k]) * 180 / Math.PI
          maxEulerDeg = Math.max(maxEulerDeg, d)
        }
      }
      // 欧拉分量往返受分解顺序影响：表值允许 2° 内差；真正一致的是四元数表（下表）
      expect(maxEulerDeg, `${id} 欧拉分量往返`).toBeLessThan(2)
      for (const joint of model.joints) {
        const q0 = jointLocalQuat(joint.name, ref.joints, fx.zSign)
        const q1 = jointLocalQuat(joint.name, out.joints, fx.zSign)
        expect(Math.abs(q0.dot(q1)), `${id} ${joint.name} 关节四元数`).toBeGreaterThan(0.9995)
      }
      const p0 = tableQuat(ref.joints.pelvis, fx.zSign)
      const p1 = tableQuat(out.joints.pelvis, fx.zSign)
      expect(Math.abs(p0.dot(p1)), `${id} 骨盆四元数`).toBeGreaterThan(0.9995)
    }
  }, 60000)

  it('8 预设：追踪、穿深 ≤ 1mm、零失败、120 帧内落定', () => {
    for (const id of TARGET_PRESET_IDS) {
      const targets = poseTargets(id, metrics)!
      const ref = referenceOf(id)
      const adapter = new EnginePoseAdapter(model, ref, { groundY: metrics.groundY, zSign: fx.zSign })
      adapter.setIntent(ref, { targets }, true)
      let maxPen = 0
      let failures = 0
      for (let f = 0; f < 120; f++) {
        adapter.step(1 / 60, 16)
        maxPen = Math.max(maxPen, adapter.engine.stats.maxPenetration)
        failures = Math.max(failures, adapter.engine.stats.failures)
      }
      const out = adapter.read()
      const skin = measureSkin(ref, out)
      const rootD = Math.hypot(out.root.x - ref.root.x, out.root.y - ref.root.y, out.root.z - ref.root.z)
      let maxJoint = 0
      for (const j of Object.keys(ref.joints)) {
        if (j === 'clavicleL' || j === 'clavicleR' || j === 'head' || j === 'toesL' || j === 'toesR') continue
        for (const k of ['x', 'y', 'z'] as const) {
          maxJoint = Math.max(maxJoint, Math.abs(out.joints[j]![k] - ref.joints[j]![k]) * 180 / Math.PI)
        }
      }
      console.log(`ADAPTER ${id} penMaxMm=${(maxPen * 1000).toFixed(2)} penEndMm=${(adapter.engine.stats.maxPenetration * 1000).toFixed(2)} rootDmm=${(rootD * 1000).toFixed(1)} jointDeg=${maxJoint.toFixed(1)} skinMeanMm=${(skin.mean * 1000).toFixed(1)} skinMaxMm=${(skin.max * 1000).toFixed(1)} settled=${adapter.settled()} fail=${failures}`)
      expect(failures, `${id} 求解失败`).toBe(0)
      expect(maxPen, `${id} 全程穿深`).toBeLessThan(0.008)
      expect(adapter.engine.stats.maxPenetration, `${id} 末态穿深`).toBeLessThan(0.001)
      expect(adapter.settled(), `${id} 落定`).toBe(true)
      expect(rootD, `${id} 根位漂移`).toBeLessThan(0.008)
      expect(maxJoint, `${id} 关节跟踪`).toBeLessThan(6)
      expect(skin.mean, `${id} 蒙皮平均偏差`).toBeLessThan(0.015)
      expect(skin.max, `${id} 蒙皮最大偏差`).toBeLessThan(0.05)
    }
  }, 120000)

  it('确定性：同目标两个适配器 60 帧逐位一致', () => {
    const targets = poseTargets('a-pose', metrics)!
    const ref = referenceOf('a-pose')
    const a = new EnginePoseAdapter(model, ref, { groundY: metrics.groundY, zSign: fx.zSign })
    const b = new EnginePoseAdapter(model, ref, { groundY: metrics.groundY, zSign: fx.zSign })
    a.setIntent(ref, { targets }, true)
    b.setIntent(ref, { targets }, true)
    for (let f = 0; f < 60; f++) {
      a.step(1 / 60, 16)
      b.step(1 / 60, 16)
    }
    for (let i = 0; i < model.bodies.length; i++) {
      const pa = a.engine.bodies[i]!
      const pb = b.engine.bodies[i]!
      expect(pa.x.x, `体 ${i} x.x`).toBe(pb.x.x)
      expect(pa.x.y, `体 ${i} x.y`).toBe(pb.x.y)
      expect(pa.x.z, `体 ${i} x.z`).toBe(pb.x.z)
      expect(pa.d.x, `体 ${i} d.x`).toBe(pb.d.x)
      expect(pa.d.y, `体 ${i} d.y`).toBe(pb.d.y)
      expect(pa.d.z, `体 ${i} d.z`).toBe(pb.d.z)
      expect(pa.d.w, `体 ${i} d.w`).toBe(pb.d.w)
    }
    const ja = a.joints()
    const jb = b.joints()
    expect(ja).toEqual(jb)
  }, 30000)
})
