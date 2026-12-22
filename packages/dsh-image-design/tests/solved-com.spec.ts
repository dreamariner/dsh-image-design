// 统一质心口径（issue 010 Phase 5 余项）：`applySolvedCom` / `clearSolvedCom`。
//
// 片段层的运动学质心与求解器落定后的质心不是同一个量（水平差 σ 5~11mm）。`debugZmp()`
// 拿求解器质心的位置配片段层的加速度，读数自相矛盾：walk 落出 161/340（混合口径），
// 位置与加速度都取求解器质心时是 217/340。换口径后 `debugZmp()` 就是一致口径。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { applySolvedCom, clearSolvedCom, parseBvh, retargetBvh, type IntentClip } from '../src/client/mannequin/bvh.ts'
import { robustAcceleration, type TrackPoint } from '../src/client/mannequin/gait.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const ASSETS = join(import.meta.dirname, '..', 'assets', 'mocap')
const mm = (v: number): string => (v * 1000).toFixed(1)
const pct = (v: number[], p: number): number => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(p * v.length))]!
const stat = (v: number[]): string => `n=${v.length} p10 ${mm(pct(v, 0.1))} p50 ${mm(pct(v, 0.5))} 负 ${v.filter((x) => x < 0).length}`

function load(file: string, id: string, opts: { keyframeStride?: number; zmp?: boolean } = {}): IntentClip {
  const parsed = parseBvh(readFileSync(join(ASSETS, file), 'utf8'))
  return retargetBvh(parsed, {
    metrics,
    id,
    name: id,
    ...(opts.keyframeStride === undefined ? {} : { keyframeStride: opts.keyframeStride }),
    ...(opts.zmp === true ? { zmp: { enabled: true } } : {}),
  })
}

/** 逐关键帧规范复位求解，返回求解器质心轨迹（抽样片段的中间帧线性插值）与混合口径的裕度。 */
function solveTrack(clip: IntentClip): { track: TrackPoint[]; mixed: number[]; dynamic: boolean[] } {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  const n = clip.frameCount
  const track: Array<TrackPoint | null> = new Array(n).fill(null)
  const dynamic: boolean[] = new Array(n).fill(false)
  const mixed: number[] = []
  for (const k of clip.keyframes) {
    const i = Math.round(k.t / clip.source.frameTime)
    solver.setTargets(k.targets, { reset: true })
    if (!solver.settle().settled) throw new Error(`帧 ${i} 不落定`)
    const z = solver.debugZmp()
    track[i] = { x: z.com.x, y: z.com.y, z: z.com.z }
    dynamic[i] = k.targets.balance === 'dynamic'
    if (dynamic[i]) mixed.push(z.margin)
  }
  const out: TrackPoint[] = []
  for (let i = 0; i < n; i++) {
    const here = track[i]
    if (here !== null) { out.push(here); continue }
    let lo = i - 1
    while (lo >= 0 && track[lo] === null) lo--
    let hi = i + 1
    while (hi < n && track[hi] === null) hi++
    const a = lo >= 0 ? track[lo]! : null
    const b = hi < n ? track[hi]! : null
    if (a !== null && b !== null) {
      const u = (i - lo) / (hi - lo)
      out.push({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, z: a.z + (b.z - a.z) * u })
    } else {
      out.push({ ...(a ?? b)! })
    }
  }
  return { track: out, mixed, dynamic }
}

/** 逐关键帧重解，按给定加速度读裕度（accel 为 undefined 时读 `debugZmp()` 自己的加速度）。 */
function readMargins(clip: IntentClip, dynamic: boolean[], accel?: TrackPoint[]): number[] {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  const out: number[] = []
  for (const k of clip.keyframes) {
    const i = Math.round(k.t / clip.source.frameTime)
    if (!dynamic[i]) continue
    solver.setTargets(k.targets, { reset: true })
    solver.settle()
    out.push(solver.debugZmp(accel?.[i]).margin)
  }
  return out
}

describe('统一质心口径', () => {
  it('换口径后 debugZmp() 就是一致口径（逐帧相同）', () => {
    const clip = load('02_01.bvh', 'cmu-walk')
    const { track, mixed, dynamic } = solveTrack(clip)
    const own = readMargins(clip, dynamic, robustAcceleration(track, clip.source.frameTime).accel)
    applySolvedCom(clip, track)
    const after = readMargins(clip, dynamic)
    expect(clip.source.comSource).toBe('solver')
    expect(after.length).toBe(own.length)
    let worst = 0
    for (let i = 0; i < own.length; i++) worst = Math.max(worst, Math.abs(after[i]! - own[i]!))
    console.log(
      `[统一口径] cmu-walk：混合口径 ${stat(mixed)}\n    一致口径 ${stat(own)}\n    换口径后 debugZmp() ${stat(after)}；逐帧最大差 ${worst.toExponential(2)}m`,
    )
    expect(worst).toBeLessThanOrEqual(1e-12)
    // 一致口径确实比混合口径差（量过的结论，钉住别让它悄悄变回去）
    expect(own.filter((x) => x < 0).length).toBeGreaterThan(mixed.filter((x) => x < 0).length)
  }, 1_800_000)

  it('clearSolvedCom 还原成逐位相同的原始关键帧（逐帧与抽样 4 帧两种）', () => {
    for (const stride of [1, 4]) {
      const clip = load('02_03.bvh', 'cmu-run', { keyframeStride: stride })
      const before = JSON.stringify(clip.keyframes)
      const comBefore = JSON.stringify(clip.source.com)
      const { track } = solveTrack(clip)
      applySolvedCom(clip, track)
      expect(JSON.stringify(clip.keyframes), `stride ${stride} 换口径后不该逐位相同`).not.toBe(before)
      expect(clip.source.comSource).toBe('solver')
      clearSolvedCom(clip)
      expect(clip.source.comSource).toBe('kinematic')
      expect(JSON.stringify(clip.keyframes), `stride ${stride} 还原`).toBe(before)
      expect(JSON.stringify(clip.source.com), `stride ${stride} 质心还原`).toBe(comBefore)
      // 再换一次、再还原：幂等
      applySolvedCom(clip, track)
      clearSolvedCom(clip)
      expect(JSON.stringify(clip.keyframes), `stride ${stride} 二次还原`).toBe(before)
    }
  }, 1_800_000)

  it('长度不对直接报错（别把半条轨迹写进关键帧）', () => {
    const clip = load('02_03.bvh', 'cmu-run', { keyframeStride: 4 })
    expect(() => applySolvedCom(clip, clip.source.com.slice(1))).toThrow(/长度/)
  })

  it('ZMP 修正（片段层，默认关）在一致口径下兑现多少（只报告）', () => {
    const off = load('02_01.bvh', 'cmu-walk')
    const on = load('02_01.bvh', 'cmu-walk', { zmp: true })
    const rows: string[] = []
    for (const [label, clip] of [['关', off], ['开', on]] as const) {
      const { track, mixed, dynamic } = solveTrack(clip)
      const own = readMargins(clip, dynamic, robustAcceleration(track, clip.source.frameTime).accel)
      rows.push(`[统一口径] ZMP 修正${label}：混合 ${stat(mixed)}；一致 ${stat(own)}`)
    }
    console.log(rows.join('\n'))
  }, 3_600_000)
})
