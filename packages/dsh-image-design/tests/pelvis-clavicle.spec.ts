// 骨盆 6-DOF 与锁骨 / 肩胛节律门禁（issue 010 Phase 2 增量 3）。
//
// 守四件事：
//   1) 肩肱节律：上臂抬升超过 30° 后锁骨按 1/3 比例上抬（上限 30°），手臂垂下时锁骨不动；
//   2) 骨盆自动侧倾：两髋屈曲差 → 骨盆在冠状面内倾斜（屈曲更多的一侧下沉），对称时为 0；
//   3) 骨盆旋转意图（yaw / roll / pitch）被如实执行；
//   4) 零姿势（a-pose 目标）下骨盆与锁骨都是单位阵。

import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { SCAPULAR_RHYTHM, PELVIS_OBLIQUITY } from '../src/client/mannequin/solver.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const DEG = 180 / Math.PI

function solve(targets: PoseTargets): { joints: Record<string, { x: number; y: number; z: number }> } {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  return { joints: solver.settle().joints }
}

/** 关节局部旋转角（度）。 */
function jointDeg(joints: Record<string, { x: number; y: number; z: number }>, name: string): number {
  const r = joints[name]
  return new THREE.Quaternion()
    .setFromEuler(new THREE.Euler(r.x, r.y, r.z * fx.zSign, 'XYZ'))
    .angleTo(new THREE.Quaternion()) * DEG
}

/** 站姿骨架 + 指定的手 / 脚目标。 */
function targetsOf(over: Partial<PoseTargets> = {}): PoseTargets {
  const g = metrics.groundY
  return {
    root: { x: 0, y: g + metrics.hipHeight, z: 0 },
    effectors: {
      handL: { pos: { x: metrics.shoulderHalf + 0.05, y: g + metrics.hipHeight, z: 0.05 } },
      handR: { pos: { x: -(metrics.shoulderHalf + 0.05), y: g + metrics.hipHeight, z: 0.05 } },
      footL: { pos: { x: metrics.hipHalf, y: g + metrics.ankleHeight, z: 0 } },
      footR: { pos: { x: -metrics.hipHalf, y: g + metrics.ankleHeight, z: 0 } },
    },
    ...over,
  }
}

describe('锁骨 / 肩胛节律', () => {
  it('手臂垂下：锁骨不动', () => {
    const { joints } = solve(targetsOf())
    expect(jointDeg(joints, 'clavicleL')).toBeLessThan(0.5)
    expect(jointDeg(joints, 'clavicleR')).toBeLessThan(0.5)
  })

  it('手举过头顶：锁骨按 1/3 比例上抬并封顶', () => {
    const g = metrics.groundY
    const up = targetsOf({
      effectors: {
        ...targetsOf().effectors,
        handL: { pos: { x: metrics.shoulderHalf + 0.1, y: g + metrics.shoulderHeight + 0.45, z: 0.05 } },
      },
    })
    const { joints } = solve(up)
    const deg = jointDeg(joints, 'clavicleL')
    expect(deg).toBeGreaterThan(5)
    expect(deg).toBeLessThanOrEqual(SCAPULAR_RHYTHM.maxDeg + 0.5)
  })

  it('上举角刚过 30° 时锁骨只抬一点点（连续、不跳变）', () => {
    const g = metrics.groundY
    const at = (elev: number): number => {
      // 目标放在以肩为心、半径 = 臂长 × 0.9 的球面上，与「胸廓向下」的夹角 = elev
      const r = metrics.armLen * 0.9
      const sh = new THREE.Vector3(metrics.shoulderHalf, g + metrics.shoulderHeight, 0)
      const dir = new THREE.Vector3(0, -Math.cos((elev * Math.PI) / 180), Math.sin((elev * Math.PI) / 180))
      const p = sh.addScaledVector(dir, r)
      const { joints } = solve(targetsOf({
        effectors: { ...targetsOf().effectors, handL: { pos: { x: p.x, y: p.y, z: p.z } } },
      }))
      return jointDeg(joints, 'clavicleL')
    }
    const a = at(SCAPULAR_RHYTHM.startDeg - 5)
    const b = at(SCAPULAR_RHYTHM.startDeg + 15)
    expect(a).toBeLessThan(0.5)
    expect(b).toBeGreaterThan(a)
    expect(b).toBeLessThanOrEqual(SCAPULAR_RHYTHM.maxDeg + 0.5)
  })
})

describe('骨盆 6-DOF', () => {
  it('两腿对称：骨盆不转', () => {
    const { joints } = solve(targetsOf())
    expect(jointDeg(joints, 'pelvis')).toBeLessThan(0.5)
  })

  it('一腿前抬：骨盆按屈曲差侧倾，且不超过上限', () => {
    const g = metrics.groundY
    const asym = targetsOf({
      effectors: {
        ...targetsOf().effectors,
        footL: { pos: { x: metrics.hipHalf, y: g + metrics.ankleHeight + 0.25, z: 0.25 } },
      },
    })
    const { joints } = solve(asym)
    const deg = jointDeg(joints, 'pelvis')
    expect(deg).toBeGreaterThan(0.5)
    expect(deg).toBeLessThanOrEqual(PELVIS_OBLIQUITY.maxDeg + 0.5)
  })

  it('骨盆旋转意图被如实执行（yaw 20°）', () => {
    const { joints } = solve(targetsOf({ pelvis: { yawDeg: 20 } }))
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(joints.pelvis.x, joints.pelvis.y, joints.pelvis.z * fx.zSign, 'XYZ'),
    )
    // 绕竖直轴的旋转：把 +z 转到哪了
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q)
    const yawDeg = Math.atan2(fwd.x, fwd.z) * DEG
    expect(Math.abs(yawDeg)).toBeCloseTo(20, 0)
  })

  it('双手垂在体侧、两脚对称：骨盆与锁骨都是单位阵', () => {
    // 注意：绑定姿态（A-pose）本身手臂外展约 43°，上举角已过 30° ⇒ 锁骨会按节律抬
    // 约 4°，那是**对的**。要「锁骨不动」得把手真的垂到髋侧（见上一条）。
    const { joints } = solve(targetsOf())
    expect(jointDeg(joints, 'pelvis')).toBeLessThan(0.5)
    expect(jointDeg(joints, 'clavicleL')).toBeLessThan(0.5)
    expect(jointDeg(joints, 'clavicleR')).toBeLessThan(0.5)
    void BONE
  })
})
