// 解剖两骨 IK 的孤立门禁（issue 010 Phase 2）。
//
// 守的是**结构性**性质，不依赖具体姿势：
//   1) 腕/踝精确落到目标（几何没被 twist / 铰链构造弄丢）；
//   2) 远端关节是纯铰链：局部旋转的轴 = 铰链轴（构造上不可能「肘往侧面折」）；
//   3) 屈曲符号来自绑定姿态：绑定姿态本身弯着 ⇒ 绕推导出的轴正转 = 继续屈；
//   4) twist 超限时重选 pole（折叠平面绕肩→目标轴转），而不是把偏差塞给肘。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  solveTwoBoneAnatomical, chainFrameOf, type ArmChain, type TwoBoneAnatomy,
} from '../src/client/mannequin/ik.ts'
import { chainFrameFromBind, signedAngleAbout } from '../src/client/mannequin/anatomy/frames.ts'

/** 造一条链：上臂沿 dir1、长 L1；前臂静息方向 dir2、长 L2（绑定姿态自带弯曲）。 */
function makeChain(dir1: THREE.Vector3, L1: number, dir2: THREE.Vector3, L2: number): ArmChain {
  return {
    shoulderPos: new THREE.Vector3(0, 1.4, 0),
    parentQuat: new THREE.Quaternion(),
    upperOffset: dir1.clone().normalize().multiplyScalar(L1),
    foreOffset: dir2.clone().normalize().multiplyScalar(L2),
  }
}

const deg = (d: number): number => (d * Math.PI) / 180

describe('解剖系推导', () => {
  it('绑定姿态弯着：铰链轴 = 上臂 × 前臂，且垂直于两根骨', () => {
    const frame = chainFrameFromBind(
      new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(0, -0.8, 0.6),
      new THREE.Vector3(0, 0, -1),
    )
    expect(frame.source).toBe('bind')
    expect(frame.bindFlex).toBeGreaterThan(deg(30))
    expect(Math.abs(frame.hinge.dot(frame.upperAxis))).toBeLessThan(1e-9)
    expect(Math.abs(frame.hinge.dot(frame.foreAxis))).toBeLessThan(1e-9)
    // 绕该轴正转 = 继续屈曲：把前臂再转 20°，与上臂的夹角应变大
    const more = frame.foreAxis.clone().applyAxisAngle(frame.hinge, deg(20))
    const before = Math.acos(frame.upperAxis.dot(frame.foreAxis))
    const after = Math.acos(frame.upperAxis.dot(more))
    expect(after).toBeGreaterThan(before)
  })

  it('绑定姿态近乎伸直：退到 landmark 兜底，屈曲方向由提示给', () => {
    const frame = chainFrameFromBind(
      new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(0, -1, 0.01),
      new THREE.Vector3(0, 0, -1),
    )
    expect(frame.source).toBe('landmark')
    // 膝：屈曲时小腿往 −z 走
    const moved = frame.upperAxis.clone().applyAxisAngle(frame.hinge, deg(30))
    expect(moved.z).toBeLessThan(-0.4)
  })
})

describe('解剖两骨 IK', () => {
  const chain = makeChain(new THREE.Vector3(0.3, -1, 0), 0.3, new THREE.Vector3(0.2, -0.8, 0.6), 0.27)
  const frame = chainFrameOf(chain, new THREE.Vector3(0, 0, 1))
  const anat = (over: Partial<TwoBoneAnatomy> = {}): TwoBoneAnatomy => ({
    hinge: frame.hinge,
    twistRange: [deg(-90), deg(90)],
    flexMax: deg(150),
    extendMax: deg(5),
    bindFlex: frame.bindFlex,
    ...over,
  })

  const targets: Array<[string, THREE.Vector3, THREE.Vector3]> = [
    ['正前方够物', new THREE.Vector3(0.1, 1.2, 0.45), new THREE.Vector3(0, 0, -1)],
    ['侧向平举', new THREE.Vector3(0.5, 1.35, 0.1), new THREE.Vector3(0, -1, 0)],
    ['头顶上举', new THREE.Vector3(0.05, 1.85, 0.1), new THREE.Vector3(1, 0, 0)],
    ['身后', new THREE.Vector3(0.1, 1.1, -0.35), new THREE.Vector3(0, 0, -1)],
  ]

  for (const [label, target, pole] of targets) {
    it(`${label}：腕精确落到目标，肘是纯铰链`, () => {
      const sol = solveTwoBoneAnatomical(chain, target, pole, anat())
      // 重建腕位置：肩 + Q_upper·(upperOffset) + Q_upper·Q_elbow·(foreOffset)
      const qUpper = sol.shoulderLocal.clone() // parentQuat = 单位阵
      const elbow = chain.shoulderPos.clone().add(chain.upperOffset.clone().applyQuaternion(qUpper))
      const wrist = elbow.clone().add(chain.foreOffset.clone().applyQuaternion(qUpper.clone().multiply(sol.elbowLocal)))
      expect(wrist.distanceTo(target), '腕到目标的距离').toBeLessThan(1e-6)
      // 肘的局部旋转轴 = 铰链轴（纯铰链；没有任何离面分量）
      const axis = new THREE.Vector3(sol.elbowLocal.x, sol.elbowLocal.y, sol.elbowLocal.z)
      const ang = 2 * Math.atan2(axis.length(), sol.elbowLocal.w)
      if (ang > 1e-6) {
        axis.normalize()
        expect(Math.abs(axis.dot(frame.hinge)), '肘旋转轴与铰链轴平行').toBeGreaterThan(1 - 1e-9)
      }
      expect(sol.hingeErr, '铰链轴与折叠平面法向的残差').toBeLessThan(1e-6)
      if (label === '侧向平举') {
        // 近乎伸直：折叠平面在几何上任意，选 twist 最小的那个（≈ 最短弧）
        expect(Math.abs(sol.twist), '伸直臂的 twist 应接近 0').toBeLessThan(deg(15))
      } else {
        // 弯着：平面由 pole 决定，不需要重选
        expect(sol.repicked, `${label} 不应重选 pole`).toBe(false)
      }
    })
  }

  it('屈曲符号与过伸：任何 pole 下都不出现反关节（肘只能绕铰链轴屈）', () => {
    const sol = solveTwoBoneAnatomical(chain, new THREE.Vector3(0.1, 1.2, 0.45), new THREE.Vector3(0, 0, -1), anat())
    expect(sol.flex).toBeGreaterThan(0)
    // pole 翻到另一侧：肩的 twist 换到另一侧来吸收（必要时重选折叠平面），
    // 肘**不会**去过伸 —— 过伸只在几何上无解时才被 extendMax 夹住。
    const back = solveTwoBoneAnatomical(chain, new THREE.Vector3(0.1, 1.2, 0.45), new THREE.Vector3(0, 0, 1), anat())
    expect(back.flex).toBeGreaterThanOrEqual(-(frame.bindFlex + deg(5)) - 1e-9)
    expect(back.hingeErr).toBeLessThan(1e-6)
    // 反向 pole 需要的 twist 超出区间 ⇒ 必然重选折叠平面，且落到 twist 最小的可行解
    expect(back.repicked).toBe(true)
    expect(Math.abs(back.twist)).toBeLessThanOrEqual(Math.abs(sol.twist) + 1e-9)
  })

  it('twist 超限：重选 pole 后 twist 落回区间，腕仍精确到位', () => {
    // 把 twist 区间收窄到 ±10°，逼它重选折叠平面
    const narrow = anat({ twistRange: [deg(-10), deg(10)] })
    const sol = solveTwoBoneAnatomical(chain, new THREE.Vector3(0.5, 1.35, 0.1), new THREE.Vector3(0, -1, 0), narrow)
    expect(sol.repicked).toBe(true)
    expect(sol.twist).toBeGreaterThanOrEqual(deg(-10) - 1e-6)
    expect(sol.twist).toBeLessThanOrEqual(deg(10) + 1e-6)
    const qUpper = sol.shoulderLocal.clone()
    const elbow = chain.shoulderPos.clone().add(chain.upperOffset.clone().applyQuaternion(qUpper))
    const wrist = elbow.clone().add(chain.foreOffset.clone().applyQuaternion(qUpper.clone().multiply(sol.elbowLocal)))
    expect(wrist.distanceTo(new THREE.Vector3(0.5, 1.35, 0.1)), '重选 pole 后腕仍到位').toBeLessThan(1e-4)
    expect(sol.hingeErr, '铰链方向仍成立').toBeLessThan(deg(2))
  })

  it('不可达目标：夹到可达边界并如实报告', () => {
    const far = new THREE.Vector3(0, 1.4, 5)
    const sol = solveTwoBoneAnatomical(chain, far, new THREE.Vector3(0, 0, -1), anat())
    expect(sol.reached).toBe(false)
    const qUpper = sol.shoulderLocal.clone()
    const elbow = chain.shoulderPos.clone().add(chain.upperOffset.clone().applyQuaternion(qUpper))
    const wrist = elbow.clone().add(chain.foreOffset.clone().applyQuaternion(qUpper.clone().multiply(sol.elbowLocal)))
    // 落在可达边界上（肩到腕距离 = L1 + L2）
    expect(wrist.distanceTo(chain.shoulderPos)).toBeCloseTo(chain.upperOffset.length() + chain.foreOffset.length(), 3)
  })

  it('带符号夹角：绕轴正转 = 正角', () => {
    const a = new THREE.Vector3(1, 0, 0)
    const b = new THREE.Vector3(0, 1, 0)
    expect(signedAngleAbout(a, b, new THREE.Vector3(0, 0, 1))).toBeCloseTo(Math.PI / 2, 9)
    expect(signedAngleAbout(b, a, new THREE.Vector3(0, 0, 1))).toBeCloseTo(-Math.PI / 2, 9)
  })
})
