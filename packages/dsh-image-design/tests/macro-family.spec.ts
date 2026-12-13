// macrodetails 全族守卫（issue 010 Phase 1d）。
//
// 宏观体型从「5 个 ad-hoc morph 的拼凑」换成 MakeHuman 的 macrodetails 全族：
// 种族 × 性别 × 年龄的体形基、universal 的肌肉 × 体重增量、proportions 的比例档。
// 混合算法是自己实现的（各维度独立归一后相乘），所以这里守三件事：
//   1) 资产齐备，且 macroMorphWeights 引用的每个 morph 都真实存在；
//   2) 各族权重和恒为 1（任意组合都不放大形变）；
//   3) 每个维度的效应方向符合解剖直觉（肌肉涨围度、体重涨腰臀、种族/年龄/比例确实改体形）。

import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_BREAST,
  DEFAULT_MACRO,
  applyPreciseShape,
  macroMorphWeights,
  normalizeMacro,
  type MacroParams,
  type PreciseBodyParams,
} from '../src/client/mannequin/shape3.ts'
import { parseMorphAssets, type MorphAssets } from '../src/client/mannequin/morph.ts'
import { circumference } from '../src/client/mannequin/measure.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')

const params = (macro: Partial<MacroParams>): PreciseBodyParams => ({
  measurementsCm: {},
  sculpt: {},
  macro: { ...DEFAULT_MACRO, ...macro },
  breast: { ...DEFAULT_BREAST },
  height: 170,
})

describe('macrodetails 全族', () => {
  let assets: MorphAssets
  let base: Float32Array

  beforeAll(() => {
    assets = parseMorphAssets(
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.json')).toString('base64'),
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin')).toString('base64'),
    )
    const pts: number[] = []
    for (const line of readFileSync(join(ASSET_DIR, 'makehuman-base.obj'), 'utf8').split('\n')) {
      if (!line.startsWith('v ')) continue
      const p = line.trim().split(/\s+/)
      pts.push(Number(p[1]), Number(p[2]), Number(p[3]))
    }
    base = new Float32Array(pts)
  })

  const shape = (macro: Partial<MacroParams>): Float32Array =>
    applyPreciseShape(base, assets, params(macro)).position

  const ringCm = (coord: Float32Array, name: string): number => {
    const def = assets.measurements.find((d) => d.name === name)
    if (def === undefined) throw new Error(`缺测量环：${name}`)
    return circumference(def.ring, coord)
  }

  const diffSum = (a: Float32Array, b: Float32Array): number => {
    let d = 0
    for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i])
    return d
  }

  it('资产齐备：12 体形基 + 32 肌肉体重 + 8 比例', () => {
    const names = [...assets.data.keys()]
    const race = names.filter((n) => /^macrodetails\/(caucasian|asian|african)-(female|male)-(young|old)$/.test(n))
    const universal = names.filter((n) => /^macrodetails\/universal-/.test(n))
    const proportions = names.filter((n) => /^macrodetails\/proportions\//.test(n))
    expect(race.length).toBe(12)
    expect(universal.length).toBe(32) // 2 性别 × 2 年龄 × 8（average-average 是零位移占位，不收）
    expect(proportions.length).toBe(8)
  })

  it('引用的 morph 全部存在，且各族权重和为 1（不放大形变）', () => {
    const combos: Array<Partial<MacroParams>> = [
      {},
      { gender: 0, age: 1, muscle: 1, weight: 1, proportions: 1 },
      { gender: 1, age: 0, muscle: 0, weight: 0, proportions: 0, race: { caucasian: 0, asian: 1, african: 0 } },
      { gender: 0.3, age: 0.7, muscle: 0.2, weight: 0.9, proportions: 0.1, race: { caucasian: 1, asian: 1, african: 1 } },
    ]
    for (const c of combos) {
      const w = macroMorphWeights(c)
      let raceSum = 0
      let universalSum = 0
      let propSum = 0
      for (const [name, v] of Object.entries(w)) {
        expect(assets.data.get(name), `资产缺 morph：${name}`).toBeDefined()
        expect(v, `${name} 权重为负`).toBeGreaterThan(0)
        expect(v, `${name} 权重超过 1`).toBeLessThanOrEqual(1)
        if (name.startsWith('macrodetails/universal-')) universalSum += v
        else if (name.startsWith('macrodetails/proportions/')) propSum += v
        else raceSum += v
      }
      expect(raceSum, '种族×性别×年龄 权重和').toBeCloseTo(1, 6)
      // 肌肉×体重：average-average 是零位移占位（不收），所以和 = 1 − avgM·avgW
      const m = normalizeMacro(c)
      const avgOf = (v: number): number => (v < 0.5 ? 2 * v : 2 - 2 * v)
      expect(universalSum, '肌肉×体重 权重和').toBeCloseTo(1 - avgOf(m.muscle) * avgOf(m.weight), 6)
      // 比例：0.5 不施加；两端各为 1
      const p = normalizeMacro(c).proportions
      expect(propSum, '比例权重和').toBeCloseTo(Math.abs(p * 2 - 1), 6)
    }
  })

  it('旧档迁移：{ gender, age, fat, muscle } → weight = fat、种族高加索、比例中性', () => {
    const legacy = { gender: 0.2, age: 0.4, fat: 0.8, muscle: 0.3 } as Partial<MacroParams>
    const m = normalizeMacro(legacy)
    expect(m.weight).toBeCloseTo(0.8, 6)
    expect(m.muscle).toBeCloseTo(0.3, 6)
    expect(m.race).toEqual({ caucasian: 1, asian: 0, african: 0 })
    expect(m.proportions).toBeCloseTo(0.5, 6)
    // 种族全 0 时退回高加索（不产生 NaN 权重）
    const zero = normalizeMacro({ race: { caucasian: 0, asian: 0, african: 0 } })
    expect(zero.race.caucasian).toBe(1)
    // 种族自动归一（各项先夹到 0..1 再归一）
    const mix = normalizeMacro({ race: { caucasian: 1, asian: 0.5, african: 0.5 } })
    expect(mix.race.caucasian + mix.race.asian + mix.race.african).toBeCloseTo(1, 6)
    expect(mix.race.caucasian).toBeCloseTo(0.5, 6)
    expect(mix.race.asian).toBeCloseTo(0.25, 6)
    // 超界输入被夹住，不会把权重放大
    const clamped = normalizeMacro({ race: { caucasian: 5, asian: 1, african: 0 } })
    expect(clamped.race.caucasian).toBeCloseTo(0.5, 6)
  })

  it('肌肉：同体重下 0 → 1 上臂围涨、腰围降（少肌肉 = 松腹部，不是简单「变瘦」）', () => {
    // MakeHuman 的 macro 肌肉档是**完整体形**而不是正交增量：体重不变时肌肉少的那一端
    // 是「skinny-fat」（肌肉少 + 腹部更松），实测腰围 +12cm、上臂围 −1.9cm。
    // 用平面切片在环所在位置复核过（大腿 t=0.34 / 上臂 t=0.57 / 腰 y=1.04m），
    // 环读数与真实切片围长相差约 5%，方向一致 —— 所以这里只断言方向与量级。
    const low = shape({ gender: 0, muscle: 0 })
    const high = shape({ gender: 0, muscle: 1 })
    expect(ringCm(high, 'upperarm-circ') - ringCm(low, 'upperarm-circ')).toBeGreaterThan(1.5)
    expect(ringCm(high, 'waist-circ') - ringCm(low, 'waist-circ')).toBeLessThan(-5)
    // 大腿几乎不变（实测 ±2cm 内）：肌肉档主要动上肢与躯干轮廓
    expect(Math.abs(ringCm(high, 'thigh-circ') - ringCm(low, 'thigh-circ'))).toBeLessThan(6)
  })

  it('体重：0 → 1 腰围与臀围都涨', () => {
    const low = shape({ gender: 0.5, weight: 0 })
    const high = shape({ gender: 0.5, weight: 1 })
    expect(ringCm(high, 'waist-circ') - ringCm(low, 'waist-circ')).toBeGreaterThan(8)
    expect(ringCm(high, 'hips-circ') - ringCm(low, 'hips-circ')).toBeGreaterThan(5)
  })

  it('年龄 / 种族 / 比例：各自都真的改体形（不是零位移）', () => {
    const young = shape({ age: 0 })
    const old = shape({ age: 1 })
    expect(diffSum(young, old), '年龄 0 → 1').toBeGreaterThan(5)

    const cauc = shape({ race: { caucasian: 1, asian: 0, african: 0 } })
    const asian = shape({ race: { caucasian: 0, asian: 1, african: 0 } })
    const african = shape({ race: { caucasian: 0, asian: 0, african: 1 } })
    expect(diffSum(cauc, asian), '高加索 vs 亚洲').toBeGreaterThan(2)
    expect(diffSum(cauc, african), '高加索 vs 非洲').toBeGreaterThan(2)
    expect(diffSum(asian, african), '亚洲 vs 非洲').toBeGreaterThan(2)

    const neutral = shape({ proportions: 0.5 })
    const ideal = shape({ proportions: 1 })
    const uncommon = shape({ proportions: 0 })
    expect(diffSum(neutral, ideal), '比例 中性 vs 理想').toBeGreaterThan(2)
    expect(diffSum(neutral, uncommon), '比例 中性 vs 不常见').toBeGreaterThan(2)
  })

  it('极端组合不炸：全维度拉满 / 全维度拉到底，输出全是有限值', () => {
    for (const macro of [
      { gender: 0, age: 1, muscle: 1, weight: 1, proportions: 1, race: { caucasian: 0, asian: 0, african: 1 } },
      { gender: 1, age: 0, muscle: 0, weight: 0, proportions: 0, race: { caucasian: 0, asian: 1, african: 0 } },
      { gender: 0.5, age: 0.5, muscle: 0.5, weight: 0.5, proportions: 0.5, race: { caucasian: 1, asian: 1, african: 1 } },
    ] as Array<Partial<MacroParams>>) {
      const coord = shape(macro)
      for (let i = 0; i < coord.length; i++) {
        if (!Number.isFinite(coord[i])) throw new Error(`NaN/Infinity：${JSON.stringify(macro)} @${i}`)
      }
      // 极端体型下**实际参与**的宏观 morph 必须带关节立方体位移（骨架跟随的前提）
      let jointMoved = 0
      for (const name of Object.keys(macroMorphWeights(macro))) {
        const m = assets.data.get(name)
        if (m === undefined) continue
        for (let i = 0; i < m.count; i++) if (m.indices[i] >= 13380) jointMoved++
      }
      expect(jointMoved, `${JSON.stringify(macro)} 没有关节立方体位移`).toBeGreaterThan(0)
    }
  })
})
