// 解剖约束单测（issue 009 Phase 4）：swing-twist 分解与限位夹取的数学不变量。
//
// 约束设计的关键裁定（2026-11-22，两轮坐姿实测教训）：
//   · 只夹角度、不改方向：方向由 solver 的 pole 机构治理，解剖后盾改写方向会
//     跟 pole 抢方向盘（把手从大腿锚点拽浮 112mm / 82mm）✗
//   · 铰链不能用四向锥插值：对角方向读到低上限，把合法的 150° 屈曲夹掉 ✗
// 本文件断言四件事：合规姿态恒等（不扰动）、量程夹取、半球分类、夹取幂等。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  ANATOMY_LIMITS,
  clampJointAnatomy,
  decomposeSwingTwist,
  jointComfort,
  type JointAnatomy,
} from '../src/client/mannequin/anatomy.ts'

const deg = (d: number): number => (d * Math.PI) / 180

/** 把 child 轴沿 dir 方向摆 angle 角（旋转轴 ⊥ child，与 anatomy 内部同构）。 */
function swingToward(child: THREE.Vector3, dir: THREE.Vector3, angleDeg: number): THREE.Quaternion {
  const a = deg(angleDeg)
  const newChild = child.clone().multiplyScalar(Math.cos(a))
    .addScaledVector(dir.clone().normalize(), Math.sin(a))
    .normalize()
  return new THREE.Quaternion().setFromUnitVectors(child, newChild)
}

/** swing 上叠加绕骨轴的 twist（与 clamp 的重组顺序一致：swing ∘ twist）。 */
function withTwist(swing: THREE.Quaternion, child: THREE.Vector3, twistDeg: number): THREE.Quaternion {
  return swing.multiply(new THREE.Quaternion().setFromAxisAngle(child, deg(twistDeg)))
}

/** 输出姿态里 child 轴的实际摆向（旋转轴 × 骨轴；弦方向在大摆角下反向，不能用）。 */
function swingDirOf(q: THREE.Quaternion, child: THREE.Vector3): THREE.Vector3 {
  const { swing } = decomposeSwingTwist(q, child)
  const v = new THREE.Vector3(swing.x, swing.y, swing.z).normalize()
  return v.cross(child).normalize()
}

/** 输出姿态里 child 轴偏离 bind 的摆角（度）。 */
function swingAngleOf(q: THREE.Quaternion, child: THREE.Vector3): number {
  return child.clone().applyQuaternion(q).angleTo(child) * 180 / Math.PI
}

/** 输出姿态的 twist 角（度，带符号）。 */
function twistAngleOf(q: THREE.Quaternion, child: THREE.Vector3): number {
  return decomposeSwingTwist(q, child).twistAngle * 180 / Math.PI
}

const HIP: JointAnatomy = { swing: { posZ: 120, negZ: 30, posX: 60, negX: 30 }, twist: [-45, 45] }
/** 肘的真实表：方向无关摆角帽（本骨架肘的摆向横跨 180°，不能做半球分类）。 */
const ELBOW: JointAnatomy = { swing: { posZ: 150, negZ: 150, posX: 150, negX: 150 }, twist: [-90, 90] }
const KNEE: JointAnatomy = { twist: [-25, 25], hinge: { dir: new THREE.Vector3(0, 0, -1), maxDeg: 159, antiMaxDeg: 3 } }

describe('clampJointAnatomy 球窝锥', () => {
  const child = new THREE.Vector3(0, -1, 0) // 大腿向下
  const fwd = new THREE.Vector3(0, 0, 1)
  const back = new THREE.Vector3(0, 0, -1)

  it('限位内的姿态恒等（不扰动合规解）', () => {
    const q = withTwist(swingToward(child, fwd, 60), child, 20)
    const out = clampJointAnatomy(q, child, HIP)
    expect(out.angleTo(q)).toBeLessThan(1e-9)
  })

  it('超量程沿原方向缩回锥面（前屈 150° → 120°）', () => {
    const q = swingToward(child, fwd, 150)
    const out = clampJointAnatomy(q, child, HIP)
    expect(swingAngleOf(out, child)).toBeCloseTo(120, 4)
    // 方向保持：夹取不改变摆向（只缩量）
    expect(swingDirOf(out, child).angleTo(fwd)).toBeLessThan(1e-5)
  })

  it('方向依赖限位：后伸只有 30°（50° → 30°）', () => {
    const q = swingToward(child, back, 50)
    const out = clampJointAnatomy(q, child, HIP)
    expect(swingAngleOf(out, child)).toBeCloseTo(30, 4)
    expect(swingDirOf(out, child).angleTo(back)).toBeLessThan(1e-5)
  })

  it('对角方向取邻边插值（+z 与 +x 之间 ~90°）', () => {
    const diag = new THREE.Vector3(1, 0, 1).normalize()
    const q = swingToward(child, diag, 150)
    const out = clampJointAnatomy(q, child, HIP)
    const expected = (120 + 60) / 2 // 邻边均值
    expect(swingAngleOf(out, child)).toBeCloseTo(expected, 3)
  })

  it('twist 超区间夹回（80° → 45°）', () => {
    const q = withTwist(swingToward(child, fwd, 60), child, 80)
    const out = clampJointAnatomy(q, child, HIP)
    expect(twistAngleOf(out, child)).toBeCloseTo(45, 4)
    expect(swingAngleOf(out, child)).toBeCloseTo(60, 3) // swing 不受 twist 夹取影响
  })
})

describe('clampJointAnatomy 方向无关摆角帽（肘）', () => {
  const child = new THREE.Vector3(1, 0, 0)
  const fwd = new THREE.Vector3(0, 0, 1)
  const back = new THREE.Vector3(0, 0, -1)

  it('任意方向 100° 都不扰动', () => {
    for (const dir of [fwd, back, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)]) {
      const q = swingToward(child, dir, 100)
      const out = clampJointAnatomy(q, child, ELBOW)
      expect(out.angleTo(q)).toBeLessThan(1e-6)
    }
  })

  it('任意方向超 150° 都夹到 150°（方向不变）', () => {
    // 方向必须 ⊥ 骨轴（swingToward 的构造前提）
    for (const dir of [fwd, back, new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 1).normalize()]) {
      const q = swingToward(child, dir, 170)
      const out = clampJointAnatomy(q, child, ELBOW)
      expect(swingAngleOf(out, child)).toBeCloseTo(150, 3)
      expect(swingDirOf(out, child).angleTo(dir)).toBeLessThan(1e-5)
    }
  })
})

describe('clampJointAnatomy 铰链半球（膝）', () => {
  const fwd = new THREE.Vector3(0, 0, 1)
  const back = new THREE.Vector3(0, 0, -1)

  it('屈曲半球内不扰动（150° ≤ 159°）', () => {
    const shin = new THREE.Vector3(0, -1, 0)
    const q = swingToward(shin, back, 150)
    const out = clampJointAnatomy(q, shin, KNEE)
    expect(out.angleTo(q)).toBeLessThan(1e-6)
  })

  it('屈曲超量程夹到 maxDeg（170° → 159°，方向不变）', () => {
    const shin = new THREE.Vector3(0, -1, 0)
    const q = swingToward(shin, back, 170)
    const out = clampJointAnatomy(q, shin, KNEE)
    expect(swingAngleOf(out, shin)).toBeCloseTo(159, 3)
    expect(swingDirOf(out, shin).angleTo(back)).toBeLessThan(1e-5)
  })

  it('过伸半球用 antiMaxDeg（反折 10° → 3°）', () => {
    const shin = new THREE.Vector3(0, -1, 0)
    const q = swingToward(shin, fwd, 10)
    const out = clampJointAnatomy(q, shin, KNEE)
    expect(swingAngleOf(out, shin)).toBeCloseTo(3, 3)
    expect(swingDirOf(out, shin).angleTo(fwd)).toBeLessThan(1e-5)
  })
})

describe('全关节表的不变量', () => {
  // 线性同余伪随机（固定种子，确定性回归）
  let seed = 0x9e3779b9
  const rand = (): number => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const randomQuat = (): THREE.Quaternion =>
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rand() * 6.28 - 3.14, rand() * 6.28 - 3.14, rand() * 6.28 - 3.14))

  it('夹取幂等：clamp(clamp(x)) == clamp(x)（fixpoint）', () => {
    const child = new THREE.Vector3(0, -1, 0)
    for (const [name, anatomy] of Object.entries(ANATOMY_LIMITS)) {
      for (let i = 0; i < 200; i++) {
        const q = randomQuat()
        const once = clampJointAnatomy(q, child, anatomy)
        const twice = clampJointAnatomy(once, child, anatomy)
        expect(twice.angleTo(once), `${name} 第 ${i} 例`).toBeLessThan(1e-7)
      }
    }
  })

  it('夹取后的姿态必然合规（利用率 ≤ 1）', () => {
    const child = new THREE.Vector3(1, 0, 0)
    for (const [name, anatomy] of Object.entries(ANATOMY_LIMITS)) {
      for (let i = 0; i < 200; i++) {
        const q = clampJointAnatomy(randomQuat(), child, anatomy)
        const c = jointComfort(q, child, anatomy)
        expect(c.swingUtil, `${name} swing 第 ${i} 例`).toBeLessThanOrEqual(1.0001)
        expect(c.twistUtil, `${name} twist 第 ${i} 例`).toBeLessThanOrEqual(1.0001)
      }
    }
  })

  it('decomposeSwingTwist 重组恒等：swing ∘ twist 还原原姿态', () => {
    const child = new THREE.Vector3(0, 1, 0)
    for (let i = 0; i < 200; i++) {
      const q = randomQuat()
      const { swing, twistAngle } = decomposeSwingTwist(q, child)
      const re = swing.multiply(new THREE.Quaternion().setFromAxisAngle(child, twistAngle))
      expect(re.angleTo(q), `第 ${i} 例`).toBeLessThan(1e-6)
    }
  })
})
