// 手部净空判据保真度门禁（issue 010 Phase 3b 余项①）。
//
// 判据 = 碰撞云上的最小间隙（求解器侧用它决定「手有没有扎进身体」）；
// 审计 = 真网格穿深（`poseContactJoints` 的 `handPen`，门禁的尺子）。
// 两者之差就是「拿错尺子量东西」的量：判据偏瘦 ⇒ 漏判（危险），偏胖 ⇒ 假阳性。
//
// 2026-12-08 的实测结论（写进门禁，防止以后重复走弯路）：
//   1) **手型不是主要误差来源**：活体手（上一子步蒙皮出来的真手，含卷曲）与绑定姿态的
//      张开手相比，判据读数只差 ≤ 3mm（放松手是轻卷，10~20°/指节）。issue 里「先修手部
//      判据保真」的假设指向活体探针，实测把它否掉了 —— 真正的差在**代理**：
//      骨盆整段不在云里、空桶塌成 5cm（已修，见 `proxy-fidelity.spec.ts`）。
//   2) 修完代理之后：漏判 ≤ 13mm、平均误差 3.4mm；假阳性最大 60mm，出在**头**上。
//   3) 2026-12-09 把假阳性一路修到 6.4mm：主因是**端帽球**（段端点处半径取整段
//      min(radiusU, radiusV) 的球）—— 头顶上方 5mm、脊柱关节下方 11mm、髋关节上方 4~34mm 的
//      手都被判成体内。头 / 躯干中上段 / 大腿四段改平切端帽，头段另加密剖面（16 × 48）并剔掉
//      口腔等内部顶点。平均误差 2.9 → 0.8mm。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { loadRigFixture, fixtureMetrics, type RigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture, hostDominant, hostDominantWeight } from './helpers/solver-host.ts'
import { poseContactJoints, skinPositions } from './helpers/pose-contact.ts'
import { randomTargetOf, mulberry32, morphedFixture, randomBodyParams } from './helpers/pose-fuzz.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { handBones } from '../src/client/mannequin/body.ts'

const fx = loadRigFixture()
const mm = (v: number): string => (v * 1000).toFixed(1)

interface Row {
  id: string
  audit: number
  crit: number
  critStatic: number
  part: string
}

function handVerts(f: RigFixture, side: 'Left' | 'Right'): number[] {
  const set = new Set(handBones(side))
  const out: number[] = []
  for (let i = 0; i < f.bodyVertexCount; i++) {
    if (set.has(hostDominant(f, i)) && hostDominantWeight(f, i) >= 0.5) out.push(i)
  }
  return out
}

function measure(f: RigFixture, id: string, targets: PoseTargets): Row {
  const { host } = createSolverHostFixture(f)
  const metrics = fixtureMetrics(f)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  const { joints } = solver.settle()
  const extras = solver.currentFingerExtras()
  const cloud = host.cloud()
  const posed = skinPositions(f, joints, undefined, extras)
  const p = new THREE.Vector3()
  let live = Infinity
  let stat = Infinity
  let part = ''
  for (const side of ['Left', 'Right'] as const) {
    const bone = f.byName.get(`mixamorig${side}Hand`)!
    const m = new THREE.Matrix4().multiplyMatrices(bone.matrixWorld, f.boneInverses[f.boneList.indexOf(bone)])
    for (const i of handVerts(f, side)) {
      p.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
      const hit = cloud.deepest(p)
      const g = hit === null ? Infinity : hit.gap
      if (g < live) { live = g; part = hit?.part ?? '' }
      // 对照组：绑定姿态的张开手刚性地挂在手骨上（旧判据口径）
      p.set(f.position.getX(i), f.position.getY(i), f.position.getZ(i)).applyMatrix4(m)
      stat = Math.min(stat, cloud.gap(p))
    }
  }
  return {
    id,
    audit: poseContactJoints(f, joints, undefined, extras).handPen,
    crit: Math.max(0, -live),
    critStatic: Math.max(0, -stat),
    part,
  }
}

function allRows(): Row[] {
  const rows: Row[] = []
  const metrics = fixtureMetrics(fx)
  for (const id of TARGET_PRESET_IDS) {
    const t = poseTargets(id, metrics)
    if (t !== null) rows.push(measure(fx, `preset:${id}`, t))
  }
  const rng = mulberry32(20261122)
  for (let i = 0; i < 24; i++) rows.push(measure(fx, `base:${i}`, randomTargetOf(rng, metrics)))
  const rng2 = mulberry32(990_117)
  const bodyRng = mulberry32(990_117 * 31 + 7)
  for (let i = 0; i < 12; i++) {
    const f = rng2() < 0.5 ? morphedFixture(fx, randomBodyParams(rng2, bodyRng)) : fx
    rows.push(measure(f, `morph:${i}`, randomTargetOf(rng2, fixtureMetrics(f))))
  }
  return rows
}

const rows = allRows()

describe('手部净空判据保真度（判据 = 碰撞云，审计 = 真网格）', () => {
  it('漏判有界：审计穿深 − 判据读数 ≤ 12mm', () => {
    let worst = 0
    let worstId = ''
    for (const r of rows) {
      const miss = r.audit - r.crit
      if (miss > worst) { worst = miss; worstId = r.id }
    }
    console.info(`[hand-metric] 最大漏判 ${mm(worst)}mm（${worstId}）`)
    // 2026-12-11 按实测收紧 20 → 12mm：这一批修完（射线求交符号 / 测量撤销 / 接触代理）之后
    // 实测最大漏判 7.5mm（morph:0）。漏判是**危险方向**（判据说没穿、真网格里穿了），
    // 门禁贴着实测走才有意义。
    expect(worst, `${worstId} 漏判 ${mm(worst)}mm：判据说没穿、网格里穿了`).toBeLessThanOrEqual(0.012)
  }, 300_000)

  it('平均误差 ≤ 3mm', () => {
    const mean = rows.reduce((acc, r) => acc + Math.abs(r.crit - r.audit), 0) / rows.length
    console.info(`[hand-metric] 平均 |判据 − 审计| ${mm(mean)}mm（n=${rows.length}）`)
    // 2026-12-09 收紧：端帽球修完之后平均误差 2.9 → 0.8mm，门禁 6 → 3mm。
    expect(mean).toBeLessThanOrEqual(0.003)
  })

  it('假阳性有界：判据读数 − 审计穿深 ≤ 15mm', () => {
    let worst = 0
    let worstId = ''
    let worstPart = ''
    for (const r of rows) {
      const over = r.crit - r.audit
      if (over > worst) { worst = over; worstId = r.id; worstPart = r.part }
    }
    console.info(`[hand-metric] 最大假阳性 ${mm(worst)}mm（${worstId} @ ${worstPart}）`)
    // 2026-12-09 收紧两次：头 / 躯干中上段 / 大腿段换成平切端帽、头段加密剖面并剔掉口腔等
    // 内部顶点之后，假阳性 52.3 → 22.6 → 14.0 → 6.4mm（端帽球是主因：头顶、脊柱关节、髋关节
    // 上方都被判成体内）。
    // 2026-12-10 曾放到 25mm：全身接触变成缺省后，base:13 的姿势变了（手落进**腋窝**），
    // 判据比真网格胖 18.7mm。剩下的这一类是**凹陷区**：角向剖面按「均值 × 分位数」建，
    // 表达不了局部凹陷（腋窝 / 腰窝），手落进凹陷时判据必然偏胖。
    // 2026-12-11 收回到 15mm（= issue 010 里「假阳性门禁 65 → 15mm」那句话）：这一批修完
    // 之后实测最大假阳性只有 6.4mm（base:12 @ leftThighUpper），18.7mm 那条已经不存在了
    // —— 门禁不能停在一次早已过期的读数上。
    // ⚠ 偏的方向是**保守**的（宁可误报穿模），尺子是真网格审计（audit），它没变 ✓。
    //   想根治得让剖面表达凹陷（角向桶取局部最小），但那会把代理整体改瘦 ⇒ 漏判方向
    //   （危险侧）—— 2026-12-08 的真分位数实验就是这么翻车的，暂不做。
    expect(worst, `${worstId} 假阳性 ${mm(worst)}mm @ ${worstPart}`).toBeLessThanOrEqual(0.015)
  })

  it('手型不是主要误差来源：活体手与绑定姿态张开手的读数差 ≤ 6mm', () => {
    let worst = 0
    let worstId = ''
    for (const r of rows) {
      const d = Math.abs(r.crit - r.critStatic)
      if (d > worst) { worst = d; worstId = r.id }
    }
    console.info(`[hand-metric] 活体手 vs 静态张开手 最大读数差 ${mm(worst)}mm（${worstId}）`)
    expect(worst, `${worstId} 手型读数差 ${mm(worst)}mm`).toBeLessThanOrEqual(0.006)
  })

  it('明细（诊断输出）', () => {
    const lines = rows
      .filter((r) => Math.abs(r.crit - r.audit) >= 0.005)
      .map((r) => `  ${r.id.padEnd(20)} 审计 ${mm(r.audit).padStart(6)} 判据 ${mm(r.crit).padStart(6)}（${r.part}） 差 ${mm(r.crit - r.audit).padStart(7)}`)
    console.info(`[hand-metric] 偏差 ≥ 5mm 的用例\n${lines.join('\n')}`)
    expect(rows.length).toBeGreaterThan(30)
  })
})
