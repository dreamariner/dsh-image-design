// 静态力矩上限（issue 010 Phase 3 余项）：撑不住的悬空肢体塌到撑得住的角度。
//
// Phase 3a 的力矩上限走的是「每子步最大角位移」（速率限制），实测会破坏求解（骨位滞后于
// IK，离散状态机来回翻），已停用。这里换一条**无状态**的路：肢体悬空时，重力矩超过这个
// 体型的力矩上限，就把整条肢体绕近端关节（肩 / 髋）朝下转到刚好撑得住的角度。
//
// 门禁钉五件事：
//   1) 标准体型 8 预设：开 / 关逐位一致（标准体型本来就撑得住，规则不该动它）；
//   2) 弱体质 T-pose：关着时力矩利用率 > 1（撑不住），开着时 ≤ 1 且手明显低于肩；
//   3) 方向：力量越小塌得越多；
//   4) 有支撑的肢体不塌：锚定在面上的手（sit / kneel / hands-on-hips）与踩地的脚，
//      弱体质下开 / 关逐位一致；
//   5) 举过头的手臂不算「撑不住」（撑得住的角度是两头），真实体型 12 组 fuzz 开 / 关逐位一致；
//   6) 确定性：同一组目标两次求解逐位一致。
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { computeBodyMass } from '../src/client/mannequin/mass.ts'
import { STANDARD_CAPABILITY, type Capability } from '../src/client/mannequin/capability.ts'
import { JOINT_BONES } from '../src/client/mannequin/rig.ts'
import { dominantBone } from './helpers/pose-contact.ts'
import { buildCases } from './helpers/selfcontact-case.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const mm = (v: number): string => (v * 1000).toFixed(1)

/** 夹具的质量属性（按真实网格量，与 physics-coupling.spec 同口径）。 */
const MASS = computeBodyMass({
  positions: (() => {
    const src = fx.position.array as Float32Array
    const out = new Float32Array(src.length)
    for (let i = 0; i < src.length; i++) out[i] = src[i]
    return out
  })(),
  index: fx.index,
  bodyVertexCount: fx.bodyVertexCount,
  dominantBone: (i) => dominantBone(fx, i),
  bonePos: (name) => fx.bindWorld.get(name)?.clone() ?? new THREE.Vector3(),
  muscle: 0.5,
  weight: 0.5,
  heightM: 1.7,
})

/** 能力覆盖：力矩上限按倍率缩放（< 1 = 弱体质）。 */
function capabilityOf(torqueScale: number): Capability {
  const t = STANDARD_CAPABILITY.torque
  return {
    ...STANDARD_CAPABILITY,
    torque: {
      shoulder: t.shoulder * torqueScale,
      elbow: t.elbow * torqueScale,
      hip: t.hip * torqueScale,
      knee: t.knee * torqueScale,
      spine: t.spine * torqueScale,
    },
  }
}

interface Solved {
  joints: string
  settled: boolean
  effort: Record<string, number>
  /** 左手 / 左肩的离地高度（米）。 */
  handY: number
  shoulderY: number
}

function solve(id: string, torqueScale: number, strengthLimit: boolean): Solved {
  const { host } = createSolverHostFixture(fx)
  host.bodyMass = () => MASS
  host.capability = () => capabilityOf(torqueScale)
  const solver = new PoseSolver(host, { groundY: metrics.groundY, strengthLimit })
  solver.setTargets(poseTargets(id, metrics)!)
  const res = solver.settle()
  return {
    joints: JSON.stringify(res.joints),
    settled: res.settled,
    effort: solver.debugEffort(),
    handY: host.boneAt(JOINT_BONES.wristL).y,
    shoulderY: host.boneAt(JOINT_BONES.shoulderL).y,
  }
}

describe('静态力矩上限', () => {
  it('标准体型 8 预设：开 / 关逐位一致，且本来就撑得住（利用率 < 1）', () => {
    let worst = 0
    for (const id of TARGET_PRESET_IDS) {
      const off = solve(id, 1, false)
      const on = solve(id, 1, true)
      expect(on.settled, `${id} 开着不落定`).toBe(true)
      expect(on.joints, `${id} 开 / 关不一致`).toBe(off.joints)
      for (const v of Object.values(on.effort)) worst = Math.max(worst, v)
    }
    console.log(`[力量] 标准体型 8 预设：最大力矩利用率 ${worst.toFixed(3)}`)
    expect(worst).toBeLessThan(1)
  }, 900_000)

  it('弱体质 T-pose：关着撑不住（利用率 > 1），开着塌到撑得住（≤ 1）且手低于肩', () => {
    const off = solve('t-pose', 0.05, false)
    const on = solve('t-pose', 0.05, true)
    console.log(
      `[力量] T-pose 弱体质（力矩 ×0.05）：肩利用率 关 ${off.effort.shoulderL!.toFixed(3)} → 开 ${on.effort.shoulderL!.toFixed(3)}；` +
      `手相对肩 关 ${mm(off.handY - off.shoulderY)}mm → 开 ${mm(on.handY - on.shoulderY)}mm`,
    )
    expect(off.settled).toBe(true)
    expect(on.settled).toBe(true)
    expect(off.effort.shoulderL!).toBeGreaterThan(1)
    // 累积角是比例修正，收敛到「刚好撑得住」附近（实测 1.00007），留 0.5% 的余量
    expect(on.effort.shoulderL!).toBeLessThanOrEqual(1.005)
    expect(on.effort.shoulderR!).toBeLessThanOrEqual(1.005)
    // 关着：手基本与肩等高（t-pose 预设的腕目标比肩关节骨低 43mm）；开着：手明显低于肩
    expect(Math.abs(off.handY - off.shoulderY)).toBeLessThan(0.06)
    expect(on.shoulderY - on.handY).toBeGreaterThan(0.05)
    expect(on.joints).not.toBe(off.joints)
    // 塌的是手臂：脚与骨盆不该跟着动
    const a = JSON.parse(off.joints) as Record<string, { x: number; y: number; z: number }>
    const b = JSON.parse(on.joints) as Record<string, { x: number; y: number; z: number }>
    for (const j of ['hipL', 'hipR', 'kneeL', 'kneeR', 'ankleL', 'ankleR']) {
      expect(b[j], `${j} 不该变`).toEqual(a[j])
    }
  }, 900_000)

  it('方向：力量越小塌得越多', () => {
    const strong = solve('t-pose', 0.07, true)
    const weak = solve('t-pose', 0.04, true)
    console.log(
      `[力量] T-pose 塌落量：力矩 ×0.07 ${mm(strong.shoulderY - strong.handY)}mm，×0.04 ${mm(weak.shoulderY - weak.handY)}mm`,
    )
    expect(weak.shoulderY - weak.handY).toBeGreaterThan(strong.shoulderY - strong.handY + 0.02)
  }, 900_000)

  it('有支撑的肢体不塌：锚定的手（sit / kneel / hands-on-hips）与踩地的脚，弱体质下开 / 关逐位一致', () => {
    for (const id of ['sit', 'kneel', 'hands-on-hips']) {
      const off = solve(id, 0.05, false)
      const on = solve(id, 0.05, true)
      expect(on.settled, `${id} 开着不落定`).toBe(true)
      expect(on.joints, `${id} 有支撑却塌了`).toBe(off.joints)
    }
  }, 900_000)

  it('举过头的手臂不算「撑不住」：弱体质双手举过头顶，开 / 关逐位一致（利用率 < 1）', () => {
    // 回归门禁：撑得住的角度是**两头**（垂在身侧、举过头）。第一版只认「离竖直朝下多远」，
    // 把举过头的弱体质手臂当成撑不住往下拉（100 组 fuzz 里 44 组姿势变了、22 组不落定）。
    const { host } = createSolverHostFixture(fx)
    host.bodyMass = () => MASS
    host.capability = () => capabilityOf(0.05)
    const g = metrics.groundY
    const targets = {
      root: { x: 0, y: g + metrics.hipHeight, z: 0 },
      effectors: {
        handL: { pos: { x: metrics.shoulderHalf + 0.02, y: g + metrics.shoulderHeight + 0.45, z: 0.05 } },
        handR: { pos: { x: -(metrics.shoulderHalf + 0.02), y: g + metrics.shoulderHeight + 0.45, z: 0.05 } },
        footL: { pos: { x: metrics.hipHalf, y: g + metrics.ankleHeight, z: 0 } },
        footR: { pos: { x: -metrics.hipHalf, y: g + metrics.ankleHeight, z: 0 } },
      },
    }
    const solve = (strengthLimit: boolean) => {
      const solver = new PoseSolver(host, { groundY: metrics.groundY, strengthLimit })
      solver.setTargets(targets)
      const res = solver.settle()
      return { joints: JSON.stringify(res.joints), settled: res.settled, eff: solver.debugEffort().shoulderL! }
    }
    const off = solve(false)
    const on = solve(true)
    console.log(`[力量] 弱体质双手举过头：肩利用率 ${off.eff.toFixed(3)}（开着 ${on.eff.toFixed(3)}）`)
    expect(off.settled).toBe(true)
    expect(on.settled).toBe(true)
    expect(off.eff).toBeLessThan(1)
    expect(on.joints).toBe(off.joints)
  }, 900_000)

  it('真实体型 12 组 fuzz（一半随机体型）：开 / 关逐位一致（利用率都远小于 1）', () => {
    const cases = buildCases(12, 20261211)
    let worst = 0
    for (const c of cases) {
      const solve = (strengthLimit: boolean) => {
        const solver = new PoseSolver(c.host, { groundY: c.metrics.groundY, strengthLimit })
        solver.setTargets(c.targets)
        const res = solver.settle()
        return { joints: JSON.stringify(res.joints), settled: res.settled, eff: Math.max(solver.debugEffort().shoulderL ?? 0, solver.debugEffort().shoulderR ?? 0) }
      }
      const off = solve(false)
      const on = solve(true)
      worst = Math.max(worst, off.eff)
      expect(on.settled, `${c.id} 开着不落定`).toBe(true)
      expect(on.joints, `${c.id} 不该变`).toBe(off.joints)
    }
    console.log(`[力量] 12 组 fuzz：肩利用率最大 ${worst.toFixed(3)}（开着全部逐位一致）`)
  }, 900_000)

  it('确定性：同一组目标两次求解逐位一致', () => {
    const a = solve('t-pose', 0.05, true)
    const b = solve('t-pose', 0.05, true)
    expect(b.joints).toBe(a.joints)
  }, 900_000)
})
