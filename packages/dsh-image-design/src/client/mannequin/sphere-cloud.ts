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
import { EllipsoidSegment, measureRadialProfile, measureSegmentRadii, segmentFrame, type RadialProfile } from './contact.ts'
import { TORSO_BONE_SET } from './body.ts'

/** 体段定义：轴 = a→b 骨（纯解剖事实，无调优数字）。 */
export interface CloudPartDef {
  name: string
  bones: string[]
  /** 轴（骨 a → 骨 b）。 */
  aBone: string
  bBone: string
  /** 只收 t ∈ [tLo, tHi] 的顶点（小腿收到 0.9：踝以下归脚管）。 */
  tLo?: number
  tHi?: number
  /** 轴 a 端向下延伸（轴长倍数）：躯干比 hips 骨低 ~11cm，段必须盖住骨盆。 */
  axisExtendLo?: number
  /**
   * a 端延伸到「本段骨集在轴向上最低的顶点」（**量出来**，不写死倍数）。
   *
   * 为什么要有（2026-12-08 实测）：hips 骨（y 0.918）到裆部最低点（y 0.791）有 13cm，
   * 而 torsoLower 的轴是 hips→spine（只有 5.2cm）—— 骨盆 / 裆 / 臀下缘整段落在轴向带
   * 之外，碰撞云里**没有骨盆**：hips 主导的 104 个顶点里 73 个离云 > 20mm，
   * 判据「手在体外」而网格里手在骨盆里（Phase 3b 手部判据保真度实测的假阴性来源）。
   * 量出来的延伸量随体型走（换体型不用改常数）✓。
   */
  extendToLowest?: boolean
  /**
   * 平切端帽（缺省是端点处的球帽）。骨盆段用：裆部以下没有躯干表面，球帽会向下
   * 鼓出十几厘米，把大腿上段与两腿之间全算成体内（2026-12-08 实测落定率 24/24 → 20/24）。
   */
  flatCap?: boolean
  /** 只平切 a 端 / b 端（缺省跟随 `flatCap`；小腿要「近端平切、远端留球帽」）。 */
  flatCapLo?: boolean
  flatCapHi?: boolean
  /**
   * 躯干段模式：顶点按「轴向带 + 躯干骨集」收，不按主导骨。
   *
   * 为什么必须有：下腹（y 0.4~0.6）的顶点主导骨是 spine/spine1，落在 hips→spine
   * 段的轴向带里，但按主导骨收顶点时它既不进 torsoLower（主导骨不是 hips）、
   * 也不进 torsoMid（轴向带在 spine→spine2 之上）→ **下腹在碰撞云里不存在**，
   * 深蹲大腿盘进肚子检测不到（2026-11-22 fuzz case-23 实测 53.8mm 假阴性）✗。
   * 躯干段改按轴向带收（radialCap 内、躯干骨集过滤），下腹回到 torsoLower ✓。
   */
  torso?: boolean
  /**
   * 角向剖面的分辨率（轴向带 × 截面角桶）。缺省：躯干段 12 × 16、肢体段 8 × 16。
   *
   * 头单独加密（16 × 48）：下颌角 / 下巴是锐利的角点，16 桶（22.5°/桶）会把腮角削掉
   * 40mm（实测外表面 119~128mm 而代理只有 86mm ⇒ 手在腮边被判「离头还远」）✗。
   */
  bands?: number
  buckets?: number
  /**
   * 丢掉**内部结构**顶点（口腔 / 鼻道等）：径向距离低于本格（带 × 桶）最大径向的这个比例
   * 的顶点不进剖面、也不进 `partVerts`。
   *
   * 为什么需要（2026-12-09 实测）：头段下颌带的同一个桶里混着外表面（119~128mm）与口腔内壁
   * （50mm），均值被拉小 ⇒ 代理比真面瘦 41~43mm（手在腮边被判「离头还远」）。**只把内部顶点
   * 剔掉**既保住均值口径的标定，又让均值落在外表面上 ✓（改真分位数试过，会把代理整体撑胖：
   * 随机体型一例前臂入头 66.8mm，已撤回）。
   */
  dropInterior?: number
}


/**
 * 剔掉内部结构顶点：按（轴向带 × 截面角桶）分格，径向距离低于「本格最大径向 × keepRatio」
 * 的顶点被丢掉。判据只用**网格自己的顶点**（本格最大值），不依赖代理读数 ⇒ 不循环 ✓。
 */
function dropInteriorVerts(
  positions: Float32Array,
  verts: number[],
  a: THREE.Vector3,
  axis: THREE.Vector3,
  axisLen: number,
  tLo: number,
  tHi: number,
  orientation: THREE.Quaternion | undefined,
  bands: number,
  buckets: number,
  keepRatio: number,
): number[] {
  const { u, v } = segmentFrame(axis, orientation)
  const rel = new THREE.Vector3()
  const cellOf: number[] = []
  const distOf: number[] = []
  const cellMax = new Map<number, number>()
  for (const i of verts) {
    rel.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]).sub(a)
    const t = rel.dot(axis) / axisLen
    const tf = tHi > tLo ? THREE.MathUtils.clamp((t - tLo) / (tHi - tLo), 0, 0.9999) : 0
    const ru = rel.dot(u)
    const rv = rel.dot(v)
    let ang = Math.atan2(rv, ru)
    if (ang < 0) ang += Math.PI * 2
    const bi = Math.min(bands - 1, Math.floor(tf * bands))
    const bk = Math.min(buckets - 1, Math.floor((ang / (Math.PI * 2)) * buckets))
    const cell = bi * buckets + bk
    const d = Math.hypot(ru, rv)
    cellOf.push(cell)
    distOf.push(d)
    const prev = cellMax.get(cell) ?? 0
    if (d > prev) cellMax.set(cell, d)
  }
  const out: number[] = []
  for (let k = 0; k < verts.length; k++) {
    if (distOf[k] >= keepRatio * (cellMax.get(cellOf[k]) ?? 0)) out.push(verts[k])
  }
  return out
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
  /** 参与渲染的顶点数：只收 [0, bodyVertexCount)，helper / joint 立方体不进碰撞云。 */
  bodyVertexCount: number
}

/** 角向剖面的表面半径取分位数（1.0 = 贴真面；略收防孤立噪声顶点撑大）。 */
const PROFILE_PERCENTILE = 0.95
/** 小腿的轴向终点（踝以下归脚管，与旧口径一致）。 */
const SHIN_T_HI = 0.9

/** 躯干段的径向收集上限（米）：躯干截面最深 ~0.25，四肢骨被骨集过滤挡住。 */
const TORSO_RADIAL_CAP = 0.4
/** 肢体段的径向收集上限（米）：大腿带臀瓣 ~0.2。 */
const LIMB_RADIAL_CAP = 0.25

export class BodyCloud {
  readonly segs: EllipsoidSegment[] = []
  private readonly specOf = new Map<EllipsoidSegment, CloudPartDef>()
  private readonly partNames: string[] = []
  /** 各段 a 端的延伸量（轴长倍数）：rebuild 时量出（extendToLowest）或按声明。 */
  private readonly extOf = new Map<string, number>()
  /** 各段建剖面时实际收的顶点（保真度门禁按同一份顶点集量代理误差 ✓）。 */
  private readonly vertsOf = new Map<string, number[]>()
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
    this.extOf.clear()
    this.vertsOf.clear()
    for (const def of input.defs) {
      // 收集该段的强权重顶点：轴向带 + 径向上限 + 骨集过滤。
      // 肢体段按主导骨（左右腿分开靠骨集 ✓）；躯干段按躯干骨集（下腹归 spine 骨，
      // 按主导骨收会漏掉整个下腹，见 CloudPartDef.torso 的注释）✓。
      const verts: number[] = []
      const boneSet = new Set(def.bones)
      const aRaw = input.bindBoneAt(def.aBone)
      const bRaw = input.bindBoneAt(def.bBone)
      const axisRaw = new THREE.Vector3().subVectors(bRaw, aRaw)
      const axisLenRaw = axisRaw.length()
      if (axisLenRaw < 1e-6) continue
      const axisDirRaw = axisRaw.clone().divideScalar(axisLenRaw)
      const radialCap = def.torso === true ? TORSO_RADIAL_CAP : LIMB_RADIAL_CAP
      const inBoneSet = (bone: string): boolean =>
        def.torso === true ? TORSO_BONE_SET.has(bone) : boneSet.has(bone)
      // a 端延伸（躯干要盖住髋下的骨盆）：延伸后 a 是段的物理端点。
      // `extendToLowest` = 量到骨集在轴向上最低的顶点（径向上限内，与收集口径一致）。
      let extLo = def.axisExtendLo ?? 0
      if (def.extendToLowest === true) {
        let tMin = 0
        const rel = new THREE.Vector3()
        for (let i = 0; i < input.bodyVertexCount; i++) {
          if (!inBoneSet(input.boneOf(i))) continue
          rel.set(
            input.bindPositions[i * 3], input.bindPositions[i * 3 + 1], input.bindPositions[i * 3 + 2],
          ).sub(aRaw)
          const t = rel.dot(axisDirRaw) / axisLenRaw
          if (t >= tMin) continue
          const radial = rel.addScaledVector(axisDirRaw, -rel.dot(axisDirRaw)).length()
          if (radial > radialCap) continue
          tMin = t
        }
        // 上限 6 倍轴长：单个离群顶点不该把段拉到膝盖下面去
        extLo = Math.min(6, -tMin)
      }
      const a = extLo > 0 ? aRaw.clone().addScaledVector(axisRaw, -extLo) : aRaw.clone()
      const b = bRaw.clone()
      const axis = new THREE.Vector3().subVectors(b, a)
      const axisLen = axis.length()
      axis.divideScalar(axisLen)
      const tLo = def.tLo ?? 0
      const tHi = def.tHi ?? 1
      // ⚠ 不做 dominantWeight ≥ 0.5 过滤：人偶权重很软（躯干顶点常见 0.3~0.45），
      //   过滤会把整个躯干顶点集滤空、剖面塌成细棍（2026-11-22 实测下腹半径
      //   52mm vs 真值 130mm）。退化混合顶点由轴向带（tLo 下界挡原点杂点）+
      //   径向上限 + 骨集过滤三道闸兜住 ✓（权重过滤只用于末端探针，见 host.ts）。
      for (let i = 0; i < input.bodyVertexCount; i++) {
        if (!inBoneSet(input.boneOf(i))) continue
        const rel = new THREE.Vector3(
          input.bindPositions[i * 3], input.bindPositions[i * 3 + 1], input.bindPositions[i * 3 + 2],
        ).sub(a)
        const t = rel.dot(axis) / axisLen
        if (t < tLo || t > tHi) continue
        const radial = rel.addScaledVector(axis, -rel.dot(axis)).length()
        if (radial > radialCap) continue
        verts.push(i)
      }
      if (verts.length === 0) continue
      this.extOf.set(def.name, extLo)
      const kept = def.dropInterior === undefined
        ? verts
        : dropInteriorVerts(
          input.bindPositions, verts, a, axis, axisLen, tLo, tHi,
          input.boneQuat(def.aBone),
          def.bands ?? (def.torso === true ? 12 : 8), def.buckets ?? 16, def.dropInterior,
        )
      this.vertsOf.set(def.name, kept)
      const profileVerts = kept
      const radialRaw: RadialProfile = measureRadialProfile(
        input.bindPositions, profileVerts, a, b, tLo, tHi, input.boneQuat(def.aBone),
        def.bands ?? (def.torso === true ? 12 : 8), def.buckets ?? 16, PROFILE_PERCENTILE,
      )
      // 端帽半径用**实测**值（占位 0.05 会让段外查询把骨盆判成体外）
      const radii = measureSegmentRadii(input.bindPositions, profileVerts, a, b, tLo, tHi, 0.92, input.boneQuat(def.aBone))
      // ⚠ 剖面参数重映射：剖面表按轴向带 [tLo, tHi] 归一化（0 ↔ tLo，1 ↔ tHi），
      //   而段查询传的几何 t 是 [0,1]（0 ↔ 段的物理端点 a，1 ↔ b）。带 ≠ [0,1] 时
      //   （大腿拆半的 [0.5,1]）必须重映射，否则读到错位的半径表（2026-11-22 实测：
      //   下腹半径 52mm vs 真值 130mm、大腿中段 92mm vs 真值 55mm，全是错位读数）✗。
      const remap = (tGeo: number): number => (tGeo - tLo) / (tHi - tLo)
      const radial: RadialProfile = { at: (tf, ang) => radialRaw.at(remap(tf), ang) }
      const seg = new EllipsoidSegment(
        def.name, this.runtimeA(def), this.endpointOf(def), radii.radiusU, radii.radiusV,
        input.boneQuat(def.aBone), undefined, radial,
        def.flatCap === true || def.flatCapLo === true,
        def.flatCap === true || def.flatCapHi === true,
      )
      this.segs.push(seg)
      this.specOf.set(seg, def)
      this.partNames.push(def.name)
    }
  }

  /** 某段建剖面时收的顶点（保真度门禁 / 诊断用）。 */
  partVerts(name: string): readonly number[] {
    return this.vertsOf.get(name) ?? []
  }

  /** 段的终点（tHi < 1 的段收到骨轴中段，踝以下归脚管）。 */
  private endpointOf(def: CloudPartDef): THREE.Vector3 {
    const full = this.input.boneAt(def.bBone)
    const tHi = def.tHi ?? 1
    if (tHi >= 1) return full
    return this.input.boneAt(def.aBone).clone().lerp(full, tHi)
  }

  /** 段的起点（含 a 端延伸；延伸量按段名记，rebuild 时量出 / 声明）。 */
  private runtimeA(def: CloudPartDef): THREE.Vector3 {
    const aRaw = this.input.boneAt(def.aBone)
    const extLo = this.extOf.get(def.name) ?? def.axisExtendLo ?? 0
    if (extLo <= 0) return aRaw
    const bRaw = this.input.boneAt(def.bBone)
    return aRaw.clone().addScaledVector(new THREE.Vector3().subVectors(aRaw, bRaw).normalize(), extLo * aRaw.distanceTo(bRaw))
  }

  /**
   * 跟随当前姿势：段端点/截面基从**当前骨位**取（骨是刚体，跟随零蒙皮开销 ✓）。
   * 必须在每个求解子步的 IK 之后调用（骨位更新后、碰撞查询前）。
   */
  refresh(): void {
    for (const seg of this.segs) {
      const def = this.specOf.get(seg)!
      seg.setEndpoints(this.runtimeA(def), this.endpointOf(def), this.input.boneQuat(def.aBone))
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
