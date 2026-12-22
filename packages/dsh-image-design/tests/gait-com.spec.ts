// 质心轨迹与 ZMP（issue 010 Phase 5 余项）。
//
// 三件事：
//   1) 片段层的**运动学质心**（重定向几何按人体测量学占比加权，不依赖求解器）与
//      求解器真正解出来的质心对得上（差值主要是口径差导致的常值偏移）；
//   2) 质心加速度是**全帧率**差分出来的（步频 2Hz 的分量在抽样后的帧网格上会被
//      中值滤波抹掉：实测抽样 4 帧时 |a| p50 从 0.71 掉到 0.21 m/s²）；
//   3) ZMP 裕度的分布（只报告，不改姿势：动态模式是 report-only）。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseBvh, retargetBvh, type IntentClip } from '../src/client/mannequin/bvh.ts'
import { robustAcceleration, type TrackPoint } from '../src/client/mannequin/gait.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const ASSETS = join(import.meta.dirname, '..', 'assets', 'mocap')

function load(file: string, id: string): IntentClip {
  const parsed = parseBvh(readFileSync(join(ASSETS, file), 'utf8'))
  return retargetBvh(parsed, { metrics, id, name: id })
}

const mm = (v: number): string => (v * 1000).toFixed(1)
function pct(values: number[], p: number): number {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!
}
const stat = (v: number[]): string =>
  v.length === 0
    ? 'n=0'
    : `n=${v.length} min ${Math.min(...v).toFixed(1)} p10 ${pct(v, 0.1).toFixed(1)} p50 ${pct(v, 0.5).toFixed(1)} p90 ${pct(v, 0.9).toFixed(1)} 负 ${v.filter((x) => x < 0).length}`

interface Measured {
  clip: IntentClip
  solvedCom: TrackPoint[]
  accelSolved: TrackPoint[]
  accelClip: TrackPoint[]
  marginClip: number[]
  marginSolved: number[]
  marginStatic: number[]
  dev: number[]
}

/** 全帧率逐帧求解（规范复位）→ 质心轨迹 → 稳健差分 → ZMP 裕度。 */
function measure(clip: IntentClip): Measured {
  const n = clip.frameCount
  const dt = clip.source.frameTime
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  const solvedCom: TrackPoint[] = []
  const marginClip: number[] = []
  const marginStatic: number[] = []
  const dyn: boolean[] = []
  for (let i = 0; i < n; i++) {
    const t = clip.keyframes[i]!.targets
    solver.setTargets(t, { reset: true })
    const res = solver.settle()
    if (!res.settled) throw new Error(`帧 ${i} 不落定`)
    const z = solver.debugZmp()
    solvedCom.push({ x: z.com.x, y: z.com.y, z: z.com.z })
    dyn.push(t.balance === 'dynamic')
    if (dyn[i]) marginClip.push(z.margin * 1000)
    if (t.balance === 'static') marginStatic.push(solver.debugCenterOfMass().margin * 1000)
  }
  const accelSolved = robustAcceleration(solvedCom, dt).accel
  const accelClip = robustAcceleration(clip.source.com, dt).accel
  const marginSolved: number[] = []
  for (let i = 0; i < n; i++) {
    if (!dyn[i]) continue
    solver.setTargets(clip.keyframes[i]!.targets, { reset: true })
    solver.settle()
    const a = accelSolved[i]!
    marginSolved.push(solver.debugZmp({ x: a.x, y: 0, z: a.z }).margin * 1000)
  }
  const dev = solvedCom.map((c, i) => {
    const k = clip.source.com[i]!
    return Math.hypot(c.x - k.x, c.y - k.y, c.z - k.z)
  })
  return { clip, solvedCom, accelSolved, accelClip, marginClip, marginSolved, marginStatic, dev }
}

const mag = (a: TrackPoint[]): number[] => a.map((p) => Math.hypot(p.x, p.z))

/** 根位逐帧步长（米）。 */
function rootSteps(clip: IntentClip): number[] {
  const roots = clip.keyframes.map((k) => k.targets.root)
  return roots.map((r, i) => (i === 0 ? 0 : Math.hypot(r.x - roots[i - 1]!.x, r.y - roots[i - 1]!.y, r.z - roots[i - 1]!.z)))
}

/**
 * 根位连续性：单帧步长不得超过「3.5 倍中位步长」，静止型片段（中位 < 5mm）放宽到 15mm，
 * 任何片段都不得超过 60mm。
 *
 * 修前实测（2026-12-13）：walk 13 帧跳变、最大 80.9mm/帧（正常步长 8.7mm）；wave 最大
 * 37.9mm（站立动作，中位 2.3mm）。根因是可达域投影只在钉地帧生效，钉地一结束修正量
 * 瞬间归零（自由根位比站姿可达高度高 10cm）。
 */
function expectRootContinuous(clip: IntentClip): void {
  const steps = rootSteps(clip).slice(1)
  const sorted = [...steps].sort((a, b) => a - b)
  const med = sorted[Math.floor(sorted.length / 2)]!
  const max = sorted[sorted.length - 1]!
  const limit = Math.max(3.5 * med, 0.015)
  console.log(`  根位步长 mm：中位 ${mm(med)} p95 ${mm(pct(sorted, 0.95))} 最大 ${mm(max)}（门限 ${mm(limit)}）`)
  expect(max, `${clip.id} 根位单帧 ${mm(max)}mm（中位 ${mm(med)}mm）`).toBeLessThanOrEqual(limit)
  expect(max, `${clip.id} 根位单帧 ${mm(max)}mm`).toBeLessThanOrEqual(0.06)
}

describe('质心轨迹与 ZMP', () => {
  it('walk：片段层质心与求解器质心对得上；加速度量级合理；ZMP 裕度', () => {
    const m = measure(load('02_01.bvh', 'cmu-walk'))
    const dc = mag(m.accelClip)
    const ds = mag(m.accelSolved)
    console.log(
      `[walk] 帧 ${m.clip.frameCount}\n` +
      `  质心偏差 mm：p50 ${mm(pct(m.dev, 0.5))} p90 ${mm(pct(m.dev, 0.9))} max ${mm(Math.max(...m.dev))}\n` +
      `  |a| 片段层 p50 ${pct(dc, 0.5).toFixed(2)} p90 ${pct(dc, 0.9).toFixed(2)} max ${Math.max(...dc).toFixed(2)}\n` +
      `  |a| 求解层 p50 ${pct(ds, 0.5).toFixed(2)} p90 ${pct(ds, 0.9).toFixed(2)} max ${Math.max(...ds).toFixed(2)}\n` +
      `  跳变帧 ${m.clip.source.comAccelJumpFrames.length}\n` +
      `  ZMP 裕度（片段层加速度）${stat(m.marginClip)}\n` +
      `  ZMP 裕度（求解质心差分）${stat(m.marginSolved)}\n` +
      `  静态质心裕度 ${stat(m.marginStatic)}`,
    )
    expectRootContinuous(m.clip)
    // 片段层运动学质心 vs 求解器质心：差值是口径差（段质心取骨对中点 vs 体积质量）带来的
    // 常值偏移，量级 5~8cm；加速度只取决于变化量，所以这个偏移不影响 ZMP 的加速度项。
    expect(Math.max(...m.dev)).toBeLessThanOrEqual(0.09)
    // 加速度量级：真人步行 ±2、奔跑 ±8 m/s²。修前（根位二阶差分 + 抽样）p90 是 0.3 m/s²。
    expect(pct(dc, 0.9)).toBeGreaterThanOrEqual(1)
    expect(pct(dc, 0.9)).toBeLessThanOrEqual(9)
    expect(m.dev.length).toBeGreaterThan(100)
  }, 600_000)

  it('run：加速度量级与 ZMP 裕度', () => {
    const m = measure(load('02_03.bvh', 'cmu-run'))
    const dc = mag(m.accelClip)
    const ds = mag(m.accelSolved)
    console.log(
      `[run] 帧 ${m.clip.frameCount}\n` +
      `  质心偏差 mm：p50 ${mm(pct(m.dev, 0.5))} p90 ${mm(pct(m.dev, 0.9))} max ${mm(Math.max(...m.dev))}\n` +
      `  |a| 片段层 p50 ${pct(dc, 0.5).toFixed(2)} p90 ${pct(dc, 0.9).toFixed(2)} max ${Math.max(...dc).toFixed(2)}\n` +
      `  |a| 求解层 p50 ${pct(ds, 0.5).toFixed(2)} p90 ${pct(ds, 0.9).toFixed(2)} max ${Math.max(...ds).toFixed(2)}\n` +
      `  ZMP 裕度（片段层加速度）${stat(m.marginClip)}\n` +
      `  ZMP 裕度（求解质心差分）${stat(m.marginSolved)}`,
    )
    expectRootContinuous(m.clip)
    expect(Math.max(...m.dev)).toBeLessThanOrEqual(0.09)
    expect(pct(dc, 0.9)).toBeGreaterThanOrEqual(1)
    expect(pct(dc, 0.9)).toBeLessThanOrEqual(9)
    expect(m.dev.length).toBeGreaterThan(100)
  }, 600_000)

  it('wave：站立片段根位连续（悬停判据不让它多出钉地跳变）', () => {
    const clip = load('141_16.bvh', 'cmu-wave')
    console.log('[wave] 接触段：' + (['Left', 'Right'] as const).map((sd) => `${sd} ${clip.source.contacts[sd].map((c) => `[${c.start}..${c.end} 核心 ${c.coreStart}..${c.coreEnd}]`).join(' ')}`).join(' | '))
    expectRootContinuous(clip)
  })

  it('确定性：两次重定向的质心轨迹与 comAccel 逐位一致', () => {
    const a = load('02_03.bvh', 'cmu-run')
    const b = load('02_03.bvh', 'cmu-run')
    expect(JSON.stringify(b.source.com)).toBe(JSON.stringify(a.source.com))
    expect(JSON.stringify(b.keyframes.map((k) => k.targets.comAccel ?? null)))
      .toBe(JSON.stringify(a.keyframes.map((k) => k.targets.comAccel ?? null)))
    expect(JSON.stringify(b.keyframes.map((k) => k.targets.root)))
      .toBe(JSON.stringify(a.keyframes.map((k) => k.targets.root)))
  })

  it('稳健差分：单帧跳变被抹掉，常速轨迹的加速度恒为 0', () => {
    // 匀速 1 m/s（120fps）→ 加速度 0；第 60 帧人为跳 5cm（钉地锚切换的量级）
    const dt = 1 / 120
    const track = Array.from({ length: 200 }, (_, i) => ({ x: 0, y: 0, z: (i + (i >= 60 ? 6 : 0)) * dt }))
    const { accel, jumpFrames } = robustAcceleration(track, dt)
    expect(Math.max(...accel.map((a) => Math.hypot(a.x, a.y, a.z)))).toBeLessThan(1e-9)
    expect(jumpFrames).toContain(59)
    // 抛物线（恒定加速度 2 m/s²）→ 二阶差分还原出 2（两端除外）
    const parab = Array.from({ length: 200 }, (_, i) => ({ x: 0, y: 0, z: 0.5 * 2 * (i * dt) ** 2 }))
    const mid = robustAcceleration(parab, dt).accel[100]!
    expect(mid.z).toBeCloseTo(2, 6)
  })
})
