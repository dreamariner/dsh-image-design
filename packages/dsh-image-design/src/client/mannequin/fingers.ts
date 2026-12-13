// 手型：手指骨的**真实旋转**（issue 010 Phase 2 增量 4）。
//
// 为什么换掉 handrelax 的位移场：官方骨架本来就带 15 根指骨 + 4 根掌骨（带官方权重），
// 位移场是「没有指骨」时代的过渡层 —— 它在 bind 空间拧顶点，与骨架无关，于是
//   · 换体型（morph）要重算整张场；
//   · 锚在面上的手不能卷（指尖会扎进腿面），因为它改的是网格而不是关节；
//   · 手型只能是「放松」一种。
// 现在手型成为**意图**：每个指节绕自己的屈曲轴转一个角度，骨架级、随体型自动跟随、
// 形状可枚举（摊平 / 放松 / 握拳 / 指 / 捏）。
//
// 屈曲轴怎么来（全部在绑定姿态的模型空间里算，钉在指骨的 userData 上）：
//   掌心法向 n = 掌平面法线（食指 / 小指掌指关节 + 腕三点定平面），符号由
//   「指尖相对指根偏向哪一侧」定（HM08 的手指本来就略朝掌心侧偏 ⇒ 那一侧就是掌心）。
//   指骨方向 d = 该骨头部 → 下一节骨头部（末节用上一节的方向）。
//   屈曲轴 a = d × n：绕它正转 ⇒ d 朝 +n（掌心侧）偏 ⇒ **屈曲**。
//
// 与 twist 分布同构：轴在 bind / rebind 时钉好，`applyRigPose` 每帧按手型写四元数
// （无状态：没给手型就写回单位阵）。

import * as THREE from 'three'
import { BONE, fingerBones, type Side } from './body.ts'

/** 手型（意图）。 */
export type HandShape = 'flat' | 'relaxed' | 'fist' | 'point' | 'pinch'

/** 手指名（与 body.ts 的 FINGERS 同序）。 */
export const FINGER_NAMES = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'] as const
export type FingerName = (typeof FINGER_NAMES)[number]

/** 一根手指三个指节的屈曲角（度）：[掌指关节 MCP, 近节间关节 PIP, 远节间关节 DIP]。 */
type Curl = readonly [number, number, number]

/**
 * 手型表（度）。
 *
 * 量级来源：手功能评定的常规角度（MCP 屈 0~90、PIP 0~110、DIP 0~80），放松手取
 * MCP ≈ 25 / PIP ≈ 35 / DIP ≈ 20 的自然半握；握拳取接近极限；拇指的对掌（opposition）
 * 本轮不做（需要第二根轴），只给屈曲。
 */
const SHAPES: Record<HandShape, Record<FingerName, Curl>> = {
  flat: {
    Thumb: [0, 0, 0], Index: [0, 0, 0], Middle: [0, 0, 0], Ring: [0, 0, 0], Pinky: [0, 0, 0],
  },
  // 放松：**轻**卷（指尖累计 30° 上下，与被替换的位移场同量级）。
  // ⚠ 不能按「自然半握」给到 70~100°：求解器的手部体积 / 接触按**摊平手**标定，
  //   手垂在体侧时掌心朝大腿，重卷会把指尖压进腿面（实测 stand 穿深 34.7mm）。
  //   手指参与接触要等 Phase 3 的手臂链 vs 躯干网格级接触。
  relaxed: {
    Thumb: [6, 8, 6], Index: [10, 14, 8], Middle: [12, 16, 9], Ring: [14, 18, 10], Pinky: [16, 20, 11],
  },
  fist: {
    Thumb: [30, 40, 30], Index: [80, 100, 70], Middle: [82, 102, 72], Ring: [84, 104, 74], Pinky: [86, 104, 74],
  },
  point: {
    Thumb: [25, 35, 25], Index: [4, 6, 4], Middle: [80, 100, 70], Ring: [84, 104, 74], Pinky: [86, 104, 74],
  },
  pinch: {
    Thumb: [35, 45, 30], Index: [45, 60, 35], Middle: [55, 70, 40], Ring: [70, 85, 50], Pinky: [75, 90, 55],
  },
}

const DEG = Math.PI / 180

/** 指骨名（按手指 × 节数）。 */
function fingerBoneNames(side: Side): Array<{ name: string; finger: FingerName; seg: number }> {
  const out: Array<{ name: string; finger: FingerName; seg: number }> = []
  for (const f of FINGER_NAMES) {
    for (const k of [1, 2, 3]) out.push({ name: `mixamorig${side}Hand${f}${k}`, finger: f, seg: k - 1 })
  }
  return out
}

/**
 * 掌心法向（绑定姿态，模型空间）：食指 / 小指掌指关节 + 腕三点定平面，符号取
 * 「指尖（DIP 关节）相对掌指关节偏向的那一侧」。
 */
export function palmNormalFromBones(side: Side, boneRest: Map<string, THREE.Vector3>): THREE.Vector3 | null {
  const at = (n: string): THREE.Vector3 | undefined => boneRest.get(`mixamorig${side}Hand${n}`)
  const wrist = boneRest.get(side === 'Left' ? BONE.handL : BONE.handR)
  const idx = at('Index1')
  const pinky = at('Pinky1')
  if (wrist === undefined || idx === undefined || pinky === undefined) return null
  const n = new THREE.Vector3().crossVectors(idx.clone().sub(wrist), pinky.clone().sub(wrist))
  if (n.lengthSq() < 1e-10) return null
  n.normalize()
  // 符号：指尖质心相对指根质心的偏移方向（手指略朝掌心侧偏）
  const tips = new THREE.Vector3()
  const roots = new THREE.Vector3()
  let cnt = 0
  for (const f of ['Index', 'Middle', 'Ring', 'Pinky'] as const) {
    const t = at(`${f}3`)
    const r = at(`${f}1`)
    if (t === undefined || r === undefined) continue
    tips.add(t)
    roots.add(r)
    cnt++
  }
  if (cnt === 0) return n
  const dev = tips.multiplyScalar(1 / cnt).sub(roots.multiplyScalar(1 / cnt))
  return dev.dot(n) < 0 ? n.negate() : n
}

/**
 * 把每根指骨的屈曲轴钉在骨上（bind / rebind 时调用）。
 *
 * @param bones 骨名 → 对象（`binding.byName`）
 * @param boneRest 骨名 → 绑定姿态世界位置
 */
export function stashFingerAxes(
  bones: Map<string, THREE.Object3D>,
  boneRest: Map<string, THREE.Vector3>,
): void {
  for (const side of ['Left', 'Right'] as const) {
    const n = palmNormalFromBones(side, boneRest)
    if (n === null) continue
    const names = fingerBoneNames(side)
    for (let i = 0; i < names.length; i++) {
      const { name, finger, seg } = names[i]
      const obj = bones.get(name)
      if (obj === undefined) continue
      const head = boneRest.get(name)
      if (head === undefined) continue
      // 方向：下一节骨的头部；末节没有下一节 ⇒ 用上一节的方向
      const nextName = seg < 2 ? `mixamorig${side}Hand${finger}${seg + 2}` : null
      const prevName = seg > 0 ? `mixamorig${side}Hand${finger}${seg}` : null
      const other = nextName !== null ? boneRest.get(nextName) : undefined
      const prevHead = prevName !== null ? boneRest.get(prevName) : undefined
      let d: THREE.Vector3 | null = null
      if (other !== undefined) d = other.clone().sub(head)
      else if (prevHead !== undefined) d = head.clone().sub(prevHead)
      if (d === null || d.lengthSq() < 1e-12) continue
      const axis = new THREE.Vector3().crossVectors(d.normalize(), n)
      if (axis.lengthSq() < 1e-10) continue
      obj.userData.fingerAxis = axis.normalize()
    }
  }
}

/** 手的**手型**（按侧）。 */
export type HandShapes = { Left?: HandShape; Right?: HandShape }

/** 每侧的插值系数（0 = 摊平，1 = 该手型的完整角度）。 */
export type FingerAmounts = { Left?: number; Right?: number }

/**
 * 按手型写指骨四元数（无状态：没给手型的侧写回单位阵）。
 *
 * @param amount 0..1 的插值系数；可按侧给（求解器按手离身体的间隙缩放卷曲量）。
 */
export function applyFingerShapes(
  bones: Map<string, THREE.Object3D>,
  shapes: HandShapes | undefined,
  amount: number | FingerAmounts = 1,
): void {
  for (const side of ['Left', 'Right'] as const) {
    const shape = shapes?.[side]
    const table = shape === undefined ? null : SHAPES[shape]
    const k = typeof amount === 'number' ? amount : (amount[side] ?? 1)
    for (const { name, finger, seg } of fingerBoneNames(side)) {
      const obj = bones.get(name)
      if (obj === undefined) continue
      const axis = (obj.userData as { fingerAxis?: unknown }).fingerAxis
      const deg = table === null ? 0 : table[finger][seg] * k
      if (!(axis instanceof THREE.Vector3) || Math.abs(deg) < 1e-9) {
        obj.quaternion.identity()
        continue
      }
      obj.quaternion.setFromAxisAngle(axis, deg * DEG)
    }
  }
}

/** 手型表（只读出口：门禁与调试用）。 */
export function fingerCurlDeg(shape: HandShape, finger: FingerName): Curl {
  return SHAPES[shape][finger]
}

/** 全部手型（UI 枚举用）。 */
export const HAND_SHAPES: readonly HandShape[] = ['flat', 'relaxed', 'fist', 'point', 'pinch']

/** 手指骨名（按侧；供门禁取骨）。 */
export function fingerBoneList(side: Side): string[] {
  return fingerBones(side)
}
