// 测量求解的「撤销必须精确」守卫。
//
// 背景（2026-12-10 审查）：`solveAllMeasurements` 每轮先把上一轮的权重从 coord 撤掉
// 再重解，撤销走 `applyMorphToBase(coord, prev >= 0 ? incr : decr, -prev, coord)`。
// 正向叠加走 `applyMeasureModifier`，它对 w<0 用的是 decr × |w|，所以 prev<0 时
// 撤销的权重必须是 −|prev|；写成 −prev 会在 prev<0 时变成 +|prev|，**再加一遍**，
// 上一轮效果翻倍而不是清零。后果：目标低于基线（负权重）时，多轮迭代后的 coord
// 与「按最终权重单轮重放」对不上，实测围度也偏离目标。
//
// 本 spec 守的不变量：**多轮迭代后的 coord 必须等于按最终权重从 base 单轮重放的结果**
// （浮点累加误差内）。这条不变量与具体目标值无关，负权重、正权重、耦合项都覆盖。

import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseMorphBin, toMeasurementDefs, type MorphAssets, type MorphManifest } from '../src/client/mannequin/morph.ts'
import { applyMeasureModifier, solveAllMeasurements } from '../src/client/mannequin/measure.ts'

const ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')

describe('测量求解：撤销精确性', () => {
  let assets: MorphAssets
  let base: Float32Array

  beforeAll(() => {
    const manifest = JSON.parse(readFileSync(join(ASSETS, 'mannequin-morphs.json'), 'utf8')) as MorphManifest
    const bytes = new Uint8Array(readFileSync(join(ASSETS, 'mannequin-morphs.bin')))
    assets = { manifest, data: parseMorphBin(bytes, manifest), measurements: toMeasurementDefs(manifest) }
    const obj = readFileSync(join(ASSETS, 'makehuman-base.obj'), 'utf8')
    const pts: number[] = []
    for (const line of obj.split('\n')) {
      if (line.startsWith('v ')) {
        const p = line.trim().split(/\s+/)
        pts.push(Number(p[1]), Number(p[2]), Number(p[3]))
      }
    }
    base = new Float32Array(pts)
  })

  /** 按最终权重从 base 单轮重放（与 solveAllMeasurements 内部同序）。 */
  function replay(names: string[], weights: Record<string, number>): Float32Array {
    const out = new Float32Array(base)
    for (const name of names) {
      const def = assets.measurements.find((d) => d.name === name)
      if (def === undefined) throw new Error(`缺测量项 ${name}`)
      const morphBase = def.morph ?? `measure/measure-${def.name}`
      const incr = assets.data.get(`${morphBase}-incr`)
      const decr = assets.data.get(`${morphBase}-decr`)
      if (incr === undefined || decr === undefined) throw new Error(`缺 morph ${morphBase}`)
      applyMeasureModifier(out, incr, decr, weights[name] ?? 0, out)
    }
    return out
  }

  const maxDiff = (a: Float32Array, b: Float32Array): number => {
    let m = 0
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]))
    return m
  }

  it('目标全部低于基线（负权重）：迭代后的 coord 与单轮重放一致', () => {
    const names = ['bust-circ', 'underbust-circ', 'waist-circ', 'hips-circ', 'thigh-circ']
    const targets: Record<string, number> = {}
    for (const n of names) {
      const def = assets.measurements.find((d) => d.name === n)!
      targets[n] = (def.baseCm ?? 0) - 5
    }
    const solved = solveAllMeasurements(assets.measurements, targets, assets.data, base, 4)
    const weights: Record<string, number> = {}
    for (const r of solved.results) weights[r.name] = r.weight

    // 必须真的解出了负权重，否则这条用例测不到缺陷
    const negatives = solved.results.filter((r) => r.weight < -1e-3)
    expect(negatives.length, `负权重项数（${solved.results.map((r) => `${r.name}=${r.weight.toFixed(3)}`).join(' ')}）`)
      .toBeGreaterThan(0)

    const diff = maxDiff(solved.coord, replay(names, weights))
    // 单位分米：1e-4 dm = 0.01mm，远小于任何可见形变
    expect(diff, `coord 与单轮重放的最大偏差 ${diff.toExponential(2)} dm`).toBeLessThan(1e-4)

    // 顺带守收敛：负权重项的实测要贴住目标（求解器自身容差 0.01cm，耦合项留 0.5cm）
    for (const r of solved.results) {
      expect(Math.abs(r.measuredCm - r.targetCm), `${r.name} 实测 ${r.measuredCm.toFixed(2)} vs 目标 ${r.targetCm}`)
        .toBeLessThan(0.5)
    }
  })

  it('目标全部高于基线（正权重）：同一条不变量', () => {
    const names = ['bust-circ', 'waist-circ', 'hips-circ']
    const targets: Record<string, number> = {}
    for (const n of names) {
      const def = assets.measurements.find((d) => d.name === n)!
      targets[n] = (def.baseCm ?? 0) + 4
    }
    const solved = solveAllMeasurements(assets.measurements, targets, assets.data, base, 4)
    const weights: Record<string, number> = {}
    for (const r of solved.results) weights[r.name] = r.weight
    expect(solved.results.every((r) => r.weight > 0)).toBe(true)
    const diff = maxDiff(solved.coord, replay(names, weights))
    expect(diff, `coord 与单轮重放的最大偏差 ${diff.toExponential(2)} dm`).toBeLessThan(1e-4)
  })

  it('正负混合（一项增、一项减）：同一条不变量', () => {
    const names = ['bust-circ', 'waist-circ', 'hips-circ']
    const targets: Record<string, number> = {
      'bust-circ': (assets.measurements.find((d) => d.name === 'bust-circ')!.baseCm ?? 0) + 5,
      'waist-circ': (assets.measurements.find((d) => d.name === 'waist-circ')!.baseCm ?? 0) - 6,
      'hips-circ': (assets.measurements.find((d) => d.name === 'hips-circ')!.baseCm ?? 0) - 4,
    }
    const solved = solveAllMeasurements(assets.measurements, targets, assets.data, base, 4)
    const weights: Record<string, number> = {}
    for (const r of solved.results) weights[r.name] = r.weight
    expect(solved.results.some((r) => r.weight < -1e-3)).toBe(true)
    expect(solved.results.some((r) => r.weight > 1e-3)).toBe(true)
    const diff = maxDiff(solved.coord, replay(names, weights))
    expect(diff, `coord 与单轮重放的最大偏差 ${diff.toExponential(2)} dm`).toBeLessThan(1e-4)
  })
})
