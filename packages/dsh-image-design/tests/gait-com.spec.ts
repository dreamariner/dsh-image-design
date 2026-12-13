// 质心轨迹与 ZMP（issue 010 Phase 5 余项）—— 先量后定门禁。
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
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!
}

interface Row {
  i: number
  clipCom: TrackPoint
  solvedCom: TrackPoint
  marginClip: number
  marginSolved: number
  marginStatic: number
  dynamic: boolean
}

function measure(clip: IntentClip, stride: number): { rows: Row[]; accelSolved: TrackPoint[]; accelClip: TrackPoint[] } {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  const rows: Row[] = []
  for (let i = 0; i < clip.frameCount; i += stride) {
    const t = clip.keyframes[i]!.targets
    solver.setTargets(t, { reset: true })
    const res = solver.settle()
    if (!res.settled) throw new Error(`frame ${i} 不落定`)
    const z0 = solver.debugZmp()
    const com = z0.com
    rows.push({
      i,
      clipCom: clip.source.com[i]!,
      solvedCom: { x: com.x, y: com.y, z: com.z },
      marginClip: z0.margin,
      marginSolved: 0,
      marginStatic: solver.debugCenterOfMass().margin,
      dynamic: t.balance === 'dynamic',
    })
  }
  const dt = clip.source.frameTime * stride
  const accelSolved = robustAcceleration(rows.map((r) => r.solvedCom), dt).accel
  const accelClip = robustAcceleration(rows.map((r) => r.clipCom), dt).accel
  rows.forEach((r, k) => {
    // 用**解出来的质心轨迹**差分出的加速度重算 ZMP（动态模式只报告不修正，姿势不变）
    const t = clip.keyframes[r.i]!.targets
    solver.setTargets(t, { reset: true })
    solver.settle()
    const a = accelSolved[k]!
    r.marginSolved = solver.debugZmp({ x: a.x, y: 0, z: a.z }).margin
  })
  return { rows, accelSolved, accelClip }
}

describe('质心轨迹（量测）', () => {
  for (const [file, id, stride] of [['02_01.bvh', 'cmu-walk', 4], ['02_03.bvh', 'cmu-run', 4], ['141_16.bvh', 'cmu-wave', 4]] as const) {
    it(`${id}：片段层运动学质心 vs 求解器质心；ZMP 裕度`, () => {
      const clip = load(file, id)
      const { rows, accelSolved, accelClip } = measure(clip, stride)
      const dev = rows.map((r) => Math.hypot(r.clipCom.x - r.solvedCom.x, r.clipCom.y - r.solvedCom.y, r.clipCom.z - r.solvedCom.z))
      const mag = (a: TrackPoint[]): number[] => a.map((p) => Math.hypot(p.x, p.z))
      const dyn = rows.filter((r) => r.dynamic)
      const mClip = dyn.map((r) => r.marginClip * 1000)
      const mSolved = dyn.map((r) => r.marginSolved * 1000)
      const mStatic = dyn.map((r) => r.marginStatic * 1000)
      console.log(
        `[${id}] 帧 ${rows.length}（步长 ${stride}）\n` +
        `  质心偏差 mm：p50 ${mm(pct(dev, 0.5))} p90 ${mm(pct(dev, 0.9))} max ${mm(Math.max(...dev))}\n` +
        `  |a| 片段层 p50 ${pct(mag(accelClip), 0.5).toFixed(2)} p90 ${pct(mag(accelClip), 0.9).toFixed(2)} max ${Math.max(...mag(accelClip)).toFixed(2)}\n` +
        `  |a| 求解层 p50 ${pct(mag(accelSolved), 0.5).toFixed(2)} p90 ${pct(mag(accelSolved), 0.9).toFixed(2)} max ${Math.max(...mag(accelSolved)).toFixed(2)}\n` +
        `  跳变帧 ${clip.source.comAccelJumpFrames.length}：${clip.source.comAccelJumpFrames.slice(0, 20).join(',')}\n` +
        `  ZMP 裕度（片段层加速度）n=${mClip.length} min ${Math.min(...mClip).toFixed(1)} p10 ${pct(mClip, 0.1).toFixed(1)} p50 ${pct(mClip, 0.5).toFixed(1)} p90 ${pct(mClip, 0.9).toFixed(1)} 负 ${mClip.filter((v) => v < 0).length}\n` +
        `  ZMP 裕度（求解质心差分）n=${mSolved.length} min ${Math.min(...mSolved).toFixed(1)} p10 ${pct(mSolved, 0.1).toFixed(1)} p50 ${pct(mSolved, 0.5).toFixed(1)} p90 ${pct(mSolved, 0.9).toFixed(1)} 负 ${mSolved.filter((v) => v < 0).length}\n` +
        `  静态质心裕度 min ${Math.min(...mStatic).toFixed(1)} p50 ${pct(mStatic, 0.5).toFixed(1)}`,
      )
      expect(rows.length).toBeGreaterThan(10)
    }, 600_000)
  }
})
