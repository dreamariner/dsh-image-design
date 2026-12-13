// 体型 → 质量 / 能力门禁（issue 010 Phase 1d）。
//
// 守三件事：
//   1) 质量来自**形变后的真实网格**（不是身高公式）：总量落在人类区间，体型变了就变；
//   2) 方向正确：体重↑ 质量↑、肌肉↑ 质量↑（同体积密度更高）、体积与骨长一致；
//   3) 能力跟着体型走：腰粗 → 髋屈 / 弯腰受限，肌肉↑ → 力矩↑，年龄↑ → 活动度↓。

import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { computeBodyMass, MASS_SEGMENTS, type BodyMass } from '../src/client/mannequin/mass.ts'
import { computeCapability, STANDARD_CAPABILITY } from '../src/client/mannequin/capability.ts'
import { parseMorphAssets, type MorphAssets } from '../src/client/mannequin/morph.ts'
import {
  DEFAULT_BREAST, DEFAULT_MACRO, applyPreciseShape, normalizeMacro, type MacroParams,
} from '../src/client/mannequin/shape3.ts'
import { circumference } from '../src/client/mannequin/measure.ts'
import { dominantBone } from './helpers/pose-contact.ts'
import { fixtureMetrics, loadRigFixture, type RigFixture } from './helpers/rig-fixture.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')

describe('体型 → 质量与能力', () => {
  let fx: RigFixture
  let assets: MorphAssets
  let baseDm: Float32Array

  beforeAll(() => {
    fx = loadRigFixture()
    assets = parseMorphAssets(
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.json')).toString('base64'),
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin')).toString('base64'),
    )
    const src = fx.position.array as Float32Array
    baseDm = new Float32Array(src.length)
    for (let i = 0; i < src.length; i++) baseDm[i] = src[i] * 10
  })

  /** 形变后的 bind 顶点（米）。 */
  const morphed = (macro: Partial<MacroParams>): Float32Array => {
    const r = applyPreciseShape(baseDm, assets, {
      measurementsCm: {}, sculpt: {},
      macro: { ...DEFAULT_MACRO, ...macro },
      breast: { ...DEFAULT_BREAST },
      height: 170,
    })
    const out = new Float32Array(r.position.length)
    for (let i = 0; i < out.length; i++) out[i] = r.position[i] * 0.1
    return out
  }

  const massOf = (macro: Partial<MacroParams>): BodyMass => {
    const m = normalizeMacro({ ...DEFAULT_MACRO, ...macro })
    return computeBodyMass({
      positions: morphed(macro),
      index: fx.index,
      bodyVertexCount: fx.bodyVertexCount,
      dominantBone: (i) => dominantBone(fx, i),
      bonePos: (name) => fx.bindWorld.get(name)?.clone() ?? new THREE.Vector3(),
      muscle: m.muscle,
      weight: m.weight,
      heightM: 1.7,
    })
  }

  it('平均体型：总质量与 BMI 落在人类区间，各段都有体积', () => {
    const mass = massOf({})
    console.info(`[mass] 平均体型：${mass.total.toFixed(1)}kg，体积 ${(mass.volume * 1000).toFixed(1)}L，BMI ${mass.bmi.toFixed(1)}，质心高 ${(mass.com.y * 100).toFixed(1)}cm`)
    // 默认体型偏瘦（性别 0.5 混合 + 平均肌肉体重），实测约 53kg / 52L
    expect(mass.total).toBeGreaterThan(40)
    expect(mass.total).toBeLessThan(110)
    expect(mass.bmi).toBeGreaterThan(14)
    expect(mass.bmi).toBeLessThan(40)
    // 15 个体段都量到了体积（没有哪一段因为骨组过滤而整段消失）
    expect(mass.segments.length).toBe(MASS_SEGMENTS.length)
    for (const s of mass.segments) {
      expect(s.volume, `${s.name} 体积`).toBeGreaterThan(1e-5)
      expect(s.mass, `${s.name} 质量`).toBeGreaterThan(0.01)
      expect(s.inertiaAxial, `${s.name} 轴向惯量`).toBeGreaterThan(0)
      expect(s.inertiaTransverse, `${s.name} 横向惯量`).toBeGreaterThan(0)
    }
    // 质心在身体里：高度在髋与头顶之间，水平偏移很小
    expect(mass.com.y).toBeGreaterThan(0.6)
    expect(mass.com.y).toBeLessThan(1.6)
    expect(Math.hypot(mass.com.x, mass.com.z)).toBeLessThan(0.05)
  })

  it('体重 / 肌肉：质量与体积按正确方向变', () => {
    const thin = massOf({ weight: 0 })
    const heavy = massOf({ weight: 1 })
    const muscled = massOf({ muscle: 1 })
    console.info(`[mass] 瘦 ${thin.total.toFixed(1)}kg / 平均 ${massOf({}).total.toFixed(1)}kg / 胖 ${heavy.total.toFixed(1)}kg / 肌肉 ${muscled.total.toFixed(1)}kg`)
    expect(heavy.total).toBeGreaterThan(thin.total * 1.15)
    expect(heavy.volume).toBeGreaterThan(thin.volume * 1.1)
    // 同为平均体重：肌肉档是**更瘦的完整体形**（腰更细、上臂更粗），总质量不一定更高；
    // 但组织密度一定更高（肌肉 ≈1060 vs 脂肪 ≈900），上臂体积一定更大。
    const avg = massOf({})
    expect(muscled.segments[0].density).toBeGreaterThan(avg.segments[0].density)
    expect(heavy.segments[0].density).toBeLessThan(avg.segments[0].density)
    const armAvg = avg.segments.find((s) => s.name === 'upperArmL')!
    const armMus = muscled.segments.find((s) => s.name === 'upperArmL')!
    expect(armMus.volume).toBeGreaterThan(armAvg.volume)
    // 总质量不会因为肌肉档而塌掉（体积变化与密度变化同量级）
    expect(Math.abs(muscled.total - avg.total) / avg.total).toBeLessThan(0.15)
  })

  it('能力：腰粗 → 髋屈 / 弯腰受限；肌肉 → 力矩；年龄 → 活动度', () => {
    const metrics = fixtureMetrics(fx)
    const capOf = (macro: Partial<MacroParams>, waistCm: number): ReturnType<typeof computeCapability> => {
      const m = normalizeMacro({ ...DEFAULT_MACRO, ...macro })
      return computeCapability({
        mass: massOf(macro), metrics, waistCircCm: waistCm,
        muscle: m.muscle, weight: m.weight, age: m.age,
      })
    }
    const base = capOf({}, 78)
    const bigWaist = capOf({ weight: 1 }, 110)
    expect(bigWaist.rom.hipFlexion).toBeLessThan(base.rom.hipFlexion)
    expect(bigWaist.rom.spineFlexion).toBeLessThan(base.rom.spineFlexion)
    expect(bigWaist.notes.length).toBeGreaterThan(0)

    const strong = capOf({ muscle: 1 }, 78)
    const weak = capOf({ muscle: 0 }, 78)
    expect(strong.torque.elbow).toBeGreaterThan(weak.torque.elbow * 1.3)
    expect(strong.torque.knee).toBeGreaterThan(weak.torque.knee * 1.3)
    console.info(`[capability] 力矩上限：弱 ${weak.torque.elbow.toFixed(0)}/${weak.torque.knee.toFixed(0)} N·m（肘/膝），强 ${strong.torque.elbow.toFixed(0)}/${strong.torque.knee.toFixed(0)} N·m`)

    const old = capOf({ age: 1 }, 78)
    expect(old.rom.shoulderFlexion).toBeLessThan(base.rom.shoulderFlexion)
    expect(old.rom.kneeFlexion).toBeLessThan(base.rom.kneeFlexion)

    // 平衡裕度：平均体型站得住（质心几乎在两脚之间）
    expect(base.balanceMargin).toBeGreaterThan(0.02)
    expect(base.comHeight).toBeGreaterThan(0.8)
    expect(base.comHeight).toBeLessThan(1.2)
  })

  it('腰围读数接的是测量环（与 UI 同一事实源）', () => {
    const coord = morphed({})
    const def = assets.measurements.find((d) => d.name === 'waist-circ')!
    const cm = circumference(def.ring, coord) * 10
    expect(cm).toBeGreaterThan(55)
    expect(cm).toBeLessThan(130)
  })

  /**
   * 2026-12-10 审查补的两条：
   *  · 「标准体型 = STANDARD_CAPABILITY」这条约定此前是假的（实测默认体型 rom
   *    0.96 / 0.9216、力矩比 1.48 / 1.07 / 1.47 / 1.13 / 2.37）。它必须是**真的**，
   *    否则「把能力接进宿主」就会悄悄改变默认体型的行为，而门禁（用标准能力）量不到。
   *  · 脂肪不得当肌肉：几何横截面积里脂肪占的那部分必须先扣掉。
   */
  it('默认体型：能力恰等于标准能力（力矩比 1、rom 全 1）', () => {
    const m = normalizeMacro(DEFAULT_MACRO)
    const coord = morphed({})
    const def = assets.measurements.find((d) => d.name === 'waist-circ')!
    const waist = circumference(def.ring, coord) * 10
    const cap = computeCapability({
      mass: massOf({}), metrics: fixtureMetrics(fx), waistCircCm: waist,
      muscle: m.muscle, weight: m.weight, age: m.age,
    })
    for (const k of Object.keys(STANDARD_CAPABILITY.torque) as Array<keyof typeof STANDARD_CAPABILITY.torque>) {
      const ratio = cap.torque[k] / STANDARD_CAPABILITY.torque[k]
      expect(Math.abs(ratio - 1), `默认体型 ${k} 力矩比 ${ratio.toFixed(5)}`).toBeLessThan(1e-3)
    }
    for (const k of Object.keys(STANDARD_CAPABILITY.rom) as Array<keyof typeof STANDARD_CAPABILITY.rom>) {
      expect(cap.rom[k], `默认体型 rom.${k}`).toBeCloseTo(1, 6)
    }
    // 求解器按 ratio ≥ 0.999 判定「不夹」，默认体型必须落在这条线之上
    for (const k of Object.keys(STANDARD_CAPABILITY.torque) as Array<keyof typeof STANDARD_CAPABILITY.torque>) {
      expect(cap.torque[k] / STANDARD_CAPABILITY.torque[k]).toBeGreaterThanOrEqual(0.999)
    }
  })

  it('脂肪不得当肌肉：胖体型的力矩上限不高于默认体型', () => {
    const m = normalizeMacro(DEFAULT_MACRO)
    const capOf = (macro: Partial<MacroParams>, waistCm: number): ReturnType<typeof computeCapability> => {
      const mm = normalizeMacro({ ...DEFAULT_MACRO, ...macro })
      return computeCapability({
        mass: massOf(macro), metrics: fixtureMetrics(fx), waistCircCm: waistCm,
        muscle: mm.muscle, weight: mm.weight, age: mm.age,
      })
    }
    const base = capOf({}, 74)
    const fat = capOf({ weight: 1 }, 110)
    const keys = Object.keys(base.torque) as Array<keyof typeof base.torque>
    const detail = keys.map((k) => `${k} ${(fat.torque[k] / base.torque[k]).toFixed(2)}`).join(' ')
    console.info(`[capability] 胖 / 默认 力矩比：${detail}`)
    for (const k of keys) {
      expect(fat.torque[k], `胖体型 ${k} 力矩 ${fat.torque[k].toFixed(1)} 高于默认 ${base.torque[k].toFixed(1)}`)
        .toBeLessThanOrEqual(base.torque[k])
    }
    // 瘦体型同理不高于「同肌肉量的默认体型 + 一点点」：脂肪少不该让力量凭空变高太多
    expect(fat.notes.some((n) => n.includes('体脂'))).toBe(true)
    // 肌肉方向仍然成立（别把脂肪修正做成连肌肉也不认）
    const strong = capOf({ muscle: 1 }, 74)
    for (const k of keys) {
      expect(strong.torque[k], `壮体型 ${k}`).toBeGreaterThan(base.torque[k] * 1.15)
    }
    // 肌肉量是主导项：弱体型明显低于默认
    const weak = capOf({ muscle: 0 }, 74)
    for (const k of keys) {
      expect(weak.torque[k], `弱体型 ${k}`).toBeLessThan(base.torque[k] * 0.8)
    }
    void m
  })
})
