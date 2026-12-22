// 网格级自碰撞（窄相）：手臂链 / 手 vs 躯干 / 头 / 腿 / 足。
//
// 为什么要有（issue 010 Phase 3，2026-12-13 实测）：代理（椭圆柱云）口径下挑出来的
// 让位 / 肘位 / 链节投影，换到真网格上不一定成立。实测躯干让位 v2：代理口径硬接触
// 54.2 → 41.7mm，真网格门禁反而变差（基体 fuzz p90 8.3 → 17.4mm、walk 预设 6.5 →
// 8.0mm）。云的读数与网格有 ±8mm 的方向性偏差，而这类修正能挣到的净空也就几毫米，
// 两者同一个量级 ⇒ 谁也不能单独把穿深做进 8mm。
//
// 口径与 `tests/helpers/pose-contact.ts` 的审计**逐条对齐**（同一套 `BodyPartCollider`
// 轴心射线判据、同一组体段、同一个肩关节豁免区），所以求解器读到的数与门禁读到的数
// 是同一个数。分工：代理做粗筛（`filter`），网格做窄相（本模块）。
//
// 耗时（18180 片目标面、4290 个手臂顶点，2026-12-13 实测）：拓扑只算一次（约 13ms），
// 换姿势刷新目标面约 3ms，单侧手臂查询约 7ms（各段包围盒做粗筛）。

import * as THREE from 'three'
import {
  BodyPartCollider, CollisionSurface, buildSurfaceTopology, type SurfaceTopology,
} from './contact.ts'
import {
  BONE, TORSO_BONE_SET, footBones, foreArmBones, handBones, shinBones, thighBones, upperArmBones,
  type Side,
} from './body.ts'

/**
 * 肩关节区半径（米）：上臂**近端**（Arm 主导）且离肩关节这么近的顶点不参与
 * 「手臂 vs 躯干」的穿深（与审计同口径）。
 *
 * 上臂近端的皮肤与肩胛 / 锁骨的皮肤在解剖上连续（三角肌盖在肩关节上），手臂一抬起来
 * 这些顶点必然落在「躯干面」的内侧，读数是「肩关节到肩帽外皮的距离」而不是穿模。
 */
export const SHOULDER_ZONE_M = 0.10

/** 手臂顶点的分类：上臂 / 前臂 / 手。 */
export type ArmVertexClass = 'upper' | 'fore' | 'hand'

/** 网格几何（只读；绑定姿态）。 */
export interface SelfContactGeometry {
  /** 绑定姿态顶点位置（xyz 连续）。 */
  bindPositions: Float32Array
  /** 绑定姿态顶点法线（xyz 连续；只用来定面朝向）。 */
  bindNormals: Float32Array
  /** 三角形索引（长度 = 面数 × 3）。 */
  indices: Uint32Array
  /** 每顶点 4 个蒙皮骨索引（扁平数组）。 */
  skinIndex: ArrayLike<number>
  /** 每顶点 4 个蒙皮权重（扁平数组）。 */
  skinWeight: ArrayLike<number>
  /** 骨名（下标 = `skinIndex` 的值）。 */
  boneNames: readonly string[]
  /** 渲染顶点数（前 N 个是身体；helper / 关节立方体不参与）。 */
  bodyVertexCount: number
}

/** 蒙皮：给一批顶点索引，返回它们的蒙皮后位置（xyz 连续，长度 = 索引数 × 3）。 */
export type SkinFn = (verts: number[]) => Float32Array

/** 各体段的轴端点（模型空间，骨的世界位置）。 */
export interface SelfContactAnchors {
  hips: THREE.Vector3
  spine3: THREE.Vector3
  neck: THREE.Vector3
  headTop: THREE.Vector3
  hipL: THREE.Vector3
  kneeL: THREE.Vector3
  ankleL: THREE.Vector3
  hipR: THREE.Vector3
  kneeR: THREE.Vector3
  ankleR: THREE.Vector3
}

/** 一侧手臂相对目标面的网格级穿深。 */
export interface ArmDepth {
  /** 链（上臂 + 前臂，不含手）的最大穿深（米）。 */
  chain: number
  /** 链的软接触：上臂 vs 躯干 / 上胸（肋侧 / 腋下）。 */
  chainSoft: number
  /** 链的硬接触：前臂 vs 任何部位、上臂 vs 头 / 腿。 */
  chainHard: number
  /** 手（腕 + 掌 + 指）的最大穿深。 */
  hand: number
  /** 穿得最深的那一处说明（`部位（骨名）`，链与手合在一起比）。 */
  label: string
  /** 链里最深的那一处说明（与审计的 `chainLabel` 同口径；链无穿深时为空串）。 */
  chainLabel: string
  /** 手里最深的那一处说明（与审计的 `handLabel` 同口径；手无穿深时为空串）。 */
  handLabel: string
  /** 最深的那个顶点（没有穿深时为 null）。 */
  deepest: { vertex: number; bone: string; part: string; depth: number; pos: THREE.Vector3 } | null
  /** 实际做了网格查询的顶点数（粗筛之后）。 */
  queried: number
  /** 这一侧手臂参与判定的顶点总数。 */
  total: number
}

/** 体段定义：与审计同名的七段。`group` 是面片归属组（躯干与上胸共用一组）。 */
const PARTS: ReadonlyArray<{
  name: string
  group: number
  bones: ReadonlySet<string>
  strict: boolean
  anchors: (a: SelfContactAnchors) => [THREE.Vector3, THREE.Vector3]
}> = [
  { name: '左大腿', group: 0, bones: new Set(thighBones('Left')), strict: false, anchors: (a) => [a.hipL, a.kneeL] },
  { name: '右大腿', group: 1, bones: new Set(thighBones('Right')), strict: false, anchors: (a) => [a.hipR, a.kneeR] },
  { name: '左小腿', group: 2, bones: new Set(shinBones('Left')), strict: false, anchors: (a) => [a.kneeL, a.ankleL] },
  { name: '右小腿', group: 3, bones: new Set(shinBones('Right')), strict: false, anchors: (a) => [a.kneeR, a.ankleR] },
  { name: '躯干', group: 4, bones: TORSO_BONE_SET, strict: false, anchors: (a) => [a.hips, a.spine3] },
  // 上胸（spine3 以上到颈根）与头：与躯干段共轴相接，各管自己的轴向范围（strict）。
  // 躯干段的轴止于 spine3，颈根 / 胸骨后的点会被夹到轴端再打射线，胸腔中线那条射线
  // 直接穿过颈孔 → 报 0（盲区）。
  { name: '上胸', group: 4, bones: TORSO_BONE_SET, strict: true, anchors: (a) => [a.spine3, a.neck] },
  { name: '头', group: 5, bones: new Set([BONE.head]), strict: true, anchors: (a) => [a.neck, a.headTop] },
]

const tmp = new THREE.Vector3()

/** 各段包围盒的外扩量（米）：面片集是开口的，盒子取面片顶点的极值再留 3cm。 */
const BOX_MARGIN_M = 0.03

/** 一侧手臂（或其中某一类顶点）相对目标面的最小带符号间隙。 */
export interface ArmGap {
  /** 最小间隙（米；负 = 穿进去）。没有任何顶点靠近目标面时为 Infinity。 */
  gap: number
  /** 间隙最小的那个顶点与体段。 */
  part: string
  bone: string
  vertex: number
  pos: THREE.Vector3 | null
  /** 从体段轴心指向该顶点的单位向量：把末端目标沿它推 = 推出体外。 */
  outward: THREE.Vector3 | null
  /** 实际做了网格查询的顶点数。 */
  queried: number
}

export class MeshSelfContact {
  /** 目标面的顶点（紧凑编号 → 原顶点号）。 */
  private readonly targetVerts: number[] = []
  /** 目标面（紧凑索引）。 */
  private readonly targetIdx: Uint32Array
  /** 每个目标面属于哪一组（0..3 腿、4 躯干 / 上胸、5 头）。 */
  private readonly faceGroup: Uint8Array
  private readonly topology: SurfaceTopology
  private readonly targetBindNormals: Float32Array
  private readonly arm: Record<Side, {
    verts: number[]
    cls: ArmVertexClass[]
    bone: string[]
    /** 上臂近端（Arm 主导）顶点：离肩关节 < SHOULDER_ZONE_M 时跳过。 */
    nearShoulder: boolean[]
  }>
  private surface: CollisionSurface | null = null
  private parts: BodyPartCollider[] = []
  /**
   * 各段的包围盒（蒙皮后；外扩 `BOX_MARGIN_M`）。粗筛用：盒子外的顶点不可能穿进这一段。
   *
   * 为什么不用代理（椭圆柱云）的间隙做粗筛（2026-12-13 实测）：云的**肩 / 腋 / 上胸外侧
   * 是盲区** —— 实测 36 组 fuzz 里 523 个「网格说穿进去 > 5mm、代理说离身体 ≥ 20mm」的
   * 顶点，最差的一处上臂扭转骨在躯干里 28.5mm，代理读数 279mm。盒子是网格自己的
   * 包围盒，保守且不会漏。
   */
  private boxes: THREE.Box3[] = []

  constructor(geo: SelfContactGeometry) {
    const n = geo.bodyVertexCount
    const dominant: string[] = new Array(n)
    for (let i = 0; i < n; i++) {
      let bw = -1, bj = 0
      for (let k = 0; k < 4; k++) {
        const w = geo.skinWeight[i * 4 + k]!
        if (w > bw) { bw = w; bj = geo.skinIndex[i * 4 + k]! }
      }
      dominant[i] = geo.boneNames[bj] ?? ''
    }
    // 目标面：三个顶点里至少两个属于目标部位（躯干 + 上胸 + 头 + 双腿 + 双足）。
    const targetBones = new Set<string>([
      ...TORSO_BONE_SET,
      ...thighBones('Left'), ...thighBones('Right'),
      ...shinBones('Left'), ...shinBones('Right'),
      ...footBones('Left'), ...footBones('Right'),
      BONE.head,
    ])
    const isTarget = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (targetBones.has(dominant[i]!)) isTarget[i] = 1
    const compact = new Int32Array(n).fill(-1)
    const faces: number[] = []
    const groups: number[] = []
    for (let t = 0; t < geo.indices.length; t += 3) {
      const a = geo.indices[t]!, b = geo.indices[t + 1]!, c = geo.indices[t + 2]!
      const hits = (isTarget[a] === 1 ? 1 : 0) + (isTarget[b] === 1 ? 1 : 0) + (isTarget[c] === 1 ? 1 : 0)
      if (hits < 2) continue
      const tri = [a, b, c]
      for (const v of tri) {
        if (compact[v]! < 0) { compact[v] = this.targetVerts.length; this.targetVerts.push(v) }
      }
      faces.push(compact[a]!, compact[b]!, compact[c]!)
      // 归属按**第一个顶点**的主导骨（与审计同口径）
      const bone = dominant[a]!
      let g = 5
      if (bone === BONE.head) g = 5
      else if (TORSO_BONE_SET.has(bone)) g = 4
      else if (thighBones('Left').includes(bone)) g = 0
      else if (thighBones('Right').includes(bone)) g = 1
      else if (shinBones('Left').includes(bone)) g = 2
      else if (shinBones('Right').includes(bone)) g = 3
      groups.push(g)
    }
    this.targetIdx = Uint32Array.from(faces)
    this.faceGroup = Uint8Array.from(groups)
    const m = this.targetVerts.length
    const bindPos = new Float32Array(m * 3)
    this.targetBindNormals = new Float32Array(m * 3)
    for (let k = 0; k < m; k++) {
      const v = this.targetVerts[k]!
      bindPos[k * 3] = geo.bindPositions[v * 3]!
      bindPos[k * 3 + 1] = geo.bindPositions[v * 3 + 1]!
      bindPos[k * 3 + 2] = geo.bindPositions[v * 3 + 2]!
      this.targetBindNormals[k * 3] = geo.bindNormals[v * 3]!
      this.targetBindNormals[k * 3 + 1] = geo.bindNormals[v * 3 + 1]!
      this.targetBindNormals[k * 3 + 2] = geo.bindNormals[v * 3 + 2]!
    }
    // 拓扑在**绑定姿态**上算一次：逐面翻面标记是纯拓扑的，全局朝向是多数表决，
    // 姿势形变不会改变它。
    this.topology = buildSurfaceTopology(this.targetIdx, bindPos, this.targetBindNormals)

    const side = (s: Side) => {
      const upper = new Set(upperArmBones(s))
      const fore = new Set(foreArmBones(s))
      const hand = new Set(handBones(s))
      const out = { verts: [] as number[], cls: [] as ArmVertexClass[], bone: [] as string[], nearShoulder: [] as boolean[] }
      for (let i = 0; i < n; i++) {
        const bone = dominant[i]!
        const cls: ArmVertexClass | null = upper.has(bone) ? 'upper' : fore.has(bone) ? 'fore' : hand.has(bone) ? 'hand' : null
        if (cls === null) continue
        out.verts.push(i)
        out.cls.push(cls)
        out.bone.push(bone)
        out.nearShoulder.push(bone === `mixamorig${s}Arm`)
      }
      return out
    }
    this.arm = { Left: side('Left'), Right: side('Right') }
  }

  /** 目标面数（诊断用）。 */
  get targetFaceCount(): number { return this.targetIdx.length / 3 }
  /** 目标面顶点数（诊断用）。 */
  get targetVertexCount(): number { return this.targetVerts.length }
  /** 一侧手臂参与判定的顶点数（诊断用）。 */
  armVertexCount(side: Side): number { return this.arm[side].verts.length }

  /**
   * 刷新目标面（躯干 / 头 / 腿 / 足）的蒙皮位置并重建空间索引。
   *
   * 拓扑复用，只做线性刷新（实测 18180 片约 4ms）。
   */
  refreshTargets(skin: SkinFn, anchors: SelfContactAnchors): void {
    const positions = skin(this.targetVerts)
    this.surface = new CollisionSurface({
      positions, indices: this.targetIdx, bindNormals: this.targetBindNormals, topology: this.topology,
    })
    this.parts = PARTS.map((p) => {
      const [a, b] = p.anchors(anchors)
      return new BodyPartCollider(p.name, a, b, this.surface!, (f) => this.faceGroup[f] === p.group, p.strict)
    })
    // 各段包围盒
    this.boxes = PARTS.map((p) => {
      const box = new THREE.Box3()
      for (let f = 0; f < this.faceGroup.length; f++) {
        if (this.faceGroup[f] !== p.group) continue
        for (let k = 0; k < 3; k++) {
          const v = this.targetIdx[f * 3 + k]!
          box.expandByPoint(tmp.set(positions[v * 3]!, positions[v * 3 + 1]!, positions[v * 3 + 2]!))
        }
      }
      box.expandByScalar(BOX_MARGIN_M)
      return box
    })
  }

  /**
   * 一侧手臂（或其中某几类顶点）相对目标面的**最小带符号间隙**。
   *
   * `armDepth` 只报穿进去的顶点；接触修正还要知道「最贴近的那个顶点离面多远」才能
   * 决定何时松手（施密特触发器的释放带），所以单独给一个间隙读数。
   */
  armGap(
    side: Side, skin: SkinFn, shoulder: THREE.Vector3,
    opts: {
      /** 只看这几类顶点（缺省 = 全部）。 */
      classes?: ArmVertexClass[]
      filter?: (p: THREE.Vector3, cls: ArmVertexClass, bone: string) => boolean
    } = {},
  ): ArmGap {
    const surface = this.surface
    if (surface === null) throw new Error('MeshSelfContact：先调用 refreshTargets')
    const list = this.arm[side]
    const pos = skin(list.verts)
    const p = new THREE.Vector3()
    const out: ArmGap = { gap: Infinity, part: '', bone: '', vertex: -1, pos: null, outward: null, queried: 0 }
    for (let k = 0; k < list.verts.length; k++) {
      const cls = list.cls[k]!
      if (opts.classes !== undefined && !opts.classes.includes(cls)) continue
      p.set(pos[k * 3]!, pos[k * 3 + 1]!, pos[k * 3 + 2]!)
      if (list.nearShoulder[k] === true && p.distanceTo(shoulder) < SHOULDER_ZONE_M) continue
      const bone = list.bone[k]!
      if (opts.filter !== undefined && !opts.filter(p, cls, bone)) continue
      for (let pi = 0; pi < this.parts.length; pi++) {
        if (!this.boxes[pi]!.containsPoint(p)) continue
        out.queried++
        const pr = this.parts[pi]!.profile(p)
        if (pr === null) continue
        const g = pr.dist - pr.surfaceDist
        if (g < out.gap) {
          out.gap = g
          out.part = this.parts[pi]!.name
          out.bone = bone
          out.vertex = list.verts[k]!
          out.pos = p.clone()
          out.outward = pr.dir.clone()
        }
      }
    }
    return out
  }

  /**
   * 一侧手臂（链 + 手）相对目标面的网格级穿深。
   *
   * @param shoulder 该侧肩关节位置（模型空间）：上臂近端离它 < `SHOULDER_ZONE_M` 的顶点跳过。
   * @param opts.filter 调用方额外的粗筛：返回 false 的顶点不做网格查询。模块内部已经按
   *   各段包围盒粗筛过一遍（保守、不漏）；这个参数留给「只想看某一段 / 某个区域」的场合，
   *   传了它读数可能**偏小**（漏判），所以它必须保守。
   */
  armDepth(
    side: Side, skin: SkinFn, shoulder: THREE.Vector3,
    opts: {
      filter?: (p: THREE.Vector3, cls: ArmVertexClass, bone: string) => boolean
      /** 只看这几类顶点（缺省 = 全部；肘位扫描只看链时传 `['upper', 'fore']`）。 */
      classes?: ArmVertexClass[]
      /** 小于它的穿深一律当 0（贴面顶点的浮点噪声量级 1e-17；默认 0 = 与审计逐位同口径）。 */
      minDepth?: number
      /** 每个穿进去的顶点回调一次（求解器按它推目标 / 选候选；诊断用它量代理误差）。 */
      onHit?: (p: THREE.Vector3, cls: ArmVertexClass, bone: string, part: string, depth: number) => void
    } = {},
  ): ArmDepth {
    const surface = this.surface
    if (surface === null) throw new Error('MeshSelfContact：先调用 refreshTargets')
    const list = this.arm[side]
    const pos = skin(list.verts)
    const minDepth = opts.minDepth ?? 0
    const p = new THREE.Vector3()
    const out: ArmDepth = {
      chain: 0, chainSoft: 0, chainHard: 0, hand: 0, label: '', chainLabel: '', handLabel: '',
      deepest: null, queried: 0, total: list.verts.length,
    }
    for (let k = 0; k < list.verts.length; k++) {
      p.set(pos[k * 3]!, pos[k * 3 + 1]!, pos[k * 3 + 2]!)
      if (list.nearShoulder[k] === true && p.distanceTo(shoulder) < SHOULDER_ZONE_M) continue
      const cls = list.cls[k]!
      const bone = list.bone[k]!
      if (opts.classes !== undefined && !opts.classes.includes(cls)) continue
      if (opts.filter !== undefined && !opts.filter(p, cls, bone)) continue
      out.queried++
      for (let pi = 0; pi < this.parts.length; pi++) {
        if (!this.boxes[pi]!.containsPoint(p)) continue
        const part = this.parts[pi]!
        const d = part.depth(p)
        if (d <= minDepth) continue
        const name = part.name
        if (opts.onHit !== undefined) opts.onHit(p, cls, bone, name, d)
        // 分类（与审计同口径）：手单独一档；链里上臂 vs 躯干 / 上胸算软，其余算硬
        if (cls === 'hand') {
          if (d > out.hand) { out.hand = d; out.handLabel = `${name}（${bone}）` }
        } else {
          const soft = cls === 'upper' && (name === '躯干' || name === '上胸')
          if (soft) { if (d > out.chainSoft) out.chainSoft = d } else if (d > out.chainHard) out.chainHard = d
          if (d > out.chain) { out.chain = d; out.chainLabel = `${name}（${bone}）` }
        }
        if (out.deepest === null || d > out.deepest.depth) {
          out.deepest = { vertex: list.verts[k]!, bone, part: name, depth: d, pos: p.clone() }
          out.label = `${name}（${bone}）`
        }
      }
    }
    return out
  }
}
