// issue 011 M5：引擎适配层 fuzz 门禁（100 组随机意图 × 混合/极端体型）。
// 判据：引擎接触穿深 ≤ 8mm、求解失败 0、全部在落定预算内落定。
// 网格级穿深另由 pose-fuzz / selfcontact 门禁按补丁层口径把关；这里量的是引擎物理
// 层（体段碰撞球 vs 地面/静态碰撞体）的接触穿深。
import { describe, expect, it } from 'vitest'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { morphedFixture, mulberry32, randomBodyParams, randomTargetOf } from './helpers/pose-fuzz.ts'
import { normalizeMacro, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'
import { EnginePoseSolver } from '../src/client/mannequin/engine/index.ts'

const fx = loadRigFixture()

/** 极端体型表：体脂/肌肉/年龄/比例/种族各推到端点，覆盖评估网格的边缘。 */
function extremeBody(kind: number): PreciseBodyParams {
  const base = {
    measurementsCm: {},
    sculpt: {},
    breast: { cup: 0, firmness: 0, point: 0, gap: 0, droop: 0, nipple: 0 },
    height: 168,
  }
  const raceOf = (r: number) => ({ caucasian: r, asian: r, african: r })
  switch (kind % 5) {
    case 0:
      return { ...base, macro: { gender: 0.5, age: 0.35, muscle: 0, weight: 1, race: raceOf(0.2), proportions: 1 } }
    case 1:
      return { ...base, macro: { gender: 0.5, age: 0, muscle: 1, weight: 0, race: raceOf(0.8), proportions: 0 } }
    case 2:
      return { ...base, macro: { gender: 0, age: 0.6, muscle: 0.2, weight: 0.9, race: { caucasian: 1, asian: 0, african: 0 }, proportions: 0.8 } }
    case 3:
      return { ...base, macro: { gender: 1, age: 0.1, muscle: 0.8, weight: 0.2, race: { caucasian: 0, asian: 0, african: 1 }, proportions: 0.2 } }
    default:
      return { ...base, macro: { gender: 0.2, age: 0.5, muscle: 0.1, weight: 1, race: { caucasian: 0.9, asian: 0.9, african: 0 }, proportions: 0.95 } }
  }
}

describe('engine M5 fuzz：100 组（基体 / 随机体型 / 极端体型）', () => {
  it('全部落定、失败 0、引擎接触穿深 ≤ 8mm', () => {
    const rng = mulberry32(20261221)
    const bodyRng = mulberry32(314159)
    const t0 = performance.now()
    let settledCount = 0
    let failedCases = 0
    let maxPen = 0
    let worstId = ''
    const bad: string[] = []
    for (let i = 0; i < 100; i++) {
      let fixture = fx
      const mode = i % 4
      if (mode === 1 || mode === 3) {
        fixture = morphedFixture(fx, randomBodyParams(rng, bodyRng))
      } else if (mode === 2) {
        const params = extremeBody(i)
        // 与随机体型同源：macro 先过 normalizeMacro，确保宿主质量/能力口径一致
        params.macro = normalizeMacro(params.macro)
        fixture = morphedFixture(fx, params)
      }
      const { host } = createSolverHostFixture(fixture)
      const metrics = fixtureMetrics(fixture)
      const targets = randomTargetOf(rng, metrics)
      const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
      solver.setTargets(targets, { reset: true })
      const res = solver.settle()
      const adapter = solver.engineAdapter()!
      const pen = adapter.engine.stats.maxPenetration
      if (res.settled) settledCount++
      else bad.push(`${i}:unsettled`)
      if (adapter.engine.stats.failures > 0) {
        failedCases++
        bad.push(`${i}:fail${adapter.engine.stats.failures}`)
      }
      if (pen > maxPen) {
        maxPen = pen
        worstId = `${i}(${mode === 0 ? 'base' : mode === 2 ? 'extreme' : 'random'})`
      }
      expect(adapter.engine.stats.failures, `case-${i} 求解失败`).toBe(0)
      expect(pen, `case-${i} 引擎接触穿深 ${(pen * 1000).toFixed(2)}mm`).toBeLessThan(0.008)
      expect(res.settled, `case-${i} 落定`).toBe(true)
    }
    console.log(`EFUZZ 100 组: settled=${settledCount}/100 maxPenMm=${(maxPen * 1000).toFixed(2)} (${worstId}) failedCases=${failedCases} ms=${(performance.now() - t0).toFixed(0)} bad=${bad.join(',') || '无'}`)
    expect(settledCount).toBe(100)
    expect(failedCases).toBe(0)
    expect(maxPen).toBeLessThan(0.008)
  }, 600000)
})
