// 连续动作：关键帧片段（issue 010 Phase 5a）。
//
// 为什么是「意图关键帧」而不是「关节关键帧」：关节表是**解算结果**，换个体型就复现不出；
// 意图（手该在哪 / 脚该在哪 / 根位多高）是作者意图，回放时按当前体型重解 —— 与归档
// 存意图同一个道理（archive.ts）。片段 = 一串带时间的意图，帧间插值后交给求解器，
// 于是连续动作自动带上接触、平衡、力矩上限与解剖限位（Phase 2/3 的成果全部复用）。
//
// 插值口径（v1）：
//   · 位置类（根 / 头 / 末端 pos / forward / normal / pitchDeg / 骨盆角度）按 smoothstep
//     插值 —— 起步与收尾都慢，中段快，像真人动作而不是线性滑轨；
//   · 离散类（锚点 / poleHint / 手型 / balance / contact / support）取**更近**的关键帧
//     （不插值）；连续类（comAccel）线性插值。
//     锚点与位置混用时不插值位置（锚点要按当前体型的体段解析，插值没有意义）。
//
// 动捕（CMU BVH）重定向是 Phase 5 的另一半：它产出的是**关节**轨迹，需要先转成意图
// 关键帧（或直接驱动关节表 + 物理二次运动），本模块只负责意图侧的片段模型。

import { cloneTargets, type EndEffectorTarget, type PoseTargets, type Vec3 } from './solver.ts'

/** 一个关键帧：时刻 + 该时刻的意图。 */
export interface ClipKeyframe {
  /** 时间（秒，从 0 起）。 */
  t: number
  /** 该时刻的意图目标。 */
  targets: PoseTargets
}

/** 动作片段。 */
export interface Clip {
  id: string
  name: string
  /** 时长（秒）。 */
  duration: number
  /** 播到结尾是否回到开头。 */
  loop: boolean
  keyframes: ClipKeyframe[]
}

const lerp = (a: number, b: number, k: number): number => a + (b - a) * k

/** smoothstep：两端速度为 0。 */
const smooth = (u: number): number => {
  const x = Math.min(1, Math.max(0, u))
  return x * x * (3 - 2 * x)
}

function lerpVec(a: Vec3, b: Vec3, k: number): Vec3 {
  return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), z: lerp(a.z, b.z, k) }
}

function lerpDir(a: Vec3, b: Vec3, k: number): Vec3 {
  const v = lerpVec(a, b, k)
  const len = Math.hypot(v.x, v.y, v.z)
  return len > 1e-9 ? { x: v.x / len, y: v.y / len, z: v.z / len } : v
}

/**
 * 末端目标的深拷贝（嵌套的 pos / forward / normal / upperDir / anchor 都要拷）。
 *
 * ⚠ 早先只做浅拷贝（`{ ...near }` / `out.pos = near.pos`）：采样结果与关键帧**共享**
 * 同一个嵌套对象，回放时任何一处写入都会改掉片段本身。
 */
function cloneEffector(e: EndEffectorTarget): EndEffectorTarget {
  const out: EndEffectorTarget = { ...e }
  if (e.pos !== undefined) out.pos = { ...e.pos }
  if (e.forward !== undefined) out.forward = { ...e.forward }
  if (e.normal !== undefined) out.normal = { ...e.normal }
  if (e.upperDir !== undefined) out.upperDir = { ...e.upperDir }
  if (e.anchor !== undefined) out.anchor = { ...e.anchor }
  return out
}

/** 两个末端目标插值（离散字段取更近的一帧）。 */
function lerpEffector(a: EndEffectorTarget, b: EndEffectorTarget, k: number): EndEffectorTarget {
  const near = k < 0.5 ? a : b
  // 锚点与位置混用：锚点那一帧整帧取用（位置插值没有意义）
  if (a.anchor !== undefined || b.anchor !== undefined) return cloneEffector(near)
  const out: EndEffectorTarget = cloneEffector(near)
  if (a.pos !== undefined && b.pos !== undefined) out.pos = lerpVec(a.pos, b.pos, k)
  else if (a.pos !== undefined || b.pos !== undefined) out.pos = { ...near.pos! }
  if (a.forward !== undefined && b.forward !== undefined) out.forward = lerpDir(a.forward, b.forward, k)
  if (a.normal !== undefined && b.normal !== undefined) out.normal = lerpDir(a.normal, b.normal, k)
  if (a.pitchDeg !== undefined && b.pitchDeg !== undefined) out.pitchDeg = lerp(a.pitchDeg, b.pitchDeg, k)
  return out
}

/** 两个意图插值。 */
export function lerpTargets(a: PoseTargets, b: PoseTargets, k: number): PoseTargets {
  const near = k < 0.5 ? a : b
  const effectors: PoseTargets['effectors'] = {}
  const ids = new Set([...Object.keys(a.effectors), ...Object.keys(b.effectors)])
  for (const id of ids) {
    const ea = a.effectors[id as keyof typeof a.effectors]
    const eb = b.effectors[id as keyof typeof b.effectors]
    if (ea !== undefined && eb !== undefined) {
      effectors[id as keyof typeof effectors] = lerpEffector(ea, eb, k)
    } else {
      effectors[id as keyof typeof effectors] = cloneEffector((ea ?? eb)!)
    }
  }
  const out: PoseTargets = { root: lerpVec(a.root, b.root, k), effectors }
  if (a.head !== undefined && b.head !== undefined) out.head = lerpVec(a.head, b.head, k)
  else if (near.head !== undefined) out.head = { ...near.head }
  if (a.pelvis !== undefined && b.pelvis !== undefined) {
    const pa = a.pelvis
    const pb = b.pelvis
    out.pelvis = {
      ...(pa.yawDeg !== undefined && pb.yawDeg !== undefined ? { yawDeg: lerp(pa.yawDeg, pb.yawDeg, k) } : (near.pelvis?.yawDeg !== undefined ? { yawDeg: near.pelvis.yawDeg } : {})),
      ...(pa.rollDeg !== undefined && pb.rollDeg !== undefined ? { rollDeg: lerp(pa.rollDeg, pb.rollDeg, k) } : (near.pelvis?.rollDeg !== undefined ? { rollDeg: near.pelvis.rollDeg } : {})),
      ...(pa.pitchDeg !== undefined && pb.pitchDeg !== undefined ? { pitchDeg: lerp(pa.pitchDeg, pb.pitchDeg, k) } : (near.pelvis?.pitchDeg !== undefined ? { pitchDeg: near.pelvis.pitchDeg } : {})),
    }
  } else if (near.pelvis !== undefined) {
    out.pelvis = { ...near.pelvis }
  }
  if (near.handShape !== undefined) out.handShape = { ...near.handShape }
  if (near.balance !== undefined) out.balance = near.balance
  if (near.contact !== undefined) out.contact = near.contact
  if (near.support !== undefined) out.support = [...near.support]
  // 质心加速度是连续量：线性插值（ZMP 判据要用；离散取近邻会在帧间跳变）
  if (a.comAccel !== undefined || b.comAccel !== undefined) {
    const ca = a.comAccel ?? { x: 0, y: 0, z: 0 }
    const cb = b.comAccel ?? { x: 0, y: 0, z: 0 }
    out.comAccel = {
      x: ca.x + (cb.x - ca.x) * k,
      y: ca.y + (cb.y - ca.y) * k,
      z: ca.z + (cb.z - ca.z) * k,
    }
  }
  return out
}

/**
 * 采样片段在 t 时刻的意图。
 *
 * · t 超出 [0, duration]：loop 的片段取模，否则夹到两端；
 * · 关键帧少于 2 个：原样返回那一个（空片段返回 null 的调用方自己处理）。
 */
export function sampleClip(clip: Clip, t: number): PoseTargets | null {
  const keys = clip.keyframes
  if (keys.length === 0) return null
  if (keys.length === 1) return cloneTargets(keys[0].targets)
  const dur = clip.duration > 0 ? clip.duration : keys[keys.length - 1].t
  let time = t
  if (clip.loop && dur > 0) {
    time = ((t % dur) + dur) % dur
  } else {
    time = Math.min(Math.max(t, keys[0].t), dur)
  }
  if (time <= keys[0].t) return cloneTargets(keys[0].targets)
  const last = keys[keys.length - 1]
  if (time >= last.t) return cloneTargets(last.targets)
  let i = 0
  while (i < keys.length - 2 && keys[i + 1].t <= time) i++
  const a = keys[i]
  const b = keys[i + 1]
  const span = b.t - a.t
  const u = span > 1e-9 ? (time - a.t) / span : 0
  return lerpTargets(a.targets, b.targets, smooth(u))
}

/**
 * 用预设序列造一个片段。
 *
 * @param presetTargets 按 id 取意图的函数（viewer 传 `presetTargets(id, metrics)`）
 * @param ids 预设 id 序列（按时间顺序）
 * @param seconds 每个关键帧到下一个的时长（秒），最后一项是收尾停留
 */
export function clipFromPresets(
  id: string,
  name: string,
  ids: readonly string[],
  presetTargets: (presetId: string) => PoseTargets | null,
  seconds: readonly number[] = [],
  opts: { loop?: boolean } = {},
): Clip {
  const keyframes: ClipKeyframe[] = []
  let t = 0
  for (let i = 0; i < ids.length; i++) {
    const targets = presetTargets(ids[i])
    if (targets === null) continue
    keyframes.push({ t, targets })
    t += seconds[i] ?? 1
  }
  return {
    id,
    name,
    duration: keyframes.length > 0 ? keyframes[keyframes.length - 1].t : 0,
    loop: opts.loop ?? false,
    keyframes,
  }
}
