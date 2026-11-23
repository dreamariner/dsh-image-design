// 手指收拢（bind 空间位移场）：把 HM08 网格**伸直并张开**的四指弯成自然的手。
//
// 为什么需要（2026-11-23 用户：「哪个人的手可以这样扭曲」）：
//   · HM08 的手是「四指伸直、指间夹角 25~35°、指尖横距 7cm」的一整块网格，
//     rig 里**没有指骨**（Phase 5 明确不做手指骨架）⇒ 腕怎么转，手指都是一把
//     耙子；摆臂姿势（跑/走）里侧视尤其扎眼。
//   · 真人放松的手 = 指尖略向掌心侧卷（不是伸直张开）。卷起来以后，指缝在
//     轮廓上互相遮挡，手读起来才是「手」而不是「耙子」。
//   · 腕的滚转已经在 solver 里挪给前臂（旋前/旋后，见 solver 的腕段）⇒
//     剩下的只能是网格本体 ⇒ 这一层做一次 bind 空间位移，所有姿势都受益。
//
// **只给自由手卷**（2026-11-23 实测）：手**锚在面上**（坐/跪的手搭大腿）时，
//   指尖本来就贴着面，再卷会扎进腿面、还把那个本来就在临界的手-腿接触推翻
//   （实测：卷 30° ⇒ 坐姿右手掌心翻成手背、跪姿掌心陷腿 3.5mm、求解器在接触
//   上打摆子 ⇒ 两次求解不一致）。自由手（跑/走/站/叉腰）没有这个约束 ✓。
//
// 做法（不用指骨、也不改蒙皮）：
//   ① 手部顶点（主导骨 = Hand / HandEnd）→ 手轴 A（腕 → 指尖质心）、手长；
//   ② 卷曲方向 N = 指尖质心相对指根质心的**垂直分量**（手指本来就朝掌心侧
//      偏，这个偏置就是卷的方向；横向张开是对称的，质心不受影响 ✓）；
//   ③ 掌宽轴 U = A × N（垂直于手轴与卷向）；
//   ④ 手指区（沿手轴超过「指根」位置）的顶点，绕**指根处的 U 平行轴**按
//      距离递增旋转 α(s) ⇒ 越靠近指尖弯得越多（像真手指卷起来）；
//      绕同一根轴转 ⇒ 顶点的掌宽坐标不变 ⇒ 四指的横向排布不撕 ✓。
//
// 输出是**位移场**（顶点 → 偏移），不直接改 bind 位置：运行时按姿势叠加
// （自由手才叠），与矫正层（corrective.ts）的叠加机制同构 ✓。

import * as THREE from 'three'

export interface HandRelaxInput {
  /** bind 位置（只读）。 */
  position: Float32Array
  vertexCount: number
  /** 顶点 → 主导骨名。 */
  dominantBoneOf: (vi: number) => string
  /** 骨的 bind 世界位置。 */
  boneRest: (name: string) => THREE.Vector3 | undefined
  /**
   * 掌心法向（宿主静息系 handrelax 之外的事实源）。
   *
   * **卷曲方向必须跟着掌心走**（2026-11-23 实测教训）：卷曲方向若自己从几何估
   * （指尖质心 − 指根质心的垂向分量），会被**拇指**带偏（实测点积只有 −0.37）⇒
   * 卷到掌心背面 ⇒ host.restHandFrame 的掌向符号整个翻面（点积 −0.996）⇒ 求解器
   * 为了凑掌心朝向把腕**拧 180°**（用户：「哪个人的手可以这样扭曲」）✗✗。
   * 所以方向直接取宿主的掌心法向 ✓（同一个事实源，不会互相打架）。
   */
  palmNormalOf: (side: 'Left' | 'Right') => THREE.Vector3 | undefined
}

export interface HandRelaxOptions {
  /** 指尖的最大卷角（度）。 */
  curlDeg?: number
  /** 指根位置（占手长比例）：从这条线开始卷。 */
  knuckleT?: number
}

/** 一只手的卷指位移场。 */
export interface HandCurl {
  /** 顶点 → bind 空间位移（米）。 */
  delta: Map<number, THREE.Vector3>
}

const DEG = Math.PI / 180

/** 平滑上升（0→1，两端一阶导为 0）。 */
function smoothstep(t: number): number {
  const x = Math.min(1, Math.max(0, t))
  return x * x * (3 - 2 * x)
}

/**
 * 算出双手四指的卷曲位移（不修改 bind 位置）。
 *
 * @returns 键 = 'Left' | 'Right'；没有可卷的手时该键不存在
 */
export function computeFingerCurl(
  input: HandRelaxInput,
  options: HandRelaxOptions = {},
): Map<'Left' | 'Right', HandCurl> {
  const curlDeg = options.curlDeg ?? 30
  const knuckleT = options.knuckleT ?? 0.5
  const out = new Map<'Left' | 'Right', HandCurl>()

  for (const side of ['Left', 'Right'] as const) {
    const handName = `mixamorig${side}Hand`
    const endName = `mixamorig${side}HandEnd`
    const wrist = input.boneRest(handName)
    if (wrist === undefined) continue
    const verts: number[] = []
    for (let vi = 0; vi < input.vertexCount; vi++) {
      const nm = input.dominantBoneOf(vi)
      if (nm === handName || nm === endName) verts.push(vi)
    }
    if (verts.length < 50) continue

    const pOf = (vi: number) => new THREE.Vector3(
      input.position[vi * 3],
      input.position[vi * 3 + 1],
      input.position[vi * 3 + 2],
    )
    const distOf = (vi: number) => pOf(vi).distanceTo(wrist)
    const handLen = Math.max(...verts.map(distOf))
    if (handLen < 0.05) continue

    // 指尖带 / 指根带（按距离分位，够稳且不依赖连通分量）
    const tipBand = verts.filter((vi) => distOf(vi) > handLen * 0.78)
    if (tipBand.length < 10) continue
    const centroid = (band: number[]) => {
      const c = new THREE.Vector3()
      for (const vi of band) c.add(pOf(vi))
      return c.multiplyScalar(1 / band.length)
    }
    const tipsC = centroid(tipBand)

    // 手轴 A（腕 → 指尖质心）
    const A = tipsC.clone().sub(wrist).normalize()
    // 卷曲方向 N = **宿主的掌心法向**（去掉沿手轴的分量）✓
    //   不能自己从几何估：指尖质心 − 指根质心会被拇指带偏（实测点积 −0.37）⇒
    //   卷到掌心背面 ⇒ 掌向符号翻面 ⇒ 求解器把腕拧 180°（用户投诉的那个）✗
    const palm = input.palmNormalOf(side)
    if (palm === undefined) continue
    const N = palm.clone().addScaledVector(A, -palm.dot(A))
    if (N.lengthSq() < 1e-8) continue
    N.normalize()
    // 掌宽轴 U = A × N（旋转轴方向：垂直于手轴与卷向）
    const U = new THREE.Vector3().crossVectors(A, N).normalize()

    const knuckle = wrist.clone().addScaledVector(A, handLen * knuckleT)
    const span = handLen * (1 - knuckleT)
    if (span < 1e-4) continue

    const map = new Map<number, THREE.Vector3>()
    for (const vi of verts) {
      const rel = pOf(vi).sub(knuckle)
      const along = rel.dot(A)
      if (along <= 0) continue
      const t = Math.min(1, along / span)
      const alpha = curlDeg * DEG * smoothstep(t)
      if (alpha < 1e-4) continue
      // 绕 U 平行轴旋转（正号 = 手指朝 +N（掌心侧）卷）
      const rotated = rel.clone().applyAxisAngle(U, alpha)
      const moved = rotated.sub(rel)
      if (moved.lengthSq() < 1e-12) continue
      map.set(vi, moved)
    }
    if (map.size > 0) out.set(side, { delta: map })
  }
  return out
}

/** 把卷指位移就地加到 bind 位置上（离线预览/夹具用）。 */
export function applyFingerCurl(
  position: Float32Array,
  curl: Map<'Left' | 'Right', HandCurl>,
): number {
  let n = 0
  for (const { delta } of curl.values()) {
    for (const [vi, d] of delta) {
      position[vi * 3] += d.x
      position[vi * 3 + 1] += d.y
      position[vi * 3 + 2] += d.z
      n++
    }
  }
  return n
}
