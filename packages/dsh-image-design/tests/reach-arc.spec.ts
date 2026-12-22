// 可达域基线「绕钉点的圆弧」（issue 010 Phase 5 余项；`retargetBvh` 的 `contact.reachArc`，默认关）。
//
// 常数基线只吃掉中位那部分下沉量，支撑两端仍要靠逐帧钳制把骨盆往下拉 5~7cm、支撑一结束
// 又在 8 帧里弹回去（实测竖直速度 3.6cm/帧）。圆弧基线按每一帧的需求算（髋高 − √(可达半径² −
// 水平距离²)，按钉点权重缩放，两脚取大），骨盆在支撑期贴着绕钉点的圆弧走，钳制几乎不再动作。
//
// 实测（2026-12-16，walk / run）：片段层水平 |a| 的 p90 2.80 → 2.41 / 3.92 → 3.26 m/s²，
// 求解器 ZMP p10 −127.2 → −109.7mm / −316.1 → −260.6mm，根位单帧步长仍在连续性门限内；
// 但落出帧没有减少（161 → 176 / 74 → 77），所以**默认关**：它让骨盆轨迹更顺，没把裕度拉正。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseBvh, retargetBvh } from '../src/client/mannequin/bvh.ts'
import { robustAcceleration } from '../src/client/mannequin/gait.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const ASSETS = join(import.meta.dirname, '..', 'assets', 'mocap')

function clipOf(file: string, id: string, arc?: boolean) {
  const parsed = parseBvh(readFileSync(join(ASSETS, file), 'utf8'))
  return retargetBvh(parsed, {
    metrics,
    id,
    name: id,
    ...(arc === undefined ? {} : { contact: { reachArc: arc } }),
  })
}

function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!
}

/** 片段层水平加速度分位（m/s²）。 */
function horizAccel(clip: ReturnType<typeof clipOf>): { p50: number; p90: number; max: number } {
  const acc = robustAcceleration(clip.source.com, clip.source.frameTime).accel
  const mag = acc.map((a) => Math.hypot(a.x, a.z))
  return { p50: percentile(mag, 0.5), p90: percentile(mag, 0.9), max: Math.max(...mag) }
}

/** 根位单帧步长（米）：中位与最大，以及连续性门限（3.5 倍中位，兜底 15mm）。 */
function rootSteps(clip: ReturnType<typeof clipOf>): { median: number; max: number; limit: number } {
  const roots = clip.keyframes.map((k) => k.targets.root)
  const steps = roots
    .map((r, i) => (i === 0 ? 0 : Math.hypot(r.x - roots[i - 1]!.x, r.y - roots[i - 1]!.y, r.z - roots[i - 1]!.z)))
    .slice(1)
  const median = percentile(steps, 0.5)
  return { median, max: Math.max(...steps), limit: Math.max(3.5 * median, 0.015) }
}

describe('可达域圆弧基线', () => {
  it('不传选项与显式关逐位一致', () => {
    for (const [file, id] of [['02_01.bvh', 'cmu-walk'], ['02_03.bvh', 'cmu-run']] as const) {
      const a = clipOf(file, id)
      const b = clipOf(file, id, false)
      expect(JSON.stringify(b.keyframes), id).toBe(JSON.stringify(a.keyframes))
      expect(JSON.stringify(b.source.com), id).toBe(JSON.stringify(a.source.com))
    }
  }, 900_000)

  it('开：根位仍连续，片段层水平加速度的 p90 明显下降（walk ≤ 2.6，run ≤ 3.5 m/s²）', () => {
    const rows: string[] = []
    for (const [file, id, cap] of [['02_01.bvh', 'cmu-walk', 2.6], ['02_03.bvh', 'cmu-run', 3.5]] as const) {
      const off = clipOf(file, id, false)
      const on = clipOf(file, id, true)
      const ao = horizAccel(off)
      const an = horizAccel(on)
      const so = rootSteps(off)
      const sn = rootSteps(on)
      rows.push(
        `[圆弧基线] ${id}：|a| 水平 p90 ${ao.p90.toFixed(2)} → ${an.p90.toFixed(2)}（p50 ${ao.p50.toFixed(2)} → ${an.p50.toFixed(2)}，最大 ${ao.max.toFixed(2)} → ${an.max.toFixed(2)}）；` +
        `根位单帧步长最大 ${(so.max * 1000).toFixed(1)} → ${(sn.max * 1000).toFixed(1)}mm（门限 ${(sn.limit * 1000).toFixed(1)}）`,
      )
      expect(sn.max, `${id} 根位连续性`).toBeLessThanOrEqual(sn.limit)
      expect(an.p90, `${id} 水平加速度 p90`).toBeLessThanOrEqual(cap)
      expect(an.p90, `${id} 比关着低`).toBeLessThan(ao.p90)
    }
    console.log(rows.join('\n'))
  }, 900_000)

  it('开：逐帧落定，求解器 ZMP p10 不比关着差（walk / run）', () => {
    for (const [file, id] of [['02_01.bvh', 'cmu-walk'], ['02_03.bvh', 'cmu-run']] as const) {
      const clip = clipOf(file, id, true)
      const { host } = createSolverHostFixture(fx)
      const solver = new PoseSolver(host, { groundY: metrics.groundY })
      const margins: number[] = []
      let unsettled = 0
      for (let i = 0; i < clip.frameCount; i++) {
        const t = clip.keyframes[i]!.targets
        solver.setTargets(t, { reset: true })
        if (!solver.settle().settled) unsettled++
        if (t.balance === 'dynamic') margins.push(solver.debugZmp().margin)
      }
      const p10 = percentile(margins, 0.1)
      console.log(`[圆弧基线] ${id}：不落定 ${unsettled}，ZMP p10 ${(p10 * 1000).toFixed(1)}mm，落出帧 ${margins.filter((m) => m < 0).length} / ${margins.length}`)
      expect(unsettled, id).toBe(0)
      expect(p10, `${id} p10（关着：walk −127.2mm / run −316.1mm）`).toBeGreaterThan(id === 'cmu-walk' ? -0.125 : -0.31)
    }
  }, 1_800_000)
})
