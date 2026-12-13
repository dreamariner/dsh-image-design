// 生物力学审计门禁（issue 010 Phase 0）：审计器的正向对照 + 当前引擎的基线报告。
//
// Phase 0 的定位：**只量不改**。运行时零改动，这里做两件事：
//   ① 正向对照 —— 故意摆出反关节 / 越平面 / 超扭转 / 缺代偿，审计器必须报出来。
//      没有这一步，「审计说 0」就是循环论证（009 的教训：判据错了，调出来的角度
//      必然也错）。
//   ② 基线 —— 8 预设 + fuzz 组合空间的违规分布，逐字可复现，作为后续每期的成绩单。
//
// 阈值不在这里收紧：Phase 2 补齐关节自由度后，gap 类应清零、violation 类应收敛，
// 那时再把本文件从「报告」升级为「门禁」。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import {
  auditPose, countByCode, distalAxisOf, formatReport, hingeAxisOf, proximalAxisOf,
  type BiomechReport,
} from './helpers/biomech.ts'
import { skinPositions } from './helpers/pose-contact.ts'
import {
  chairSeatHalf, computeBodyMetrics, poseTargets, TARGET_PRESET_IDS,
} from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { normalizePose, type JointRotations } from '../src/client/mannequin/poses.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { mulberry32, morphedFixture, randomBodyParams, randomTargetOf } from './helpers/pose-fuzz.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)

const RAD = Math.PI / 180

/** 违规码集合（只看 severity = violation）。 */
function codes(report: BiomechReport): string[] {
  return report.violations.filter((v) => v.severity === 'violation').map((v) => v.code)
}

/** 直接写骨四元数的摆法（正向对照用）：先套关节表，再覆盖指定骨的局部旋转。 */
function poseWithOverrides(
  table: JointRotations,
  overrides: Array<{ bone: string; axis: THREE.Vector3; angleDeg: number }>,
): BiomechReport {
  skinPositions(fx, table)
  for (const o of overrides) {
    const bone = fx.byName.get(o.bone)
    if (bone === undefined) throw new Error(`缺骨 ${o.bone}`)
    bone.quaternion.setFromAxisAngle(o.axis.clone().normalize(), o.angleDeg * RAD)
  }
  fx.root.updateMatrixWorld(true)
  return auditPose(fx, table, { applyPose: false })
}

describe('生物力学审计器：正向对照（故意摆出的违规必须报出来）', () => {
  it('a-pose（零关节表）没有违规', () => {
    const report = auditPose(fx, normalizePose({}))
    const bad = report.violations.filter((v) => v.severity === 'violation')
    expect(bad.map((v) => v.message), 'a-pose 应完全合规').toEqual([])
  })

  it('肘过伸：绕解剖屈曲轴反转过伸直 → hyperextension', () => {
    const report = poseWithOverrides(normalizePose({}), [
      { bone: BONE.foreArmL, axis: hingeAxisOf(fx, 'elbowL'), angleDeg: -60 },
    ])
    expect(codes(report)).toContain('hyperextension')
    const h = report.hinges.find((x) => x.joint === 'elbowL')!
    expect(h.flexionDeg).toBeLessThan(-8)
  })

  it('膝反关节（knee x < 0）→ hyperextension', () => {
    const report = auditPose(fx, normalizePose({ kneeL: { x: -0.7, y: 0, z: 0 } }))
    expect(codes(report)).toContain('hyperextension')
    expect(report.hinges.find((x) => x.joint === 'kneeL')!.flexionDeg).toBeLessThan(-25)
  })

  it('肘越平面折叠：前臂绕上臂轴甩出解剖平面 → hinge-out-of-plane', () => {
    const report = poseWithOverrides(normalizePose({}), [
      { bone: BONE.foreArmL, axis: proximalAxisOf(fx, 'elbowL'), angleDeg: 45 },
    ])
    expect(codes(report)).toContain('hinge-out-of-plane')
    expect(report.hinges.find((x) => x.joint === 'elbowL')!.outOfPlaneDeg).toBeGreaterThan(30)
  })

  it('肘关节处远端骨绕自身轴扭转：旋前旋后范围内不报，超出才报 distal-twist', () => {
    // 本骨架没有尺桡关节，旋前 / 旋后就落在肘上（容差 ±90°，见 AUDIT_TOL.elbowDistalTwistDeg）。
    // 正向对照要两档都锁住：45° 属于正常旋前，**不许**报；120° 超出解剖量程，必须报。
    const within = poseWithOverrides(normalizePose({}), [
      { bone: BONE.foreArmL, axis: distalAxisOf(fx, 'elbowL'), angleDeg: 45 },
    ])
    expect(codes(within)).not.toContain('distal-twist')
    const report = poseWithOverrides(normalizePose({}), [
      { bone: BONE.foreArmL, axis: distalAxisOf(fx, 'elbowL'), angleDeg: 120 },
    ])
    expect(codes(report)).toContain('distal-twist')
    const h = report.hinges.find((x) => x.joint === 'elbowL')!
    expect(Math.abs(h.distalTwistDeg)).toBeGreaterThan(110)
    // 纯绕自身轴的扭转不改变骨位 ⇒ 折叠平面不受影响
    expect(h.outOfPlaneDeg).toBeLessThan(1)
  })

  it('腕滚转：手绕前臂轴转 → wrist-twist', () => {
    const report = poseWithOverrides(normalizePose({}), [
      { bone: BONE.handL, axis: distalAxisOf(fx, 'elbowL'), angleDeg: 45 },
    ])
    expect(codes(report)).toContain('wrist-twist')
    expect(Math.abs(report.noTwist.find((n) => n.joint === 'wristL')!.twistDeg)).toBeGreaterThan(40)
  })

  it('腕/踝的转动不外溢到肘/膝（铰链的远端骨取错会报假阳性）', () => {
    // 第一版审计器拿「手/足」算肘/膝的相对旋转，把腕/踝的转动算进了肘/膝
    // （求解过的 a-pose 预设因此报「肘远端扭转 −45.9°」）。这条对照锁死口径。
    const report = poseWithOverrides(normalizePose({}), [
      { bone: BONE.handL, axis: distalAxisOf(fx, 'elbowL'), angleDeg: 60 },
      { bone: BONE.footL, axis: distalAxisOf(fx, 'kneeL'), angleDeg: 60 },
    ])
    const e = report.hinges.find((x) => x.joint === 'elbowL')!
    const k = report.hinges.find((x) => x.joint === 'kneeL')!
    expect(Math.abs(e.distalTwistDeg), '肘远端扭转不应含手的转动').toBeLessThan(0.5)
    expect(Math.abs(k.distalTwistDeg), '膝远端扭转不应含足的转动').toBeLessThan(0.5)
    expect(e.flexionDeg, '肘屈曲应保持绑定值').toBeCloseTo(e.bindFoldDeg, 3)
    expect(k.flexionDeg, '膝屈曲应保持绑定值').toBeCloseTo(k.bindFoldDeg, 3)
    expect(e.outOfPlaneDeg).toBeLessThan(0.5)
    expect(k.outOfPlaneDeg).toBeLessThan(0.5)
  })

  it('髋屈曲超限（>120°）→ swing-over', () => {
    const report = auditPose(fx, normalizePose({ hipL: { x: -2.4, y: 0, z: 0 } }))
    expect(codes(report)).toContain('swing-over')
    expect(report.joints.find((j) => j.joint === 'hipL')!.swingExcessDeg).toBeGreaterThan(1)
  })

  it('脊柱扭转超限 → twist-over（且暴露「脊柱未被夹取」）', () => {
    const report = auditPose(fx, normalizePose({ spine: { x: 0, y: 1.0, z: 0 } }))
    expect(codes(report)).toContain('twist-over')
    expect(report.joints.find((j) => j.joint === 'spine')!.twistExcessDeg).toBeGreaterThan(1)
    expect(report.joints.find((j) => j.joint === 'spine')!.clampedBySolver).toBe(false)
  })

  it('上举而锁骨未动 → scapular-static（结构缺口）', () => {
    const report = auditPose(fx, normalizePose({ shoulderL: { x: 0, y: 0, z: 2.0 } }))
    expect(report.violations.map((v) => v.code)).toContain('scapular-static')
  })

  it('两髋不对称而骨盆未转 → pelvis-static（结构缺口）', () => {
    const report = auditPose(fx, normalizePose({
      hipL: { x: -0.8, y: 0, z: 0 }, hipR: { x: 0.6, y: 0, z: 0 },
    }))
    expect(report.violations.map((v) => v.code)).toContain('pelvis-static')
  })

  it('脊柱弯曲集中在 spine1 而 spine2 未动 → spine-static（结构缺口）', () => {
    const report = auditPose(fx, normalizePose({ spine: { x: 0.6, y: 0, z: 0 } }))
    expect(report.violations.map((v) => v.code)).toContain('spine-static')
  })

  it('审计器确定性：同输入两次报告逐字一致', () => {
    const table = normalizePose({ shoulderL: { x: 0.3, y: 0.2, z: -0.4 }, elbowL: { x: -0.8, y: 0, z: 0.2 } })
    expect(formatReport('det', auditPose(fx, table))).toBe(formatReport('det', auditPose(fx, table)))
  })
})

/** 坐姿的座面支撑点（平衡判定要含座面，否则坐姿必然「失衡」）。 */
function seatSupport(): THREE.Vector3[] {
  const sitRootY = metrics.groundY + metrics.shinLen + metrics.ankleHeight
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(poseTargets('sit', metrics)!)
  const { joints } = solver.settle()
  const posed = skinPositions(fx, joints)
  const half = chairSeatHalf(metrics)
  const inSeat = (x: number, z: number): boolean =>
    Math.abs(x) <= half.x && z >= -half.z * 0.9 && z <= half.z * 1.1 - 0.02
  let min = Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (!inSeat(posed[i * 3], posed[i * 3 + 2])) continue
    min = Math.min(min, posed[i * 3 + 1])
  }
  const top = min
  const corners: THREE.Vector3[] = []
  for (const sx of [-1, 1]) {
    for (const z of [-half.z * 0.9, half.z * 1.1 - 0.02]) {
      corners.push(new THREE.Vector3(sx * half.x, top, z))
    }
  }
  // 座面落差只用于确认量到的是臀部而不是地面
  expect(top - sitRootY, '座面应低于髋骨（量到臀部）').toBeLessThan(0)
  return corners
}

describe('生物力学审计器：8 预设基线（只报告，不设门禁）', () => {
  it('逐预设解剖 + 物理报告', () => {
    const reports: BiomechReport[] = []
    for (const id of TARGET_PRESET_IDS) {
      const targets = poseTargets(id, metrics)
      if (targets === null) throw new Error(`缺少预设 ${id}`)
      const solver = new PoseSolver(host, { groundY: metrics.groundY })
      solver.setTargets(targets)
      const { joints, settled } = solver.settle()
      const report = auditPose(fx, joints, id === 'sit' ? { extraSupport: seatSupport() } : {})
      reports.push(report)
      console.log(formatReport(`${id}${settled ? '' : '（未落定）'}`, report))
    }
    // 报告必须完整（每期回归都要能重跑）
    expect(reports.length).toBe(TARGET_PRESET_IDS.length)
  }, 120_000)
})

/**
 * 跑一轮 fuzz 并逐例审计（与 pose-fuzz 的 runFuzz 同种子同用例，但保留夹具以便审计形变后的网格）。
 *
 * 审计口径与求解器对齐的三处（2026-12-12 修）：
 *   · `rom`：体型能力把解剖表缩了（腰粗 / 年纪大），求解器夹的是缩放后的表，审计也要；
 *   · `requireBalance`：随机意图不带平衡声明，不查质心；
 *   · 扭转轴与远端扭转骨的复合（见 helpers/biomech.ts 的 auditJoint / compositeLocal）。
 */
function fuzzReports(seed: number, n: number, morphs: boolean): Array<{ id: string; settled: boolean; report: BiomechReport }> {
  const rng = mulberry32(seed)
  const bodyRng = mulberry32(seed * 31 + 7)
  const out: Array<{ id: string; settled: boolean; report: BiomechReport }> = []
  for (let i = 0; i < n; i++) {
    let fixture = fx
    if (morphs && rng() < 0.5) fixture = morphedFixture(fx, randomBodyParams(rng, bodyRng))
    const { host: h } = createSolverHostFixture(fixture)
    const m = fixtureMetrics(fixture)
    const targets = randomTargetOf(rng, m)
    const solver = new PoseSolver(h, { groundY: m.groundY })
    solver.setTargets(targets)
    const { joints, settled } = solver.settle()
    out.push({
      id: `case-${i}`,
      settled,
      report: auditPose(fixture, joints, { rom: h.capability()?.rom }),
    })
  }
  return out
}

/**
 * Phase 2 的解剖验收（issue 010 验收标准第二条）：
 * 「8 预设 + fuzz（≥100 组，含极端体型）无关节超限、无铰链反折」。
 *
 * 100 组 = 一半基体、一半随机体型（含肌肉 / 体重 / 年龄 / 种族 / 比例全随机）。门禁只看
 * **解剖类**违规（swing / twist / 腕滚转 / 过伸 / 铰链越平面 / 远端扭转 / 需近端扭转）与
 * 落定率；穿深是 Phase 3 的账，这里只报数。
 */
const ANATOMICAL_CODES = new Set([
  'swing-over', 'twist-over', 'wrist-twist', 'hyperextension',
  'hinge-out-of-plane', 'distal-twist', 'proximal-twist-over',
])

describe('生物力学审计器：Phase 2 解剖验收（100 组，含随机体型）', () => {
  it('100 组全部落定，且无关节超限 / 无铰链反折', () => {
    const all = fuzzReports(20261211, 100, true)
    const stats = countByCode(all.map((r) => r.report))
    const unsettled = all.filter((r) => !r.settled).map((r) => r.id)
    const anatomical = all
      .map((r) => ({ id: r.id, bad: r.report.violations.filter((v) => ANATOMICAL_CODES.has(v.code)) }))
      .filter((x) => x.bad.length > 0)
    console.log([
      `[biomech 100] n=${all.length} settled=${all.length - unsettled.length}/${all.length}`,
      `  违规计数: ${Object.entries(stats).sort().map(([k, v]) => `${k}=${v}`).join(' ') || '无'}`,
      `  解剖类违规 ${anatomical.length} 例；未落定 ${unsettled.length} 例`,
    ].join('\n'))
    expect(unsettled, `未落定：${unsettled.join(' ')}`).toEqual([])
    expect(
      anatomical.map((x) => `${x.id}: ${x.bad.map((v) => v.message).join('；')}`),
      '解剖类违规（关节超限 / 铰链越平面 / 扭转超限）',
    ).toEqual([])
  }, 900_000)
})

describe('生物力学审计器：fuzz 组合空间的违规分布（只报告，不设门禁）', () => {
  it('基体型 24 例 + 随机体型 12 例', () => {
    const base = fuzzReports(20261122, 24, false)
    const morph = fuzzReports(990_117, 12, true)
    const all = [...base, ...morph]
    const stats = countByCode(all.map((r) => r.report))
    const lines = [
      `[biomech fuzz] n=${all.length} settled=${all.filter((r) => r.settled).length}/${all.length}`,
      `  违规计数: ${Object.entries(stats).sort().map(([k, v]) => `${k}=${v}`).join(' ') || '无'}`,
    ]
    const withViolations = all.filter((r) => r.report.violations.length > 0)
    lines.push(`  有违规的用例 ${withViolations.length}/${all.length}，前 8 例:`)
    for (const r of withViolations.slice(0, 8)) {
      lines.push(`    ${r.id}${r.settled ? '' : '（未落定）'}: ${r.report.violations.map((v) => v.code).join(',')}`)
    }
    console.log(lines.join('\n'))
    expect(all.length).toBe(36)
    // 同种子两轮统计逐字一致（回归可比对）
    expect(countByCode(fuzzReports(20261122, 4, false).map((r) => r.report)))
      .toEqual(countByCode(base.slice(0, 4).map((r) => r.report)))
  }, 300_000)
})
