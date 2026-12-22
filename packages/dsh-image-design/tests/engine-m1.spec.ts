// issue 011 M1：XPBD 刚体引擎（刚体 + 关节锚点 + 角限位）的门禁。
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { Engine, buildEngineModel, readJoint } from '../src/client/mannequin/engine/index.ts'
import { computeBodyMass } from '../src/client/mannequin/mass.ts'
import { loadRigFixture } from './helpers/rig-fixture.ts'
import { hostDominant } from './helpers/solver-host.ts'

const fx = loadRigFixture()
const model = (() => {
  const positions = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    positions[i * 3] = fx.position.getX(i)
    positions[i * 3 + 1] = fx.position.getY(i)
    positions[i * 3 + 2] = fx.position.getZ(i)
  }
  const mass = computeBodyMass({
    positions,
    index: fx.index,
    bodyVertexCount: fx.bodyVertexCount,
    dominantBone: (i) => hostDominant(fx, i),
    bonePos: (n) => fx.bindWorld.get(n)!,
    muscle: 0.5,
    weight: 0.5,
    heightM: 1.7,
  })
  return buildEngineModel({ segments: mass.segments, bonePos: (n) => fx.bindWorld.get(n)! })
})()

const DEG = Math.PI / 180
const DT = 1 / 60
const SUB = 16
const G = 9.81
const ALL_FREE = model.bodies.map((b) => b.name).filter((n) => n !== 'pelvis')

/** 只有 names 里的体段是自由的，其余钉在绑定位置。 */
function makeEngine(free: readonly string[]): Engine {
  const e = new Engine(model)
  for (const b of e.bodies) b.pinned = !free.includes(b.spec.name)
  // 这一组测的是关节与限位本身：自碰撞留给 M2 的门禁（tests/engine-m2.spec.ts）
  e.selfCollision = false
  return e
}

function undamped(e: Engine): Engine {
  e.jointDamping = 0
  e.linearDamping = 0
  e.angularDamping = 0
  return e
}

/** 限位用例关重力：脚没有支撑，重力会把小腿拽回去，测出来的就不是限位本身。 */
function zeroGravity(e: Engine): Engine {
  e.gravity.set(0, 0, 0)
  return e
}

/** 机械能（质心平动 + 绕质心转动 + 重力势能），钉住的体段不计。 */
function energy(e: Engine): number {
  let total = 0
  const c = new THREE.Vector3()
  const vc = new THREE.Vector3()
  for (const b of e.bodies) {
    if (b.pinned) continue
    c.copy(b.spec.com).applyQuaternion(b.d)
    vc.copy(b.w).cross(c).add(b.v)
    const wLocal = b.w.clone().applyQuaternion(b.d.clone().invert()).applyQuaternion(b.spec.frame.clone().invert())
    total += 0.5 * b.spec.mass * vc.lengthSq()
    total += 0.5 * (wLocal.x ** 2 * b.spec.principal.x + wLocal.y ** 2 * b.spec.principal.y + wLocal.z ** 2 * b.spec.principal.z)
    total += b.spec.mass * G * (b.x.y + c.y)
  }
  return total
}

function maxGap(e: Engine): number {
  let m = 0
  for (const j of e.joints) m = Math.max(m, readJoint(j).gap)
  return m
}

function maxSpeed(e: Engine): number {
  let m = 0
  for (const b of e.bodies) if (!b.pinned) m = Math.max(m, b.w.length())
  return m
}

describe('011 M1 · 引擎模型', () => {
  it('16 体段 15 关节，质量与夹具一致，绑定姿态下锚点重合', () => {
    expect(model.bodies).toHaveLength(16)
    expect(model.joints).toHaveLength(15)
    const sum = model.bodies.reduce((s, b) => s + b.mass, 0)
    expect(model.totalMass).toBeCloseTo(sum, 9)
    expect(model.totalMass).toBeGreaterThan(40)
    expect(model.totalMass).toBeLessThan(70)
    const e = makeEngine([])
    for (const j of e.joints) expect(readJoint(j).gap).toBeLessThan(1e-9)
  })

  it('膝是铰链：量程扣掉绑定折叠角 7.6°，过伸锁 3°', () => {
    const knee = model.joints.find((j) => j.name === 'kneeL')!
    expect(knee.hingeAxis).not.toBeNull()
    expect(knee.hingeRange![0] / DEG).toBeCloseTo(-10.6, 1)
    expect(knee.hingeRange![1] / DEG).toBeCloseTo(151.4, 1)
    // 肘在本骨架上仍是球窝（方向无关 150° 帽），不是铰链
    expect(model.joints.find((j) => j.name === 'elbowL')!.hingeAxis).toBeNull()
  })
})

describe('011 M1 · 积分', () => {
  it('整体自由下落：质心下落 = ½gt² + ½g·t·h（半隐式欧拉的已知偏移）', () => {
    const e = undamped(makeEngine(model.bodies.map((b) => b.name)))
    const y0 = e.centerOfMass().y
    for (let f = 0; f < 60; f++) e.step(DT, SUB)
    const t = 1
    const h = DT / SUB
    const expected = 0.5 * G * t * t + 0.5 * G * t * h
    expect(Math.abs(y0 - e.centerOfMass().y - expected)).toBeLessThan(1e-3)
  })

  it('锚点保持：躯干与左臂甩动 2 秒，关节间隙不外露', () => {
    const e = makeEngine(['abdomen', 'chest', 'head', 'upperArmL', 'foreArmL', 'handL'])
    for (const b of e.bodies) if (!b.pinned) b.w.set(1.5, 0, 0.5)
    let worst = 0
    for (let f = 0; f < 120; f++) {
      e.step(DT, SUB)
      worst = Math.max(worst, maxGap(e))
    }
    console.log(`甩动 2s 最大间隙 ${(worst * 1000).toFixed(4)}mm`)
    expect(worst).toBeLessThan(0.0005)
    expect(e.stats.failures).toBe(0)
  })

  it('机械能不增：无阻尼，从静止释放 2 秒，逐帧不高于初始值', () => {
    const e = undamped(makeEngine(ALL_FREE))
    const e0 = energy(e)
    let worst = 0
    for (let f = 0; f < 120; f++) {
      e.step(DT, SUB)
      worst = Math.max(worst, energy(e) - e0)
    }
    console.log(`无阻尼释放 2s 能量最大涨幅 ${worst.toFixed(4)}J（初始 ${e0.toFixed(1)}J）`)
    expect(worst).toBeLessThan(e0 * 1e-3)
  })
})

describe('011 M1 · 角限位', () => {
  it('膝过伸锁：反向甩腿撞上 3° 过伸锁后停住，不反弹', () => {
    const e = zeroGravity(undamped(makeEngine(['shinL', 'footL'])))
    const knee = e.joint('kneeL')
    const axis = knee.spec.hingeAxis!.clone()
    e.body('shinL').w.copy(axis).multiplyScalar(-3)
    let lowest = Infinity
    for (let f = 0; f < 60; f++) {
      e.step(DT, SUB)
      lowest = Math.min(lowest, readJoint(knee).hinge)
    }
    expect(lowest).toBeGreaterThan(knee.spec.hingeRange![0] - 0.5 * DEG)
    expect(readJoint(knee).hinge).toBeLessThan(knee.spec.hingeRange![0] + 1.0 * DEG)
    expect(readJoint(knee).hingeOff).toBeLessThan(0.5 * DEG)
  })

  it('膝屈曲上限：正向甩腿撞上 159° 上限不超', () => {
    const e = zeroGravity(undamped(makeEngine(['shinL', 'footL'])))
    const knee = e.joint('kneeL')
    e.body('shinL').w.copy(knee.spec.hingeAxis!).multiplyScalar(6)
    let highest = -Infinity
    for (let f = 0; f < 150; f++) {
      e.step(DT, SUB)
      highest = Math.max(highest, readJoint(knee).hinge)
    }
    expect(highest).toBeLessThan(knee.spec.hingeRange![1] + 0.5 * DEG)
    expect(highest).toBeGreaterThan(knee.spec.hingeRange![1] - 5 * DEG)
  })

  it('髋摆锥：前屈到 120° 停，后伸到 30° 停', () => {
    const forward = zeroGravity(undamped(makeEngine(['thighL', 'shinL', 'footL'])))
    forward.body('thighL').w.set(-10, 0, 0)
    let maxF = 0
    let utilF = 0
    for (let f = 0; f < 60; f++) {
      forward.step(DT, SUB)
      const r = readJoint(forward.joint('hipL'))
      maxF = Math.max(maxF, r.swing)
      utilF = Math.max(utilF, r.swingUtil)
    }
    expect(maxF).toBeLessThan(120.5 * DEG)
    expect(maxF).toBeGreaterThan(110 * DEG)
    expect(utilF).toBeGreaterThan(0.99)
    expect(utilF).toBeLessThan(1.001)

    const back = zeroGravity(undamped(makeEngine(['thighL', 'shinL', 'footL'])))
    back.body('thighL').w.set(10, 0, 0)
    let maxB = 0
    let utilB = 0
    for (let f = 0; f < 60; f++) {
      back.step(DT, SUB)
      const r = readJoint(back.joint('hipL'))
      maxB = Math.max(maxB, r.swing)
      utilB = Math.max(utilB, r.swingUtil)
    }
    // 摆锥限位随方向变（后伸 30°、外展 60°，中间插值）。撞上限位后大腿沿锥面滑向宽的一侧，绝对
    // 摆角会超过 30°（实测 32.7°），所以该卡的是利用率：必须撞上限位、且任何一帧都不越限。
    expect(utilB).toBeGreaterThan(0.99)
    expect(utilB).toBeLessThan(1.001)
    expect(maxB).toBeGreaterThan(25 * DEG)
  })

  it('肘扭转：绕前臂轴甩到 90° 停', () => {
    const e = zeroGravity(undamped(makeEngine(['foreArmL', 'handL'])))
    const elbow = e.joint('elbowL')
    e.body('foreArmL').w.copy(elbow.spec.childAxis).multiplyScalar(10)
    let maxT = 0
    for (let f = 0; f < 60; f++) {
      e.step(DT, SUB)
      maxT = Math.max(maxT, Math.abs(readJoint(elbow).twist))
    }
    expect(maxT).toBeLessThan(90.5 * DEG)
    expect(maxT).toBeGreaterThan(85 * DEG)
  })

  it('全身静止释放 4 秒：没有关节越过解剖限位', () => {
    const e = makeEngine(ALL_FREE)
    let worstUtil = 0
    let worstGap = 0
    for (let f = 0; f < 240; f++) {
      e.step(DT, SUB)
      for (const j of e.joints) {
        const r = readJoint(j)
        worstUtil = Math.max(worstUtil, r.swingUtil, r.twistUtil)
        if (j.spec.hingeRange !== null) {
          worstUtil = Math.max(worstUtil, 1 + Math.max(j.spec.hingeRange[0] - r.hinge, r.hinge - j.spec.hingeRange[1]) / (159 * DEG))
        }
      }
      worstGap = Math.max(worstGap, maxGap(e))
    }
    console.log(`静止释放 4s 限位利用率最大 ${worstUtil.toFixed(4)}  最大间隙 ${(worstGap * 1000).toFixed(4)}mm`)
    expect(worstUtil).toBeLessThan(1.005)
    expect(worstGap).toBeLessThan(0.0005)
  })
})

describe('011 M1 · 鲁棒性', () => {
  it('强扰动 4 秒：间隙、角速度、能量都有界，求解不失败', () => {
    const e = makeEngine(ALL_FREE)
    for (const b of e.bodies) if (!b.pinned) b.w.set(2, -1.5, 1)
    const e0 = energy(e)
    let worstGap = 0
    let worstSpeed = 0
    let worstEnergy = 0
    for (let f = 0; f < 240; f++) {
      e.step(DT, SUB)
      worstGap = Math.max(worstGap, maxGap(e))
      worstSpeed = Math.max(worstSpeed, maxSpeed(e))
      worstEnergy = Math.max(worstEnergy, energy(e) - e0)
      for (const b of e.bodies) expect(Number.isFinite(b.x.x + b.d.w + b.v.y + b.w.z)).toBe(true)
    }
    console.log(`强扰动 4s 最大间隙 ${(worstGap * 1000).toFixed(4)}mm  最大角速度 ${worstSpeed.toFixed(1)}rad/s  能量最大涨幅 ${worstEnergy.toFixed(3)}J  截断 ${e.stats.clampedLinear}/${e.stats.clampedAngular}  轮数 ${e.stats.rounds}`)
    expect(e.stats.failures).toBe(0)
    expect(worstGap).toBeLessThan(0.0025)
    expect(worstSpeed).toBeLessThanOrEqual(80 + 1e-6)
    expect(worstEnergy).toBeLessThan(e0 * 0.01)
  })

  it('确定性：同初态两次求解逐位一致', () => {
    const run = (): number[] => {
      const e = makeEngine(ALL_FREE)
      for (const b of e.bodies) if (!b.pinned) b.w.set(0.7, -0.3, 0.2)
      for (let f = 0; f < 60; f++) e.step(DT, SUB)
      return e.snapshot()
    }
    const a = run()
    const b = run()
    expect(a).toHaveLength(16 * 13)
    for (let i = 0; i < a.length; i++) expect(a[i]).toBe(b[i])
  })

  it('性能：1 秒仿真（960 子步）在预算内', () => {
    const e = makeEngine(ALL_FREE)
    for (const b of e.bodies) if (!b.pinned) b.w.set(1, 0, 0.5)
    const t0 = performance.now()
    for (let f = 0; f < 60; f++) e.step(DT, SUB)
    const ms = performance.now() - t0
    console.log(`1 秒仿真耗时 ${ms.toFixed(1)}ms（${(ms / 60).toFixed(2)}ms/帧）`)
    expect(ms).toBeLessThan(1500)
  })
})
