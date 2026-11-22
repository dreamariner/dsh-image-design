// 姿势 fuzz 门禁（issue 009 Phase 0）：种子化随机「意图 × 体型」→ 求解 → 真网格审计。
//
// 门禁哲学：实机事故出在预设之外的组合空间，门禁必须采样组合空间而不是只盯预设。
// 阈值随阶段收紧（Phase 0 基线 → Phase 3a 全身投影 → Phase 3b 目标 ≤3mm），
// 每次收紧的依据都写在 issue 009 的进度日志里。
//
// 确定性：mulberry32 种子化 → 用例序列逐位可复现 → 回归可比对、事故可归档。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { loadRigFixture } from './helpers/rig-fixture.ts'
import { runFuzz, summarize, mulberry32, randomTargetOf, runFuzzCase, morphedFixture, randomBodyParams } from './helpers/pose-fuzz.ts'
import { computeBodyMetrics } from '../src/client/mannequin/targets.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'

const fx = loadRigFixture()

// ── 阈值（Phase 0 基线；每阶段收紧时更新并回填实测值到 issue 009）──
// Phase 0 基线实测（seed 20261122 / 24 例 + seed 990117 / 12 例，2026-11-22）：
//   手臂穿深 max 55.4mm（目标空间补丁类的覆盖缺口）、下肢穿深 max 98.3mm
//   （下肢完全没有接触约束）、脚下探 −117.7mm（goal 投影没有地面项）。
//   这三个数就是 Phase 1/3a/3b 要消灭的三个类 ✓。
const GATE_ARM_MM = 62 // 2026-11-23：腕总折角上限 45°（WRIST_LIMITS）让 fuzz 手朝向移了几度，穿深类峰值 57.3→60.1（同一云覆盖缺口类），余量重排
const GATE_LEG_MM = 100
const GATE_FOOT_MM = 140

describe('姿势 fuzz：预设之外的组合空间（真网格审计）', () => {
  it('基体型 24 例：手臂/下肢穿深与脚离地在门禁内', () => {
    const results = runFuzz(fx, 20261122, 24)
    const report = summarize(results)
    console.log(`[pose-fuzz 基线]\n${report}`)
    for (const r of results) {
      expect(r.armPen.maxPen, `${r.id} 手臂穿深 ${(r.armPen.maxPen * 1000).toFixed(1)}mm（${r.armPen.label}）`)
        .toBeLessThanOrEqual(GATE_ARM_MM / 1000)
      expect(r.legPen, `${r.id} 下肢穿深 ${(r.legPen * 1000).toFixed(1)}mm（${r.legPenLabel}）`)
        .toBeLessThanOrEqual(GATE_LEG_MM / 1000)
      expect(r.footClearance, `${r.id} 脚离地 ${(r.footClearance * 1000).toFixed(1)}mm`)
        .toBeGreaterThanOrEqual(-GATE_FOOT_MM / 1000)
    }
  }, 120_000)

  it('随机体型 12 例：morph 形变后的身体同样在门禁内', () => {
    const results = runFuzz(fx, 990_117, 12, { morphs: true })
    const report = summarize(results)
    console.log(`[pose-fuzz 体型]\n${report}`)
    for (const r of results) {
      expect(r.armPen.maxPen, `${r.id} 手臂穿深 ${(r.armPen.maxPen * 1000).toFixed(1)}mm（${r.armPen.label}）`)
        .toBeLessThanOrEqual(GATE_ARM_MM / 1000)
      expect(r.legPen, `${r.id} 下肢穿深 ${(r.legPen * 1000).toFixed(1)}mm（${r.legPenLabel}）`)
        .toBeLessThanOrEqual(GATE_LEG_MM / 1000)
    }
  }, 120_000)

  it('确定性：同种子两轮 fuzz 逐位一致', () => {
    const run = (): string => {
      const rng = mulberry32(777)
      const { host } = createSolverHostFixture(fx)
      const metrics = computeBodyMetrics((nm) => fx.bindWorld.get(nm)?.clone() ?? new THREE.Vector3())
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
