// 求解器的几何宿主：把「骨架 + 蒙皮网格」抽象成 SolverHost 能用的几件事。
//
// 为什么单独一层：求解器（物理 + 约束 + IK）不该关心几何从哪来 ——
// 运行时是 three 的 SkinnedMesh，离线测试是还原出来的夹具。两边**同一套**逻辑，
// 才谈得上「离线调好的姿势，运行时就是那个姿势」。
//
// 宿主提供的东西：
//   · 骨位 / 骨朝向（体段轴、锚点解析要用）
//   · 顶点的主导骨（碰撞探针、量半径要用）
//   · 蒙皮（把姿势落到网格上）
// 由这些派生出来的：
//   · 末端碰撞探针（掌心 / 指尖 / 脚底）
//   · 体段球云（运行时碰撞的单一事实源，issue 009 Phase 1；从形变网格自动导出）
//   · 体段解析代理（语义锚点用 —— 锚点要「沿轴量表面」，保留解析形式）
//   · 手部静息系与尺寸（腕→掌心、掌厚）
//
// 绑定姿态测量全部收在 rebuild() 里：体型 morph 会改 bind 位置（viewer 的
// applyBody 写回 geometry），rebind 用形变后的位置**重测一遍**，探针/半径/球云
// 与渲染体重新同步（此前 morph 后求解器一直用未形变的 bind 位置 —— 碰撞与
// 渲染脱节的潜在 bug，2026-11-22 重构时修正）。

import * as THREE from 'three'
import { JOINT_BONES, type RigBinding } from './rig.ts'
import { JOINT_NAMES, type JointName } from './body.ts'
import { makeHandFrame, type HandFrame } from './ik.ts'
import { EllipsoidSegment, measureSegmentRadii, measureRadialProfile, type RadialProfile } from './contact.ts'
import { BodyCloud, type CloudPartDef } from './sphere-cloud.ts'
import type { JointRotations } from './poses.ts'
import type { EndEffectorId, SolverHost, Vec3 } from './solver.ts'

/** 求解器需要的几何来源（运行时与测试夹具各实现一份）。 */
export interface MannequinGeometry {
  /** 骨名 → 当前世界位置（模型空间）。 */
  boneAt(name: string): THREE.Vector3
  /**
   * 骨名 → **父骨**的世界朝向（模型空间）。
   *
   * IK 求的是「骨自身的局部旋转」，必须以**父骨**朝向为基准 —— 用骨自己的朝向当基准
   * 会让链条越算越歪（实测小腿被甩到体侧 9cm，姿势完全跑偏）✓。
   */
  boneParentQuat(name: string): THREE.Quaternion
  /**
   * 骨名 → **绑定姿态**的世界位置（模型空间）。
   *
   * 手部尺寸、半轴半径这些量必须是静态的（骨长与姿势无关 ✓）——
   * 用当前骨位量会随姿势漂 → 同一目标两次求解结果不同（确定性破了）✓。
   */
  bindBoneAt(name: string): THREE.Vector3
  /** 骨名 → 世界朝向（模型空间）；没有就返回 undefined（横截面基退化为世界竖直）。 */
  boneQuat(name: string): THREE.Quaternion | undefined
  /** 顶点数。 */
  vertexCount: number
  /** 绑定姿态的顶点位置（模型空间，xyz 连续）。体型 morph 后由 rebind 换入。 */
  bindPositions: Float32Array
  /** 绑定姿态的顶点法线（xyz 连续）。 */
  bindNormals: Float32Array
  /** 顶点的主导骨名。 */
  dominantBone(i: number): string
  /** 顶点的主导骨权重（退化混合顶点接近 0，真皮肤顶点通常 ≥ 0.5）。 */
  dominantWeight(i: number): number
  /** 应用姿势（模型空间）并返回指定顶点的蒙皮后位置（xyz 连续）。 */
  applyPose(joints: JointRotations, root: Vec3, verts: number[]): Float32Array
}

/** 体段规格：球云（拆上下两半）与锚点代理（整段）。 */
interface SegmentSpec {
  name: string
  aBone: string
  bBone: string
  verts: string[]
  /** 段的终点参数（1 = 到末端骨；小腿收到 0.9：踝以下归脚管）。 */
  tHi?: number
}

/** 球云体段：运行时碰撞的障碍物集合（躯干 4 段 + 双腿 3×2 + 头）。

  与旧碰撞代理的差异：加了 **head**（此前头完全不在碰撞集合里，手臂可以穿头）。 */
const CLOUD_PARTS: CloudPartDef[] = [
  { name: 'torsoLower', bones: ['mixamorigHips'], aBone: 'mixamorigHips', bBone: 'mixamorigSpine' },
  { name: 'torsoMid', bones: ['mixamorigSpine', 'mixamorigSpine1'], aBone: 'mixamorigSpine', bBone: 'mixamorigSpine2' },
  { name: 'torsoUpper', bones: ['mixamorigSpine2', 'mixamorigSpine3'], aBone: 'mixamorigSpine2', bBone: 'mixamorigSpine3' },
  // 上胸带锁骨（胸大肌/三角肌根挂在 clavicle 上；漏了腋下/胸前的碰撞云薄一圈）
  { name: 'torsoChest', bones: ['mixamorigSpine3', 'mixamorigNeck', 'mixamorigLeftShoulder', 'mixamorigRightShoulder'], aBone: 'mixamorigSpine3', bBone: 'mixamorigNeck' },
  { name: 'leftThighUpper', bones: ['mixamorigLeftUpLeg'], aBone: 'mixamorigLeftUpLeg', bBone: 'mixamorigLeftLeg', tLo: 0, tHi: 0.5 },
  { name: 'leftThighLower', bones: ['mixamorigLeftUpLeg'], aBone: 'mixamorigLeftUpLeg', bBone: 'mixamorigLeftLeg', tLo: 0.5, tHi: 1 },
  { name: 'leftShin', bones: ['mixamorigLeftLeg'], aBone: 'mixamorigLeftLeg', bBone: 'mixamorigLeftFoot', tHi: 0.9 },
  { name: 'rightThighUpper', bones: ['mixamorigRightUpLeg'], aBone: 'mixamorigRightUpLeg', bBone: 'mixamorigRightLeg', tLo: 0, tHi: 0.5 },
  { name: 'rightThighLower', bones: ['mixamorigRightUpLeg'], aBone: 'mixamorigRightUpLeg', bBone: 'mixamorigRightLeg', tLo: 0.5, tHi: 1 },
  { name: 'rightShin', bones: ['mixamorigRightLeg'], aBone: 'mixamorigRightLeg', bBone: 'mixamorigRightFoot', tHi: 0.9 },
  { name: 'head', bones: ['mixamorigHead', 'mixamorigHeadTop'], aBone: 'mixamorigNeck', bBone: 'mixamorigHeadTop' },
]

/** 语义锚点用的整段代理：「手搭在大腿中段」说的是整条腿。 */
const ANCHOR_SEGMENTS: SegmentSpec[] = [
  { name: 'leftThigh', aBone: 'mixamorigLeftUpLeg', bBone: 'mixamorigLeftLeg', verts: ['mixamorigLeftUpLeg'] },
  { name: 'rightThigh', aBone: 'mixamorigRightUpLeg', bBone: 'mixamorigRightLeg', verts: ['mixamorigRightUpLeg'] },
  { name: 'leftShin', aBone: 'mixamorigLeftLeg', bBone: 'mixamorigLeftFoot', verts: ['mixamorigLeftLeg'] },
  { name: 'rightShin', aBone: 'mixamorigRightLeg', bBone: 'mixamorigRightFoot', verts: ['mixamorigRightLeg'] },
  { name: 'torso', aBone: 'mixamorigHips', bBone: 'mixamorigSpine3', verts: ['mixamorigHips', 'mixamorigSpine', 'mixamorigSpine1', 'mixamorigSpine2', 'mixamorigSpine3'] },
]

/** 半径剖面的分段数（沿解剖 t）。 */
const PROFILE_BANDS = 8

/** 绑定姿态测量的一次性产物（rebind 时整体重建）。 */
interface DerivedMeasurements {
  probeCache: Map<EndEffectorId, number[]>
  volumeCache: Map<EndEffectorId, number[]>
  cloud: BodyCloud
  anchorRadii: Map<string, { radiusU: number; radiusV: number }>
  anchorProfiles: Map<string, (t: number) => { radiusU: number; radiusV: number }>
  anchorRadial: Map<string, RadialProfile>
  restHandFrame: (side: 'Left' | 'Right') => HandFrame
  handMetrics: (side: 'Left' | 'Right') => { along: number; offset: number }
}

/**
 * 最小二乘二次拟合 y = c0 + c1·x + c2·x²（正规方程 + 高斯消元）。
 *
 * 用来量「曲率」：二次项就是曲线的中线弯曲方向（手指的卷曲量就是这么量的）
 * （指尖相对指根沿薄轴的偏移 = 二次项，二次项的符号 = 掌心朝哪一侧）✓。
 * 矩阵奇异（样本太少/共线）时返回 null，调用方走兜底 ✓。
 */
function leastSquaresQuadratic(xs: number[], ys: number[]): number[] | null {
  if (xs.length < 4) return null
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
  const T = [0, 0, 0]
  for (let i = 0; i < xs.length; i++) {
    const b = [1, xs[i], xs[i] * xs[i]]
    for (let k = 0; k < 3; k++) {
      T[k] += b[k] * ys[i]
      for (let m = 0; m < 3; m++) S[k][m] += b[k] * b[m]
    }
  }
  const M = S.map((row, i) => [...row, T[i]])
  for (let i = 0; i < 3; i++) {
    let p = i
    for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r
    if (p !== i) {
      const t = M[p]
      M[p] = M[i]
      M[i] = t
    }
    if (Math.abs(M[i][i]) < 1e-12) return null
    for (let r = 0; r < 3; r++) {
      if (r === i) continue
      const k = M[r][i] / M[i][i]
      for (let c = 0; c < 4; c++) M[r][c] -= k * M[i][c]
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]]
}

/** 末端所属侧。 */
export function effectorSide(id: EndEffectorId): 'Left' | 'Right' {
  return id === 'handL' || id === 'footL' ? 'Left' : 'Right'
}

/** 宿主的完整公开面：SolverHost + rebind（体型 morph 后重测）。 */
export interface SolverHostFull extends SolverHost {
  /**
   * 用**形变后的**绑定位置重测全部派生量（viewer 的 applyBody 在 morph 写回后调）。
   *
   * 为什么必须：此前 morph 后求解器一直用未形变的 bind 位置 —— 球云/探针/锚点
   * 全按裸网格量，胖体型（腰围 +10cm）的肚子在碰撞里不存在。rebind 让碰撞与
   * 渲染回到同一事实源 ✓。
   */
  rebind(bindPositions: Float32Array): void
}

/**
 * 由几何来源构造 SolverHost。
 *
 * @param geom 几何来源
 * @param binding 骨架绑定（求解器写回姿势要用）
 */
export function createSolverHost(geom: MannequinGeometry, binding: RigBinding): SolverHostFull {
  // 主导骨 → 顶点索引（权重不变，只建一次）
  const vertsOfBone = new Map<string, number[]>()
  const dominantByVert: string[] = new Array(geom.vertexCount)
  for (let i = 0; i < geom.vertexCount; i++) {
    const n = geom.dominantBone(i)
    dominantByVert[i] = n
    const list = vertsOfBone.get(n)
    if (list === undefined) vertsOfBone.set(n, [i])
    else list.push(i)
  }

  const bindBoneAt = (name: string): THREE.Vector3 => geom.bindBoneAt(name)

  // ── 绑定姿态测量（rebind 重跑）────────────────────────────────────────
  const rebuild = (): DerivedMeasurements => {
    const bindPositions = geom.bindPositions
    const derived: DerivedMeasurements = {
      probeCache: new Map(),
      volumeCache: new Map(),
      cloud: null as unknown as BodyCloud,
      anchorRadii: new Map(),
      anchorProfiles: new Map(),
      anchorRadial: new Map(),
      restHandFrame: null as unknown as (side: 'Left' | 'Right') => HandFrame,
      handMetrics: null as unknown as (side: 'Left' | 'Right') => { along: number; offset: number },
    }

    // ── 末端碰撞探针 ─────────────────────────────────────────────────────
    // 约定：probes[0] = 掌心（脚则是脚底中段），其余是指尖 / 脚尖 / 脚跟。
    const probes = (id: EndEffectorId): number[] => {
      const cached = derived.probeCache.get(id)
      if (cached !== undefined) return cached
      const isHand = id === 'handL' || id === 'handR'
      const side = effectorSide(id)
      const bones = isHand
        ? [`mixamorig${side}Hand`, `mixamorig${side}HandEnd`]
        : [`mixamorig${side}Foot`, `mixamorig${side}ToeBase`]
      const verts: number[] = []
      for (const bn of bones) for (const vi of vertsOfBone.get(bn) ?? []) verts.push(vi)
      // 主导权重过滤：模型导出会在原点附近留少量**退化混合顶点**（权重摊到 4 根
      // 骨、每根 ~0.3，主导骨是「险胜」的假象），蒙皮位置也不可信（HM08 实测 6 个
      // 原点顶点混进脚部探针：y=0.000 必然当选「脚底」，且相对踝的偏移 ≈19cm 落在
      // 两脚中间 → 目标投影把左脚目标朝右腿推、右脚朝左腿推 → 双腿互相推成极限环，
      // 跪坐永不落定，2026-11-19）。权重不过半的顶点不配当探针 ✓。
      const strong = verts.filter((vi) => geom.dominantWeight(vi) >= 0.5)
      const pool = strong.length > 0 ? strong : verts
      const wrist = geom.boneAt(`mixamorig${side}${isHand ? 'Hand' : 'Foot'}`)
      const posOf = (vi: number) => new THREE.Vector3(
        bindPositions[vi * 3], bindPositions[vi * 3 + 1], bindPositions[vi * 3 + 2],
      )
      if (pool.length === 0) {
        derived.probeCache.set(id, [])
        return []
      }
      const maxDist = Math.max(...pool.map((vi) => posOf(vi).distanceTo(wrist)))
      // 掌心：离腕 45% 处、离轴最近的顶点
      let palmIdx = pool[0]
      let palmBest = Infinity
      for (const vi of pool) {
        const d = posOf(vi).distanceTo(wrist)
        if (Math.abs(d - maxDist * 0.45) > maxDist * 0.12) continue
        const score = Math.abs(d - maxDist * 0.45)
        if (score < palmBest) { palmBest = score; palmIdx = vi }
      }
      if (!isHand) {
        // 脚底：取中段（离踝 25%~60%）里最低的顶点 = 脚掌着地处
        //   ⚠ 不能取脚背：脚背顶点落在小腿代理的半径里，会被判成「陷进小腿」
        //     → 接触求解把脚一次次甩出去 → 求解发散。
        let best = Infinity
        for (const vi of pool) {
          const p = posOf(vi)
          const d = p.distanceTo(wrist)
          if (d < maxDist * 0.25 || d > maxDist * 0.6) continue
          if (p.y < best) { best = p.y; palmIdx = vi }
        }
      }
      // 指尖 / 脚尖：远端顶点按粗格去重
      const tips: number[] = []
      const seenCells = new Set<string>()
      for (const vi of pool) {
        const p = posOf(vi)
        if (p.distanceTo(wrist) < maxDist * 0.82) continue
        const key = `${Math.round(p.x / 0.04)}:${Math.round(p.y / 0.04)}:${Math.round(p.z / 0.04)}`
        if (seenCells.has(key)) continue
        seenCells.add(key)
        tips.push(vi)
      }
      const out = [palmIdx, ...tips].slice(0, 12)
      if (!isHand) {
        // 脚跟：踝后方最低的顶点（脚跟离地也要算）
        let heelIdx = palmIdx
        let heelY = Infinity
        for (const vi of pool) {
          const p = posOf(vi)
          if (p.z >= wrist.z) continue
          if (p.y < heelY) { heelY = p.y; heelIdx = vi }
        }
        out.push(heelIdx)
        // 脚尖：最靠前的顶点
        let toeIdx = palmIdx
        let toeZ = -Infinity
        for (const vi of pool) {
          const p = posOf(vi)
          if (p.z > toeZ) { toeZ = p.z; toeIdx = vi }
        }
        out.push(toeIdx)
        // 脚背中段（跪坐时脚背朝下贴地）
        let dorsumIdx = palmIdx
        let dorsumY = -Infinity
        for (const vi of pool) {
          const p = posOf(vi)
          const d = p.distanceTo(wrist)
          if (d < maxDist * 0.15 || d > maxDist * 0.55) continue
          if (p.y > dorsumY) { dorsumY = p.y; dorsumIdx = vi }
        }
        out.push(dorsumIdx)
        // 脚掌最低的几个顶点（地面接触按脚掌最低点算）
        const lows = pool
          .map((vi) => ({ vi, y: bindPositions[vi * 3 + 1] }))
          .sort((a, b) => a.y - b.y)
          .slice(0, 3)
        for (const l of lows) out.push(l.vi)
      }
      derived.probeCache.set(id, out)
      return out
    }

    /**
     * 末端的整块体积顶点（手 = 全部手掌/手指顶点）。
     *
     * 用途：算手的**外形包络**（支撑点 ≈ 凸包角点）。探针只有「掌心 + 指尖」
     * 几个点，会漏掉掌缘角点 —— walk 实测右手指尖入腿 53mm、探针只判 5mm ✓。
     * 主导权重不过半的退化顶点照样剔除（同 probes 的口径）✓。
     */
    const volumeVerts = (id: EndEffectorId): number[] => {
      const cached = derived.volumeCache.get(id)
      if (cached !== undefined) return cached
      const isHand = id === 'handL' || id === 'handR'
      const side = effectorSide(id)
      const bones = isHand
        ? [`mixamorig${side}Hand`, `mixamorig${side}HandEnd`]
        : [`mixamorig${side}Foot`, `mixamorig${side}ToeBase`]
      const verts: number[] = []
      for (const bn of bones) for (const vi of vertsOfBone.get(bn) ?? []) verts.push(vi)
      const strong = verts.filter((vi) => geom.dominantWeight(vi) >= 0.5)
      const out = strong.length > 0 ? strong : verts
      derived.volumeCache.set(id, out)
      return out
    }

    // ── 体段碰撞云（运行时碰撞的单一事实源）──────────────────────────────
    derived.cloud = new BodyCloud({
      defs: CLOUD_PARTS,
      bindPositions,
      boneOf: (i) => dominantByVert[i] ?? '',
      weightOf: (i) => geom.dominantWeight(i),
      bindBoneAt,
      boneAt: (name) => geom.boneAt(name),
      boneQuat: (name) => geom.boneQuat(name),
      vertexCount: geom.vertexCount,
    })

    // ── 锚点代理（整段 + 半径剖面 + 角向剖面）─────────────────────────────
    const radiiOf = (spec: SegmentSpec, tLo: number, tHi: number): { radiusU: number; radiusV: number } => {
      const a = bindBoneAt(spec.aBone)
      const b = bindBoneAt(spec.bBone)
      const verts: number[] = []
      for (const bn of spec.verts) for (const vi of vertsOfBone.get(bn) ?? []) verts.push(vi)
      return measureSegmentRadii(bindPositions, verts, a, b, tLo, tHi, 0.92, geom.boneQuat(spec.aBone))
    }
    for (const spec of ANCHOR_SEGMENTS) {
      derived.anchorRadii.set(spec.name, radiiOf(spec, 0, 1))
      // 剖面：按解剖 t 分段量「宽/深」两个半轴（用骨的局部朝向，方向明确 ✓），插值取用
      const bands: { radiusU: number; radiusV: number }[] = []
      for (let i = 0; i < PROFILE_BANDS; i++) {
        bands.push(radiiOf(spec, i / PROFILE_BANDS, (i + 1) / PROFILE_BANDS))
      }
      derived.anchorProfiles.set(spec.name, (t: number) => {
        const x = THREE.MathUtils.clamp(t, 0, 0.9999) * PROFILE_BANDS
        const i = Math.floor(x)
        const f = x - i
        const a0 = bands[i]
        const a1 = bands[Math.min(PROFILE_BANDS - 1, i + 1)]
        return {
          radiusU: a0.radiusU + (a1.radiusU - a0.radiusU) * f,
          radiusV: a0.radiusV + (a1.radiusV - a0.radiusV) * f,
        }
      })
      // 角向剖面：锚点解析出的接触点必须落在**真实网格面**上（2026-11-19）。
      // 椭圆拟合把「手搭大腿中段偏上」的点算到离轴 9~11cm，真实网格面只有 6.3~8.5cm
      // ，锚点一解析就偏外 19~40mm，手掌因此悬在大腿上方两三厘米。
      //
      // ⚠ 收缩系数取 1.0（不保守）：锚点段相反于碰撞段：接触点必须落在**真面上**，
      //   收缩 10% 会把接触点埋进网格里
      //   （半径 63mm 收缩 6.3mm → 手掌连同掌脊一起陷进腿面，实测 sit 手陷 6.6mm）✓
      const verts: number[] = []
      for (const bn of spec.verts) for (const vi of vertsOfBone.get(bn) ?? []) verts.push(vi)
      derived.anchorRadial.set(spec.name, measureRadialProfile(
        bindPositions, verts,
        bindBoneAt(spec.aBone), bindBoneAt(spec.bBone),
        0, 1, geom.boneQuat(spec.aBone),
        PROFILE_BANDS, 16, 1.0,
      ))
    }

    // ── 手部静息系与尺寸 ─────────────────────────────────────────────────
    /**
     * 手部静息系（掌心法向 + 手轴）。
     *
     * **掌心法向怎么定**（2026-11-19 系统性修复）：
     *
     * 手掌是一块「宽 6.5cm × 厚 2.3cm」的板 → 掌面法向同时垂直于手轴与掌宽轴，
     * 于是法向只能是横截面主轴分解的**薄轴** ±（两个候选，一正一负）✓。
     * 正负号用解剖不变量定：**手指朝掌心侧卷**（手掌摊平时手指就是朝掌心那一侧弯的）
     * （指束中线沿薄轴的坐标 v 对手轴位置 a 做二次拟合，二次项 < 0 即指尖比指根
     * 更靠 −thin ⇒ 掌心朝 −thin ✓。二次项 = 卷曲量，与手指张开无关 ✓。
     */
    const restHandFrame = (side: 'Left' | 'Right'): HandFrame => {
      const wrist = bindBoneAt(`mixamorig${side}Hand`)
      const handVerts: number[] = []
      for (const bn of [`mixamorig${side}Hand`, `mixamorig${side}HandEnd`]) {
        for (const vi of vertsOfBone.get(bn) ?? []) handVerts.push(vi)
      }
      const posOf = (vi: number) => new THREE.Vector3(
        bindPositions[vi * 3], bindPositions[vi * 3 + 1], bindPositions[vi * 3 + 2],
      )
      const distOf = (vi: number) => posOf(vi).distanceTo(wrist)
      const handLen = handVerts.length > 0 ? Math.max(...handVerts.map(distOf)) : 0.1
      const tipVerts = handVerts.filter((vi) => distOf(vi) > handLen * 0.8)
      const tips = new THREE.Vector3()
      for (const vi of tipVerts) tips.add(posOf(vi))
      tips.multiplyScalar(1 / Math.max(1, tipVerts.length))
      const forward = tips.clone().sub(wrist).normalize()

      // 横截面主轴分解（⊥ 手轴的平面内 2×2 协方差）：宽轴 = 掌宽方向，薄轴 = 掌面法向候选
      const rel = handVerts.map((vi) => posOf(vi).sub(wrist))
      const alongOf = (r: THREE.Vector3) => r.dot(forward)
      let b1 = new THREE.Vector3(1, 0, 0)
      if (Math.abs(b1.dot(forward)) > 0.9) b1.set(0, 1, 0)
      b1.addScaledVector(forward, -b1.dot(forward)).normalize()
      const b2 = new THREE.Vector3().crossVectors(forward, b1).normalize()
      let sxx = 0, sxy = 0, syy = 0
      for (const r of rel) {
        const p = r.clone().addScaledVector(forward, -r.dot(forward))
        const x = p.dot(b1)
        const y = p.dot(b2)
        sxx += x * x
        sxy += x * y
        syy += y * y
      }
      const n = Math.max(1, rel.length)
      sxx /= n
      sxy /= n
      syy /= n
      const trace = sxx + syy
      const det = sxx * syy - sxy * sxy
      const lam = trace / 2 + Math.sqrt(Math.max(0, (trace * trace) / 4 - det))
      const wide = b1.clone().multiplyScalar(lam - syy).addScaledVector(b2, sxy)
      if (wide.lengthSq() < 1e-12) wide.copy(b1)
      wide.normalize()
      const thin = new THREE.Vector3().crossVectors(forward, wide).normalize()

      // 掌侧定号：手指朝掌心侧卷（指尖比指根更靠哪一侧 = 掌心朝哪一侧）
      let curlSign = 0
      const fingerVerts = rel.filter((r) => alongOf(r) > handLen * 0.52)
      if (fingerVerts.length >= 8) {
        const uOf = (r: THREE.Vector3) => r.dot(wide)
        const us = fingerVerts.map(uOf).sort((a, b) => a - b)
        const uMin = us[0]
        const uMax = us[us.length - 1]
        const uMid = (uMin + uMax) / 2
        const lowCount = fingerVerts.filter((r) => uOf(r) < uMid).length
        // 拇指在宽轴的一端（那一端顶点稀疏）→ 排除，免得拇指的卷曲方向带偏拟合
        const thumbLow = lowCount < fingerVerts.length - lowCount
        const cut = uMin + (uMax - uMin) * 0.2
        const keep = fingerVerts.filter((r) => (thumbLow ? uOf(r) > cut : uOf(r) < uMax - (cut - uMin)))
        const fit = leastSquaresQuadratic(keep.map(alongOf), keep.map((r) => r.dot(thin)))
        if (fit !== null) curlSign = Math.sign(fit[2])
      }
      let palmNormal: THREE.Vector3
      if (curlSign !== 0) {
        palmNormal = thin.clone().multiplyScalar(curlSign)
      } else {
        // 兜底：掌面侧顶点法线均值（碗形掌的碗轴 ≈ 掌面法向），方向取与薄轴同侧
        const acc = new THREE.Vector3()
        for (const vi of handVerts) {
          const r = posOf(vi).sub(wrist)
          if (r.dot(thin) <= 0) continue
          acc.add(new THREE.Vector3(
            geom.bindNormals[vi * 3], geom.bindNormals[vi * 3 + 1], geom.bindNormals[vi * 3 + 2],
          ))
        }
        palmNormal = acc.lengthSq() > 1e-12 ? acc.normalize() : thin.clone()
        if (palmNormal.dot(thin) < 0) palmNormal.negate()
      }
      return makeHandFrame(forward, palmNormal)
    }

    /**
     * 手部尺寸：腕→触点沿手轴距离、触点离腕沿掌面法向的距离（≈掌厚）。
     *
     * 触点 = 「掌搭在面上时真正会碰到面的那一块」：掌心法向深度分布的**支撑脊**
     * （取 p90 分位，不取 max：max 会被拇指骨节这类局部凸起带偏，实测 61mm vs 真值 21mm）。
     *
     * ⚠ along 与 offset 必须来自**同一个触斑**：锚点语义是「触点贴在面上」，
     * 若 along 取掌心质心、offset 取别处的深度，掌就会歪着贴上去（贴不平）✓。
     *
     * 手掌区域取「沿手轴 20%~45%」的顶点（用投影而不是离腕距离：这个模型手指张开，
     * 最远顶点落在指尖，按距离取会把手掌算到手掌外 ✗）。
     */
    const handMetrics = (side: 'Left' | 'Right'): { along: number; offset: number } => {
      const wrist = bindBoneAt(`mixamorig${side}Hand`)
      const frame = restHandFrame(side)
      const handVerts: number[] = []
      for (const bn of [`mixamorig${side}Hand`, `mixamorig${side}HandEnd`]) {
        for (const vi of vertsOfBone.get(bn) ?? []) handVerts.push(vi)
      }
      if (handVerts.length === 0) return { along: 0.09, offset: 0.025 }
      const posOf = (vi: number) => new THREE.Vector3(
        bindPositions[vi * 3], bindPositions[vi * 3 + 1], bindPositions[vi * 3 + 2],
      )
      const rel = handVerts.map((vi) => posOf(vi).sub(wrist))
      const maxA = Math.max(...rel.map((r) => r.dot(frame.forward)))
      // 掌区（沿手轴 20%~45%）∩ 掌面侧（掌心法向为正的那半边）
      const palm = rel.filter((r) => {
        const a = r.dot(frame.forward)
        return a > maxA * 0.2 && a < maxA * 0.45 && r.dot(frame.normal) > 0
      })
      if (palm.length === 0) return { along: maxA * 0.3, offset: 0.015 }
      const depths = palm.map((r) => r.dot(frame.normal)).sort((a, b) => a - b)
      const support = depths[Math.min(depths.length - 1, Math.floor(depths.length * 0.9))]
      const patch = palm.filter((r) => r.dot(frame.normal) >= support - 0.003)
      const along = patch.reduce((s, r) => s + r.dot(frame.forward), 0) / patch.length
      return { along, offset: support }
    }

    derived.restHandFrame = restHandFrame
    derived.handMetrics = handMetrics
    // 探针/体积顶点在重建时**预热**（缓存按 bind 位置一次性算好）
    for (const id of ['handL', 'handR', 'footL', 'footR'] as const) {
      probes(id)
      volumeVerts(id)
    }
    return derived
  }

  let derived = rebuild()

  const anchorSegment = (name: string): EllipsoidSegment | undefined => {
    const spec = ANCHOR_SEGMENTS.find((s) => s.name === name)
    if (spec === undefined) return undefined
    const r = derived.anchorRadii.get(name)!
    return new EllipsoidSegment(
      name, geom.boneAt(spec.aBone), geom.boneAt(spec.bBone), r.radiusU, r.radiusV,
      geom.boneQuat(spec.aBone), derived.anchorProfiles.get(name), derived.anchorRadial.get(name),
    )
  }

  return {
    binding,
    applyPose: (joints, root, verts) => geom.applyPose(joints, root, verts),
    boneAt: (name) => geom.boneAt(name),
    boneParentQuat: (name) => geom.boneParentQuat(name),
    effectorProbes: (id) => derived.probeCache.get(id) ?? [],
    effectorVolumeVerts: (id) => derived.volumeCache.get(id) ?? [],
    // 语义锚点保留解析代理（沿轴量表面）；运行时碰撞走球云 ✓
    anchorSegment,
    cloudVerts: () => derived.cloud.verts(),
    cloud: () => derived.cloud,
    restHandFrame: (side) => derived.restHandFrame(side),
    restBoneQuat: (name) => binding.boneRestQuat?.get(name),
    handMetrics: (side) => derived.handMetrics(side),
    rebind: (positions) => {
      // 同长度就地写入（geom.applyPose 的蒙皮基准同步换新）；否则整体替换
      if (positions.length === geom.bindPositions.length) geom.bindPositions.set(positions)
      else geom.bindPositions = positions.slice()
      derived = rebuild()
    },
  }
}

/** 关节名 → 骨名（宿主实现里常用）。 */
export const BONE_OF = JOINT_BONES

/** 关节名列表（宿主实现里初始化 restLocal 用）。 */
export const JOINT_LIST = JOINT_NAMES

export type { JointName }
