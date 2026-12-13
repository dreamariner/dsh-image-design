// 腕的两条量具门禁（2026-12-11 审查发现的两处错误）：
//
//   1) `swingTwist` 的 twist 角读的是**被改写后**的 `src.w`：函数里先 `src.multiply(...)`
//      算出 swing（就地改写了 src），再用 `src.w` 算 twistDeg ⇒ 拿到的是 swing 的 w。
//      前臂旋前旋后的搬移量因此一直是错的（实测 40° 的 twist 读成 37.8°）。
//   2) `clampWristPose` 的总折角兜底把「角度」当「余弦」减：`clamped − fd·(total − totalMax)`
//      再归一化，cos(total) 被减成负数之后夹角反而变大（实测 75° 的输入被夹成 105°）。
//
// 两条都是纯函数，直接按解析值断言。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { swingTwist } from '../src/client/mannequin/ik.ts'
import { clampWristPose, WRIST_LIMITS } from '../src/client/mannequin/solver.ts'

const deg = (d: number): number => (d * Math.PI) / 180

describe('swing-twist 分解', () => {
  it('纯 twist：twistDeg = 绕轴角，swing = 单位', () => {
    const axis = new THREE.Vector3(0, 1, 0)
    const q = new THREE.Quaternion().setFromAxisAngle(axis, deg(40))
    const r = swingTwist(q, axis)
    expect(r.twistDeg).toBeCloseTo(40, 6)
    expect(r.swing.angleTo(new THREE.Quaternion())).toBeLessThan(1e-9)
  })

  it('纯 swing（绕垂直于轴的方向转）：twistDeg = 0', () => {
    const axis = new THREE.Vector3(0, 1, 0)
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), deg(30))
    const r = swingTwist(q, axis)
    expect(Math.abs(r.twistDeg)).toBeLessThan(1e-6)
  })

  it('swing + twist 复合：twistDeg 必须是 twist 那一段（不是被改写后的 swing.w 算出来的）', () => {
    const axis = new THREE.Vector3(0, 1, 0)
    const swing = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), deg(30))
    const twist = new THREE.Quaternion().setFromAxisAngle(axis, deg(40))
    const q = swing.clone().multiply(twist) // 先 twist 后 swing
    const r = swingTwist(q, axis)
    // 旧实现读被改写的 src.w：2·atan2(d, cos15°) = 37.8°，这里必须是 40°
    expect(r.twistDeg).toBeCloseTo(40, 6)
    // 分解可重组：swing × twist = q
    const back = r.swing.clone().multiply(r.twist)
    expect(back.angleTo(q)).toBeLessThan(1e-6)
  })

  it('q 与 −q 是同一个旋转：twist 角不随双覆盖翻号', () => {
    const axis = new THREE.Vector3(0, 0, 1)
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), deg(25))
      .multiply(new THREE.Quaternion().setFromAxisAngle(axis, deg(-35)))
    const neg = new THREE.Quaternion(-q.x, -q.y, -q.z, -q.w)
    expect(swingTwist(neg, axis).twistDeg).toBeCloseTo(swingTwist(q, axis).twistDeg, 6)
  })
})

describe('腕姿态夹取', () => {
  const foreDir = new THREE.Vector3(0, -1, 0)
  const palmNormal = new THREE.Vector3(0, 0, 1)

  it('per-axis 上限内的姿态原样返回', () => {
    const f = new THREE.Vector3(0, -1, 0).applyAxisAngle(new THREE.Vector3(1, 0, 0), deg(-20))
    const out = clampWristPose(f, foreDir, palmNormal)
    expect(out.angleTo(f.clone().normalize())).toBeLessThan(1e-9)
  })

  it('总折角兜底：夹完的总夹角 ≤ totalMaxDeg（越夹越大是 bug）', () => {
    // 按夹取自己的分解口径造输入：背伸 70°（flex = −70°）+ 偏折 40°，per-axis 各自
    // 合法，合成 acos(cos70°·cos40°) = 74.8° > 45° ⇒ 只有总折角兜底能管住它。
    const flexDir = palmNormal.clone() // 前臂轴 ⊥ 掌心法向 ⇒ 屈伸方向就是它
    const planeN = new THREE.Vector3().crossVectors(foreDir, flexDir).normalize()
    const flex = deg(-70)
    const dev = deg(40)
    const f = foreDir.clone().multiplyScalar(Math.cos(flex) * Math.cos(dev))
      .addScaledVector(flexDir, Math.sin(flex) * Math.cos(dev))
      .addScaledVector(planeN, Math.sin(dev))
      .normalize()
    const total = (f.angleTo(foreDir) * 180) / Math.PI
    expect(total).toBeGreaterThan(WRIST_LIMITS.totalMaxDeg + 20)
    const out = clampWristPose(f, foreDir, palmNormal)
    const after = (out.angleTo(foreDir) * 180) / Math.PI
    // 旧实现：74.8° → 105°（把弧度当余弦减，cos 被减成负数）
    expect(after).toBeLessThanOrEqual(WRIST_LIMITS.totalMaxDeg + 1e-6)
    // 压到上限而不是把整个手轴拽回前臂轴
    expect(after).toBeGreaterThan(WRIST_LIMITS.totalMaxDeg - 1)
    // 夹取在同一旋转平面内：手轴仍落在「前臂轴 + 原手轴」张成的平面里
    const planeOfF = new THREE.Vector3().crossVectors(foreDir, f).normalize()
    expect(Math.abs(out.dot(planeOfF))).toBeLessThan(1e-6)
  })

  it('没有掌法向时退化成夹总夹角（同样不许越夹越大）', () => {
    const f = new THREE.Vector3(0, -1, 0).applyAxisAngle(new THREE.Vector3(1, 0, 0), deg(-80))
    const out = clampWristPose(f, foreDir, null)
    const after = out.angleTo(foreDir) * 180 / Math.PI
    expect(after).toBeLessThanOrEqual(WRIST_LIMITS.flexionMaxDeg + 1e-6)
  })
})
