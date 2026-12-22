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
import { JOINT_BONES, type PoseExtras, type RigBinding } from './rig.ts'
import type { BodyMass } from './mass.ts'
import type { Capability } from './capability.ts'
import {
  BONE, JOINT_NAMES, footBones, foreArmBones, handBones, shinBones, thighBones, upperArmBones,
  type JointName, type Side,
} from './body.ts'
import { makeHandFrame, type HandFrame } from './ik.ts'
import type { MeshSelfContact } from './selfcontact.ts'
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
  /** 顶点数（含 helper / joint 立方体）。 */
  vertexCount: number
  /**
   * 参与渲染的顶点数：只有 [0, bodyVertexCount) 有面、会渲染。之后的 helper /
   * joint 立方体留在顶点数组里只为重算关节中心，**不进**探针 / 碰撞云 / 落地集合
   * （旧资产里 joint-ground 的 4 个顶点被自算权重挂到双脚，把落地探针带偏 2.8cm）。
   */
  bodyVertexCount: number
  /** 绑定姿态的顶点位置（模型空间，xyz 连续）。体型 morph 后由 rebind 换入。 */
  bindPositions: Float32Array
  /** 绑定姿态的顶点法线（xyz 连续）。 */
  bindNormals: Float32Array
  /** 顶点的主导骨名。 */
  dominantBone(i: number): string
  /** 顶点的主导骨权重（退化混合顶点接近 0，真皮肤顶点通常 ≥ 0.5）。 */
  dominantWeight(i: number): number
  /**
   * 全身落地点候选顶点（issue 010 Phase 3c）：膝盖 / 臀 / 手 / 脚 —— 求解器每子步
   * 蒙皮它们，量「全身最低点」做地面与外部盒的接触约束（不再只管四个末端）。
   * 未知返回空数组（退化为只管末端）。
   */
  groundVerts?(): number[]
  /**
   * 一侧腿的**表面顶点**（大腿 + 小腿，不含足；腿间接触测量用）。
   *
   * 缺省口径：按主导骨取（`thighBones(side) ∪ shinBones(side)`），只取渲染顶点
   *（`[0, bodyVertexCount)`）。宿主可以自己给（缺省口径不适合时）。
   */
  legProbes?(side: Side): number[]
  /** 体型决定的质量属性（按形变后的网格量；未知返回 null）。 */
  bodyMass?(): BodyMass | null
  /** 体型决定的能力（力矩上限 / 活动度 / 平衡裕度；未知返回 null）。 */
  capability?(): Capability | null
  /** 应用姿势（模型空间）并返回指定顶点的蒙皮后位置（xyz 连续）。 */
  applyPose(joints: JointRotations, root: Vec3, verts: number[], extras?: PoseExtras): Float32Array
  /**
   * **试摆**：按给定姿势蒙皮一批顶点，用完把骨位逐位还原（不留痕迹）。
   *
   * 肘位解析器按网格给候选打分时要在求解中途试摆别的肘位。试摆不能改动宿主状态：
   * 后面的腿链读的是实时骨位，试摆留下的「半新半旧」姿势会让整条求解路径的行为
   * 变样（实测 100 组 fuzz：落定 100 → 98、硬接触变差）。宿主给不出就不做网格打分。
   */
  trialPose?(
    joints: JointRotations, root: Vec3, verts: number[], extras?: PoseExtras,
    /** 骨架停在试摆姿势的这段时间里执行（读候选骨位、重解 IK）；返回后骨位才还原。 */
    during?: () => void,
  ): Float32Array
  /**
   * 网格级自碰撞窄相（issue 010 Phase 3 前置）。宿主给不出就返回 null，求解器退回
   * 纯代理口径（行为不变）。同一个实例可以跨姿势复用（拓扑与姿势无关）。
   */
  selfContact?(): MeshSelfContact | null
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

  与旧碰撞代理的差异：加了 **head**（此前头完全不在碰撞集合里，手臂可以穿头）。

  骨集要含**扭转骨**：官方权重下大腿下段 / 小腿下段 / 上臂下段 / 前臂下段的顶点
  主导骨是扭转骨（upperleg02 / lowerleg02 / upperarm02 / lowerarm02），漏掉它们
  这些体段在碰撞云里会整段消失。 */
const CLOUD_PARTS: CloudPartDef[] = [
  // 躯干四段一律走**躯干模式**（按轴向带 + 躯干骨集收顶点，不按主导骨）：官方权重下
  // 下腹 / 髋侧 / 腋下的顶点主导骨是 spine / pelvis.L/R / scapula.L/R，按主导骨收会整片漏掉
  // （2026-11-22 实测下腹半径 52mm vs 真值 130mm；2026-12-08 实测 pelvis.L/R 的 60 个顶点
  // 不属于任何段）。`bones` 只留作解剖说明。
  //
  // 骨盆 / 裆 / 下腹：hips 骨到裆部最低点有 ~13cm，轴必须向下延伸到那里（extendToLowest
  // 量出来，不写死倍数）；否则骨盆整段不在碰撞云里（2026-12-08 实测：hips 主导的
  // 104 个顶点里 73 个离云 > 20mm）。
  { name: 'torsoLower', bones: [BONE.hips], aBone: BONE.hips, bBone: BONE.spine, torso: true, extendToLowest: true, flatCap: true },
  // ⚠ 躯干中 / 上两段 `flatCap`（2026-12-09 实测）：端帽是球时，段的端点（spine / spine2 骨位）
  // 会向外鼓出 `min(radiusU, radiusV)` ≈ 13cm 的球，把相邻段已经盖住的位置再判一遍「体内」——
  // 实测 base:13 的手在 spine 骨下方 11mm、离轴 102mm，被 torsoMid 的球帽判成体内 30mm
  //（真网格里手在大腿外 7.7mm）。相邻段在同一平面对接，平切后并集连续、不留缺口 ✓。
  // 上胸段（spine3→neck）**保持球帽**：它顶端的球是颈根 / 下颌一带唯一的多余覆盖，实测把上胸也
  // 平切之后，随机体型 case-4（手目标在脑后）的整条前臂穿进头 23.3 → 36.2mm —— 目标在脑后时
  // 手臂必须绕头走，这层覆盖把目标推离头部，链才落得开。平切的账在下面两段已经收回来了
  //（假阳性 22.6 → 14.0mm），上胸这一段留着。
  { name: 'torsoMid', bones: [BONE.spine, BONE.spine1], aBone: BONE.spine, bBone: BONE.spine2, torso: true, flatCap: true },
  { name: 'torsoUpper', bones: [BONE.spine2, BONE.spine3], aBone: BONE.spine2, bBone: BONE.spine3, torso: true, flatCap: true },
  // 上胸带锁骨与肩胛（胸大肌/三角肌根挂在 clavicle / scapula 上；漏了腋下/胸前的碰撞云薄一圈）
  {
    name: 'torsoChest',
    bones: [BONE.spine3, BONE.neck, BONE.clavicleL, BONE.clavicleR, BONE.scapulaL, BONE.scapulaR],
    aBone: BONE.spine3, bBone: BONE.neck, torso: true,
  },
  // 大腿四段 `flatCap`（2026-12-09 实测）：髋端的球帽（半径 ~87mm）把「髋关节上方 4~34mm、
  // 离轴 73mm」的手判成体内 14mm（base:20，真网格 0 穿深）。髋上由骨盆段盖、膝下由小腿段盖，
  // 相邻段在同一平面对接，平切后并集连续 ✓。小腿保持球帽：踝端的球是脚背 / 脚跟唯一的覆盖。
  { name: 'leftThighUpper', bones: thighBones('Left'), aBone: BONE.upLegL, bBone: BONE.legL, tLo: 0, tHi: 0.5, flatCap: true },
  { name: 'leftThighLower', bones: thighBones('Left'), aBone: BONE.upLegL, bBone: BONE.legL, tLo: 0.5, tHi: 1, flatCap: true },
  // 小腿近端（膝）平切：膝这一段由大腿下段盖住，小腿自己的球帽是**重复覆盖**，
  // 而对侧腿的探针从膝旁几厘米处经过时会被球帽判成「陷进小腿 5cm」（2026-12-11 实测：
  // 动捕 walk 帧 25 / 101 的腿间接触偏移直接顶到 15cm 封顶，脚被推离钉点 14cm）。
  // 远端（踝）保留球帽：脚背 / 脚跟唯一的覆盖。
  { name: 'leftShin', bones: shinBones('Left'), aBone: BONE.legL, bBone: BONE.footL, tHi: 0.9, flatCapLo: true },
  { name: 'rightThighUpper', bones: thighBones('Right'), aBone: BONE.upLegR, bBone: BONE.legR, tLo: 0, tHi: 0.5, flatCap: true },
  { name: 'rightThighLower', bones: thighBones('Right'), aBone: BONE.upLegR, bBone: BONE.legR, tLo: 0.5, tHi: 1, flatCap: true },
  { name: 'rightShin', bones: shinBones('Right'), aBone: BONE.legR, bBone: BONE.footR, tHi: 0.9, flatCapLo: true },
  // 头：单独一套口径（2026-12-09 实测；**不要再加密** —— 24 × 64 实测让随机体型 case-1 不落定，
  // 格子里顶点太稀、剖面开始抖，求解器跟着抖）。
  //  · 剖面加密 16 × 48：下颌角 / 下巴是锐利角点，16 桶（22.5°/桶）把腮角削掉 40mm；
  //  · 'quantile'：桶里混着口腔 / 鼻道等内部结构，均值会把代理拉瘦 41mm（手在腮边被判
  //    「离头还远」）；
  //  · flatCap：头顶的球帽（半径 75mm）把「头顶上方 5mm」判成体内 60mm（实测 base:18 假阳性
  //    52.3mm 的真凶），平切后头顶以上一律在体外。
  {
    name: 'head', bones: [BONE.head], aBone: BONE.neck, bBone: BONE.headTop,
    bands: 16, buckets: 48, flatCap: true, dropInterior: 0.6,
  },
]

/** 语义锚点用的整段代理：「手搭在大腿中段」说的是整条腿。 */
const ANCHOR_SEGMENTS: SegmentSpec[] = [
  { name: 'leftThigh', aBone: BONE.upLegL, bBone: BONE.legL, verts: thighBones('Left') },
  { name: 'rightThigh', aBone: BONE.upLegR, bBone: BONE.legR, verts: thighBones('Right') },
  { name: 'leftShin', aBone: BONE.legL, bBone: BONE.footL, verts: shinBones('Left') },
  { name: 'rightShin', aBone: BONE.legR, bBone: BONE.footR, verts: shinBones('Right') },
  {
    name: 'torso', aBone: BONE.hips, bBone: BONE.spine3,
    verts: [BONE.hips, BONE.spine, BONE.spine1, BONE.spine2, BONE.spine3, BONE.pelvisL, BONE.pelvisR],
  },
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
  restHandFrame: (side: Side) => HandFrame
  handMetrics: (side: Side) => { along: number; offset: number }
  /** 手臂半径剖面（键 `${side}:upper` / `${side}:fore`；绑定姿态量一次）。 */
  armRadial: Map<string, RadialProfile>
  /** 全身落地点候选顶点（几何没自己给时的缺省口径，见 rebuild）。 */
  groundVerts: number[]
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
export function effectorSide(id: EndEffectorId): Side {
  return id === 'handL' || id === 'footL' ? 'Left' : 'Right'
}

/** 末端的根骨（手 = 腕骨，足 = 足骨）：探针 / 手部静息系都以它为原点。 */
function effectorRootBone(id: EndEffectorId): string {
  const side = effectorSide(id)
  if (id === 'handL' || id === 'handR') return side === 'Left' ? BONE.handL : BONE.handR
  return side === 'Left' ? BONE.footL : BONE.footR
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
  // 主导骨 → 顶点索引（权重不变，只建一次）。只收**渲染顶点**：helper / joint 立方体
  // 没有面，混进探针 / 碰撞云会把结果带偏（旧资产的 joint-ground 就是这么把落地
  // 探针拉低 2.8cm 的）。
  const vertsOfBone = new Map<string, number[]>()
  const dominantByVert: string[] = new Array(geom.vertexCount)
  for (let i = 0; i < geom.bodyVertexCount; i++) {
    const n = geom.dominantBone(i)
    dominantByVert[i] = n
    const list = vertsOfBone.get(n)
    if (list === undefined) vertsOfBone.set(n, [i])
    else list.push(i)
  }

  const bindBoneAt = (name: string): THREE.Vector3 => geom.bindBoneAt(name)
  // 派生量（探针 / 体段半径 / 角向剖面）必须按**绑定姿态**量：它们与 bindPositions
  // 配对使用，拿当前骨位 / 当前骨朝向去量，结果就依赖「建 host 时骨架恰好摆成什么
  // 姿势」——实测 fuzz 用例之间互相污染（上一个用例的姿势被下一个用例的半径测量继承，
  // 同一组目标换个顺序解出不同姿势）。骨朝向取绑定快照（bindRig 捕获的常量）。
  const bindQuatOf = (name: string): THREE.Quaternion | undefined =>
    binding.boneRestQuat.get(name) ?? geom.boneQuat(name)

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
      restHandFrame: null as unknown as (side: Side) => HandFrame,
      handMetrics: null as unknown as (side: Side) => { along: number; offset: number },
      armRadial: new Map(),
      groundVerts: [],
    }

    // ── 全身落地点候选（issue 010 Phase 3c）────────────────────────────────
    // 求解器每子步蒙皮它们，量「全身最低点」做地面 / 外部盒的接触约束。
    //   · 大腿 + 小腿的顶点**全要**（跪坐的膝、坐姿的臀下缘、趴着的小腿都在这一档），
    //     按骨取而不是按绑定高度取 ⇒ 换体型（腿变长 / 变短）不会漏掉膝盖；
    //   · 其余身体顶点每 4 个取 1 个（臀 / 手 / 躯干 / 头）；
    //   · **足部顶点不进集合**：脚的目标被钉在地面上，顶根位救不了它 ——
    //     实测 fuzz 一例的根位被一路顶到 +46cm（脚始终陷在地下 14mm，修正量只增不减
    //     就棘轮了）。脚入地由「脚自己的地面钳制 + 探针反馈的累积抬升」负责 ✓。
    {
      const legBones = new Set([
        ...thighBones('Left'), ...thighBones('Right'),
        ...shinBones('Left'), ...shinBones('Right'),
      ])
      const feet = new Set([...footBones('Left'), ...footBones('Right')])
      const out: number[] = []
      for (let i = 0; i < geom.bodyVertexCount; i++) {
        const bone = geom.dominantBone(i)
        if (feet.has(bone)) continue
        if (legBones.has(bone) || i % 4 === 0) out.push(i)
      }
      derived.groundVerts = out
    }

    // ── 末端碰撞探针 ─────────────────────────────────────────────────────
    // 约定：probes[0] = 掌心（脚则是脚底中段），其余是指尖 / 脚尖 / 脚跟。
    const probes = (id: EndEffectorId): number[] => {
      const cached = derived.probeCache.get(id)
      if (cached !== undefined) return cached
      const isHand = id === 'handL' || id === 'handR'
      const side = effectorSide(id)
      // 手 = 腕 + 掌骨 + 指骨；足 = 足 + 趾骨（官方权重下的主导骨就在这些骨里）。
      const bones = isHand ? handBones(side) : footBones(side)
      const verts: number[] = []
      for (const bn of bones) for (const vi of vertsOfBone.get(bn) ?? []) verts.push(vi)
      // 主导权重过滤：关节处的过渡顶点权重摊到几根骨、每根 0.3~0.45，主导骨是「险胜」
      // 的假象，蒙皮位置也不可信。权重不过半的顶点不配当探针 ✓。
      const strong = verts.filter((vi) => geom.dominantWeight(vi) >= 0.5)
      const pool = strong.length > 0 ? strong : verts
      // 脚用**全部**足部顶点：接触与落地要的是蒙皮后的真实皮肤，官方权重下趾尖常是
      // 软权重顶点（主导权重 0.3~0.45），被强权重池滤掉 ⇒ 求解器看不到真正的最低点
      // （实测 a-pose 趾尖扎地 8.2mm、自动平脚与地面推挤都判不出来）✗。
      // 手仍用强权重池：指尖探针太密会让指尖避让过敏感。
      const src = isHand ? pool : verts
      const wrist = bindBoneAt(effectorRootBone(id))
      const posOf = (vi: number) => new THREE.Vector3(
        bindPositions[vi * 3], bindPositions[vi * 3 + 1], bindPositions[vi * 3 + 2],
      )
      if (src.length === 0) {
        derived.probeCache.set(id, [])
        return []
      }
      const maxDist = Math.max(...src.map((vi) => posOf(vi).distanceTo(wrist)))
      // 掌心：离腕 45% 处、离轴最近的顶点
      let palmIdx = src[0]
      let palmBest = Infinity
      for (const vi of src) {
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
        for (const vi of src) {
          const p = posOf(vi)
          const d = p.distanceTo(wrist)
          if (d < maxDist * 0.25 || d > maxDist * 0.6) continue
          if (p.y < best) { best = p.y; palmIdx = vi }
        }
      }
      // 指尖 / 脚尖：远端顶点按粗格去重
      const tips: number[] = []
      const seenCells = new Set<string>()
      for (const vi of src) {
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
        for (const vi of src) {
          const p = posOf(vi)
          if (p.z >= wrist.z) continue
          if (p.y < heelY) { heelY = p.y; heelIdx = vi }
        }
        out.push(heelIdx)
        // 脚尖：最靠前的顶点
        let toeIdx = palmIdx
        let toeZ = -Infinity
        for (const vi of src) {
          const p = posOf(vi)
          if (p.z > toeZ) { toeZ = p.z; toeIdx = vi }
        }
        out.push(toeIdx)
        // 脚背中段（跪坐时脚背朝下贴地）
        let dorsumIdx = palmIdx
        let dorsumY = -Infinity
        for (const vi of src) {
          const p = posOf(vi)
          const d = p.distanceTo(wrist)
          if (d < maxDist * 0.15 || d > maxDist * 0.55) continue
          if (p.y > dorsumY) { dorsumY = p.y; dorsumIdx = vi }
        }
        out.push(dorsumIdx)
        // 脚底接触面：按 3cm 网格各取**绑定态最低**的顶点，覆盖整个脚掌轮廓
        // （跟 / 掌 / 球 / 每个趾尖）。
        //
        // ⚠ 只取全局最低的几个会漏掉「脚一滚 / 一俯就沉下去的那一侧」：实测 a-pose
        //   小趾尖扎地 8.2mm，而它既不在「最低 5 个」里（绑定态它不是最低）、
        //   也不在「指尖」里（离踝不够远）⇒ 求解器看不到它扎地 ✗。
        //   地面接触要的是**蒙皮后的真实最低皮肤**，与权重分布无关 ⇒ 取自全部足部顶点 ✓。
        const cell = 0.03
        const lowestPerCell = new Map<string, { vi: number; y: number }>()
        for (const vi of src) {
          const p = posOf(vi)
          const key = `${Math.round(p.x / cell)}:${Math.round(p.z / cell)}`
          const cur = lowestPerCell.get(key)
          if (cur === undefined || p.y < cur.y) lowestPerCell.set(key, { vi, y: p.y })
        }
        const lows = [...lowestPerCell.values()].sort((a, b) => a.y - b.y).slice(0, 32)
        for (const l of lows) out.push(l.vi)
      }
      // 网格最低点可能与掌 / 跟 / 趾探针重复 → 去重（重复探针只是白算一遍）
      const unique = [...new Set(out)]
      derived.probeCache.set(id, unique)
      return unique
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
      const bones = isHand ? handBones(side) : footBones(side)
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
      bodyVertexCount: geom.bodyVertexCount,
    })

    // ── 锚点代理（整段 + 半径剖面 + 角向剖面）─────────────────────────────
    const radiiOf = (spec: SegmentSpec, tLo: number, tHi: number): { radiusU: number; radiusV: number } => {
      const a = bindBoneAt(spec.aBone)
      const b = bindBoneAt(spec.bBone)
      const verts: number[] = []
      for (const bn of spec.verts) for (const vi of vertsOfBone.get(bn) ?? []) verts.push(vi)
      return measureSegmentRadii(bindPositions, verts, a, b, tLo, tHi, 0.92, bindQuatOf(spec.aBone))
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
        0, 1, bindQuatOf(spec.aBone),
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
    const restHandFrame = (side: Side): HandFrame => {
      const wrist = bindBoneAt(side === 'Left' ? BONE.handL : BONE.handR)
      const handVerts: number[] = []
      for (const bn of handBones(side)) {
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
    const handMetrics = (side: Side): { along: number; offset: number } => {
      const wrist = bindBoneAt(side === 'Left' ? BONE.handL : BONE.handR)
      const frame = restHandFrame(side)
      const handVerts: number[] = []
      for (const bn of handBones(side)) {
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

    // ── 手臂半径剖面（issue 010 Phase 3b 余项②：链净空要减手臂自己的半径）──────
    // 碰撞云里**没有手臂段**，`cloud.gap(手臂轴上的点)` 量的是「轴到身体面」，比手臂表面
    // 乐观一个手臂粗细（3~5cm）：贴胸用例里链的顶点已在胸代理里 21.8mm，轴到面的距离
    // 却 ≥ 2cm，接触解析器根本不触发。这里按绑定姿态量上臂 / 前臂的角向剖面（每桶取均值，
    // 不收缩），用的时候取该轴向位置**各角度的最大值**（保守）✓。随 rebind 重测。
    for (const side of ['Left', 'Right'] as const) {
      const armBone = side === 'Left' ? BONE.armL : BONE.armR
      const foreBone = side === 'Left' ? BONE.foreArmL : BONE.foreArmR
      const handBone = side === 'Left' ? BONE.handL : BONE.handR
      const collect = (bones: string[]): number[] => {
        const out: number[] = []
        for (const bn of bones) for (const vi of vertsOfBone.get(bn) ?? []) out.push(vi)
        return out
      }
      derived.armRadial.set(`${side}:upper`, measureRadialProfile(
        bindPositions, collect(upperArmBones(side)), bindBoneAt(armBone), bindBoneAt(foreBone),
        0, 1, bindQuatOf(armBone), 8, 16, 1.0,
      ))
      derived.armRadial.set(`${side}:fore`, measureRadialProfile(
        bindPositions, collect(foreArmBones(side)), bindBoneAt(foreBone), bindBoneAt(handBone),
        0, 1, bindQuatOf(foreBone), 8, 16, 1.0,
      ))
    }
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

  // 腿表面顶点按侧缓存（rebind 时清空：体型 morph 会换主导骨归属）
  let legProbeCache = new Map<Side, number[]>()
  const legProbes = (side: Side): number[] => {
    const cached = legProbeCache.get(side)
    if (cached !== undefined) return cached
    const bones = new Set<string>([...thighBones(side), ...shinBones(side)])
    const out: number[] = []
    for (let i = 0; i < geom.bodyVertexCount; i++) {
      if (bones.has(geom.dominantBone(i))) out.push(i)
    }
    legProbeCache.set(side, out)
    return out
  }

  // 趾顶点按脚缓存（rebind 时清空：体型 morph 会换主导骨归属）。趾关节的接触判据用。
  let toeProbeCache = new Map<'footL' | 'footR', number[]>()
  const toeProbes = (id: 'footL' | 'footR'): number[] => {
    const cached = toeProbeCache.get(id)
    if (cached !== undefined) return cached
    const prefix = id === 'footL' ? 'mixamorigLeftToe' : 'mixamorigRightToe'
    const out: number[] = []
    for (let i = 0; i < geom.bodyVertexCount; i++) {
      const b = geom.dominantBone(i)
      if (b.startsWith(prefix) && /\d$/.test(b)) out.push(i)
    }
    toeProbeCache.set(id, out)
    return out
  }

  return {
    binding,
    applyPose: (joints, root, verts, extras) => geom.applyPose(joints, root, verts, extras),
    // 试摆：摆过去蒙皮、摆回来。骨的局部朝向与髋部位移都要存（applyRigPose 会写
    // 关节骨、躯干分摊骨、扭转骨与指骨），还原后整棵树重算一次世界矩阵。
    trialPose: (
      joints: JointRotations, root: Vec3, verts: number[], extras?: PoseExtras, during?: () => void,
    ): Float32Array => {
      const seen = new Set<THREE.Object3D>()
      const saved: { o: THREE.Object3D; q: THREE.Quaternion; p: THREE.Vector3 }[] = []
      const keep = (o: THREE.Object3D | undefined): void => {
        if (o === undefined || seen.has(o)) return
        seen.add(o)
        saved.push({ o, q: o.quaternion.clone(), p: o.position.clone() })
      }
      for (const o of binding.bones.values()) keep(o)
      for (const o of binding.byName.values()) keep(o)
      const out = geom.applyPose(joints, root, verts, extras)
      during?.()
      for (const s of saved) {
        s.o.quaternion.copy(s.q)
        s.o.position.copy(s.p)
      }
      let top: THREE.Object3D | null = binding.byName.get(BONE.hips) ?? null
      while (top !== null && top.parent !== null) top = top.parent
      top?.updateMatrixWorld(true)
      return out
    },
    selfContact: () => geom.selfContact?.() ?? null,
    bindVertexAt: (i: number) => {
      const p = geom.bindPositions
      if (i < 0 || i * 3 + 2 >= p.length) return null
      return { x: p[i * 3]!, y: p[i * 3 + 1]!, z: p[i * 3 + 2]! }
    },
    groundVerts: () => geom.groundVerts?.() ?? derived.groundVerts,
    legProbes: (side) => geom.legProbes?.(side) ?? legProbes(side),
    toeProbes: (id) => toeProbes(id),
    bodyMass: () => geom.bodyMass?.() ?? null,
    capability: () => geom.capability?.() ?? null,
    boneAt: (name) => geom.boneAt(name),
    boneParentQuat: (name) => geom.boneParentQuat(name),
    boneQuat: (name) => geom.boneQuat(name),
    effectorProbes: (id) => derived.probeCache.get(id) ?? [],
    effectorVolumeVerts: (id) => derived.volumeCache.get(id) ?? [],
    // 语义锚点保留解析代理（沿轴量表面）；运行时碰撞走球云 ✓
    anchorSegment,
    cloudVerts: () => derived.cloud.verts(),
    cloud: () => derived.cloud,
    restHandFrame: (side) => derived.restHandFrame(side),
    restBoneQuat: (name) => binding.boneRestQuat?.get(name),
    handMetrics: (side) => derived.handMetrics(side),
    /**
     * 手臂在轴向位置 `tFrac` 处的半径（米）：该处角向剖面的**最大值**（保守）。
     *
     * 链净空 = 轴到身体面的距离 − 这个半径（issue 010 Phase 3b 余项②）。
     */
    armRadiusAt: (side: Side, seg: 'upper' | 'fore', tFrac: number): number => {
      const prof = derived.armRadial.get(`${side}:${seg}`)
      if (prof === undefined) return 0.04
      let best = 0
      for (let k = 0; k < 16; k++) {
        const r = prof.at(tFrac, (k / 16) * Math.PI * 2)
        if (r > best) best = r
      }
      return best > 0 ? best : 0.04
    },
    rebind: (positions) => {
      // 同长度就地写入（geom.applyPose 的蒙皮基准同步换新）；否则整体替换
      if (positions.length === geom.bindPositions.length) geom.bindPositions.set(positions)
      else geom.bindPositions = positions.slice()
      derived = rebuild()
      legProbeCache = new Map()
      toeProbeCache = new Map()
    },
  }
}

/** 关节名 → 骨名（宿主实现里常用）。 */
export const BONE_OF = JOINT_BONES

/** 关节名列表（宿主实现里初始化 restLocal 用）。 */
export const JOINT_LIST = JOINT_NAMES

export type { JointName }
