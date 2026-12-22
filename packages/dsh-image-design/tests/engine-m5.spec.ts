// issue 011 M5：引擎级验收门禁（斜面、单脚站立、椅子坐、推一把）。
//
// 这几条对应 011 验收标准里的物理行为：站不站得住由物理决定（接触、摩擦、限位、驱动），
// 平衡控制器只改根目标（意图）。门槛的绝对读数与接触球口径一致，接进求解器后由 M5 适配层
// 统一重标。
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { Balancer, Engine, buildEngineModel, type JointDrive } from '../src/client/mannequin/engine/index.ts'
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
const KP: Record<string, number> = { hip: 3200, knee: 2400, ankle: 2400, spine: 3200, chest: 3200, neck: 800, shoulder: 1200, elbow: 640, wrist: 160 }

function meanInertia(i: number): number {
  const p = model.bodies[i]!.principal
  return (p.x + p.y + p.z) / 3
}

function critical(kp: number, joint: number): number {
  const j = model.joints[joint]!
  const ir = 1 / (1 / meanInertia(j.child) + 1 / meanInertia(j.parent))
  return 2 * Math.sqrt(kp * ir)
}

/** 绕关节锚点旋转一组体段（预摆姿势用，锚点不动）。 */
function turnGroup(e: Engine, names: readonly string[], anchor: THREE.Vector3, q: THREE.Quaternion): void {
  for (const name of names) {
    const b = e.body(name)
    const rel = b.x.clone().sub(anchor).applyQuaternion(q)
    b.d.premultiply(q).normalize()
    b.x.copy(anchor).add(rel)
  }
}

/** 把当前相对旋转当驱动目标（保持预摆姿势）。 */
function holdPoseDrives(e: Engine): JointDrive[] {
  return model.joints.map((j, idx) => {
    const kp = KP[j.name.replace(/[LR]$/, '')] ?? 100
    const jt = e.joints[idx]!
    const target = jt.parent.d.clone().invert().multiply(jt.child.d)
    return { target, kp, kd: critical(kp, idx) }
  })
}

/** 脚底最低点离给定法线的支撑面的间隙。 */
function lowestFootGap(e: Engine, normal = new THREE.Vector3(0, 1, 0)): number {
  let gap = Infinity
  for (const side of ['L', 'R']) {
    const fb = e.body(`foot${side}`)
    for (const s of fb.spec.spheres) {
      const c = s.center.clone().applyQuaternion(fb.d).add(fb.x)
      gap = Math.min(gap, c.dot(normal) - s.radius)
    }
  }
  return gap
}

/** 平地把两只脚放到离地 0.2mm，装上关节驱动与双脚根驱动 + 平衡控制器。 */
function standFlat(friction = 0.6, dynamic = false): { e: Engine; balancer: Balancer } {
  const e = new Engine(model)
  e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
  e.friction = friction
  const drop = lowestFootGap(e) - 0.0002
  for (const b of e.bodies) b.x.y -= drop
  const drives = model.joints.map((j, idx) => {
    const kp = KP[j.name.replace(/[LR]$/, '')] ?? 100
    return { target: new THREE.Quaternion(), kp, kd: critical(kp, idx) }
  })
  const root = {
    target: e.body('pelvis').com(new THREE.Vector3()),
    kp: 3000,
    kd: 2 * Math.sqrt(3000 * model.totalMass),
    support: ['footL', 'footR'],
  }
  e.setDrive(drives, root)
  const balancer = new Balancer(e, { support: ['footL', 'footR'], gain: 0.5, dynamic })
  return { e, balancer }
}

describe('011 M5 · 斜面', () => {
  it('15° 与 30° 站得住，35° 站不住（μ = 0.68，由摩擦锥与重力得出）', () => {
    const run = (deg: number): { downhill: number; minMargin: number; drop: number; failures: number } => {
      const e = new Engine(model)
      const th = deg * DEG
      const normal = new THREE.Vector3(0, Math.cos(th), Math.sin(th))
      const downhill = new THREE.Vector3(0, -Math.sin(th), Math.cos(th))
      e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal })
      e.friction = 0.68
      // 身体竖直；脚绕踝转 th 度让脚底与坡面平行（踝背屈），踝驱动目标同步给这个旋转
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), th)
      for (const name of ['footL', 'footR']) e.body(name).d.copy(q)
      const gap = lowestFootGap(e, normal)
      for (const b of e.bodies) b.x.addScaledVector(normal, 0.0002 - gap)
      const drives: JointDrive[] = model.joints.map((j, idx) => {
        const kp = KP[j.name.replace(/[LR]$/, '')] ?? 100
        return { target: j.name.startsWith('ankle') ? q.clone() : new THREE.Quaternion(), kp, kd: critical(kp, idx) }
      })
      const root = {
        target: e.body('pelvis').com(new THREE.Vector3()),
        kp: 3000,
        kd: 2 * Math.sqrt(3000 * model.totalMass),
        support: ['footL', 'footR'],
      }
      e.setDrive(drives, root)
      const balancer = new Balancer(e, { support: ['footL', 'footR'], gain: 0.5, dynamic: false })
      const com0 = e.centerOfMass(new THREE.Vector3())
      let minMargin = Infinity
      let failures = 0
      for (let f = 0; f < 180; f++) {
        e.step(DT, SUB)
        const r = balancer.update()
        if (f >= 15) minMargin = Math.min(minMargin, r.margin)
        failures = Math.max(failures, e.stats.failures)
      }
      const com = e.centerOfMass(new THREE.Vector3())
      return { downhill: com.clone().sub(com0).dot(downhill), minMargin, drop: com0.y - com.y, failures }
    }
    for (const deg of [15, 30]) {
      const r = run(deg)
      expect(r.failures).toBe(0)
      expect(r.downhill).toBeLessThan(0.15)
      expect(r.minMargin).toBeGreaterThan(0.02)
    }
    const steep = run(35)
    expect(steep.failures).toBe(0)
    // 35° 的 tan 超过 μ：摩擦锥撑不住，整个人沿坡滑下去（3 秒滑出 > 0.5m 且明显下降；
    // 支撑脚与身体一起滑，质心仍落在滑动脚的支撑多边形内，所以这里用滑移距离和下降量判，
    // 不用 minMargin < 0：速度级主动集修好后实测 downhill 1.68m、drop 0.97m、minMargin +0.085m）。
    expect(steep.downhill).toBeGreaterThan(0.5)
    expect(steep.drop).toBeGreaterThan(0.2)
  })
})

describe('011 M5 · 单脚站立', () => {
  it('左脚单支撑 4 秒：质心裕度为正，右脚离地，不失败', () => {
    const e = new Engine(model)
    e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
    e.selfCollision = false
    // 左腿内收 15° 把脚移到重心下方，脚底绕踝反向转回水平；右腿外展 35° + 膝屈 75° + 踝跖屈抬起
    const zNeg = new THREE.Vector3(0, 0, -1)
    turnGroup(e, ['thighL', 'shinL', 'footL'], e.body('thighL').x.clone(), new THREE.Quaternion().setFromAxisAngle(zNeg, 15 * DEG))
    turnGroup(e, ['footL'], e.body('footL').x.clone(), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 15 * DEG))
    turnGroup(e, ['thighR', 'shinR', 'footR'], e.body('thighR').x.clone(), new THREE.Quaternion().setFromAxisAngle(zNeg, -35 * DEG))
    const kneeR = e.joint('kneeR')
    turnGroup(e, ['shinR', 'footR'], e.body('shinR').x.clone(), new THREE.Quaternion().setFromAxisAngle(kneeR.spec.hingeAxis!.clone().normalize(), 75 * DEG))
    turnGroup(e, ['footR'], e.body('footR').x.clone(), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -20 * DEG))
    const drop = lowestFootGap(e) - 0.0002
    for (const b of e.bodies) b.x.y -= drop
    e.setDrive(holdPoseDrives(e), {
      target: e.body('pelvis').com(new THREE.Vector3()),
      kp: 3000,
      kd: 2 * Math.sqrt(3000 * model.totalMass),
      support: ['footL'],
    })
    const balancer = new Balancer(e, { support: ['footL'], gain: 0.5, dynamic: false })
    const com0 = e.centerOfMass(new THREE.Vector3())
    const pelvisY0 = e.body('pelvis').x.y
    let minMargin = Infinity
    let maxFailures = 0
    let rightTouched = false
    for (let f = 0; f < 240; f++) {
      e.step(DT, SUB)
      const r = balancer.update()
      if (f >= 15) minMargin = Math.min(minMargin, r.margin)
      maxFailures = Math.max(maxFailures, e.stats.failures)
      if (e.contacts().some((c) => c.a === 'footR')) rightTouched = true
    }
    const com = e.centerOfMass(new THREE.Vector3())
    const drift = Math.hypot(com.x - com0.x, com.z - com0.z)
    expect(maxFailures).toBe(0)
    expect(rightTouched).toBe(false)
    expect(minMargin).toBeGreaterThan(0.005)
    expect(drift).toBeLessThan(0.06)
    expect(pelvisY0 - e.body('pelvis').x.y).toBeLessThan(0.02)
  })
})

describe('011 M5 · 椅子坐', () => {
  it('坐进椅子 3 秒：臀底落在座面上，双脚落地，不失败', () => {
    const e = new Engine(model)
    e.colliders.push({ kind: 'plane', point: new THREE.Vector3(0, 0, 0), normal: new THREE.Vector3(0, 1, 0) })
    e.selfCollision = false
    // 双腿前屈 90°（大腿水平向前），膝屈 90°（小腿竖直向下），脚底放平
    for (const side of ['L', 'R'] as const) {
      const qHip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -90 * DEG)
      turnGroup(e, [`thigh${side}`, `shin${side}`, `foot${side}`], e.body(`thigh${side}`).x.clone(), qHip)
      const knee = e.joint(`knee${side}`)
      const axis = knee.spec.hingeAxis!.clone().applyQuaternion(qHip).normalize()
      turnGroup(e, [`shin${side}`, `foot${side}`], e.body(`shin${side}`).x.clone(), new THREE.Quaternion().setFromAxisAngle(axis, 90 * DEG))
      const foot = e.body(`foot${side}`)
      turnGroup(e, [`foot${side}`], foot.x.clone(), foot.d.clone().invert())
    }
    const drop = lowestFootGap(e) - 0.0002
    for (const b of e.bodies) b.x.y -= drop
    const pelvis = e.body('pelvis')
    const sphere = pelvis.spec.spheres[0]!
    const butt = sphere.center.clone().applyQuaternion(pelvis.d).add(pelvis.x).y - sphere.radius
    const seatTop = butt - 0.005
    e.colliders.push({
      kind: 'box',
      center: new THREE.Vector3(0, seatTop - 0.3, -0.06),
      half: new THREE.Vector3(0.22, 0.3, 0.2),
      yaw: 0,
    })
    // 坐姿不靠根驱动：骨盆由座面直接托住
    e.setDrive(holdPoseDrives(e), null)
    const pelvis0 = pelvis.x.clone()
    let maxFailures = 0
    for (let f = 0; f < 180; f++) {
      e.step(DT, SUB)
      maxFailures = Math.max(maxFailures, e.stats.failures)
    }
    const buttEnd = sphere.center.clone().applyQuaternion(pelvis.d).add(pelvis.x).y - sphere.radius
    const contacts = e.contacts()
    expect(maxFailures).toBe(0)
    // 臀底贴在座面上（座面接触，误差 3mm 内），骨盆高度基本不变
    expect(contacts.some((c) => c.a === 'pelvis' && c.b === null)).toBe(true)
    expect(Math.abs(buttEnd - seatTop)).toBeLessThan(0.003)
    expect(Math.abs(pelvis.x.y - pelvis0.y)).toBeLessThan(0.015)
    // 两只脚都还在地上，人没有从椅子上滑出去
    expect(contacts.some((c) => c.a === 'footL' && c.b === null)).toBe(true)
    expect(contacts.some((c) => c.a === 'footR' && c.b === null)).toBe(true)
    expect(Math.hypot(pelvis.x.x - pelvis0.x, pelvis.x.z - pelvis0.z)).toBeLessThan(0.06)
  })
})

describe('011 M5 · 推一把', () => {
  it('轻推（胸前 0.8m/s）站得住，重推（8m/s）站不住', () => {
    const run = (push: number): { minMargin: number; finalMargin: number; drift: number; drop: number; failures: number } => {
      const { e, balancer } = standFlat(0.6, true)
      const pelvis0 = e.body('pelvis').x.clone()
      let minMargin = Infinity
      let failures = 0
      for (let f = 0; f < 240; f++) {
        if (f === 60) {
          e.body('chest').v.x += push
          e.body('pelvis').v.x += push * 0.5
        }
        e.step(DT, SUB)
        const r = balancer.update()
        if (f > 75) minMargin = Math.min(minMargin, r.margin)
        failures = Math.max(failures, e.stats.failures)
      }
      const pelvis = e.body('pelvis')
      return {
        minMargin,
        finalMargin: balancer.update().margin,
        drift: Math.hypot(pelvis.x.x - pelvis0.x, pelvis.x.z - pelvis0.z),
        drop: pelvis0.y - pelvis.x.y,
        failures,
      }
    }
    const light = run(0.8)
    expect(light.failures).toBe(0)
    expect(light.minMargin).toBeGreaterThan(0.02)
    expect(light.finalMargin).toBeGreaterThan(0.03)
    expect(light.drift).toBeLessThan(0.05)
    expect(light.drop).toBeLessThan(0.02)
    // 主动集轮数修复后 5m/s 能被 Balancer 拉回（drift 0.183m，minMargin +0.056m），
    // 边界上移到 8m/s：实测 minMargin −0.382m、drift 0.454m、最终裕度 −0.001m。
    const heavy = run(8)
    expect(heavy.failures).toBe(0)
    expect(heavy.minMargin).toBeLessThan(0)
    expect(heavy.drift).toBeGreaterThan(0.2)
  })
})
