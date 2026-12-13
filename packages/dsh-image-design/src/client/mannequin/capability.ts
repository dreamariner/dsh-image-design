// 体型 → 能力（issue 010 Phase 1d）。
//
// 「体型参数全都要」的下半句是「体型变了，能力也要跟着变」：
//   · 活动度：腰腹越粗，髋屈与脊柱前屈越早被自己的肚子挡住；年龄越大活动度越低。
//   · 力量：力矩上限由肌肉横截面积决定（肌肉量 × 体段粗细），不是常数。
//   · 平衡：质心越高、质量越大，同样的外力越容易失稳。
// 这些量在 Phase 2（解剖限位）与 Phase 3（力矩上限、平衡裕度）里被真正使用；
// 这里只负责「从体型算出来」，并把依据写清楚，方便以后用实测数据替换系数。

import type { BodyMass, SegmentMass } from './mass.ts'
import type { BodyMetrics } from './targets.ts'

/** 关节活动度缩放（1 = 标准成年人；< 1 = 受限）。 */
export interface RomScale {
  /** 髋屈曲（大腿抬起到腹部）。 */
  hipFlexion: number
  /** 脊柱前屈（弯腰）。 */
  spineFlexion: number
  /** 肩屈曲（上举）。 */
  shoulderFlexion: number
  /** 膝屈曲。 */
  kneeFlexion: number
}

/** 关节力矩上限（N·m）。 */
export interface TorqueLimits {
  shoulder: number
  elbow: number
  hip: number
  knee: number
  spine: number
}

/** 体型决定的能力。 */
export interface Capability {
  rom: RomScale
  torque: TorqueLimits
  /** 静态平衡裕度（m）：支撑半宽 − 质心水平偏移；< 0 = 站不住。 */
  balanceMargin: number
  /** 质心高度（m，相对地面）。 */
  comHeight: number
  /** 人类可读的限制说明（UI / 调试用）。 */
  notes: string[]
}

/** 能力计算入参。 */
export interface CapabilityInput {
  mass: BodyMass
  metrics: BodyMetrics
  /** 腰围（cm）：腰腹越粗，髋屈 / 弯腰越受限。 */
  waistCircCm: number
  /** 肌肉 0..1。 */
  muscle: number
  /** 体重 0..1（体脂）。 */
  weight: number
  /** 年龄 0..1（0 = 青年，1 = 老年）。 */
  age: number
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** 参考腰围（cm）：平均体型的腰围；超过它髋屈与弯腰开始受限。 */
const WAIST_REF_CM = 78

/**
 * 年龄 / 体重的**参考档**（= DEFAULT_MACRO 的取值）：活动度惩罚从这一档起算。
 *
 * ⚠ 早先的惩罚是绝对的（ageFactor = 1 − 0.2·age、shoulder 再乘 1 − 0.08·weight），
 * 于是连**默认体型**（age 0.2 / weight 0.5）都被打了 4%~8% 的折扣，rom 不是 1，
 * 「标准体型下行为与旧版逐位一致」这条约定不成立（实测默认体型 rom = 0.96 / 0.9216）。
 * 改成相对参考档起算后，默认体型 rom 恰为 1，只有真正偏离参考的体型才受限。
 */
const AGE_REF = 0.2
const WEIGHT_REF = 0.5

/**
 * 平均成年人（肌肉 0.5、平均体型）的最大随意收缩力矩（N·m）。
 *
 * 量级来源：健康成年人等长肌力测试的常见区间（肘屈 50~80、膝伸 200~300、
 * 髋伸 150~250、肩外展 60~100、躯干伸 150~250）。这里取偏保守的中值。
 */
const BASE_TORQUE: TorqueLimits = {
  shoulder: 70,
  elbow: 60,
  hip: 180,
  knee: 220,
  spine: 180,
}

function seg(mass: BodyMass, name: string): SegmentMass | undefined {
  return mass.segments.find((s) => s.name === name)
}

/**
 * 体段脂肪占体积的比例（weight 0..1 → 10%..40%）。
 *
 * 体段口径比全身体脂率高一截（四肢与躯干里脂肪占比不同），这里取工程近似：
 * 瘦档 10%、平均档 25%、胖档 40%。
 */
const FAT_FRAC_BASE = 0.10
const FAT_FRAC_SLOPE = 0.30

/**
 * 肌肉横截面积代理（**瘦体重口径**）：几何截面积 × 瘦体重占比 × 肌肉量系数。
 *
 * ⚠ 早先只看几何截面积（体积 / 骨长），脂肪把体积撑大就等于「肌肉变多」，
 *   于是**越胖力矩上限越高**（实测胖档肩 124 / 髋 307 N·m，高于平均档的
 *   103 / 265），与 rom 的「胖了受限」自相矛盾。脂肪不是收缩组织，必须先扣掉。
 *   扣掉后（实测）：胖档力矩比为默认的 0.83~0.96，壮档 1.22~1.46，弱档 0.50~0.66，
 *   方向全部正确。
 */
function muscleCsa(s: SegmentMass | undefined, muscle: number, weight: number): number {
  if (s === undefined || s.length < 1e-6) return 0
  const fatFrac = FAT_FRAC_BASE + FAT_FRAC_SLOPE * clamp(weight, 0, 1)
  return (s.volume / s.length) * (1 - fatFrac) * (0.55 + 0.9 * clamp(muscle, 0, 1))
}

/**
 * 参考横截面积（m²）：**默认体型**（DEFAULT_MACRO，身高 170）按瘦体重口径量出来的
 * 实测值，用来把「相对大小」归一 —— 默认体型因此恰好得到力矩比 1.0，
 * 即 computeCapability(默认体型).torque === BASE_TORQUE === STANDARD_CAPABILITY.torque。
 *
 * 早先的参考值（0.0045 / 0.0030 / 0.0110 / 0.0060 / 0.0180）是拍脑袋的量级，
 * 实测默认体型的力矩比是 1.48 / 1.07 / 1.47 / 1.13 / **2.37**（脊柱离谱），
 * 「标准体型与旧版逐位一致」同样是假的。
 *
 * 实测来源：tests/tmp 的一次性量测（默认体型 leanCSA，cm² → m²），
 * 复核门禁见 tests/mass-capability.spec.ts 的「默认体型能力 = 标准能力」。
 */
const CSA_REF: Record<keyof TorqueLimits, number> = {
  shoulder: 0.00497995,
  elbow: 0.00241095,
  hip: 0.01212592,
  knee: 0.00508517,
  spine: 0.03198107,
}

/**
 * 标准成年人（宿主给不出能力时的缺省）：活动度不缩放、力矩取 BASE_TORQUE。
 *
 * 求解器拿它当「没有体型信息」时的基线 —— 这样标准体型下行为与旧版逐位一致，
 * 只有真正的弱体质（肌肉少 / 年纪大）才会被力矩上限拖慢。
 */
export const STANDARD_CAPABILITY: Capability = {
  rom: { hipFlexion: 1, spineFlexion: 1, shoulderFlexion: 1, kneeFlexion: 1 },
  torque: { ...BASE_TORQUE },
  balanceMargin: 0.1,
  comHeight: 1.0,
  notes: [],
}

/**
 * 体型 → 活动度 / 力量 / 平衡裕度。
 *
 * 系数是**工程近似**，不是测量结论：目的是让「体型 → 能力」这条耦合存在且方向
 * 正确（胖了弯腰受限、肌肉多力量大、年龄大活动度低），Phase 3 接入实测数据时
 * 只需替换这里的系数表。
 */
export function computeCapability(input: CapabilityInput): Capability {
  const { mass, metrics } = input
  const muscle = clamp(input.muscle, 0, 1)
  const weight = clamp(input.weight, 0, 1)
  const age = clamp(input.age, 0, 1)
  const notes: string[] = []

  // ── 活动度 ────────────────────────────────────────────────────────────
  // 腰围每超出参考 10cm，髋屈与弯腰各降约 6%（腹部挡住大腿 / 胸廓）。
  const waistOver = Math.max(0, input.waistCircCm - WAIST_REF_CM) / 10
  const girthPenalty = clamp(0.06 * waistOver, 0, 0.35)
  // 年龄：关节与软组织顺应性下降，最高档（age=1）活动度约为参考档的 80%。
  // 惩罚从参考档（AGE_REF = DEFAULT_MACRO.age）起算，参考档及更年轻不打折。
  const ageOver = clamp((age - AGE_REF) / (1 - AGE_REF), 0, 1)
  const ageFactor = 1 - 0.2 * ageOver
  // 肩：胖了上臂 / 腋下软组织挤占活动空间（最重档降 8%），同样从参考档起算。
  const weightOver = clamp(weight - WEIGHT_REF, 0, 1 - WEIGHT_REF)
  const rom: RomScale = {
    hipFlexion: clamp((1 - girthPenalty) * ageFactor, 0.45, 1),
    spineFlexion: clamp((1 - girthPenalty * 0.9) * ageFactor, 0.45, 1),
    shoulderFlexion: clamp(ageFactor * (1 - 0.16 * weightOver), 0.5, 1),
    kneeFlexion: clamp(ageFactor, 0.6, 1),
  }
  if (girthPenalty > 0.05) notes.push(`腰围 ${input.waistCircCm.toFixed(0)}cm 超出参考 ${WAIST_REF_CM}cm：髋屈 / 弯腰受限约 ${(girthPenalty * 100).toFixed(0)}%`)
  if (ageOver > 0.3) notes.push(`年龄偏大：活动度整体下降约 ${(0.2 * ageOver * 100).toFixed(0)}%`)

  // ── 力量 ──────────────────────────────────────────────────────────────
  const csaOf = (name: string): number => muscleCsa(seg(mass, name), muscle, weight)
  const ratio = (csa: number, ref: number): number => clamp(csa / ref, 0.3, 2.5)
  const torque: TorqueLimits = {
    shoulder: BASE_TORQUE.shoulder * ratio((csaOf('upperArmL') + csaOf('upperArmR')) / 2, CSA_REF.shoulder),
    elbow: BASE_TORQUE.elbow * ratio((csaOf('foreArmL') + csaOf('foreArmR')) / 2, CSA_REF.elbow),
    hip: BASE_TORQUE.hip * ratio((csaOf('thighL') + csaOf('thighR')) / 2, CSA_REF.hip),
    knee: BASE_TORQUE.knee * ratio((csaOf('shinL') + csaOf('shinR')) / 2, CSA_REF.knee),
    spine: BASE_TORQUE.spine * ratio((csaOf('abdomen') + csaOf('chest')) / 2, CSA_REF.spine),
  }
  if (muscle < 0.3) notes.push('肌肉量偏低：各关节力矩上限下降')
  if (weight > WEIGHT_REF + 0.2) notes.push('体脂偏高：脂肪不计入肌肉横截面积，各关节力矩上限按瘦体重口径下调')

  // ── 平衡 ──────────────────────────────────────────────────────────────
  // 支撑半宽取髋半宽与肩半宽的较小者（双脚并拢时脚间距更窄，这里按自然站姿取髋半宽）。
  const supportHalf = Math.min(metrics.hipHalf, metrics.shoulderHalf)
  const comHeight = mass.com.y - metrics.groundY
  const offset = Math.hypot(mass.com.x, mass.com.z)
  const balanceMargin = supportHalf - offset
  if (balanceMargin < 0.02) notes.push(`质心水平偏移 ${(offset * 100).toFixed(1)}cm 接近支撑半宽 ${(supportHalf * 100).toFixed(1)}cm：静态平衡裕度不足`)

  return { rom, torque, balanceMargin, comHeight, notes }
}
