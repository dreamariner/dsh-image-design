// 姿势 fuzz 门禁（issue 009 Phase 0）：种子化随机「意图 × 体型」→ 求解 → 真网格审计。
//
// 门禁哲学：实机事故出在预设之外的组合空间，门禁必须采样组合空间而不是只盯预设。
// 阈值随阶段收紧（Phase 0 基线 → Phase 3a 全身投影 → Phase 3b 目标 ≤3mm），
// 每次收紧的依据都写在 issue 009 的进度日志里。
//
// 确定性：mulberry32 种子化 → 用例序列逐位可复现 → 回归可比对、事故可归档。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { runFuzz, summarize, mulberry32, randomTargetOf, runFuzzCase, morphedFixture, randomBodyParams } from './helpers/pose-fuzz.ts'
import { computeBodyMetrics } from '../src/client/mannequin/targets.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'

const fx = loadRigFixture()

// ── 阈值（Phase 0 基线；每阶段收紧时更新并回填实测值到 issue 009）──
// Phase 0 基线实测（seed 20261122 / 24 例 + seed 990117 / 12 例，2026-11-22）：
//   手臂穿深 max 55.4mm（目标空间补丁类的覆盖缺口）、下肢穿深 max 98.3mm
//   （下肢完全没有接触约束）、脚下探 −117.7mm（goal 投影没有地面项）。
//   这三个数就是 Phase 1/3a/3b 要消灭的三个类 ✓。
// 2026-12-11 按实测收紧（上一批修完求解器 + 肩 / 髋关节区从审计里剔除之后）：
//   手臂链 max 34.9mm（基体 case-13）/ 21.1mm（随机体型 case-0）⇒ 62 → 45
//   手 max 1.3mm（基体）/ 17.8mm（随机体型 case-0）⇒ 30 → 25
const GATE_ARM_MM = 45
// 下肢**硬接触**（腿 vs 对侧大腿、小腿 / 足 vs 躯干与对侧大腿；骨对骨）：
// 2026-12-11 拆出软组织类之后单独把关。腿间接触修正落地前后实测：
//   修前：随机体型 case-1 大腿互相陷进 23.0 / 22.2mm、小腿陷进对侧大腿 51.5mm
//   修后：全 36 例最大 **4.4mm**（基体 24 例全 0）⇒ 门禁 8mm
const GATE_LEG_HARD_MM = 8
// 大腿 vs 躯干（髋褶 / 腹部软组织压缩，不是穿模）：门禁量**占躯干半径的比例**，
// 与体型大小无关。实测（2026-12-11）：基体最大 39.9mm（34% 半径）、随机体型最大
// 69.7mm（50% 半径）⇒ 门禁 55%。绝对毫米数只做报告：腹部能被压扁几厘米是生理事实
// （坐姿大腿入腹 37.1mm、抱膝更深），但大腿不该越过躯干半径的一半太多 —— 体干有
// 压不扁的核心。
const GATE_BELLY_FRAC = 0.55
// 脚离地门禁：2026-12-10 从 140mm 收到 20mm。
//   之前是 140mm：脚尖扎地 109mm 一直没人管（门禁太松放过了）。
//   根因：脚底的地面抬升是**比例项加在原始意图目标上**，目标每子步从意图重解析 ⇒
//   不动点只补回赤字的 1/3（goal = raw + 0.25·dig）⇒ 扎地一直在。
//   改成**累积积分器**（+ 改善即收 + 1mm 死区）后实测基体 24 例最差 −5.5mm、
//   随机体型 12 例最差 −5.7mm ⇒ 门禁收到 20mm（余量 3.5 倍）。
const GATE_FOOT_MM = 20
// 手臂链与**手**分开把关（issue 010 Phase 3b）：链的穿深由肘位决定、手的穿深由目标投影
// 与指尖避让决定，混在一个门禁里会互相掩盖。实测（2026-12-08）：链 max 36.3 / 23.3mm，
// 手 max 8.0 / 14.0mm —— 手这一档余量给到 30mm，专拦「链让开了、手扎进去」这类回归
// （半径口径实验里手入大腿到过 66mm）。
const GATE_HAND_MM = 25

describe('姿势 fuzz：预设之外的组合空间（真网格审计）', () => {
  it('基体型 24 例：手臂/下肢穿深与脚离地在门禁内', () => {
    const results = runFuzz(fx, 20261122, 24)
    const report = summarize(results)
    console.log(`[pose-fuzz 基线]\n${report}`)
    for (const r of results) {
      // 落定率 100%（issue 010 Phase 3c）：不落定 = 撞到子步上限，姿势还在漂，门禁读数不可信
      expect(r.settled, `${r.id} 不落定`).toBe(true)
      expect(r.armPen.maxPen, `${r.id} 手臂穿深 ${(r.armPen.maxPen * 1000).toFixed(1)}mm（${r.armPen.label}）`)
        .toBeLessThanOrEqual(GATE_ARM_MM / 1000)
      expect(r.legPen, `${r.id} 下肢硬接触穿深 ${(r.legPen * 1000).toFixed(1)}mm（${r.legPenLabel}）`)
        .toBeLessThanOrEqual(GATE_LEG_HARD_MM / 1000)
      expect(r.bellyFrac, `${r.id} 大腿入腹 ${(r.bellyPen * 1000).toFixed(1)}mm（占躯干半径 ${(r.bellyFrac * 100).toFixed(0)}%，${r.bellyLabel}）`)
        .toBeLessThanOrEqual(GATE_BELLY_FRAC)
      expect(r.footClearance, `${r.id} 脚离地 ${(r.footClearance * 1000).toFixed(1)}mm`)
        .toBeGreaterThanOrEqual(-GATE_FOOT_MM / 1000)
      expect(r.armPen.handPen, `${r.id} 手穿深 ${(r.armPen.handPen * 1000).toFixed(1)}mm（${r.armPen.handLabel}）`)
        .toBeLessThanOrEqual(GATE_HAND_MM / 1000)
    }
  }, 120_000)

  it('随机体型 12 例：morph 形变后的身体同样在门禁内', () => {
    const results = runFuzz(fx, 990_117, 12, { morphs: true })
    const report = summarize(results)
    console.log(`[pose-fuzz 体型]\n${report}`)
    for (const r of results) {
      expect(r.settled, `${r.id} 不落定`).toBe(true)
      expect(r.armPen.maxPen, `${r.id} 手臂穿深 ${(r.armPen.maxPen * 1000).toFixed(1)}mm（${r.armPen.label}）`)
        .toBeLessThanOrEqual(GATE_ARM_MM / 1000)
      expect(r.legPen, `${r.id} 下肢硬接触穿深 ${(r.legPen * 1000).toFixed(1)}mm（${r.legPenLabel}）`)
        .toBeLessThanOrEqual(GATE_LEG_HARD_MM / 1000)
      expect(r.bellyFrac, `${r.id} 大腿入腹 ${(r.bellyPen * 1000).toFixed(1)}mm（占躯干半径 ${(r.bellyFrac * 100).toFixed(0)}%，${r.bellyLabel}）`)
        .toBeLessThanOrEqual(GATE_BELLY_FRAC)
      expect(r.armPen.handPen, `${r.id} 手穿深 ${(r.armPen.handPen * 1000).toFixed(1)}mm（${r.armPen.handLabel}）`)
        .toBeLessThanOrEqual(GATE_HAND_MM / 1000)
    }
  }, 120_000)

  it('确定性：同种子两轮 fuzz 逐位一致', () => {
    const run = (): string => {
      const rng = mulberry32(777)
      const { host } = createSolverHostFixture(fx)
      const metrics = fixtureMetrics(fx)
      const parts = [1, 2, 3].map((i) => {
        const targets = randomTargetOf(rng, metrics)
        const r = runFuzzCase(fx, host, metrics, `d-${i}`, targets)
        return `${r.id}|${r.settled}|${r.armPen.maxPen.toFixed(9)}|${r.legPen.toFixed(9)}|${r.footClearance.toFixed(9)}`
      })
      return parts.join('\n')
    }
    expect(run()).toBe(run())
  }, 120_000)
})
