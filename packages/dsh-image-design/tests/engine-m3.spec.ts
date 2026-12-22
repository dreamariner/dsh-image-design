// issue 011 M3：平衡门禁。
//
// M3 的「平衡」分两层：引擎的接触、静摩擦与限位（M1 / M2）撑得住，加上这一期的三层控制：
//   · 关节驱动（速度级隐式 PD，纯力偶）；
//   · 根驱动（骨盆与支撑体段之间的力对，朝目标位置拉骨盆质心）；
//   · 平衡控制器 Balancer（把根目标按质心 / 捕获点相对支撑多边形的偏差挪一挪）。
// 站不站得住由物理决定：控制器只改根目标（意图），接触与摩擦由引擎管。
//
// 平地上站 10 秒的门禁：骨盆下沉、质心裕度、骨盆漂移、脚滑移、落定（末速）、求解不失败。
// 已知局限（写进 011）：位置级锚点投影与接触推出偶合，站立 10 秒仍有约 4cm 脚滑（静摩擦投影
// 只处理每子步 30μm 以内的慢爬，更大位移的垫不投影以免搅乱布娃娃落定）。
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  Balancer,
  Engine,
  buildEngineModel,
  capturePoint,
  planarMargin,
  supportPolygon,
  type ContactReading,
  type JointDrive,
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

const DT = 1 / 60
const SUB = 16

/** 标准站立驱动刚度（N·m/rad）。引擎不内置默认值，由调用方给；这是 M3 门禁的标准一套。 */
const KP: Record<string, number> = { hip: 3200, knee: 2400, ankle: 2400, spine: 3200, chest: 3200, neck: 800, shoulder: 1200, elbow: 640, wrist: 160 }

function meanInertia(i: number): number {
  const p = model.bodies[i]!.principal
  return (p.x + p.y + p.z) / 3
}

/** 在地上摆一个站立的引擎：落地到脚尖高 5mm，双脚支撑，关节驱动 + 根驱动 + 平衡控制器。 */
function standEngine(): { e: Engine; balancer: Balancer } {
  const e = new Engine(model)
  e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
  let sole = Infinity
  for (const b of model.bodies) if (b.name.startsWith('foot')) for (const s of b.spheres) sole = Math.min(sole, b.origin.y + s.center.y - s.radius)
  for (const b of e.bodies) b.x.y -= sole - 0.005
  const drives: JointDrive[] = model.joints.map((j) => {
    const kp = KP[j.name.replace(/[LR]$/, '')] ?? 100
    const ir = 1 / (1 / meanInertia(j.child) + 1 / meanInertia(j.parent))
    return { target: new THREE.Quaternion(), kp, kd: 2 * Math.sqrt(kp * ir) }
  })
  const root = { target: e.body('pelvis').com(new THREE.Vector3()), kp: 3000, kd: 2 * Math.sqrt(3000 * model.totalMass), support: ['footL', 'footR'] }
  e.setDrive(drives, root)
  const balancer = new Balancer(e, { support: ['footL', 'footR'], gain: 0.5, dynamic: false })
  return { e, balancer }
}

describe('011 M3 · 平衡控制器读数', () => {
  it('支撑多边形：凸包、法线、质心；边距在多边形内为正、在外为负', () => {
    const contacts: ContactReading[] = [
      { a: 'footL', b: null, gap: 0, point: [0.1, 0, -0.1], normal: [0, 1, 0] },
      { a: 'footL', b: null, gap: 0, point: [0.2, 0, -0.1], normal: [0, 1, 0] },
      { a: 'footL', b: null, gap: 0, point: [0.2, 0, 0.1], normal: [0, 1, 0] },
      { a: 'footL', b: null, gap: 0, point: [0.1, 0, 0.1], normal: [0, 1, 0] },
      { a: 'footL', b: null, gap: 0, point: [0.15, 0, 0.1], normal: [0, 1, 0] },
      // 与支撑无关的接触（悬空 / 非支撑体段）不进多边形
      { a: 'handL', b: null, gap: 0, point: [9, 9, 9], normal: [0, 1, 0] },
      { a: 'footL', b: null, gap: 0.02, point: [0.15, 0.02, 0], normal: [0, 1, 0] },
    ]
    const poly = supportPolygon(contacts, new Set(['footL', 'footR']))
    expect(poly).not.toBeNull()
    expect(poly!.points.length).toBe(4)
    expect(poly!.normal.y).toBeCloseTo(1, 9)
    expect(poly!.centroid.x).toBeCloseTo(0.15, 6)
    expect(poly!.centroid.z).toBeCloseTo(0, 6)
    const inside = new THREE.Vector3(0.15, 0, 0)
    const outside = new THREE.Vector3(0.3, 0, 0)
    expect(planarMargin(poly!, inside)).toBeCloseTo(0.05, 6)
    expect(planarMargin(poly!, outside)).toBeCloseTo(-0.1, 6)
  })

  it('接触点少于两个不算支撑面', () => {
    expect(supportPolygon([{ a: 'footL', b: null, gap: 0, point: [0, 0, 0], normal: [0, 1, 0] }], new Set(['footL']))).toBeNull()
  })

  it('捕获点 = 质心 + 质心速度 · √(h / g)', () => {
    const com = new THREE.Vector3(0, 0.9, 0)
    const vel = new THREE.Vector3(0.3, 0, -0.1)
    const cp = capturePoint(com, vel, 0.9, 9.81)
    const k = Math.sqrt(0.9 / 9.81)
    expect(cp.x).toBeCloseTo(0.3 * k, 9)
    expect(cp.z).toBeCloseTo(-0.1 * k, 9)
    expect(cp.y).toBeCloseTo(0.9, 9)
  })
})

describe('011 M3 · 平地站立', () => {
  it('站立 10 秒：骨盆不下沉，质心裕度为正，漂移与脚滑有界，落定，不失败', () => {
    const { e, balancer } = standEngine()
    const pelvis0 = e.body('pelvis').x.clone()
    const footL0 = e.body('footL').x.clone()
    const footR0 = e.body('footR').x.clone()
    const height0 = pelvis0.y
    let minMargin = Infinity
    let maxFailures = 0
    for (let f = 0; f < 600; f++) {
      e.step(DT, SUB)
      const r = balancer.update()
      if (f >= 15) minMargin = Math.min(minMargin, r.margin)
      maxFailures = Math.max(maxFailures, e.stats.failures)
    }
    const pelvis = e.body('pelvis')
    const drift = pelvis.x.clone().sub(pelvis0).setY(0).length()
    const slideL = e.body('footL').x.clone().sub(footL0).setY(0).length()
    const slideR = e.body('footR').x.clone().sub(footR0).setY(0).length()
    const vmax = Math.max(...e.bodies.map((b) => b.v.length()))
    // 骨盆高度：10 秒内下沉不到 2cm（初始有 5mm 落地落差）
    expect(height0 - pelvis.x.y).toBeLessThan(0.02)
    expect(pelvis.x.y).toBeGreaterThan(height0 - 0.02)
    // 平衡控制器读数：质心投影始终落在支撑多边形内，且最后有很大余量
    expect(minMargin).toBeGreaterThan(0)
    expect(balancer.update().margin).toBeGreaterThan(0.03)
    // 漂移与脚滑（已知局限：位置级锚点投影的切向耦合，10 秒约 4cm，门禁放到 6cm）
    expect(drift).toBeLessThan(0.05)
    expect(slideL).toBeLessThan(0.06)
    expect(slideR).toBeLessThan(0.06)
    // 落定：末速不到 0.2m/s，求解没有失败
    expect(vmax).toBeLessThan(0.2)
    expect(maxFailures).toBe(0)
  })
})

describe('011 M3 · 鲁棒性', () => {
  it('确定性：同初态两次站立 2 秒，逐位一致', () => {
    const run = (): Float64Array => {
      const { e, balancer } = standEngine()
      for (let f = 0; f < 120; f++) {
        e.step(DT, SUB)
        balancer.update()
      }
      const out = new Float64Array(e.bodies.length * 7)
      e.bodies.forEach((b, i) => {
        out[i * 7] = b.x.x
        out[i * 7 + 1] = b.x.y
        out[i * 7 + 2] = b.x.z
        out[i * 7 + 3] = b.d.x
        out[i * 7 + 4] = b.d.y
        out[i * 7 + 5] = b.d.z
        out[i * 7 + 6] = b.d.w
      })
      return out
    }
    const a = run()
    const b = run()
    for (let i = 0; i < a.length; i++) expect(a[i]).toBe(b[i])
  })

  it('性能：站立 1 秒（960 子步，带驱动、接触与静摩擦）在预算内', () => {
    const { e, balancer } = standEngine()
    const t0 = performance.now()
    for (let f = 0; f < 60; f++) {
      e.step(DT, SUB)
      balancer.update()
    }
    const ms = performance.now() - t0
    // 单独跑约 1.4s；全量测试并行跑时会被别的文件抢 CPU（实测到过 2.6s），预算留到 5s。
    expect(ms).toBeLessThan(5000)
    expect(e.stats.failures).toBe(0)
  })
})
