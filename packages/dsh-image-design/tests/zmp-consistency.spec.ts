// 骨盆轨迹的动态一致性修正（issue 010 Phase 5 余项；**默认关**，`zmp.enabled` 才跑）。
//
// 为什么默认关：量过。修正后片段层 ZMP 落出帧确实少了（walk 137 → 75），可剩下的落出全是
// 接触切换那几帧的加速度尖峰，平滑的质心位移消不掉；walk 的根位单帧步长被顶到 30.4mm
// （门限 30.7mm），没有余量。详见 issue 010 的「量过又撤回」一节。
//
// 这个文件钉两件事，免得这套件以后被人当死代码删掉或改坏：
//   1) 数学件是对的（格林函数是离散精确逆、凸包几何、修正器在合成用例上确实把 ZMP 拉进
//      支撑多边形且确定）；
//   2) 开关行为：不传选项 = 显式关（逐位一致）；显式开时落出帧变少、修正量有界且光滑、
//      逐帧落定、根位仍连续。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseBvh, retargetBvh, type IntentClip } from '../src/client/mannequin/bvh.ts'
import {
  intersectHulls,
  nearestInside,
  planarHull,
  planarMargin,
  projectOntoPlanes,
  spreadLIPM,
  zmpConsistentCom,
  type PlanarPoint,
  type TrackPoint,
} from '../src/client/mannequin/gait.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const ASSETS = join(import.meta.dirname, '..', 'assets', 'mocap')
const mm = (v: number): string => (v * 1000).toFixed(1)

/** 确定性伪随机（线性同余），不引入 Math.random。 */
function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296 - 0.5
  }
}

const square = (cx: number, cz: number, h: number): PlanarPoint[] => planarHull([
  { x: cx - h, z: cz - h },
  { x: cx + h, z: cz - h },
  { x: cx + h, z: cz + h },
  { x: cx - h, z: cz + h },
])

function load(file: string, id: string, zmp?: { enabled: boolean }): IntentClip {
  const parsed = parseBvh(readFileSync(join(ASSETS, file), 'utf8'))
  return retargetBvh(parsed, { metrics, id, name: id, ...(zmp ? { zmp } : {}) })
}

describe('动态一致性修正（ZMP）', () => {
  it('spreadLIPM 是离散精确逆：c − c″/ω² 逐帧还原输入', () => {
    const n = 120
    const dt = 1 / 120
    const omega = Math.sqrt(9.81 / 0.9)
    const rnd = lcg(20261216)
    const v: PlanarPoint[] = Array.from({ length: n }, () => ({ x: rnd() * 0.2, z: rnd() * 0.2 }))
    const c = spreadLIPM(v, omega, dt)
    const k = 1 / (omega * omega * dt * dt)
    for (let i = 1; i < n - 1; i++) {
      const ex = c[i]!.x - (c[i + 1]!.x - 2 * c[i]!.x + c[i - 1]!.x) * k
      const ez = c[i]!.z - (c[i + 1]!.z - 2 * c[i]!.z + c[i - 1]!.z) * k
      expect(Math.abs(ex - v[i]!.x)).toBeLessThan(1e-9)
      expect(Math.abs(ez - v[i]!.z)).toBeLessThan(1e-9)
    }
    // 低频成分几乎原样通过：常数输入 → 往常数收敛（两端自由截断，所以短片段的中间只到八成；
    // 20 秒的长片段中间才收敛到位）
    const short = spreadLIPM(v.map(() => ({ x: 0.05, z: 0 })), omega, dt)
    expect(short[60]!.x).toBeGreaterThan(0.035)
    expect(short[60]!.x).toBeLessThan(0.05)
    const long = spreadLIPM(Array.from({ length: 2400 }, () => ({ x: 0.05, z: 0 })), omega, dt)
    expect(long[1200]!.x).toBeCloseTo(0.05, 3)
  })

  it('凸包几何：裕度、交、就近拉回、半平面投影', () => {
    const hull = square(0, 0, 0.05)
    expect(planarMargin({ x: 0, z: 0 }, hull)).toBeCloseTo(0.05, 9)
    expect(planarMargin({ x: 0.08, z: 0 }, hull)).toBeCloseTo(-0.03, 9)
    const both = intersectHulls(hull, square(0.05, 0, 0.05))
    expect(both.length).toBe(4)
    expect(Math.min(...both.map((p) => p.x))).toBeCloseTo(0, 9)
    expect(Math.max(...both.map((p) => p.x))).toBeCloseTo(0.05, 9)
    // 就近拉回：包内的点不动，包外的点落在内缩后的边上
    expect(nearestInside({ x: 0.01, z: 0 }, hull, 0.02)).toEqual({ x: 0.01, z: 0 })
    const pulled = nearestInside({ x: 0.08, z: 0 }, hull, 0.02)
    expect(pulled.x).toBeCloseTo(0.03, 9)
    // 半平面「n·x ≥ c 为内」：过原点的两个半平面，投影不放大
    const planes = [{ nx: 1, nz: 0, c: 0 }, { nx: 0, nz: 1, c: 0 }]
    expect(projectOntoPlanes({ x: -0.03, z: -0.01 }, planes)).toEqual({ x: 0, z: 0 })
    const q = projectOntoPlanes({ x: -0.03, z: 0.01 }, planes)
    expect(Math.hypot(q.x, q.z)).toBeLessThanOrEqual(Math.hypot(0.03, 0.01) + 1e-12)
    // 方向弄反就全错：把「δ·n ≤ 余量」原样交给它，会被推到余量那么远（实测 216mm）
    const wrong = projectOntoPlanes({ x: 0, z: 0 }, [{ nx: 1, nz: 0, c: 0.1 }])
    expect(wrong.x).toBeCloseTo(0.1, 9)
    const right = projectOntoPlanes({ x: 0, z: 0 }, [{ nx: -1, nz: 0, c: -0.1 }])
    expect(right).toEqual({ x: 0, z: 0 })
  })

  it('修正器（合成用例）：ZMP 在多边形内则不动；落出则拉回；确定', () => {
    const n = 240
    const dt = 1 / 120
    const supports = Array.from({ length: n }, () => square(0, 0, 0.05))
    const still = (x: number): TrackPoint[] => Array.from({ length: n }, () => ({ x, y: 0.9, z: 0 }))
    const inside = zmpConsistentCom(still(0.01), supports, dt, { heightM: 0.9, insetM: 0.02 })
    expect(inside.delta.every((d) => Math.hypot(d.x, d.z) < 1e-9)).toBe(true)
    const out = zmpConsistentCom(still(0.08), supports, dt, { heightM: 0.9, insetM: 0.02 })
    expect(out.rounds).toBeGreaterThanOrEqual(1)
    // 静止质心的 ZMP 就是它自己：落出 30mm ⇒ 修正后回到多边形内
    expect(Math.min(...out.marginAfter)).toBeGreaterThanOrEqual(0)
    const again = zmpConsistentCom(still(0.08), supports, dt, { heightM: 0.9, insetM: 0.02 })
    expect(JSON.stringify(again)).toBe(JSON.stringify(out))
    // 腾空帧（没有支撑多边形）不约束
    const air = zmpConsistentCom(still(0.5), supports.map(() => []), dt, { heightM: 0.9 })
    expect(air.delta.every((d) => Math.hypot(d.x, d.z) < 1e-9)).toBe(true)
  })

  it('开关：不传选项 = 显式关（逐位一致）；显式开时落出帧变少、修正有界且光滑', () => {
    const off = load('02_01.bvh', 'cmu-walk')
    const explicitOff = load('02_01.bvh', 'cmu-walk', { enabled: false })
    expect(off.source.zmp).toBeUndefined()
    expect(JSON.stringify(explicitOff.keyframes)).toBe(JSON.stringify(off.keyframes))
    const on = load('02_01.bvh', 'cmu-walk', { enabled: true })
    const z = on.source.zmp!
    console.log(
      `[zmp] walk 修正开：落出帧 ${z.negativeInitial} → ${z.negativeActual}，最小裕度 ${mm(z.minMarginInitialM)} → ${mm(z.minMarginActualM)}mm，` +
      `最大修正量 ${mm(z.maxDeltaM)}mm（${z.passes} 轮）`,
    )
    expect(z.negativeActual).toBeLessThan(z.negativeInitial)
    expect(z.maxDeltaM).toBeLessThanOrEqual(0.05)
    // 修正量逐帧步长受 maxStepM（4mm）约束
    for (let i = 1; i < z.delta.length; i++) {
      const step = Math.hypot(z.delta[i]!.x - z.delta[i - 1]!.x, z.delta[i]!.z - z.delta[i - 1]!.z)
      expect(step).toBeLessThanOrEqual(0.004 + 1e-9)
    }
    // 根位仍连续（与 gait-com.spec.ts 同一把尺子）
    const roots = on.keyframes.map((k) => k.targets.root)
    const steps = roots.map((r, i) => (i === 0 ? 0 : Math.hypot(r.x - roots[i - 1]!.x, r.y - roots[i - 1]!.y, r.z - roots[i - 1]!.z))).slice(1)
    const sorted = [...steps].sort((a, b) => a - b)
    const med = sorted[sorted.length >> 1]!
    const max = sorted[sorted.length - 1]!
    console.log(`[zmp] walk 修正开：根位步长 中位 ${mm(med)} 最大 ${mm(max)}（门限 ${mm(Math.max(3.5 * med, 0.015))}）`)
    expect(max).toBeLessThanOrEqual(Math.max(3.5 * med, 0.015))
    expect(max).toBeLessThanOrEqual(0.06)
    // 逐帧落定
    const { host } = createSolverHostFixture(fx)
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    for (const [i, kf] of on.keyframes.entries()) {
      solver.setTargets(kf.targets, { reset: true })
      expect(solver.settle().settled, `第 ${i} 帧不落定`).toBe(true)
    }
  }, 900_000)

  it('run：修正开着也不落出更多帧', () => {
    const on = load('02_03.bvh', 'cmu-run', { enabled: true })
    const z = on.source.zmp!
    console.log(
      `[zmp] run 修正开：落出帧 ${z.negativeInitial} → ${z.negativeActual}，最小裕度 ${mm(z.minMarginInitialM)} → ${mm(z.minMarginActualM)}mm，` +
      `最大修正量 ${mm(z.maxDeltaM)}mm`,
    )
    expect(z.negativeActual).toBeLessThan(z.negativeInitial)
  })
})
