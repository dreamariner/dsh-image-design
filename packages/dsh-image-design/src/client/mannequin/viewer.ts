// 素体视口：真人素体（MakeHuman 基础网格 + 自建骨架的蒙皮人偶，GLB/morph 资产外置，
// 经 readAsset Remote 下发）+ 交互轨道 + 体型形变 + 姿势应用 + 拍摄导出。
//
// 生命周期：createViewer（挂载）→ ready（GLB 解码 + 骨架绑定 + 形变上下文）→
// setBody / setPose / setCamera（状态驱动）→ dispose（卸载）。
// ready 前的 setBody / setPose 调用缓存，加载完成后统一生效。
// 渲染按需（dirty 标记 + rAF），不做持续重绘。
//
// 交互：左键拖拽 = 方位/仰角，滚轮 = 推拉（写回 orbit 状态，经 onOrbit 回调
// 通知 React store —— 状态单源在 store，viewer 只做映射与渲染）。

import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { BONE, footBones, handBones, shinBones, thighBones } from './body.ts'
import { bindRig, applyRigPose, lowestSkinnedY, rebindRig, type PoseExtras, type RigBinding } from './rig.ts'
import type { HandShape } from './fingers.ts'
import { clipFromPresets, sampleClip, type Clip } from './clips.ts'
import { parseBvh, retargetBvh } from './bvh.ts'
import { buildStudio } from './capture.ts'
import { computeCameraPose, type OrbitState, type ShotKind } from './camera.ts'
import { poseJoints, type JointRotations } from './poses.ts'
import { parseMorphAssets, BODY_GLB_FILE, MORPH_BIN_FILE, MORPH_MANIFEST_FILE, type MorphAssets } from './morph.ts'
import { applyPreciseShape, writePositionToGeometry, type PreciseBodyParams } from './shape3.ts'
import { accumulateCorrective, bakeCorrective, ELBOW_CORRECTIVE_SPECS, KNEE_CORRECTIVE_SPECS, type CorrectiveAngleCtx, type CorrectiveData, type CorrectiveInput } from './corrective.ts'
import { accumulateMuscle, bakeMuscleFields, MUSCLE_BULGE_STRENGTH, type MuscleData } from './muscle.ts'
import { buildSuit, applySuitDeform, SUIT_COLOR, SUIT_ROUGHNESS, type SuitBuild } from './suit.ts'

import { PoseSolver, cloneTargets, type EndEffectorId, type EndEffectorTarget, type PoseTargets, type Vec3 } from './solver.ts'
import { EnginePoseSolver } from './engine/index.ts'
import { createSolverHost, type MannequinGeometry } from './host.ts'
import { MeshSelfContact } from './selfcontact.ts'
import { boneDualQuats, skinDualQuatInto } from './dqs.ts'
import { computeBodyMetrics, poseTargets as presetTargets, type BodyMetrics } from './targets.ts'
import { computeBodyMass, type BodyMass } from './mass.ts'
import { computeCapability, type Capability } from './capability.ts'
import { normalizeMacro } from './shape3.ts'

export interface Viewer {
  /** GLB 解码 + 骨架绑定 + morph 资产就绪（失败时 reject，UI 落错误态）。 */
  ready: Promise<void>
  /** 精确体型参数变化 → 重新求解 morph 并形变。 */
  setPreciseBody(params: PreciseBodyParams): void
  /** 当前测量实测回显（目标 vs 实测）。 */
  measured(): Array<{ name: string; targetCm: number; measuredCm: number }>
  /** 测量预览（世界 cm）：无测量 morph 的当前体形实测，UI 滑杆基准（性别/体型联动）。 */
  previewMeasurements(): Record<string, number>
  setPose(joints: JointRotations): void
  /**
   * 设置**意图目标**（高层：手该在哪 / 脚该在哪），由物理 + 约束 + IK 解成关节角。
   * 这是「自由摆动作」的入口：拖肢体改的就是这里的 pos。
   */
  setTargets(targets: PoseTargets, opts?: { reset?: boolean }): void
  /** 当前意图目标（没有则 null）。 */
  getTargets(): PoseTargets | null
  /** 应用一个预设（按当前体型换算目标）。 */
  applyPreset(id: string): boolean
  /** 当前**实际生效**的关节表（求解器解出的，或 setPose 钉的）—— 拍摄归档用。 */
  currentJoints(): JointRotations
  /**
   * 从归档回放姿势。
   *
   * 有意图 → 按当前体型重解（同一个意图，体型变了姿势也跟着合理地变 ✓）；
   * 无意图（旧档）→ 钉关节表（逐字节复现旧档）✓。
   */
  restorePose(joints: JointRotations, targets?: PoseTargets | null): void
  /**
   * 连续动作（issue 010 Phase 5）：设置 / 清空片段。
   *
   * 片段是**意图关键帧**序列：帧间插值后交给求解器，于是接触、平衡、力矩上限、
   * 解剖限位全部复用（不是关节角插值）。
   */
  setClip(clip: Clip | null): void
  /**
   * 用预设序列造一个片段（关键帧意图按**当前体型**换算；一个预设都没解析出来时返回 null）。
   */
  buildClip(id: string, name: string, ids: readonly string[], seconds?: readonly number[], opts?: { loop?: boolean }): Clip | null
  /**
   * 从 CMU 动捕 BVH 造一个片段（issue 010 Phase 5c）。
   *
   * BVH 是**关节**轨迹，这里转成**意图**关键帧（末端落点 / 根位 / 朝向），于是播放时
   * 仍然走求解器：接触、平衡、力矩上限、解剖限位全部复用，换个体型同一个 BVH 重新
   * 重定向而不是硬套关节角 ✓。
   */
  buildMocapClip(
    bvhText: string,
    id: string,
    name: string,
    opts?: { loop?: boolean; rootMotion?: 'keep' | 'inPlace' },
  ): Clip | null
  /** 开始 / 暂停播放。 */
  playClip(): void
  pauseClip(): void
  /** 跳到 t 秒：规范复位后解到该时刻（确定性：同 t 必得同关节表）。 */
  seekClip(t: number): void
  /** 推进 dt 秒（播放中才推进；门禁用它做定步长回放）。 */
  advanceClip(dt: number): void
  /** 播放状态（面板时间轴用）。 */
  clipState(): { clipId: string | null; time: number; duration: number; playing: boolean; speed: number }
  setClipSpeed(speed: number): void
  /** 摆姿势模式：抓肢体拖动。 */
  setMode(mode: ViewerMode): void
  /** 求解是否已落定（落定后物理不再推进，省电）。 */
  settled(): boolean
  /**
   * 各关节的限位利用率（0 = 舒适，1 = 顶死；求解器未就绪时为空表）。
   * 面板的舒适度提示读它（issue 009 Phase 4 的 UI 增量）。
   */
  comfort(): Record<string, { swing: number; twist: number }>
  setCamera(orbit: OrbitState, shot: ShotKind): void
  /** 模型实测身高（m，加载后可得），相机与构图的基准。 */
  bodyHeightM(): number
  /** 身体尺寸（按体型量出来的）：面板的语义动作按它换算目标。 */
  bodyMetrics(): BodyMetrics | null
  /** 离屏拍摄（独立于视口分辨率的干净成像）。无头模式返回空串。 */
  capture(length: number, ratio: string): string
  /**
   * 手动推进求解 n 个子步并把解出的关节表应用到骨架（rAF 停摆 / 无头测试用）。
   *
   * 与渲染循环里的 tickBody 走同一条路（solver.step → applyPose），不是旁路。
   */
  step(substeps?: number): void
  /**
   * 体型 → 质量（按形变后的真实网格量体段体积；约 0.2s，**按需算**，体型没变走缓存）。
   */
  bodyMass(): BodyMass | null
  /** 体型 → 能力（活动度缩放 / 力矩上限 / 平衡裕度；依赖 bodyMass）。 */
  capability(): Capability | null
  /** 内部状态只读出口（对拍测试 / 实机诊断用；调用方不得改写）。 */
  debug(): ViewerDebug
  dispose(): void
}

/** 视口内部状态（对拍与诊断用）。 */
export interface ViewerDebug {
  model: THREE.Group | null
  holder: THREE.Group | null
  binding: RigBinding | null
  skinMesh: THREE.SkinnedMesh | null
  host: ReturnType<typeof createSolverHost> | null
  solver: PoseSolver | EnginePoseSolver | null
  metrics: BodyMetrics | null
  /** 形变后的 bind base（米）：矫正层的叠加基准。 */
  corrBaseM: Float32Array | null
  /** 落地候选顶点（渲染顶点索引）。 */
  groundProbe: number[]
  /** 渲染蒙皮模式（issue 010 Phase 4）。 */
  skinMode: 'lbs' | 'dqs'
  /** DQS 模式下的渲染网格（CPU 蒙皮；lbs 模式为 null）。 */
  renderBody: THREE.Mesh | null
  renderSuit: THREE.Mesh | null
  /** DQS 模式下的蒙皮前顶点（bind + 矫正位移）。 */
  bindWithCorr: Float32Array | null
  /** 紧身衣壳的构建结果（对拍用）。 */
  suitBuild: SuitBuild | null
  /** 肌肉隆起场（烘焙结果；null = 未烘焙）。 */
  muscleData: MuscleData | null
  /** 当前体型的肌肉量（0..1，normalizeMacro 的口径）。 */
  muscleAmount: number
}

/**
 * 运行环境开关。
 *
 * headless = 不建 WebGLRenderer、不挂 canvas、不起 rAF / 兜底定时器 / ResizeObserver /
 * 指针监听 —— 单测在 node 里把**真实 viewer 链路**跑起来（morph → rebindRig → 尺寸 →
 * 宿主 → 矫正场 → 求解器），与夹具参考路径对拍（issue 010 Phase 1c）。
 */
export interface ViewerEnv {
  headless?: boolean
  /**
   * 渲染蒙皮公式（issue 010 Phase 4）：
   *   · `'lbs'`（缺省）= three 的 SkinnedMesh GPU 线性混合 + 矫正层叠加；
   *   · `'dqs'` = CPU 双四元数蒙皮（`dqs.ts`，与审计 / 测试同一份实现），
   *     矫正层按 DQS 重烘。评估实测 DQS 在扭转处保体积（前臂环带 0.957 → 1.000）、
   *     屈曲处膝环带 100%，且不引入过矫。
   * 缺省仍是 `'lbs'`：渲染管线切换要实机目检（肩 / 髋大角度、前臂旋前、紧身衣壳）
   * 之后才默认打开。
   */
  skinMode?: 'lbs' | 'dqs'
  /**
   * 求解器实现（issue 011 M5）：
   *   · 'engine'（缺省）= EnginePoseSolver（参考层 + 全身物理引擎适配层，输出 21 关节表）；
   *   · 'patch' = 旧补丁流水线 PoseSolver（仅作回归对照 / 开关回退）。
   * 逐帧调用面相同。
   */
  solver?: 'patch' | 'engine'
}

/** 视口交互模式：转视角 / 摆姿势。 */
export type ViewerMode = 'orbit' | 'pose'

export interface ViewerCallbacks {
  /** 拖拽 / 滚轮导致的 orbit 变化（组件写回 store）。 */
  onOrbit?: (orbit: OrbitState) => void
  /** 意图目标变化（拖完肢体 / 落定后回传，组件写回 store）。 */
  onTargets?: (targets: PoseTargets | null) => void
}

/** 预加载的资产字节（由 MannequinView 经 api.readAsset 拉取）。 */
export interface ViewerAssets {
  glb: Uint8Array
  morphJson: Uint8Array
  morphBin: Uint8Array
  /** 资产文件名（供校验署名，实际加载用字节）。 */
  names?: { glb?: string; json?: string; bin?: string }
}

// cloneTargets 已搬到 solver.ts（片段采样与求解器共用），这里转出保持既有导入路径。
export { cloneTargets }

export { BODY_GLB_FILE, MORPH_BIN_FILE, MORPH_MANIFEST_FILE }

/** 素体陶土色（素体语义：裸体、无服装无特征的灰模）。 */
const CLAY = 0xb9bdc6

/** 落地候选顶点的绑定姿态高度上限（m）：脚、小腿下段、自然下垂的手。 */
const GROUND_PROBE_MAX_Y = 0.45

/** 骨名 → 末端（手臂归手、腿归脚）。拖拽拾取用。 */
const BONE_TO_EFFECTOR: Record<string, EndEffectorId> = (() => {
  const out: Record<string, EndEffectorId> = {}
  for (const n of [...handBones('Left'), BONE.armL, BONE.armTwistL, BONE.foreArmL, BONE.foreArmTwistL, BONE.handEndL]) out[n] = 'handL'
  for (const n of [...handBones('Right'), BONE.armR, BONE.armTwistR, BONE.foreArmR, BONE.foreArmTwistR, BONE.handEndR]) out[n] = 'handR'
  for (const n of [...footBones('Left'), ...shinBones('Left'), ...thighBones('Left'), BONE.toeL]) out[n] = 'footL'
  for (const n of [...footBones('Right'), ...shinBones('Right'), ...thighBones('Right'), BONE.toeR]) out[n] = 'footR'
  return out
})()

/** 相机状态（orbit 由交互/预设驱动，shot 由景别预设驱动）。 */
interface CamState {
  orbit: OrbitState
  shot: ShotKind
}

export function createViewer(
  container: HTMLDivElement,
  preciseParams: PreciseBodyParams,
  orbit: OrbitState,
  shot: ShotKind,
  assets: ViewerAssets,
  callbacks: ViewerCallbacks = {},
  env: ViewerEnv = {},
): Viewer {
  const studio = buildStudio()
  const scene = studio.scene
  const headless = env.headless === true
  const createPoseSolver = (
    host: ReturnType<typeof createSolverHost>,
    groundY: number,
  ): PoseSolver | EnginePoseSolver => {
    return env.solver === 'patch'
      ? new PoseSolver(host, { groundY })
      : new EnginePoseSolver(host, { groundY })
  }

  const renderer: THREE.WebGLRenderer | null = headless ? null : new THREE.WebGLRenderer({ antialias: true })
  if (renderer !== null) {
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
  }
  const canvas: HTMLCanvasElement = renderer !== null ? renderer.domElement : makeHeadlessCanvas()
  if (renderer !== null) {
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    canvas.style.display = 'block'
    container.appendChild(canvas)
  }

  const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 30)
  const camState: CamState = { orbit: { ...orbit }, shot }

  let dirty = true
  let disposed = false

  // ── 素体（异步加载）──────────────────────────────────────────────────
  let model: THREE.Group | null = null
  let holder: THREE.Group | null = null
  let binding: RigBinding | null = null
  let skinMesh: THREE.SkinnedMesh | null = null
  /** 渲染蒙皮模式与 DQS 渲染网格（issue 010 Phase 4）。 */
  const skinMode: 'lbs' | 'dqs' = env.skinMode ?? 'lbs'
  const dqsMode = skinMode === 'dqs'
  let renderBody: THREE.Mesh | null = null
  let renderSuit: THREE.Mesh | null = null
  /** DQS 蒙皮前的顶点（bind + 矫正位移；applyCorrectiveOverlay 写这里）。 */
  let bindWithCorr: Float32Array | null = null
  let morphAssets: MorphAssets | null = null
  /** 紧身衣壳（独立布料层 SkinnedMesh，见 suit.ts）。 */
  let suitBuild: SuitBuild | null = null
  let suitMesh: THREE.SkinnedMesh | null = null
  /** 绑定姿态的 base 顶点（米制，geometry 顺序；morph 形变基准）。 */
  let basePositionM: Float32Array | null = null
  /** MakeHuman source 顶点（分米制，全量 19158，含关节立方体），供 morph 求解。 */
  let basePositionDm: Float32Array | null = null
  let baseHeightM = 1.68
  /** 当前姿势的头顶高度（取景用；随姿势变化，站立时≈身高）。 */
  let poseHeightM = baseHeightM
  let currentBody: PreciseBodyParams = { ...preciseParams }
  let currentMeasured: Array<{ name: string; targetCm: number; measuredCm: number }> = []
  /** 测量预览（世界 cm）：无测量 morph 的当前体形实测，UI 滑杆基准（性别/体型联动）。 */
  let currentPreviews: Record<string, number> = {}
  let currentPose: JointRotations = {}
  /**
   * 落地候选顶点（绑定姿态 y < GROUND_PROBE_MAX_Y 的**渲染顶点**索引）。
   *
   * 体型 morph 后哪些顶点贴地会变（腿变长 / 脚变大），所以每次 applyBody 重算；
   * helper / joint 立方体不渲染，一律不进（旧资产里 joint-ground 的 4 个顶点被
   * 自算权重挂到双脚，把落地探针带偏 2.8cm）。
   */
  let groundProbe: number[] = []
  /** 基础网格的实测上下界（米，绑定姿态）：身高缩放与地面口径的唯一事实源。 */
  let baseSoleY = 0
  let baseTopY = 1.7
  // ── 物理求解（issue 005）：意图目标 → 关节角 ──
  /** 求解器（意图 → 物理 + 约束 + IK → 关节角）。 */
  let solver: PoseSolver | EnginePoseSolver | null = null
  /**
   * 几何宿主（探针 / 球云 / 锚点代理 / 手部尺寸）。
   *
   * 体型 morph 会改 bind 位置 → applyBody 里 rebind 重测，碰撞与渲染回到
   * 同一事实源（此前 morph 后求解器一直按裸网格量碰撞，胖体型的肚子在
   * 碰撞里不存在，2026-11-22 修正）✓。
   */
  let host: ReturnType<typeof createSolverHost> | null = null
  /** rebind 的防抖键（morph 参数没变就不重测，滑杆拖动不抖）。 */
  let lastRebindKey = ''
  /** 解剖矫正层（009 Phase 2）：bind 变化后重烘焙，姿势变化时叠加到 base 上。 */
  let correctiveData: CorrectiveData | null = null
  /** 形变后的 bind base（米）：矫正位移的叠加基准（applyBody 每次刷新）。 */
  let corrBaseM: Float32Array | null = null
  const correctiveOverlay = new Map<number, THREE.Vector3>()
  /** 上一次写进 geometry 的矫正索引（新姿势换了索引集，旧的要清掉）。 */
  let correctiveApplied: number[] = []
  /** 肌肉隆起层（issue 010 Phase 4）：与矫正层同口径（渲染侧、bind 空间位移），
   *  bind 变化后重烘，姿势变化时按几何关节角累计。 */
  let muscleData: MuscleData | null = null
  const muscleOverlay = new Map<number, THREE.Vector3>()
  const muscleAmount = (): number => normalizeMacro(currentBody.macro).muscle
  /** 意图目标（拖肢体 / 切预设改它）。 */
  let currentTargets: PoseTargets | null = null
  /** 身体尺寸（按体型算目标用）。 */
  let metrics: BodyMetrics | null = null
  /** 交互模式：转视角 / 摆姿势。 */
  let mode: ViewerMode = 'orbit'
  /** 当前片段与播放状态（issue 010 Phase 5）。 */
  let clip: Clip | null = null
  let clipTime = 0
  let clipPlaying = false
  let clipSpeed = 1
  let clipLastAt = 0
  /** 拖动中的末端（摆姿势模式）。 */
  let draggingEnd: EndEffectorId | null = null
  /** 顶点 → 主导骨名（拾取末端用）。 */
  let dominantBones: string[] = []
  /** 拖动平面（过拾取点、垂直视线）。 */
  const dragPlane = new THREE.Plane()
  const dragOffset = new THREE.Vector3()
  const raycaster = new THREE.Raycaster()
  const pointerNdc = new THREE.Vector2()

  /**
   * 蒙皮后的世界最低点（m）——落地判据。
   * 只遍历低位顶点子集（约 3k 个），换姿势时的开销在 5ms 内。
   */
  const lowestWorldY = (): number => {
    if (skinMesh === null) return 0
    const rb = renderBody as THREE.Mesh | null
    if (dqsMode && rb !== null && model !== null) {
      // DQS 模式：直接读**渲染出来的**顶点（与画面同一事实源；LBS 子集蒙皮会与
      // 画面差一个塌陷量，落地就会差几毫米）
      const arr = rb.geometry.getAttribute('position').array as Float32Array
      const e = model.matrixWorld.elements
      let lo = Infinity
      for (const i of groundProbe) {
        const x = arr[i * 3], y = arr[i * 3 + 1], z = arr[i * 3 + 2]
        const wy = e[1] * x + e[5] * y + e[9] * z + e[13]
        if (wy < lo) lo = wy
      }
      return Number.isFinite(lo) ? lo : 0
    }
    const geom = skinMesh.geometry
    return lowestSkinnedY({
      position: geom.getAttribute('position') as THREE.BufferAttribute,
      skinIndex: geom.getAttribute('skinIndex') as THREE.BufferAttribute,
      skinWeight: geom.getAttribute('skinWeight') as THREE.BufferAttribute,
      bones: skinMesh.skeleton.bones,
      boneInverses: skinMesh.skeleton.boneInverses,
    }, groundProbe)
  }

  /** 让当前姿势下的最低点贴地（姿势/体型变化后都要调用）。 */
  const reground = (): void => {
    if (holder === null || skinMesh === null) return
    holder.updateMatrixWorld(true)
    holder.position.y -= lowestWorldY()
    holder.updateMatrixWorld(true)
  }

  /**
   * 当前姿势的视觉高度（m，头顶到地面）。
   *
   * 取景不能再用站立身高：跪坐头顶只有 1.09m、坐姿 1.25m，若仍按 1.7m 构图，
   * 人会在画面里缩成一小团且偏下（2026-11-17 实机发现）。
   */
  const refreshPoseHeight = (): void => {
    if (binding === null) return
    const headTop = binding.byName.get(BONE.headTop)
    if (headTop === undefined) return
    const y = headTop.getWorldPosition(new THREE.Vector3()).y
    // ×1.05：头顶骨在颅内，皮肤/发型还要高几厘米；不留这点余量时构图会顶框
    if (Number.isFinite(y) && y > 0.3) poseHeightM = y * 1.05
  }

  /**
   * 绑定姿态下渲染顶点的上下界（米）：身高口径与地面口径的唯一事实源。
   *
   * 只看 [0, bodyVertexCount)：helper / joint 立方体不渲染，混进来会把「脚底」
   * 量到 joint-ground 的底面（旧资产就是这么把落地探针带偏 2.8cm 的）。
   */
  const bindExtents = (positions: Float32Array): { soleY: number; topY: number } => {
    const n = binding?.bodyVertexCount ?? positions.length / 3
    let lo = Infinity
    let hi = -Infinity
    for (let i = 0; i < n; i++) {
      const y = positions[i * 3 + 1]
      if (y < lo) lo = y
      if (y > hi) hi = y
    }
    return { soleY: lo, topY: hi }
  }

  /**
   * 体型落地（issue 010 Phase 1c：**一个事务**，顺序不能乱）：
   *
   *   morph 形变 → 写回 geometry → **rebindRig（关节中心随 morph 重算）** →
   *   绑定姿态下重算 BodyMetrics → 宿主 rebind（球云/探针/手部尺寸按新几何重测）→
   *   重烘矫正场 → 重建紧身衣 → 重算落地候选集 → 重建求解器 → 摆回当前姿势 → 落地
   *
   * 旧实现把「骨架不动」当既定事实（morph 只动顶点），于是体型一变，关节枢轴、
   * 骨长、碰撞云、落地集合全都对不上；现在骨架、质量与能力都跟着体型走。
   * 身高走 holder 整体缩放（姿势无关），落地走 reground（姿势相关）。
   */
  /**
   * 质量 / 能力缓存：体型参数没变就不重算（体段体积积分约 0.2s，不能进滑杆拖动的每一步）。
   * 失效键 = 当前体型参数 + 形变后的 bind 顶点长度（applyBody 每次刷新 corrBaseM）。
   */
  let massCache: { key: string; mass: BodyMass; cap: Capability } | null = null
  const computeMassNow = (): { mass: BodyMass; cap: Capability } | null => {
    if (binding === null || skinMesh === null || corrBaseM === null) return null
    const key = JSON.stringify(currentBody)
    if (massCache !== null && massCache.key === key) return massCache
    const bind = binding
    const macro = normalizeMacro(currentBody.macro)
    const indexAttr = skinMesh.geometry.index
    const mass = computeBodyMass({
      positions: corrBaseM,
      index: indexAttr === null ? [] : indexAttr.array,
      bodyVertexCount: bind.bodyVertexCount,
      dominantBone: (i) => dominantBones[i] ?? '',
      bonePos: (name) => bind.boneRest.get(name)?.clone() ?? new THREE.Vector3(),
      muscle: macro.muscle,
      weight: macro.weight,
      heightM: currentBody.height / 100,
    })
    const metricsNow = metrics
    if (metricsNow === null) return null
    // 腰围取测量预览（世界 cm，与 UI 滑杆同一事实源）；没有就按参考值 78 算
    const waist = currentPreviews['waist-circ'] ?? 78
    const cap = computeCapability({
      mass, metrics: metricsNow, waistCircCm: waist,
      muscle: macro.muscle, weight: macro.weight, age: macro.age,
    })
    massCache = { key, mass, cap }
    return massCache
  }

  const applyBody = (): void => {
    if (model === null || holder === null || binding === null || skinMesh === null ||
        morphAssets === null || basePositionDm === null || basePositionM === null) return
    // 1) 缩放到目标身高：用**基础网格的实测上下界**（头顶皮肤 − 脚底），与姿势、
    //    与 morph 都无关（morph 只改体型比例，不改「基础身高」这个基准）。
    holder.scale.setScalar(1)
    holder.position.set(0, 0, 0)
    const localHeight = Math.max(0.5, baseTopY - baseSoleY)
    const scale = (currentBody.height / 100) / localHeight
    // 2) 精确 morph 形变（分米空间求解，测量目标按 1/scale 换算，回显已是世界 cm）
    const result = applyPreciseShape(basePositionDm, morphAssets, currentBody, scale)
    currentMeasured = result.measured.map((r) => ({ name: r.name, targetCm: r.targetCm, measuredCm: r.measuredCm }))
    currentPreviews = Object.fromEntries(result.previews.map((p) => [p.name, p.measuredCm]))
    // 3) 写回 geometry（dm → m，GLB 顶点是米制）
    writePositionToGeometry(skinMesh.geometry, result.position, 0.1)
    skinMesh.geometry.computeBoundingSphere()
    const morphedM = new Float32Array(skinMesh.geometry.getAttribute('position').array as Float32Array)
    // 3.05) **骨架跟随体型**：按形变后的关节顶点组重算关节中心，骨位 / 逆绑定矩阵 /
    //       绑定态快照一起刷新。rebindRig 会把全部骨归零（绑定姿态），之后由
    //       bakeCorrectives 与 applyPose 重新摆回当前姿势。
    rebindRig(binding, morphedM)
    // 3.1) 矫正层的叠加基准刷新（base 变了，位移场要重烘焙）
    corrBaseM = morphedM
    if (dqsMode) {
      // 蒙皮前顶点换新（矫正位移在 applyCorrectiveOverlay 里重写）
      bindWithCorr = new Float32Array(corrBaseM)
      correctiveApplied = []
    }
    bakeCorrectives()
    // 3.5) 紧身衣壳重建：布料贴合形变后的新体形（性别/罩杯/胖瘦 morph 后跟随）
    if (suitBuild !== null && suitMesh !== null) {
      const bodyPos = skinMesh.geometry.getAttribute('position').array as Float32Array
      const bodyNor = skinMesh.geometry.getAttribute('normal').array as Float32Array
      const suitPos = suitMesh.geometry.getAttribute('position').array as Float32Array
      const suitNor = suitMesh.geometry.getAttribute('normal').array as Float32Array
      applySuitDeform(suitBuild, bodyPos, bodyNor, suitPos, suitNor)
      suitMesh.geometry.getAttribute('position').needsUpdate = true
      suitMesh.geometry.getAttribute('normal').needsUpdate = true
      suitMesh.geometry.computeBoundingSphere()
    }
    // 3.6) 落地候选集重算：morph 后哪些顶点贴地会变（腿变长 / 脚变大）。
    {
      const ext = bindExtents(morphedM)
      groundProbe = []
      for (let i = 0; i < binding.bodyVertexCount; i++) {
        if (morphedM[i * 3 + 1] < GROUND_PROBE_MAX_Y) groundProbe.push(i)
      }
      // 3.7) 身体尺寸重算（绑定姿态；groundY 用实测脚底，不再用「趾骨 − 常数」）。
      const bind = binding
      metrics = computeBodyMetrics(
        (name) => bind.boneRest.get(name)?.clone() ?? new THREE.Vector3(),
        { soleY: ext.soleY },
      )
    }
    // 3.8) 球云/探针重测：宿主按**形变后**的位置重测。参数没变就不重测（滑杆连发
    //      防抖）；重测后重建求解器并按当前意图重解（新体型 = 新几何量，同目标重新
    //      落定 → 确定性语义保留 ✓）。
    {
      const key = JSON.stringify(currentBody)
      if (host !== null && key !== lastRebindKey) {
        lastRebindKey = key
        host.rebind(morphedM)
        solver = createPoseSolver(host, metrics?.groundY ?? 0)
        if (currentTargets !== null) solver.setTargets(currentTargets, { reset: true })
      }
    }
    // 4) 应用缩放
    holder.scale.setScalar(scale)
    holder.updateMatrixWorld(true)
    // 4.5) rebindRig 把骨架归零了：按当前姿势 + 当前意图的根位重新摆回去。
    applyPose(currentPose, effectiveRoot())
    // 5) 落地：按当前姿势的真实最低点贴地（applyPose 里已经 reground 过一次，
    //    这里再走一次是因为 holder 缩放刚变）
    reground()
    baseHeightM = currentBody.height / 100
    refreshPoseHeight()
    applyCamera()
    dirty = true
  }

  /**
   * 烘焙膝矫正位移场（009 Phase 2）：bind（含体型 morph）变化后调用。
   * 烘焙会把骨架摆到各 bin 姿势，收尾恢复当前姿势 + 重写矫正层 ✓。
   */
  const bakeCorrectives = (): void => {
    if (model === null || skinMesh === null || binding === null || corrBaseM === null) return
    const b = binding
    const m = model
    const sm = skinMesh
    const geom = sm.geometry
    const boneList = sm.skeleton.bones
    const nameToIdx = new Map<string, number>()
    boneList.forEach((bone, i) => nameToIdx.set(bone.name, i))
    const bindHipsPos = b.boneRest.get(BONE.hips)?.clone() ?? null
    const modelInv = new THREE.Matrix4()
    const input: CorrectiveInput = {
      position: corrBaseM,
      vertexCount: corrBaseM.length / 3,
      skinIndex: geom.getAttribute('skinIndex') as THREE.BufferAttribute,
      skinWeight: geom.getAttribute('skinWeight') as THREE.BufferAttribute,
      meshIndex: geom.index?.array,
      boneIndex: (n) => nameToIdx.get(n) ?? -1,
      bindBonePos: (idx) => b.boneRest.get(boneList[idx].name)?.clone() ?? new THREE.Vector3(),
      skinMatrixOf: (idx) => modelLocalMatrix(boneList[idx], m, new THREE.Matrix4())
        .multiply(sm.skeleton.boneInverses[idx]),
      // 渲染走 DQS 时矫正场必须按 DQS 烘（LBS 场叠在 DQS 上会过矫，膝环带鼓 5%）
      skinMode,
      poseTo: (joints) => {
        const hips = b.byName.get(BONE.hips)
        if (hips !== undefined && bindHipsPos !== null) hips.position.copy(bindHipsPos)
        applyRigPose(b, joints)
        m.updateMatrixWorld(true)
      },
      // 球窝关节（肩 / 髋）的 2D 矫正场惰性烘焙：烘一个格子要临时摆姿势，烘完摆回原样。
      snapshotPose: () => {
        const snap = boneList.map((bone) => ({
          q: bone.quaternion.clone(), p: bone.position.clone(), s: bone.scale.clone(),
        }))
        return () => {
          boneList.forEach((bone, i) => {
            bone.quaternion.copy(snap[i].q)
            bone.position.copy(snap[i].p)
            bone.scale.copy(snap[i].s)
          })
          m.updateMatrixWorld(true)
        }
      },
    }
    // 屈曲读出改几何夹角（2026-11-23）：corrective-runtime-parity.spec.ts 证明
    // 帧代数无罪（烘焙链 / shader 公式与夹具逐位一致），尖刺事故的状态层根因
    // 有二 —— ① accumulate 按欧拉分量读 bin，求解过渡态「欧拉 x 很大而实际
    //   折叠方向不同」会把大位移打在直腿上；② offsets 清零的帧不置 needsUpdate，
    //   GPU 缓冲保留上一帧位移 → 切回 A-pose 不消退。①已改为几何夹角读出
    //   （corrective.ts），②在 applyCorrectiveOverlay 修复。叠加复开 ✓
    correctiveData = bakeCorrective(input, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])
    restorePoseAfterBake(bindHipsPos)
    // 肌肉隆起场（issue 010 Phase 4）：与矫正层同一份 bind 几何 + 同一套骨位，
    // 区域权重随体型 morph 走；烘焙是纯函数，不动骨架，所以放在姿势恢复之后。
    bakeMuscle(b)
    applyCorrectiveOverlay()
  }

  /**
   * 烘焙肌肉隆起场（issue 010 Phase 4）。
   *
   * 只读 bind 几何（corrBaseM）与绑定骨位，不改骨架 / 不摆姿势（与矫正烘焙不同），
   * 所以恢复当前姿势之后调用也安全。体型 morph 后 applyBody 会再烘一次 ⇒ 顶点
   * 区域与权重随新几何走。
   */
  const bakeMuscle = (b: RigBinding): void => {
    if (skinMesh === null || corrBaseM === null) return
    const geom = skinMesh.geometry
    const normalAttr = geom.getAttribute('normal') as THREE.BufferAttribute | undefined
    if (normalAttr === undefined) { muscleData = null; return }
    const boneList = skinMesh.skeleton.bones
    const nameToIdx = new Map<string, number>()
    boneList.forEach((bone, i) => nameToIdx.set(bone.name, i))
    muscleData = bakeMuscleFields({
      position: corrBaseM,
      normal: normalAttr.array as Float32Array,
      // 只烘渲染顶点（helper / joint 立方体不渲染，也不该被肌肉推）
      vertexCount: b.bodyVertexCount,
      skinIndex: geom.getAttribute('skinIndex') as THREE.BufferAttribute,
      skinWeight: geom.getAttribute('skinWeight') as THREE.BufferAttribute,
      boneIndex: (n) => nameToIdx.get(n) ?? -1,
      bindBonePos: (idx) => b.boneRest.get(boneList[idx].name)?.clone() ?? new THREE.Vector3(),
    })
  }

  /** 烘焙收尾：骨架从最后一个 bin 姿势恢复到当前姿势。 */
  const restorePoseAfterBake = (bindHipsPos: THREE.Vector3 | null): void => {
    if (model === null || binding === null) return
    const hips = binding.byName.get(BONE.hips)
    if (hips !== undefined) {
      const eff = effectiveRoot()
      if (eff !== undefined) {
        hips.position.set(eff.x, eff.y, eff.z)
      } else if (bindHipsPos !== null) {
        hips.position.copy(bindHipsPos)
      }
    }
    applyRigPose(binding, currentPose)
    model.updateMatrixWorld(true)
  }

  /** 把矫正位移与肌肉隆起写进渲染顶点：base + overlay（换姿势时先清旧索引集）。
   *  折叠角 / 关节角都从**已摆好**的骨骼位置量（几何读出），调用方必须先
   *  applyRigPose。needsUpdate 两个分支都要置：offsets 清零（如切回
   *  A-pose）时 GPU 缓冲也要刷新，否则上一帧位移残留在渲染里（2026-11-22
   *  「尖刺不消退」事故根因之一）。
   *
   *  肌肉层与矫正层同一分层（issue 010 Phase 4）：都只改渲染侧的 bind 位移，
   *  host.applyPose 读的几何不受影响。两层在同一趟写入里相加，索引集合并集
   *  记账（任一层换姿势后缩小的索引也要被清回 base）。 */
  const applyCorrectiveOverlay = (): void => {
    if (skinMesh === null || corrBaseM === null || binding === null) return
    const b = binding
    const ctx: CorrectiveAngleCtx = {
      bonePos: (name) => b.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
    }
    if (correctiveData !== null) accumulateCorrective(correctiveData, correctiveOverlay, ctx)
    else correctiveOverlay.clear()
    if (muscleData !== null) {
      accumulateMuscle(muscleData, muscleOverlay, {
        bonePos: ctx.bonePos,
        muscleAmount: muscleAmount(),
        strength: MUSCLE_BULGE_STRENGTH,
      })
      // 两层合并成一趟写入：同一顶点上的矫正位移与隆起位移直接相加
      // （muscleOverlay 的向量在本轮写完后即丢弃，不需要 clone）
      for (const [i, d] of muscleOverlay) {
        const ex = correctiveOverlay.get(i)
        if (ex === undefined) correctiveOverlay.set(i, d)
        else ex.add(d)
      }
      muscleOverlay.clear()
    }
    if (dqsMode) {
      // DQS 模式：位移写在**蒙皮前**的顶点上（bindWithCorr），geometry 保持 bind
      // （CPU 蒙皮读 bindWithCorr；GPU 蒙皮网格不渲染）✓
      if (bindWithCorr === null || bindWithCorr.length !== corrBaseM.length) {
        bindWithCorr = new Float32Array(corrBaseM)
        correctiveApplied = []
      }
      const arr = bindWithCorr
      for (const i of correctiveApplied) {
        arr[i * 3] = corrBaseM[i * 3]
        arr[i * 3 + 1] = corrBaseM[i * 3 + 1]
        arr[i * 3 + 2] = corrBaseM[i * 3 + 2]
      }
      const nextDqs: number[] = []
      for (const [i, d] of correctiveOverlay) {
        arr[i * 3] = corrBaseM[i * 3] + d.x
        arr[i * 3 + 1] = corrBaseM[i * 3 + 1] + d.y
        arr[i * 3 + 2] = corrBaseM[i * 3 + 2] + d.z
        nextDqs.push(i)
      }
      correctiveApplied = nextDqs
      // DQS 模式：衣壳也按新的 bind 身体（含矫正 / 隆起）重建，后续 skinRender 直接把
      // 这份 bind 壳几何按骨变换做 DQS，切向平滑位移才会随姿势一起旋转。
      if (suitBuild !== null && suitMesh !== null) {
        const bodyNor = skinMesh.geometry.getAttribute('normal').array as Float32Array
        const sp = suitMesh.geometry.getAttribute('position') as THREE.BufferAttribute
        const sn = suitMesh.geometry.getAttribute('normal') as THREE.BufferAttribute
        applySuitDeform(suitBuild, arr, bodyNor, sp.array as Float32Array, sn.array as Float32Array)
        sp.needsUpdate = true
        sn.needsUpdate = true
      }
      return
    }
    const attr = skinMesh.geometry.getAttribute('position') as THREE.BufferAttribute
    const arr = attr.array as Float32Array
    const wrote = correctiveApplied.length > 0
    for (const i of correctiveApplied) {
      arr[i * 3] = corrBaseM[i * 3]
      arr[i * 3 + 1] = corrBaseM[i * 3 + 1]
      arr[i * 3 + 2] = corrBaseM[i * 3 + 2]
    }
    const next: number[] = []
    for (const [i, d] of correctiveOverlay) {
      arr[i * 3] = corrBaseM[i * 3] + d.x
      arr[i * 3 + 1] = corrBaseM[i * 3 + 1] + d.y
      arr[i * 3 + 2] = corrBaseM[i * 3 + 2] + d.z
      next.push(i)
    }
    correctiveApplied = next
    if (wrote || next.length > 0) attr.needsUpdate = true
    // 紧身衣壳随渲染侧位移一起走（issue 010 Phase 4）：壳是 bind 姿态下的
    // 「body + 法线 × offset」，身体被矫正 / 肌肉隆起推出几毫米，壳必须同步，
    // 否则肌肉会从布料里顶出来（大腿 / 胸都在壳覆盖区内）。LBS 模式下壳是独立
    // SkinnedMesh，改它的 bind 顶点就够（GPU 蒙皮带它一起走）；DQS 模式在上面
    // 按 bindWithCorr 重建壳（由 skinRender 做 DQS），不走这里。
    if (suitBuild !== null && suitMesh !== null && (wrote || correctiveApplied.length > 0)) {
      const bodyNor = skinMesh.geometry.getAttribute('normal').array as Float32Array
      const sp = suitMesh.geometry.getAttribute('position') as THREE.BufferAttribute
      const sn = suitMesh.geometry.getAttribute('normal') as THREE.BufferAttribute
      applySuitDeform(suitBuild, arr, bodyNor, sp.array as Float32Array, sn.array as Float32Array)
      sp.needsUpdate = true
      sn.needsUpdate = true
    }
  }

  /**
   * DQS 渲染蒙皮（issue 010 Phase 4）：把 bindWithCorr 与 bind 壳几何分别按当前骨位
   * 做双四元数蒙皮，写进渲染网格的位置 / 法线。
   *
   * 衣壳必须和身体走同一套骨变换，而不能拿摆好姿势的身体顶点再用 `applySuitDeform`
   * 重建：壳边界平滑位移（`SuitBuild.tangent`）是 bind 空间的切向量，直接加到摆好
   * 姿势的顶点上不会随姿势旋转，肩 / 髋转起来会把边界顶点推进身体里，实机侧后方
   * 能看到锯齿状皮肤从布料破口钻出来。衣壳绑定时已从身体复制了同一份 skinIndex /
   * skinWeight，直接对 bind 壳做 DQS 就自动带上切向位移和矫正 / 肌肉位移。
   *
   * 全量 1.9 万顶点 + 法线实测约 1.5ms（Node），拖拽够用 ✓。
   * 骨骼矩阵走模型局部父链（与宿主同一口径，不经 holder 的世界矩阵）。
   */
  const skinRender = (): void => {
    const rb = renderBody as THREE.Mesh | null
    const rs = renderSuit as THREE.Mesh | null
    const bwc = bindWithCorr as Float32Array | null
    if (!dqsMode || rb === null || skinMesh === null || bwc === null || model === null) return
    const g = skinMesh.geometry
    const skinIndex = g.getAttribute('skinIndex') as THREE.BufferAttribute
    const skinWeight = g.getAttribute('skinWeight') as THREE.BufferAttribute
    const bindNor = g.getAttribute('normal').array as Float32Array
    const bones = skinMesh.skeleton.bones
    const mats = bones.map((b, i) => modelLocalMatrix(b, model!, new THREE.Matrix4())
      .multiply(skinMesh!.skeleton.boneInverses[i]))
    const dqs = boneDualQuats(mats)
    const posAttr = rb.geometry.getAttribute('position') as THREE.BufferAttribute
    const norAttr = rb.geometry.getAttribute('normal') as THREE.BufferAttribute
    skinDualQuatInto(
      dqs, skinIndex, skinWeight, bwc, bindNor,
      g.getAttribute('position').count,
      posAttr.array as Float32Array, norAttr.array as Float32Array,
    )
    posAttr.needsUpdate = true
    norAttr.needsUpdate = true
    rb.geometry.computeBoundingSphere()
    if (rs !== null && suitBuild !== null && suitMesh !== null) {
      const sg = suitMesh.geometry
      const suitIndex = sg.getAttribute('skinIndex') as THREE.BufferAttribute
      const suitWeight = sg.getAttribute('skinWeight') as THREE.BufferAttribute
      const suitBindPos = sg.getAttribute('position').array as Float32Array
      const suitBindNor = sg.getAttribute('normal').array as Float32Array
      const sp = rs.geometry.getAttribute('position') as THREE.BufferAttribute
      const sn = rs.geometry.getAttribute('normal') as THREE.BufferAttribute
      skinDualQuatInto(
        dqs, suitIndex, suitWeight, suitBindPos, suitBindNor,
        sg.getAttribute('position').count,
        sp.array as Float32Array, sn.array as Float32Array,
      )
      sp.needsUpdate = true
      sn.needsUpdate = true
      rs.geometry.computeBoundingSphere()
    }
  }

  /** 当前姿势的手型（与 solver.fingerExtras 同一规则：锚定手摊平，自由手放松）。 */
  const fingerExtras = (): PoseExtras => {
    const t = currentTargets
    const shapeOf = (id: 'handL' | 'handR'): HandShape => {
      const explicit = t?.handShape?.[id]
      if (explicit !== undefined) return explicit
      return t?.effectors?.[id]?.anchor !== undefined ? 'flat' : 'relaxed'
    }
    return { fingers: { Left: shapeOf('handL'), Right: shapeOf('handR') } }
  }

  /**
   * 渲染用的根位：**求解器实际生效的根**（意图根 + 平衡投影 + 接触抬升 + 外部碰撞体
   * 托底），不是 `currentTargets.root`。
   *
   * ⚠ 早先渲染直接用意图根。求解器内部（探针 / 粒子 / 接触 / 穿深）全按 `rootForPose()`
   *   算，两边不一致时画面与求解器量到的姿势差 7~10cm（实测脚滑），差多少取决于当帧
   *   平衡与接触修正挪了多少。求解器还没建好时退回意图根。
   */
  const effectiveRoot = (): Vec3 | undefined => {
    if (solver !== null) return solver.effectiveRoot()
    return currentTargets?.root
  }

  const applyPose = (joints: JointRotations, root?: Vec3): void => {
    currentPose = joints
    if (binding === null) return
    if (root !== undefined && binding.byName.get(BONE.hips) !== undefined) {
      binding.byName.get(BONE.hips)!.position.set(root.x, root.y, root.z)
    }
    applyRigPose(binding, joints, fingerExtras())
    applyCorrectiveOverlay()
    if (dqsMode) skinRender()
    reground()
    refreshPoseHeight()
    applyCamera()
    dirty = true
  }

  /**
   * 设置意图目标（内部）：交给求解器，落定前由渲染循环推进 ✓。
   *
   * `reset: true` = 规范复位（切预设 / 大改）；`false` = 保留速度（拖动 → 有惯性 ✓）。
   */
  const applyTargets = (targets: PoseTargets, opts: { reset?: boolean } = {}): void => {
    // 整份意图逐字段拷（不是只拷 root/effectors/head）：Phase 2/3 加的骨盆旋转、
    // 手型、平衡模式、接触范围也是意图，走 viewer 这条路时不能被悄悄丢掉 ——
    // 片段关键帧与归档回放都经这里，丢了就等于这些意图从来没被声明过 ✗。
    currentTargets = cloneTargets(targets)
    if (solver === null) return
    solver.setTargets(currentTargets, opts)
    dirty = true
  }

  /** 清掉片段（切预设 / 回放归档 / 手拖肢体都会让片段失效）。 */
  const clearClip = (): void => {
    clip = null
    clipTime = 0
    clipPlaying = false
    clipLastAt = 0
  }

  /** 推进片段 dt 秒并把该时刻的意图交给求解器（保留速度 → 连续动作有惯性）。 */
  const advanceClip = (dt: number): void => {
    if (clip === null) return
    const dur = clip.duration
    let t = clipTime + dt
    if (dur > 0) {
      if (clip.loop) t = ((t % dur) + dur) % dur
      else if (t >= dur) {
        t = dur
        clipPlaying = false
      }
    }
    clipTime = t
    const targets = sampleClip(clip, t)
    if (targets !== null) applyTargets(targets, { reset: false })
  }

  const ready = new Promise<void>((resolve, reject) => {
    // 先解析 morph 资产（json + bin → base64），再解码 GLB
    try {
      morphAssets = parseMorphAssets(bytesToBase64(assets.morphJson), bytesToBase64(assets.morphBin))
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    const loader = new GLTFLoader()
    // 显式拷出真正的 ArrayBuffer：TypedArray.buffer 是 ArrayBufferLike（可能含
    // SharedArrayBuffer），而 GLTFLoader.parse 只接受 ArrayBuffer。
    const glbAb = new ArrayBuffer(assets.glb.byteLength)
    new Uint8Array(glbAb).set(assets.glb)
    loader.parse(glbAb, '', (gltf) => {
      try {
        model = gltf.scene
        model.updateMatrixWorld(true)
        // ⚠ 不解挂网格、不改 scale：网格与骨架在 glTF 里是同一空间，装配关系
        //   （蒙皮 inverseBindMatrices）靠这个配对，改层级会破坏蒙皮。
        holder = new THREE.Group()
        holder.name = 'mannequin-holder'
        scene.add(holder)
        holder.add(model)
        holder.updateMatrixWorld(true)
        // 找到蒙皮网格
        const meshes: THREE.Object3D[] = []
        model.traverse((o) => { if ((o as THREE.Mesh).isMesh === true) meshes.push(o) })
        const skinned = meshes.find((m) => (m as THREE.SkinnedMesh).isSkinnedMesh === true)
        if (skinned === undefined) throw new Error('模型里没有蒙皮网格')
        skinMesh = skinned as THREE.SkinnedMesh
        // 素体材质：统一陶土色（去掉可能的贴图）
        for (const m of meshes) {
          const mesh = m as THREE.Mesh
          const mat = mesh.material as THREE.Material | THREE.Material[] | undefined
          if (mat === undefined) continue
          const list = Array.isArray(mat) ? mat : [mat]
          for (const mm of list) {
            const std = mm as THREE.MeshStandardMaterial
            if (std.map !== undefined) std.map = null
            std.color = new THREE.Color(CLAY)
            std.roughness = 0.82
            std.metalness = 0
            std.needsUpdate = true
          }
        }
        binding = bindRig(model)

        // ── 物理求解宿主（issue 005）──
        // 模型**局部空间**（holder 的缩放/落地位移都被 modelInv 消掉），
        // 于是「骨长 / 半轴半径 / 目标坐标」都是体型无关的局部量 ✓。
        {
          const built = createMeshGeometry(model, skinMesh, binding, computeMassNow)
          dominantBones = built.dominant
          host = createSolverHost(built.geom, binding)
          // 绑定姿态 + 实测脚底（applyBody 之后会按 morph 后的几何再算一遍）
          const ext = bindExtents(basePositionM ?? new Float32Array(0))
          metrics = computeBodyMetrics((name) => built.geom.bindBoneAt(name), { soleY: ext.soleY })
          solver = createPoseSolver(host, metrics.groundY)
        }

        // 紧身衣：顶点色涂装（见 suit.ts）。HM08 是裸体网格，参考图喂图片模型
        // 会被安全审查拦截；权重场 + 顶点色渐变随 morph / 姿势天然同步。
        // 裤摆取大腿中点、领口取颈骨 rest 高度（骨架实测，不写死常数）。
        const hipY = binding.restWorld.get('hipL')?.y ?? 0
        const kneeY = binding.restWorld.get('kneeL')?.y ?? 0
        const neckY = binding.restWorld.get('neck')?.y ?? 1.4
        // 紧身衣壳：独立布料层 SkinnedMesh（见 suit.ts）。HM08 是裸体网格，参考图喂
        // 图片模型会被安全审查拦截；壳 = 几何遮挡（非涂装），敏感区无任何肤色像素。
        // 裤摆取大腿中点、领口取颈骨 rest 高度（骨架实测，不写死常数）。
        suitBuild = buildSuit({
          position: skinMesh.geometry.getAttribute('position') as THREE.BufferAttribute,
          normal: skinMesh.geometry.getAttribute('normal') as THREE.BufferAttribute,
          skinIndex: skinMesh.geometry.getAttribute('skinIndex') as THREE.BufferAttribute,
          skinWeight: skinMesh.geometry.getAttribute('skinWeight') as THREE.BufferAttribute,
          boneList: skinMesh.skeleton.bones,
          index: skinMesh.geometry.index?.array ?? [],
          shortsHemY: (hipY + kneeY) / 2,
          necklineY: neckY,
        })
        suitMesh = new THREE.SkinnedMesh(suitBuild.geometry, new THREE.MeshStandardMaterial({
          color: SUIT_COLOR, roughness: SUIT_ROUGHNESS, metalness: 0,
          // 衣壳是体表外扩 6mm 的薄层：髋 / 膝深折处偏移面会自交，三角形内部有
          // 亚毫米级（实测 ≤ 2mm）穿进身体面，顶点间隙仍为正。WebGL 深度偏移把
          // 布料整体往镜头方向让 1 个单位，盖住这类贴合边界而不改几何（布料始终
          // 在身体外侧，偏移量远小于躯干厚度，不会让远侧布料穿出来）。
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        }))
        suitMesh.name = 'suit'
        suitMesh.bind(skinMesh.skeleton, skinMesh.bindMatrix)
        model.add(suitMesh)

        // DQS 渲染网格（issue 010 Phase 4）：CPU 蒙皮写自己的 position / normal，
        // 与 GPU 蒙皮网格共用 index；GPU 网格隐藏（骨架 / 权重仍从它们读）。
        if (dqsMode) {
          const bg = skinMesh.geometry
          const bodyGeom = new THREE.BufferGeometry()
          bodyGeom.setIndex(bg.index)
          const n = bg.getAttribute('position').count
          bodyGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3))
          bodyGeom.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3), 3))
          const bodyMat = skinMesh.material
          renderBody = new THREE.Mesh(bodyGeom, Array.isArray(bodyMat) ? bodyMat[0] : bodyMat)
          renderBody.name = 'body-dqs'
          model.add(renderBody)
          skinMesh.visible = false
          const sg = suitBuild.geometry
          const suitGeom = new THREE.BufferGeometry()
          suitGeom.setIndex(sg.index)
          const sn = sg.getAttribute('position').count
          suitGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(sn * 3), 3))
          suitGeom.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(sn * 3), 3))
          renderSuit = new THREE.Mesh(suitGeom, suitMesh.material)
          renderSuit.name = 'suit-dqs'
          model.add(renderSuit)
          suitMesh.visible = false
          bindWithCorr = new Float32Array(bg.getAttribute('position').array as Float32Array)
        }

        // 形变基准：从 GLB 顶点反推 MakeHuman base（GLB 米制 ×10 = 分米制）。
        // morph 的顶点索引是 OBJ 全量顶点序（19158），与 GLB geometry 顺序一致；
        // 关节立方体（≥ bodyVertexCount）也在 morph 范围内，rebindRig 靠它们跟随体型。
        const geom = skinMesh.geometry
        const posAttr = geom.getAttribute('position') as THREE.BufferAttribute
        const skinIndex = geom.getAttribute('skinIndex') as THREE.BufferAttribute
        const skinWeight = geom.getAttribute('skinWeight') as THREE.BufferAttribute
        if (skinIndex === undefined || skinWeight === undefined) {
          throw new Error('模型缺少蒙皮权重属性')
        }
        basePositionM = new Float32Array(posAttr.array as Float32Array)
        basePositionDm = new Float32Array(basePositionM.length)
        for (let i = 0; i < basePositionM.length; i++) basePositionDm[i] = basePositionM[i] * 10
        // 基础网格的实测上下界：身高缩放的基准（头顶皮肤 − 脚底，不是骨位）
        {
          const ext = bindExtents(basePositionM)
          baseSoleY = ext.soleY
          baseTopY = ext.topY
        }

        // 落地候选集：绑定姿态就贴近地面的**渲染顶点**（脚掌、小腿下段、垂下的手）。
        // 之后姿势怎么变，真正贴地的部位都在这批里；applyBody 在 morph 后会重算。
        const probePos = geom.getAttribute('position') as THREE.BufferAttribute
        for (let i = 0; i < binding.bodyVertexCount; i++) {
          if (probePos.getY(i) < GROUND_PROBE_MAX_Y) groundProbe.push(i)
        }

        applyBody()
        applyPose(currentPose)
        // 调试出口（实机排查骨架/蒙皮/姿势用；只读引用，无副作用）
        // 姿势相关的是**函数**出口：求解器与目标都是活的，要每次读当前值 ✓
        if (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__mannequinDebug = {
          model, binding, camera, scene, holder,
          targets: () => (currentTargets === null ? null : JSON.parse(JSON.stringify(currentTargets)) as PoseTargets),
          settled: () => solver?.settled() ?? true,
          mode: () => mode,
          metrics: () => metrics,
          // 实机诊断用：rAF 被节流时手动推求解并应用（页面控制台/自动化探针调）
          forceStep: (substeps?: number) => {
            if (solver === null) return null
            const joints = solver.step(substeps ?? 8)
            applyPose(joints, effectiveRoot())
            return joints
          },
        }
        dirty = true
        resolve()
      } catch (e) {
        const msg = e instanceof Error ? (e.stack ?? e.message) : String(e)
        reject(new Error(msg))
      }
    }, (err) => reject(err instanceof Error ? err : new Error(String(err))))
  })

  // ── 相机 ─────────────────────────────────────────────────────────────
  const applyCamera = (): void => {
    const pose = computeCameraPose(camState.shot, camState.orbit, poseHeightM)
    camera.position.set(pose.position.x, pose.position.y, pose.position.z)
    camera.fov = pose.fov
    camera.aspect = Math.max(0.1, container.clientWidth / Math.max(1, container.clientHeight))
    camera.updateProjectionMatrix()
    camera.lookAt(pose.target.x, pose.target.y, pose.target.z)
    dirty = true
  }

  const resize = (): void => {
    const w = Math.max(1, container.clientWidth)
    const h = Math.max(1, container.clientHeight)
    renderer?.setSize(w, h, false)
    applyCamera()
  }
  const observer: ResizeObserver | null = headless ? null : new ResizeObserver(() => { resize() })
  observer?.observe(container)
  resize()

  // 按需渲染循环
  let raf = 0
  let lastTickAt = 0
  const tickBody = (): void => {
    // 片段播放：按**真实流逝时间**推进（倍速乘上去），再由求解器解该时刻的意图
    if (clip !== null && clipPlaying) {
      const now = performance.now()
      const dt = clipLastAt > 0 ? Math.min(0.1, (now - clipLastAt) / 1000) : 0
      clipLastAt = now
      if (dt > 0) advanceClip(dt * clipSpeed)
    } else {
      clipLastAt = 0
    }
    lastTickAt = performance.now()
    // 物理推进：没落定就继续走（定步长 → 确定性 ✓）；落定后零开销 ✓
    if (solver !== null && !solver.settled()) {
      const joints = solver.step(8)
      applyPose(joints, effectiveRoot())
    }
    if (dirty && renderer !== null) { renderer.render(scene, camera); dirty = false }
  }
  const tick = (): void => {
    if (disposed) return
    tickBody()
    raf = requestAnimationFrame(tick)
  }
  if (!headless) raf = requestAnimationFrame(tick)
  // RAF 停摆兜底（2026-11-19 实机）：窗口失焦/被遮挡时 Chromium 暂停 rAF，
  // 求解器跟着停摆，画布**冻在绑定姿态**（HM08 绑定手骨天生弯 ~38°，实机
  // 「弯手」截图即此帧）。定时器兜底接管：rAF 正常时只刷时间戳（零开销），
  // rAF 停了就推进求解 + 补渲染；页面隐藏时定时器被钳到 1s 也能收敛 ✓。
  const fallbackTimer: ReturnType<typeof setInterval> | null = headless ? null : setInterval(() => {
    if (disposed || performance.now() - lastTickAt < 450) return
    tickBody()
  }, 250)

  // ── 摆姿势：抓肢体拖动 ──
  /** 屏幕坐标 → NDC。 */
  const toNdc = (e: PointerEvent): void => {
    const rect = canvas.getBoundingClientRect()
    pointerNdc.set(
      ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1,
    )
  }
  /** 拾取末端：射线打蒙皮网格 → 命中面的主导骨 → 最近的末端。 */
  const pickEffector = (e: PointerEvent): { id: EndEffectorId; point: THREE.Vector3 } | null => {
    if (skinMesh === null || model === null) return null
    toNdc(e)
    raycaster.setFromCamera(pointerNdc, camera)
    const hits = raycaster.intersectObject(skinMesh, false)
    if (hits.length === 0) return null
    const hit = hits[0]
    const index = skinMesh.geometry.index
    if (index === null || index === undefined) return null
    const face = Math.floor(hit.faceIndex ?? 0)
    for (let k = 0; k < 3; k++) {
      const vi = index.getX(face * 3 + k)
      const id = BONE_TO_EFFECTOR[dominantBones[vi] ?? '']
      if (id !== undefined) return { id, point: hit.point.clone() }
    }
    return null
  }
  /** 目标（局部空间）→ 世界坐标。 */
  const targetWorld = (id: EndEffectorId): THREE.Vector3 | null => {
    if (model === null || currentTargets === null) return null
    const t = currentTargets.effectors[id]
    if (t === undefined || t.pos === undefined) return null
    return model.localToWorld(new THREE.Vector3(t.pos.x, t.pos.y, t.pos.z))
  }

  // 轨道交互
  let dragging = false
  let lastX = 0
  let lastY = 0
  const onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return
    if (mode === 'pose') {
      const picked = pickEffector(e)
      if (picked !== null) {
        draggingEnd = picked.id
        // 手拖肢体 = 接管意图：片段必须让位，否则下一帧又被片段的意图拉回去 ✗
        clearClip()
        // 拖动平面：过拾取点、垂直视线
        const dir = camera.getWorldDirection(new THREE.Vector3())
        dragPlane.setFromNormalAndCoplanarPoint(dir, picked.point)
        // 抓取偏移：不让手在按下瞬间跳一下
        const target = targetWorld(picked.id)
        dragOffset.copy(target ?? picked.point).sub(picked.point)
        canvas.setPointerCapture(e.pointerId)
        dirty = true
        return
      }
    }
    dragging = true
    lastX = e.clientX
    lastY = e.clientY
    canvas.setPointerCapture(e.pointerId)
  }
  const onPointerMove = (e: PointerEvent): void => {
    if (draggingEnd !== null && currentTargets !== null && model !== null) {
      toNdc(e)
      raycaster.setFromCamera(pointerNdc, camera)
      const hit = new THREE.Vector3()
      if (raycaster.ray.intersectPlane(dragPlane, hit)) {
        hit.add(dragOffset)
        const local = model.worldToLocal(hit.clone())
        const next: PoseTargets = cloneTargets(currentTargets)
        const prev = next.effectors[draggingEnd] ?? {}
        // 拖动改的是「固定位置」：语义锚点让位给手动位置（否则会被锚点拉回）✓
        next.effectors[draggingEnd] = {
          ...prev,
          pos: { x: local.x, y: local.y, z: local.z },
          anchor: undefined,
        }
        applyTargets(next, { reset: false })
      }
      return
    }
    if (!dragging) return
    const dx = e.clientX - lastX
    const dy = e.clientY - lastY
    lastX = e.clientX
    lastY = e.clientY
    camState.orbit = {
      azimuthDeg: wrapDeg(camState.orbit.azimuthDeg - dx * 0.4),
      elevationDeg: clamp(camState.orbit.elevationDeg + dy * 0.3, -32, 62),
      distanceScale: camState.orbit.distanceScale,
    }
    callbacks.onOrbit?.({ ...camState.orbit })
    applyCamera()
  }
  const onPointerUp = (e: PointerEvent): void => {
    const wasDraggingEnd = draggingEnd
    dragging = false
    draggingEnd = null
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId)
    // 拖完把目标回传（面板滑杆要显示当前值 ✓）
    if (wasDraggingEnd !== null) callbacks.onTargets?.(currentTargets)
  }
  const onWheel = (e: WheelEvent): void => {
    e.preventDefault()
    camState.orbit = {
      azimuthDeg: camState.orbit.azimuthDeg,
      elevationDeg: camState.orbit.elevationDeg,
      distanceScale: clamp(camState.orbit.distanceScale * (1 + e.deltaY * 0.0012), 0.3, 3),
    }
    callbacks.onOrbit?.({ ...camState.orbit })
    applyCamera()
  }
  if (!headless) {
    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerUp)
    canvas.addEventListener('wheel', onWheel, { passive: false })
  }

  applyPose(poseJoints('a-pose'))

  return {
    ready,
    setPreciseBody(params: PreciseBodyParams): void {
      currentBody = { ...params }
      applyBody()
    },
    measured(): Array<{ name: string; targetCm: number; measuredCm: number }> {
      return currentMeasured.map((r) => ({ ...r }))
    },
    previewMeasurements(): Record<string, number> {
      return { ...currentPreviews }
    },
    setPose(joints: JointRotations): void {
      applyPose(joints)
    },
    setTargets(targets: PoseTargets, opts?: { reset?: boolean }): void {
      applyTargets(targets, opts ?? {})
    },
    getTargets(): PoseTargets | null {
      return currentTargets === null ? null : JSON.parse(JSON.stringify(currentTargets)) as PoseTargets
    },
    applyPreset(id: string): boolean {
      if (metrics === null) return false
      const t = presetTargets(id, metrics)
      if (t === null) return false
      // 切预设 = 换意图，片段不再适用（否则播放中的片段下一帧又把姿势拉回去）
      clearClip()
      applyTargets(t, { reset: true })
      return true
    },
    buildClip(id: string, name: string, ids: readonly string[], seconds?: readonly number[], opts?: { loop?: boolean }): Clip | null {
      if (metrics === null) return null
      // 关键帧的意图按**当前体型**换算（与 applyPreset 同一事实源）
      const built = clipFromPresets(id, name, ids, (pid) => presetTargets(pid, metrics!), seconds, opts)
      return built.keyframes.length > 0 ? built : null
    },
    buildMocapClip(bvhText, id, name, opts) {
      if (metrics === null) return null
      try {
        const parsed = parseBvh(bvhText)
        const clip = retargetBvh(parsed, {
          metrics,
          id,
          name,
          loop: opts?.loop ?? false,
          rootMotion: opts?.rootMotion ?? 'keep',
        })
        return clip.keyframes.length > 0 ? clip : null
      } catch (e) {
        // BVH 解析失败（文件损坏 / 不是 BVH）：如实报告，不静默出空片段
        console.warn('[mannequin] BVH 重定向失败', e)
        return null
      }
    },
    currentJoints(): JointRotations {
      return JSON.parse(JSON.stringify(currentPose)) as JointRotations
    },
    restorePose(joints: JointRotations, targets?: PoseTargets | null): void {
      clearClip()
      if (targets !== undefined && targets !== null) {
        // 有意图：按当前体型重解（同一个意图，体型变了姿势也合理地跟着变）
        applyTargets(targets, { reset: true })
        return
      }
      // 无意图（旧档）：钉关节表 —— 求解器要让位，否则下一帧又把它解回去
      currentTargets = null
      solver?.clearTargets()
      applyPose(joints)
    },
    setMode(next: ViewerMode): void {
      mode = next
    },
    setClip(next: Clip | null): void {
      clearClip()
      clip = next
      if (next !== null) {
        const targets = sampleClip(next, 0)
        if (targets !== null) applyTargets(targets, { reset: true })
      }
    },
    playClip(): void {
      if (clip === null) return
      // 播到结尾后按播放：先回到开头
      if (!clip.loop && clip.duration > 0 && clipTime >= clip.duration) clipTime = 0
      clipPlaying = true
      clipLastAt = 0
    },
    pauseClip(): void {
      clipPlaying = false
    },
    seekClip(t: number): void {
      if (clip === null) return
      clipTime = Math.max(0, Math.min(clip.duration, t))
      const targets = sampleClip(clip, clipTime)
      // 规范复位 → 同 t 必得同关节表（与播放路径的历史无关）
      if (targets !== null) applyTargets(targets, { reset: true })
    },
    advanceClip(dt: number): void {
      advanceClip(dt)
    },
    clipState(): { clipId: string | null; time: number; duration: number; playing: boolean; speed: number } {
      return {
        clipId: clip === null ? null : clip.id,
        time: clipTime,
        duration: clip === null ? 0 : clip.duration,
        playing: clipPlaying,
        speed: clipSpeed,
      }
    },
    setClipSpeed(speed: number): void {
      clipSpeed = Math.max(0.05, Math.min(4, speed))
    },
    settled(): boolean {
      return solver?.settled() ?? true
    },
    comfort(): Record<string, { swing: number; twist: number }> {
      return solver?.debugComfort() ?? {}
    },
    setCamera(nextOrbit: OrbitState, nextShot: ShotKind): void {
      camState.orbit = { ...nextOrbit }
      camState.shot = nextShot
      applyCamera()
    },
    bodyHeightM(): number { return baseHeightM },
    bodyMetrics(): BodyMetrics | null { return metrics },
    capture(length: number, ratio: string): string {
      if (renderer === null) return ''
      // 离屏成像：临时把 renderer 换到目标尺寸渲一帧再还原（同一上下文，WYSIWYG）
      const viewW = Math.max(1, container.clientWidth)
      const viewH = Math.max(1, container.clientHeight)
      const [rw, rh] = ratio.split(':').map(Number)
      const w = rw >= rh ? length : Math.round((length * rw) / rh)
      const h = rw >= rh ? Math.round((length * rh) / rw) : length
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.render(scene, camera)
      const url = renderer.domElement.toDataURL('image/png')
      renderer.setSize(viewW, viewH, false)
      camera.aspect = viewW / viewH
      camera.updateProjectionMatrix()
      renderer.render(scene, camera)
      dirty = true
      return url
    },
    step(substeps = 8): void {
      if (solver === null) return
      applyPose(solver.step(substeps), effectiveRoot())
    },
    bodyMass(): BodyMass | null {
      return computeMassNow()?.mass ?? null
    },
    capability(): Capability | null {
      return computeMassNow()?.cap ?? null
    },
    debug(): ViewerDebug {
      return {
        model, holder, binding, skinMesh, host, solver, metrics, corrBaseM, groundProbe,
        skinMode, renderBody, renderSuit, bindWithCorr, suitBuild,
        muscleData, muscleAmount: muscleAmount(),
      }
    },
    dispose(): void {
      disposed = true
      if (!headless) cancelAnimationFrame(raf)
      if (fallbackTimer !== null) clearInterval(fallbackTimer)
      observer?.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('wheel', onWheel)
      if (model !== null) {
        model.traverse((obj) => {
          const mesh = obj as THREE.Mesh
          if (mesh.geometry !== undefined) mesh.geometry.dispose()
          const mat = mesh.material as THREE.Material | THREE.Material[] | undefined
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
          else mat?.dispose()
        })
        scene.remove(model)
        model = null
        binding = null
        skinMesh = null
        suitBuild = null
        suitMesh = null
        renderBody = null
        renderSuit = null
        bindWithCorr = null
        morphAssets = null
        basePositionM = null
        basePositionDm = null
        massCache = null
      }
      // 调试出口随卸载一起清掉，避免全局引用挂着已释放的模型
      if (typeof window !== 'undefined') delete (window as unknown as Record<string, unknown>).__mannequinDebug
      studio.dispose()
      renderer?.dispose()
      canvas.remove()
    },
  }
}

/**
 * 骨在**模型局部空间**的矩阵：沿父链乘到 model 为止（跳过 holder）。
 *
 * 为什么不用 `modelInv · matrixWorld`：holder 上有身高缩放与落地位移（reground
 * 每帧都在改 holder.position.y），世界矩阵乘逆矩阵会把 holder 的位移带进最后几位 ——
 * 同一个 t 两次 seek 因此差 1e-15 量级（求解器内部逐位确定，漏就在这一层）✗。
 * 沿父链乘**局部**矩阵与 holder 完全无关 ⇒ 逐位可复现 ✓。
 */
function modelLocalMatrix(bone: THREE.Object3D, model: THREE.Object3D, out: THREE.Matrix4): THREE.Matrix4 {
  out.identity()
  const chain: THREE.Object3D[] = []
  for (let o: THREE.Object3D | null = bone; o !== null && o !== model; o = o.parent) chain.push(o)
  for (let i = chain.length - 1; i >= 0; i--) {
    chain[i].updateMatrix()
    out.multiply(chain[i].matrix)
  }
  return out
}

/**
 * 从蒙皮网格造出求解器要的几何（**模型局部空间**）。
 *
 * 为什么要局部空间：holder 上有身高缩放与落地位移，世界坐标会随体型/姿势漂；
 * 局部空间里「骨长、半轴半径、目标坐标」才是稳定的量 ✓（换体型自动换算 ✓）。
 */
function createMeshGeometry(
  model: THREE.Group,
  skin: THREE.SkinnedMesh,
  binding: RigBinding,
  /**
   * 体型 → 质量 / 能力（按需算 + 自带缓存，约 0.2s 一次）。
   *
   * ⚠ 必须接线：宿主把 `geom.bodyMass?.()` / `geom.capability?.()` 直接透给求解器
   * （host.ts:682），早先这里没实现，运行时恒 null，求解器静默退回
   * STANDARD_CAPABILITY 与 Winter 人体测量学占比，「胖了弯不下腰、肌肉少力量小」
   * 全线失效，而面板上的能力读数（走 Viewer.bodyMass/capability）看着又是对的。
   */
  massProvider?: () => { mass: BodyMass; cap: Capability } | null,
): { geom: MannequinGeometry; dominant: string[] } {
  const geom = skin.geometry
  const posAttr = geom.getAttribute('position') as THREE.BufferAttribute
  const norAttr = geom.getAttribute('normal') as THREE.BufferAttribute
  const skinIndex = geom.getAttribute('skinIndex') as THREE.BufferAttribute
  const skinWeight = geom.getAttribute('skinWeight') as THREE.BufferAttribute
  const boneList = skin.skeleton.bones
  const bindPositions = new Float32Array(posAttr.array as Float32Array)
  const bindNormals = new Float32Array(norAttr.array as Float32Array)
  const dominant: string[] = new Array(posAttr.count)
  const dominantW: number[] = new Array(posAttr.count)
  for (let i = 0; i < posAttr.count; i++) {
    let bw = 0
    let bj = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = skinIndex.getComponent(i, k) }
    }
    dominant[i] = boneList[bj]?.name ?? ''
    dominantW[i] = bw
  }
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  const modelInv = new THREE.Matrix4()
  const boneMats: THREE.Matrix4[] = []
  let selfContact: MeshSelfContact | null = null
  const geom2: MannequinGeometry = {
    boneAt: (name: string) => {
      const bone = binding.byName.get(name)
      if (bone === undefined) return new THREE.Vector3()
      // 模型局部空间：沿父链乘（不经过 holder 的世界矩阵 → 与落地位移无关 ✓）
      return new THREE.Vector3().setFromMatrixPosition(modelLocalMatrix(bone, model, m))
    },
    boneQuat: (name: string) => {
      const bone = binding.byName.get(name)
      if (bone === undefined) return undefined
      bone.updateWorldMatrix(true, false)
      return bone.getWorldQuaternion(new THREE.Quaternion())
    },
    boneParentQuat: (name: string) => {
      const bone = binding.byName.get(name)
      if (bone === undefined || bone.parent === null) return new THREE.Quaternion()
      bone.parent.updateWorldMatrix(true, false)
      return bone.parent.getWorldQuaternion(new THREE.Quaternion())
    },
    // ⚠ 绑定态位置必须取快照（binding.boneRest，模型空间），不能读当前骨位 ——
    //   旧代码这里与 boneAt 同源（别名 bug）：姿势一改，「绑定态」派生量（骨长 /
    //   半径 / 手部尺寸）全跟着漂，体型 morph 后又叠加一次偏移（issue 010 Phase 1c）。
    bindBoneAt: (name: string) => binding.boneRest.get(name)?.clone() ?? new THREE.Vector3(),
    vertexCount: posAttr.count,
    bodyVertexCount: binding.bodyVertexCount,
    bindPositions,
    bindNormals,
    dominantBone: (i: number) => dominant[i] ?? '',
    dominantWeight: (i: number) => dominantW[i] ?? 0,
    // 体型 → 质量 / 能力：宿主与求解器按需问。求解器内部有 capabilityCache，
    // 体型变化时 viewer 会重建求解器（applyBody 的 3.8 段）→ 缓存自然失效 ✓。
    bodyMass: () => massProvider?.()?.mass ?? null,
    capability: () => massProvider?.()?.cap ?? null,
    applyPose: (joints, root, verts, extras) => {
      const hips = binding.byName.get(BONE.hips)
      if (hips !== undefined) hips.position.set(root.x, root.y, root.z)
      applyRigPose(binding, joints, extras)
      model.updateMatrixWorld(true)
      // 骨骼矩阵（模型局部空间）：局部链 · boneInverse（不经 holder 的世界矩阵 ✓）
      boneMats.length = 0
      for (let b = 0; b < boneList.length; b++) {
        boneMats.push(modelLocalMatrix(boneList[b], model, new THREE.Matrix4())
          .multiply(skin.skeleton.boneInverses[b]))
      }
      const out = new Float32Array(verts.length * 3)
      for (let k = 0; k < verts.length; k++) {
        const i = verts[k]
        const px = bindPositions[i * 3], py = bindPositions[i * 3 + 1], pz = bindPositions[i * 3 + 2]
        let x = 0, y = 0, z = 0
        for (let b = 0; b < 4; b++) {
          const w = skinWeight.getComponent(i, b)
          if (w === 0) continue
          const bi = skinIndex.getComponent(i, b)
          const mat = boneMats[bi]
          if (mat === undefined) continue
          m.copy(mat)
          v.set(px, py, pz).applyMatrix4(m)
          x += w * v.x; y += w * v.y; z += w * v.z
        }
        out[k * 3] = x; out[k * 3 + 1] = y; out[k * 3 + 2] = z
      }
      return out
    },
    // 网格级自碰撞窄相（issue 010 Phase 3 前置）：拓扑只算一次，跨姿势 / 跨体型复用
    //（面片集不随 morph 变；蒙皮位置由 applyPose 现算）。
    selfContact: () => {
      if (selfContact === null) {
        const indexAttr = geom.getIndex()
        selfContact = new MeshSelfContact({
          bindPositions,
          bindNormals,
          indices: Uint32Array.from((indexAttr?.array ?? []) as ArrayLike<number>),
          skinIndex: skinIndex.array,
          skinWeight: skinWeight.array,
          boneNames: boneList.map((b) => b.name),
          bodyVertexCount: binding.bodyVertexCount,
        })
      }
      return selfContact
    },
  }
  return { geom: geom2, dominant }
}

/**
 * 无头模式的 canvas 替身：只满足 viewer 内部对 canvas 的几次调用（事件绑定 /
 * 取包围盒 / 指针捕获 / 卸载），不渲染、不碰 DOM。
 */
function makeHeadlessCanvas(): HTMLCanvasElement {
  const noop = (): void => {}
  const stub = {
    style: {} as CSSStyleDeclaration,
    clientWidth: 800,
    clientHeight: 600,
    addEventListener: noop,
    removeEventListener: noop,
    setPointerCapture: noop,
    releasePointerCapture: noop,
    hasPointerCapture: (): boolean => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: noop }),
    toDataURL: (): string => '',
    remove: noop,
  }
  return stub as unknown as HTMLCanvasElement
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

function wrapDeg(d: number): number {
  return ((d % 360) + 360) % 360
}

/** 字节 → base64（浏览器 btoa，供 parseMorphAssets 复用）。 */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}
