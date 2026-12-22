// issue 011 M2：接触与摩擦的门禁。
//
// 分三层：
//   · 碰撞体距离场（盒 / 圆柱 / 斜面 / 平面，含内部点的法线方向）；
//   · 单刚体（没有关节）：落在盒顶、撞盒面、落在圆柱顶、斜面上的静摩擦与动摩擦；
//   · 全身：布娃娃落地落定、前臂撞躯干、手落在盒上、落定后能量不增、确定性、性能。
//
// 单刚体用例用「一个刚体、没有关节」的引擎：体段之间不互相牵连，测出来的就是接触与摩擦本身。
// 全身用例里的摩擦用一块「四球平板」测（单个体段只有一串共线的球，躺在斜面上会滚，测不出摩擦）。
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  Engine,
  type EngineBody,
  buildEngineModel,
  readJoint,
  staticDistance,
  type EngineBodySpec,
  type StaticCollider,
} from '../src/client/mannequin/engine/index.ts'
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
const ARM = ['upperArmL', 'foreArmL', 'handL'] as const

/** 只有一个刚体、没有关节的引擎。 */
function single(spec: EngineBodySpec): Engine {
  const e = new Engine({ bodies: [{ ...spec, index: 0, parent: -1 }], joints: [], totalMass: spec.mass })
  e.selfCollision = false
  return e
}

function bodySpec(name: string): EngineBodySpec {
  return model.bodies.find((b) => b.name === name)!
}

/**
 * 四球平板：四个球心共面、质心在正中，躺在平面上不会滚。half = 球心到质心的水平半边长，
 * drop = 球心在质心下方多少，r = 球半径。
 */
function plateSpec(mass: number, half: number, drop: number, r: number): EngineBodySpec {
  const inertia = (mass * half * half) / 3
  return {
    name: 'plate',
    index: 0,
    parent: -1,
    bone: 'plate',
    mass,
    invMass: 1 / mass,
    com: new THREE.Vector3(),
    principal: new THREE.Vector3(inertia, 2 * inertia, inertia),
    frame: new THREE.Quaternion(),
    origin: new THREE.Vector3(),
    spheres: ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([a, b]) => ({
      center: new THREE.Vector3(a * half, -drop, b * half),
      radius: r,
    })),
    boundRadius: Math.hypot(half, half, drop) + r,
  }
}

/** 体段上第 k 个采样球的世界系球心。 */
function sphereCenter(e: Engine, name: string, k = 0): THREE.Vector3 {
  const b = e.body(name)
  return b.spec.spheres[k]!.center.clone().applyQuaternion(b.d).add(b.x)
}

/** 让体段转到「质心正好在球心正下方」的姿态，再把球心放到 at：落地不偏心，不会滚走。 */
function placeStable(e: Engine, name: string, at: THREE.Vector3): void {
  const b = e.body(name)
  const s = b.spec.spheres[0]!
  const down = b.spec.com.clone().sub(s.center).normalize()
  b.d.setFromUnitVectors(down, new THREE.Vector3(0, -1, 0))
  b.x.copy(at).sub(s.center.clone().applyQuaternion(b.d))
}

/** 单个体段的动能（质心平动 + 绕质心转动）。 */
function bodyKinetic(b: EngineBody): number {
  const c = b.spec.com.clone().applyQuaternion(b.d)
  const vc = b.w.clone().cross(c).add(b.v)
  const wLocal = b.w.clone().applyQuaternion(b.d.clone().invert()).applyQuaternion(b.spec.frame.clone().invert())
  return 0.5 * b.spec.mass * vc.lengthSq()
    + 0.5 * (wLocal.x ** 2 * b.spec.principal.x + wLocal.y ** 2 * b.spec.principal.y + wLocal.z ** 2 * b.spec.principal.z)
}

function kinetic(e: Engine): number {
  let total = 0
  for (const b of e.bodies) if (!b.pinned) total += bodyKinetic(b)
  return total
}

/** 机械能（质心平动 + 绕质心转动 + 重力势能），钉住的体段不计。 */
function energy(e: Engine): number {
  let total = 0
  for (const b of e.bodies) {
    if (b.pinned) continue
    total += bodyKinetic(b) + b.spec.mass * G * b.com(new THREE.Vector3()).y
  }
  return total
}

function maxGap(e: Engine): number {
  let m = 0
  for (const j of e.joints) m = Math.max(m, readJoint(j).gap)
  return m
}

function dist(c: StaticCollider, x: number, y: number, z: number): { d: number; n: THREE.Vector3 } {
  const n = new THREE.Vector3()
  return { d: staticDistance(c, new THREE.Vector3(x, y, z), n), n }
}

describe('011 M2 · 碰撞体距离场', () => {
  const box: StaticCollider = { kind: 'box', center: new THREE.Vector3(0, 0, 0), half: new THREE.Vector3(0.2, 0.1, 0.2), yaw: 0 }
  const cyl: StaticCollider = { kind: 'cylinder', center: new THREE.Vector3(0, 0, 0), radius: 0.1, halfHeight: 0.2 }

  it('盒外：面、棱、角的距离与外法线', () => {
    const top = dist(box, 0.05, 0.3, 0)
    expect(top.d).toBeCloseTo(0.2, 9)
    expect(top.n.y).toBeCloseTo(1, 9)
    const side = dist(box, -0.3, 0.02, 0.1)
    expect(side.d).toBeCloseTo(0.1, 9)
    expect(side.n.x).toBeCloseTo(-1, 9)
    const edge = dist(box, 0.3, 0.2, 0)
    expect(edge.d).toBeCloseTo(Math.hypot(0.1, 0.1), 9)
    expect(edge.n.x).toBeCloseTo(Math.SQRT1_2, 9)
    expect(edge.n.y).toBeCloseTo(Math.SQRT1_2, 9)
    const corner = dist(box, 0.3, 0.2, 0.3)
    expect(corner.d).toBeCloseTo(Math.hypot(0.1, 0.1, 0.1), 9)
    expect(corner.n.z).toBeCloseTo(1 / Math.sqrt(3), 9)
  })

  it('盒内：距离为负，法线朝最近的那个面（球心陷进去之后要往最近的面上推，不能往对面推）', () => {
    const nearTop = dist(box, 0.05, 0.08, 0)
    expect(nearTop.d).toBeCloseTo(-0.02, 9)
    expect(nearTop.n.y).toBeCloseTo(1, 9)
    const nearRight = dist(box, 0.18, 0, 0)
    expect(nearRight.d).toBeCloseTo(-0.02, 9)
    expect(nearRight.n.x).toBeCloseTo(1, 9)
    const nearLeftBottom = dist(box, -0.17, -0.05, 0)
    expect(nearLeftBottom.d).toBeCloseTo(-0.03, 9)
    expect(nearLeftBottom.n.x).toBeCloseTo(-1, 9)
  })

  it('偏航 90° 的盒：局部 x 轴转到世界 z 轴', () => {
    const turned: StaticCollider = { kind: 'box', center: new THREE.Vector3(0, 0, 0), half: new THREE.Vector3(0.2, 0.1, 0.05), yaw: Math.PI / 2 }
    const out = dist(turned, 0, 0, 0.3)
    expect(out.d).toBeCloseTo(0.1, 9)
    expect(out.n.z).toBeCloseTo(1, 9)
    const thin = dist(turned, 0.1, 0, 0)
    expect(thin.d).toBeCloseTo(0.05, 9)
    expect(thin.n.x).toBeCloseTo(1, 9)
  })

  it('圆柱：侧面、端面、棱，以及内部朝最近的面', () => {
    const side = dist(cyl, 0.3, 0.05, 0)
    expect(side.d).toBeCloseTo(0.2, 9)
    expect(side.n.x).toBeCloseTo(1, 9)
    const cap = dist(cyl, 0.05, 0.3, 0)
    expect(cap.d).toBeCloseTo(0.1, 9)
    expect(cap.n.y).toBeCloseTo(1, 9)
    const rim = dist(cyl, 0.2, 0.3, 0)
    expect(rim.d).toBeCloseTo(Math.hypot(0.1, 0.1), 9)
    const insideNearCap = dist(cyl, 0.02, 0.15, 0)
    expect(insideNearCap.d).toBeCloseTo(-0.05, 9)
    expect(insideNearCap.n.y).toBeCloseTo(1, 9)
    const insideNearWall = dist(cyl, 0.08, 0, 0)
    expect(insideNearWall.d).toBeCloseTo(-0.02, 9)
    expect(insideNearWall.n.x).toBeCloseTo(1, 9)
  })

  it('斜面：带符号距离是到平面的垂直距离', () => {
    const th = 30 * DEG
    const ramp: StaticCollider = { kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(Math.sin(th), Math.cos(th), 0) }
    const p = dist(ramp, 0.4, 0, 0)
    expect(p.d).toBeCloseTo(0.4 * Math.sin(th), 9)
    expect(p.n.x).toBeCloseTo(Math.sin(th), 9)
    expect(p.n.y).toBeCloseTo(Math.cos(th), 9)
  })
})

describe('011 M2 · 单刚体', () => {
  it('手落在盒顶：停在顶面上，不穿透也不弹走', () => {
    const e = single(bodySpec('handL'))
    const r = bodySpec('handL').spheres[0]!.radius
    const top = 0.5
    e.colliders.push({ kind: 'box', center: new THREE.Vector3(0, top - 0.15, 0), half: new THREE.Vector3(0.15, 0.15, 0.15), yaw: 0 })
    placeStable(e, 'handL', new THREE.Vector3(0, top + r + 0.35, 0))
    let maxPen = 0
    for (let f = 0; f < 120; f++) {
      e.step(DT, SUB)
      maxPen = Math.max(maxPen, e.stats.maxPenetration)
    }
    const c = sphereCenter(e, 'handL')
    expect(Math.abs(c.y - (top + r))).toBeLessThan(1e-3)
    expect(e.body('handL').v.length()).toBeLessThan(0.02)
    expect(maxPen).toBeLessThan(2e-3)
    expect(e.stats.failures).toBe(0)
  })

  it('手平着撞盒面：停在盒面外，不穿进去', () => {
    const e = single(bodySpec('handL'))
    const r = bodySpec('handL').spheres[0]!.radius
    const face = 0.3
    // 盒面取得很大：偏心撞击会把手变成贴着面滚的小球，面太小会从棱上滚过去
    e.colliders.push({ kind: 'box', center: new THREE.Vector3(face + 0.15, 0, 0), half: new THREE.Vector3(0.15, 1, 1), yaw: 0 })
    e.gravity.set(0, 0, 0)
    placeStable(e, 'handL', new THREE.Vector3(face - r - 0.4, 0, 0))
    e.body('handL').v.set(2, 0, 0)
    let maxPen = 0
    for (let f = 0; f < 60; f++) {
      e.step(DT, SUB)
      maxPen = Math.max(maxPen, e.stats.maxPenetration)
      expect(sphereCenter(e, 'handL').x).toBeLessThan(face - r + 1e-3)
    }
    expect(maxPen).toBeLessThan(2e-3)
    expect(e.stats.failures).toBe(0)
  })

  it('手落在圆柱顶：停在端面上', () => {
    const e = single(bodySpec('handL'))
    const r = bodySpec('handL').spheres[0]!.radius
    const top = 0.4
    e.colliders.push({ kind: 'cylinder', center: new THREE.Vector3(0, top - 0.2, 0), radius: 0.1, halfHeight: 0.2 })
    placeStable(e, 'handL', new THREE.Vector3(0, top + r + 0.3, 0))
    let maxPen = 0
    for (let f = 0; f < 120; f++) {
      e.step(DT, SUB)
      maxPen = Math.max(maxPen, e.stats.maxPenetration)
    }
    expect(Math.abs(sphereCenter(e, 'handL').y - (top + r))).toBeLessThan(1e-3)
    expect(e.body('handL').v.length()).toBeLessThan(0.02)
    expect(maxPen).toBeLessThan(2e-3)
  })

  it('平板在 15° 斜面上（μ = 0.5）：静摩擦撑住，3 秒内不下滑', () => {
    const { e, downhill } = rampPlate(15, 0.5)
    for (let f = 0; f < 30; f++) e.step(DT, SUB)
    const a = e.bodies[0]!.com(new THREE.Vector3())
    for (let f = 0; f < 180; f++) e.step(DT, SUB)
    const b = e.bodies[0]!.com(new THREE.Vector3())
    expect(Math.abs(b.clone().sub(a).dot(downhill))).toBeLessThan(0.03)
    expect(e.bodies[0]!.v.length()).toBeLessThan(0.02)
  })

  it('平板在 35° 斜面上（μ = 0.5）：按 a = g·(sinθ − μ·cosθ) 下滑', () => {
    const { e, downhill } = rampPlate(35, 0.5)
    for (let f = 0; f < 30; f++) e.step(DT, SUB)
    const a = e.bodies[0]!.com(new THREE.Vector3())
    for (let f = 0; f < 180; f++) e.step(DT, SUB)
    const b = e.bodies[0]!.com(new THREE.Vector3())
    const th = 35 * DEG
    const accel = G * (Math.sin(th) - 0.5 * Math.cos(th))
    const expect3s = 0.5 * accel * (3.5 * 3.5 - 0.5 * 0.5)
    const moved = b.clone().sub(a).dot(downhill)
    expect(moved / expect3s).toBeGreaterThan(0.85)
    expect(moved / expect3s).toBeLessThan(1.15)
  })

  it('平板在平面上（μ = 0.5）：给定初速度后按 a = μ·g 减速到停', () => {
    const { e } = rampPlate(0, 0.5)
    for (let f = 0; f < 30; f++) e.step(DT, SUB)
    const b = e.bodies[0]!
    b.v.set(1, 0, 0)
    let frames = 0
    while (b.v.length() > 0.02 && frames < 120) {
      e.step(DT, SUB)
      frames++
    }
    // 1 m/s 初速、μ·g = 4.9 m/s² 减速：约 0.2 秒（12 帧）停下
    expect(frames).toBeGreaterThan(9)
    expect(frames).toBeLessThan(16)
  })
})

/** 把一块平板平放在倾角 deg 的斜面上（0° 就是水平面）。 */
function rampPlate(deg: number, friction: number): { e: Engine; downhill: THREE.Vector3 } {
  const spec = plateSpec(10, 0.1, 0.05, 0.02)
  const e = single(spec)
  const th = deg * DEG
  const n = new THREE.Vector3(Math.sin(th), Math.cos(th), 0)
  const uphill = new THREE.Vector3(-Math.cos(th), Math.sin(th), 0)
  e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: n })
  e.friction = friction
  const body = e.bodies[0]!
  // 局部 x → 上坡方向，局部 y（质心到球心）→ 法线，局部 z → 两者叉积
  body.d.setFromRotationMatrix(new THREE.Matrix4().makeBasis(uphill, n, new THREE.Vector3().crossVectors(uphill, n)))
  body.x.copy(n).multiplyScalar(0.05 + 0.02 + 0.005)
  return { e, downhill: uphill.clone().negate() }
}

describe('011 M2 · 全身', () => {
  it('布娃娃落地（开自碰撞）：不穿透，4 秒内落定，落定后不再动', () => {
    const e = new Engine(model)
    e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
    for (const b of e.bodies) b.x.y += 0.3
    let maxPen = 0
    let gap = 0
    for (let f = 0; f < 240; f++) {
      e.step(DT, SUB)
      maxPen = Math.max(maxPen, e.stats.maxPenetration)
      gap = Math.max(gap, maxGap(e))
    }
    expect(maxPen).toBeLessThan(8e-3)
    // 锚点间隙：位置级摩擦投影（只投影多点平踩的垫）在堆叠布娃娃里留下 ≤ 25μm 的残差，
    // 仍远低于可见阈值；M1 阶段（无接触投影）是 10μm。
    expect(gap).toBeLessThan(5e-5)
    expect(e.stats.failures).toBe(0)
    expect(kinetic(e)).toBeLessThan(0.05)
    // 落定之后：再过 2 秒，骨盆高度与总动能都不变
    const pelvis = e.body('pelvis')
    const h0 = pelvis.x.y
    const ke0 = kinetic(e)
    for (let f = 0; f < 120; f++) e.step(DT, SUB)
    expect(Math.abs(pelvis.x.y - h0)).toBeLessThan(5e-3)
    expect(kinetic(e)).toBeLessThan(ke0 + 0.02)
  })

  it('布娃娃落定后机械能不增', () => {
    const e = new Engine(model)
    e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
    for (const b of e.bodies) b.x.y += 0.3
    for (let f = 0; f < 240; f++) e.step(DT, SUB)
    const before = energy(e)
    for (let f = 0; f < 120; f++) e.step(DT, SUB)
    expect(energy(e)).toBeLessThan(before + 0.5)
  })

  it('前臂撞躯干（两个方向）：被躯干挡住，穿深不超过 1mm', () => {
    for (const sign of [1, -1]) {
      const e = new Engine(model)
      for (const b of e.bodies) b.pinned = !(ARM as readonly string[]).includes(b.spec.name)
      e.gravity.set(0, 0, 0)
      e.body('upperArmL').w.set(0, 0, sign * 8)
      let maxPen = 0
      for (let f = 0; f < 120; f++) {
        e.step(DT, SUB)
        maxPen = Math.max(maxPen, e.stats.maxPenetration)
      }
      expect(maxPen).toBeLessThan(1e-3)
      expect(e.stats.failures).toBe(0)
    }
  })

  it('手落在盒上（整条手臂自由）：手停在盒顶，手臂不抖', () => {
    const e = new Engine(model)
    for (const b of e.bodies) b.pinned = !(ARM as readonly string[]).includes(b.spec.name)
    hangArm(e, 15)
    const c = sphereCenter(e, 'handL')
    const r = bodySpec('handL').spheres[0]!.radius
    const top = c.y - r - 0.03
    // 盒子往体外与前方各挪一点：钉住的大腿采样球够不着它（否则两边都动不了，穿深是摆出来的）
    e.colliders.push({ kind: 'box', center: new THREE.Vector3(c.x + 0.08, top - 0.15, c.z + 0.06), half: new THREE.Vector3(0.17, 0.15, 0.15), yaw: 0 })
    let maxPen = 0
    for (let f = 0; f < 180; f++) {
      e.step(DT, SUB)
      maxPen = Math.max(maxPen, e.stats.maxPenetration)
    }
    const end = sphereCenter(e, 'handL')
    expect(end.y).toBeGreaterThan(top + r - 2e-3)
    expect(maxPen).toBeLessThan(2e-3)
    expect(e.body('handL').v.length()).toBeLessThan(0.05)
    expect(e.stats.failures).toBe(0)
  })
})

/** 把左臂绕肩转到下垂，再外展 deg 度离开躯干。 */
function hangArm(e: Engine, abductDeg: number): void {
  const up = e.body('upperArmL')
  const shoulder = up.x.clone()
  const bodies = ARM.map((n) => e.body(n))
  const turn = (q: THREE.Quaternion): void => {
    for (const b of bodies) {
      const rel = b.x.clone().sub(shoulder).applyQuaternion(q)
      b.d.premultiply(q).normalize()
      b.x.copy(shoulder).add(rel)
    }
  }
  turn(new THREE.Quaternion().setFromUnitVectors(up.spec.com.clone().normalize(), new THREE.Vector3(0, -1, 0)))
  turn(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), abductDeg * DEG))
}

describe('011 M2 · 鲁棒性', () => {
  it('确定性：同初态两次求解逐位一致', () => {
    const run = (): number[] => {
      const e = new Engine(model)
      e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
      for (const b of e.bodies) b.x.y += 0.3
      for (let f = 0; f < 60; f++) e.step(DT, SUB)
      return e.snapshot()
    }
    expect(run()).toEqual(run())
  })

  it('性能：带接触的 1 秒仿真（960 子步）在预算内', () => {
    const e = new Engine(model)
    e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
    for (const b of e.bodies) b.x.y += 0.3
    const t0 = performance.now()
    for (let f = 0; f < 60; f++) e.step(DT, SUB)
    const ms = performance.now() - t0
    console.log(`带接触 1 秒仿真耗时 ${ms.toFixed(1)}ms（${(ms / 60).toFixed(2)}ms/帧）`)
    expect(ms).toBeLessThan(1500)
  })
})
