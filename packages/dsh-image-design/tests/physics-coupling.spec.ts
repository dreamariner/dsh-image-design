// 物理量进求解（issue 010 Phase 3a）：力矩上限、活动度缩放、质心平衡、力矩利用率。
//
// Phase 1d 把「体型 → 质量 / 能力」算出来了，但求解器一直没用；这里守四件事：
//   1) 力矩上限：弱体质（力量低于标准值）的关节角速度被夹住 —— 同样的目标，标准体型
//      一步到位，弱体质要更多子步（极端姿势甚至来不及落定，求解器如实报告）；
//   2) 活动度缩放：腰粗 / 年纪大 → 髋屈与弯腰上限真的变小；
//   3) 平衡投影（**显式开启**）：站立姿势的质心落在支撑多边形外时，根位被拉回来；
//      被外部盒托住髋骨的坐姿不投影（该平衡的是躯干，不是把屁股在椅子上滑动）；
//   4) 力矩利用率诊断：维持当前姿势所需的力矩 ÷ 上限。

import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets, chairBoxes } from '../src/client/mannequin/targets.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { computeBodyMass } from '../src/client/mannequin/mass.ts'
import { STANDARD_CAPABILITY, type Capability } from '../src/client/mannequin/capability.ts'
import { dominantBone, skinPositions } from './helpers/pose-contact.ts'
import { footBones } from '../src/client/mannequin/body.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const DEG = 180 / Math.PI

/** 夹具的质量属性（按真实网格量，与 mass-capability.spec 同口径）。 */
function bodyMassOf() {
  return computeBodyMass({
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
}

const MASS = bodyMassOf()

/** 能力覆盖：按倍率缩放标准能力（< 1 = 弱体质）。 */
function capabilityOf(scale: { torque?: number; hip?: number; spine?: number } = {}): Capability {
  const t = scale.torque ?? 1
  return {
    ...STANDARD_CAPABILITY,
    torque: {
      shoulder: STANDARD_CAPABILITY.torque.shoulder * t,
      elbow: STANDARD_CAPABILITY.torque.elbow * t,
      hip: STANDARD_CAPABILITY.torque.hip * t,
      knee: STANDARD_CAPABILITY.torque.knee * t,
      spine: STANDARD_CAPABILITY.torque.spine * t,
    },
    rom: {
      ...STANDARD_CAPABILITY.rom,
      hipFlexion: scale.hip ?? 1,
      spineFlexion: scale.spine ?? 1,
    },
  }
}

function makeSolver(cap: Capability | null): { solver: PoseSolver; host: ReturnType<typeof createSolverHostFixture>['host'] } {
  const { host } = createSolverHostFixture(fx)
  host.bodyMass = () => MASS
  host.capability = () => cap
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  return { solver, host }
}

/** 站姿 + 可覆盖的意图。 */
function standTargets(over: Partial<PoseTargets> = {}): PoseTargets {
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

const elbowDeg = (j: { x: number; y: number; z: number }): number =>
  new THREE.Quaternion().setFromEuler(new THREE.Euler(j.x, j.y, j.z * fx.zSign, 'XYZ')).angleTo(new THREE.Quaternion()) * DEG

describe('力矩上限', () => {
  /** 手举到肩前上方：肘要弯 ~90°。 */
  const reach = (): PoseTargets => standTargets({
    effectors: {
      ...standTargets().effectors,
      handL: { pos: { x: metrics.shoulderHalf + 0.12, y: metrics.groundY + metrics.shoulderHeight + 0.05, z: 0.28 } },
    },
  })

  it('标准体型：肘角速度不受限（一步到位）', () => {
    const { solver } = makeSolver(capabilityOf())
    solver.setTargets(reach())
    solver.step(8)
    const a = elbowDeg(solver.joints().elbowL)
    expect(a).toBeGreaterThan(30)
  })

  // ⚠ 下面两条是「力矩角速度夹取」的意图与判据，**当前停用**（solver.ts 的
  //   TORQUE_CLAMP_ENABLED = false）。能力接线之后实测它会破坏求解：随机体型 fuzz
  //   （seed 990117）12 例里 1 例永不落定（地面抬升积分器被滞后的腿拖进极限环）、
  //   2 例手臂穿深从 0.0mm 变成 23.9 / 85.8mm；关掉后 12 例全落定且穿深逐例复原。
  //   根因是速率限制让骨位滞后于 IK 解，而肘位解析 / 手臂收回触发器 / 链节投影都按
  //   上一子步的骨位做离散决策。修好这条（issue 010 Phase 3 余项）后原样恢复。
  it.skip('弱体质（力量 ×0.02）：同样的子步数肘还没到位，但方向一致', () => {
    const strong = makeSolver(capabilityOf())
    strong.solver.setTargets(reach())
    strong.solver.step(8)
    const weak = makeSolver(capabilityOf({ torque: 0.02 }))
    weak.solver.setTargets(reach())
    weak.solver.step(8)
    const aStrong = elbowDeg(strong.solver.joints().elbowL)
    const aWeak = elbowDeg(weak.solver.joints().elbowL)
    expect(aWeak).toBeLessThan(aStrong * 0.6)
    expect(aWeak).toBeGreaterThan(0)
  })

  it.skip('弱体质跑满子步预算：如实报告未落定（不假装到了）', () => {
    const { solver } = makeSolver(capabilityOf({ torque: 0.01 }))
    solver.setTargets(reach())
    const { settled } = solver.settle()
    expect(settled).toBe(false)
  })

  it('夹取停用期间：弱体质与标准体型的解逐位一致（力量只进 debugEffort）', () => {
    const run = (torque: number): string => {
      const { solver } = makeSolver(capabilityOf({ torque }))
      solver.setTargets(reach())
      solver.settle()
      return JSON.stringify(solver.joints())
    }
    // 力量这一档不再影响求解；它仍然如实反映在 debugEffort（见「力矩利用率诊断」）。
    expect(run(0.02)).toBe(run(1))
  })

  it('确定性：同能力同目标两次求解逐位一致', () => {
    const run = (): string => {
      const { solver } = makeSolver(capabilityOf({ torque: 0.3 }))
      solver.setTargets(reach())
      solver.settle()
      return JSON.stringify(solver.joints())
    }
    expect(run()).toBe(run())
  })
})

describe('活动度缩放', () => {
  it('髋屈上限按能力缩放：腰粗（×0.5）时深抬腿被夹得更早', () => {
    const g = metrics.groundY
    const lift = (): PoseTargets => standTargets({
      effectors: {
        ...standTargets().effectors,
        footL: { pos: { x: metrics.hipHalf, y: g + metrics.ankleHeight + 0.55, z: 0.25 } },
      },
    })
    const std = makeSolver(capabilityOf())
    std.solver.setTargets(lift())
    std.solver.settle()
    const limited = makeSolver(capabilityOf({ hip: 0.5 }))
    limited.solver.setTargets(lift())
    limited.solver.settle()
    const a = elbowDeg(std.solver.joints().hipL)
    const b = elbowDeg(limited.solver.joints().hipL)
    expect(b).toBeLessThan(a)
  })
})

describe('质心平衡（显式开启）', () => {
  /**
   * 根位前移 15cm：质心落在两脚支撑多边形之外约 5cm。
   * （投影总量封顶 10cm —— 25cm 的偏移拉不回来，那是「摔出去」而不是「站歪了」。）
   */
  const offBalance = (balance: 'static' | 'off'): PoseTargets => standTargets({
    root: { x: 0, y: metrics.groundY + metrics.hipHeight, z: 0.15 },
    balance,
  })

  it('关闭时不动（缺省行为，逐位不变）', () => {
    const { solver } = makeSolver(null)
    solver.setTargets(offBalance('off'))
    solver.settle()
    // ⚠ 这条用例原本只断言 `margin < 0`（质心在支撑多边形外）—— 那是**前提**，不是
    // 「关闭时不动」这件事。真正要守的是根位没被挪：debugRootOffset() 必须是 0。
    const off = solver.debugRootOffset()
    expect(Math.hypot(off.x, off.y, off.z), `平衡关闭时根位被挪了 ${JSON.stringify(off)}`).toBeLessThan(1e-9)
    // 前提同时成立：质心确实在支撑多边形外（否则这条用例是空的）
    expect(solver.debugCenterOfMass().margin).toBeLessThan(0)
  })

  it('开启后质心被拉回支撑多边形内，根位平移有界', () => {
    const { solver } = makeSolver(null)
    solver.setTargets(offBalance('static'))
    solver.settle()
    const { margin } = solver.debugCenterOfMass()
    expect(margin).toBeGreaterThanOrEqual(-0.005)
    const shifted = Math.hypot(
      solver.joints().pelvis.x,
      solver.joints().pelvis.z,
    )
    expect(shifted).toBeLessThan(0.2)
  })

  it('髋骨被外部盒托住（坐姿）：不投影（该平衡的是躯干，不是滑动骨盆）', () => {
    const { solver } = makeSolver(null)
    solver.externalColliders = chairBoxes(metrics, -0.09)
    const t = { ...poseTargets('sit', metrics)!, balance: 'static' as const }
    solver.setTargets(t)
    solver.settle()
    const a = JSON.stringify(solver.joints())
    const { solver: s2 } = makeSolver(null)
    s2.externalColliders = chairBoxes(metrics, -0.09)
    s2.setTargets({ ...poseTargets('sit', metrics)!, balance: 'off' })
    s2.settle()
    expect(a).toBe(JSON.stringify(s2.joints()))
  })
})

describe('全身接触（显式开启）', () => {
  /**
   * 根位压到**地面以下** 30cm、脚目标举高：整个躯干与大腿都在地下。
   * （只把根位压低而脚留在地面时，末端粒子的地面接触已经够用 —— 预设里实测全身最低点
   * 都在地面以上 10cm 以上，全身接触无事可做；它的价值在 fuzz 的组合空间里。）
   */
  const buried = (contact?: 'effector' | 'body'): PoseTargets => {
    const g = metrics.groundY
    return standTargets({
      root: { x: 0, y: g - 0.3, z: 0 },
      effectors: {
        ...standTargets().effectors,
        footL: { pos: { x: metrics.hipHalf, y: g + 0.6, z: 0 } },
        footR: { pos: { x: -metrics.hipHalf, y: g + 0.6, z: 0 } },
      },
      ...(contact === undefined ? {} : { contact }),
    })
  }

  /** 除脚以外的全身最低点（米）：独立于求解器自己的读数。 */
  const lowestNonFoot = (joints: ReturnType<PoseSolver['joints']>): number => {
    const posed = skinPositions(fx, joints)
    const feet = new Set([...footBones('Left'), ...footBones('Right')])
    let min = Infinity
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      if (feet.has(dominantBone(fx, i))) continue
      min = Math.min(min, posed[i * 3 + 1])
    }
    return min
  }

  it('显式关掉（只管末端）：躯干 / 大腿陷进地面也不动根位', () => {
    const { solver } = makeSolver(null)
    solver.setTargets(buried('effector'))
    solver.settle()
    expect(solver.debugRootOffset().y).toBe(0)
    expect(lowestNonFoot(solver.joints())).toBeLessThan(metrics.groundY - 0.05)
  })

  it('缺省就是全身接触（2026-12-10 改：实测净收益，见 issue 010）', () => {
    const { solver } = makeSolver(null)
    solver.setTargets(buried())
    solver.settle()
    expect(solver.debugRootOffset().y).toBeGreaterThan(0.05)
    expect(lowestNonFoot(solver.joints())).toBeGreaterThanOrEqual(metrics.groundY - 0.002)
  })

  it('开启后：根位被顶起，除脚以外的全身最低点回到地面以上', () => {
    const { solver } = makeSolver(null)
    solver.setTargets(buried('body'))
    solver.settle()
    expect(solver.debugRootOffset().y).toBeGreaterThan(0.05)
    expect(lowestNonFoot(solver.joints())).toBeGreaterThanOrEqual(metrics.groundY - 0.002)
  })

  it('没有穿透时两种模式逐位一致（接触约束不无事生非）', () => {
    const run = (contact: 'effector' | 'body'): string => {
      const { solver } = makeSolver(null)
      solver.setTargets({ ...standTargets(), contact })
      solver.settle()
      return JSON.stringify(solver.joints())
    }
    expect(run('body')).toBe(run('effector'))
  })

  it('外部盒：臀陷进座面时被顶出来（坐姿）', () => {
    const { solver } = makeSolver(null)
    solver.externalColliders = chairBoxes(metrics, -0.09)
    solver.setTargets({ ...poseTargets('sit', metrics)!, contact: 'body' })
    solver.settle()
    const off = solver.debugRootOffset()
    expect(Math.hypot(off.x, off.y, off.z)).toBeLessThan(0.05)
  })
})

describe('力矩利用率诊断', () => {
  it('手臂平举：肩的利用率明显大于手臂垂下', () => {
    const { solver } = makeSolver(capabilityOf())
    solver.setTargets(standTargets())
    solver.settle()
    const down = solver.debugEffort().shoulderL ?? 0
    const g = metrics.groundY
    solver.setTargets(standTargets({
      effectors: {
        ...standTargets().effectors,
        handL: { pos: { x: metrics.shoulderHalf + 0.5, y: g + metrics.shoulderHeight, z: 0 } },
      },
    }))
    solver.settle()
    const up = solver.debugEffort().shoulderL ?? 0
    expect(up).toBeGreaterThan(down * 3)
    expect(up).toBeGreaterThan(0.05)
  })

  it('弱体质的利用率更高（同姿势，力量上限更低）', () => {
    const t = standTargets({
      effectors: {
        ...standTargets().effectors,
        handL: { pos: { x: metrics.shoulderHalf + 0.5, y: metrics.groundY + metrics.shoulderHeight, z: 0 } },
      },
    })
    const std = makeSolver(capabilityOf())
    std.solver.setTargets(t)
    std.solver.settle()
    const weak = makeSolver(capabilityOf({ torque: 0.2 }))
    weak.solver.setTargets(t)
    weak.solver.settle()
    expect((weak.solver.debugEffort().shoulderL ?? 0)).toBeGreaterThan((std.solver.debugEffort().shoulderL ?? 0) * 3)
  })
})
