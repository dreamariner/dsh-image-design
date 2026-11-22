// 体段碰撞云：从**形变网格自动导出**的碰撞体集合（issue 009 Phase 1）。
//
// ── 设计逆转的记录（两次球试验的教训，勿回退）──
// 首版用 3D k-means 把体段顶点聚成球：管状肢体上 k-means 聚出「纵向条带」，
// 条带质心贴在表面，球向外鼓出约一个条带半径（实测 sit 手被大腿球顶起 97mm）✗。
// 二版改成轴向分带 + 带质心球心：球心进了体内，但半径只能是一个数，而截面是
// 椭圆（大腿宽 11cm 深 8cm）、顶点集还带远离轴线的组织（臀部瓣、裆部），p90
// 半径虚胖到 94~185mm（真值 40~55mm），全身碰撞读数全面失真 ✗。
// **结论：管状肢体 + 椭圆截面 + 贴面级精度（±5mm）要求下，球近似不可用；
// 「轴 + 角向半径剖面」的椭圆柱（contact.ts 的 EllipsoidSegment）才是正确
// 形状模型** —— 它对每个截面角记真实表面半径，臀部瓣只影响向后的角桶。
//
// ── 本模块的真正内容（Phase 1 的系统性收益）──
// 旧代码的 EllipsoidSegment 规格是**手工表格**（host.ts 的 COLLISION_SEGMENTS：
// 骨集、拆半边界、收缩系数、两套口径），与渲染网格双源漂移，事故补丁摞补丁。
// 本模块把它变成**自动推导**：
//   · 规格只声明「骨集 + 轴」（CLOUD_PARTS，纯解剖事实，无调优数字）；
//   · 半径剖面从 bind 顶点自动量（measureRadialProfile，percentile 0.95）；
//   · morph 换体型 → host.rebind 重测 → 碰撞与渲染回到同一事实源
//     （此前 morph 后求解器一直按裸网格量碰撞，胖体型的肚子在碰撞里不存在）；
//   · 加 **head** 段（此前头不在碰撞集合里，手臂可以穿头）。
// 死区与触发门槛按角向剖面的残余偏差（~±5mm）设置（见 solver.ts）。

import * as THREE from 'three'
import { EllipsoidSegment, measureRadialProfile, type RadialProfile } from './contact.ts'

/** 体段定义：顶点按主导骨归属，轴 = a→b 骨（纯解剖事实，无调优数字）。 */
export interface CloudPartDef {
  name: string
  bones: string[]
  /** 轴（骨 a → 骨 b）。 */
  aBone: string
  bBone: string
  /** 只收 t ∈ [tLo, tHi] 的顶点（小腿收到 0.9：踝以下归脚管）。 */
  tLo?: number
  tHi?: number
}

export interface BodyCloudInput {
  defs: CloudPartDef[]
  bindPositions: Float32Array
  /** 顶点 → 主导骨名（host 的 vertsOfBone 口径）。 */
  boneOf: (i: number) => string
  /** 顶点的主导骨权重（≥ 0.5 才参与碰撞）。 */
  weightOf: (i: number) => number
  bindBoneAt: (name: string) => THREE.Vector3
  /** 当前姿势的骨位/骨朝向（refresh 用；模型局部空间）。 */
  boneAt: (name: string) => THREE.Vector3
  boneQuat: (name: string) => THREE.Quaternion | undefined
  vertexCount: number
}

/** 角向剖面的表面半径取分位数（1.0 = 贴真面；略收防孤立噪声顶点撑大）。 */
const PROFILE_PERCENTILE = 0.95
/** 小腿的轴向终点（踝以下归脚管，与旧口径一致）。 */
const SHIN_T_HI = 0.9

export class BodyCloud {
  private readonly segs: EllipsoidSegment[] = []
  private readonly specOf = new Map<EllipsoidSegment, CloudPartDef>()
  private readonly partNames: string[] = []
  private readonly input: BodyCloudInput

  constructor(input: BodyCloudInput) {
    this.input = input
    this.rebuild()
  }

  /** 用（可能形变后的）bind 位置重测全部剖面。 */
  rebuild(): void {
    const input = this.input
    this.segs.length = 0
    this.specOf.clear()
    this.partNames.length = 0
    for (const def of input.defs) {
      // 收集该段的强权重顶点（含轴向过滤）
      const verts: number[] = []
      const boneSet = new Set(def.bones)
      const a = input.bindBoneAt(def.aBone)
      const b = input.bindBoneAt(def.bBone)
      const axis = new THREE.Vector3().subVectors(b, a)
      const axisLen = axis.length()
      if (axisLen < 1e-6) continue
      axis.divideScalar(axisLen)
      const tLo = def.tLo ?? 0
      const tHi = def.tHi ?? 1
      for (let i = 0; i < input.vertexCount; i++) {
        if (!boneSet.has(input.boneOf(i))) continue
        if (input.weightOf(i) < 0.5) continue
        const t = new THREE.Vector3(
          input.bindPositions[i * 3], input.bindPositions[i * 3 + 1], input.bindPositions[i * 3 + 2],
        ).sub(a).dot(axis) / axisLen
        if (t < tLo || t > tHi) continue
        verts.push(i)
      }
      if (verts.length === 0) continue
      const radial: RadialProfile = measureRadialProfile(
        input.bindPositions, verts, a, b, tLo, tHi, input.boneQuat(def.aBone),
        8, 16, PROFILE_PERCENTILE,
      )
      const seg = new EllipsoidSegment(
        def.name, input.boneAt(def.aBone), this.endpointOf(def), 0.05, 0.05,
        input.boneQuat(def.aBone), undefined, radial,
      )
      this.segs.push(seg)
      this.specOf.set(seg, def)
      this.partNames.push(def.name)
    }
  }

  /** 段的终点（tHi < 1 的段收到骨轴中段，踝以下归脚管）。 */
  private endpointOf(def: CloudPartDef): THREE.Vector3 {
    const full = this.input.boneAt(def.bBone)
    const tHi = def.tHi ?? 1
    if (tHi >= 1) return full
    return this.input.boneAt(def.aBone).clone().lerp(full, tHi)
  }

  /**
   * 跟随当前姿势：段端点/截面基从**当前骨位**取（骨是刚体，跟随零蒙皮开销 ✓）。
   * 必须在每个求解子步的 IK 之后调用（骨位更新后、碰撞查询前）。
   */
  refresh(): void {
    for (const seg of this.segs) {
      const def = this.specOf.get(seg)!
      seg.setEndpoints(this.input.boneAt(def.aBone), this.endpointOf(def), this.input.boneQuat(def.aBone))
    }
  }

  /** 兼容旧接口：球云不参与蒙皮（段跟随骨骼），恒返回空。 */
  verts(): number[] {
    return []
  }

  /**
   * 点到碰撞云的带符号间隙（米）：负 = 陷进最深的段有多深。
   *
   * @param exclude 排除谓词（脚不与同侧腿碰撞等邻接豁免；缺省全查）。
   */
  gap(p: THREE.Vector3, exclude?: (part: string) => boolean): number {
    let best = Infinity
    for (const seg of this.segs) {
      if (exclude !== undefined && exclude(seg.name)) continue
      const d = seg.distance(p)
      if (d < best) best = d
    }
    return best
  }

  /**
   * 最深穿透段：返回带符号间隙 + 外推方向（从段轴指向查询点，端帽区也有定义）。
   */
  deepest(p: THREE.Vector3, exclude?: (part: string) => boolean): { gap: number; outward: THREE.Vector3; part: string } | null {
    let best = Infinity
    let bestSeg: EllipsoidSegment | null = null
    for (const seg of this.segs) {
      if (exclude !== undefined && exclude(seg.name)) continue
      const d = seg.distance(p)
      if (d < best) { best = d; bestSeg = seg }
    }
    if (bestSeg === null) return null
    const probe = bestSeg.probe(p)
    const outward = probe !== null ? probe.outward : new THREE.Vector3(0, 1, 0)
    return { gap: best, outward, part: bestSeg.name }
  }

  partExists(name: string): boolean {
    return this.partNames.includes(name)
  }
}
