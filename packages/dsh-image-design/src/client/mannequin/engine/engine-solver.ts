// issue 011 M5：意图适配层（求解器侧）。
//
// 对外保持 PoseSolver 的调用面（setTargets / step / settle / settled / effectiveRoot /
// joints / clearTargets / debug*），内部两段：
//   1. 参考层：现有 PoseSolver 把 PoseTargets 解成一份参考姿势（关节表 + 根位）；
//   2. 物理层：EnginePoseAdapter 把参考姿势喂给 16 体段 XPBD（接触、摩擦、解剖限位、
//      舒适度、驱动跟踪），输出由引擎体段位姿反解回 21 关节表。
//
// 参考层仍沿用补丁流水线（M5 的过渡形态）：引擎负责「物理上站得住、不穿地、限位内」，
// 姿态意图由参考层给出。参考层的参考姿势不写回引擎输出，避免两个求解器互相污染。

import * as THREE from 'three'
import {
  DEFAULT_SOLVER_CONFIG,
  PoseSolver,
  cloneTargets,
  type FrictionReading,
  type JointRotationsResult,
  type PoseTargets,
  type SolverConfig,
  type SolverHost,
  type Vec3,
} from '../solver.ts'
import type { JointRotations } from '../poses.ts'
import { convexHullXZ, pointInHullXZ, type ExternalCollider } from '../external.ts'
import {
  EnginePoseAdapter,
  buildAdapterModel,
  type EngineAdapterOptions,
} from './adapter.ts'
import type { EngineModel } from './model.ts'

export interface EngineSolverOptions extends Partial<SolverConfig> {
  /** 引擎子步快照长度 / 落定预算（帧，按 cfg.dt 一帧）；默认取 maxSubsteps。 */
  engineMaxSteps?: number
  /** 透传引擎适配层的刚度倍率。 */
  kpScale?: number
  /** 透传引擎适配层的世界根位驱动刚度（N/m）。 */
  rootKp?: number
  /** 透传引擎适配层的骨盆朝向驱动刚度（N·m/rad）。 */
  rootOrientationKp?: number
  /** 透传引擎适配层的接触摩擦系数（默认 0.6）。 */
  friction?: number
  /** 透传引擎适配层的自碰撞开关。 */
  selfCollision?: boolean
  /** 透传引擎适配层的平衡控制器开关。 */
  balance?: boolean
  /** 透传引擎适配层的支撑脚水平锚定开关与刚度。 */
  plantFeet?: boolean
  plantKp?: number
}

interface CachedOutput {
  root: Vec3
  joints: JointRotations
}

export class EnginePoseSolver {
  /** 外部碰撞体（与 PoseSolver 同语义；在 step / settle 时同步给参考层与引擎）。 */
  externalColliders: ExternalCollider[] = []
  private readonly host: SolverHost
  private readonly cfg: SolverConfig
  private readonly engineMaxSteps: number
  private readonly ref: PoseSolver
  private readonly model: EngineModel | null
  private adapter: EnginePoseAdapter | null = null
  private targets: PoseTargets = { root: { x: 0, y: 0, z: 0 }, effectors: {} }
  private active = false
  private initialized = false
  private resetPending = false
  private dirtyStep = false
  private output: CachedOutput | null = null
  private readonly adapterOptions: Pick<EngineAdapterOptions, 'kpScale' | 'rootKp' | 'rootOrientationKp' | 'friction' | 'selfCollision' | 'balance' | 'plantFeet' | 'plantKp'>

  constructor(host: SolverHost, config: EngineSolverOptions = {}) {
    const { engineMaxSteps, kpScale, rootKp, rootOrientationKp, friction, selfCollision, balance, plantFeet, plantKp, ...rest } = config
    this.host = host
    this.cfg = { ...DEFAULT_SOLVER_CONFIG, ...rest }
    this.engineMaxSteps = engineMaxSteps ?? this.cfg.maxSubsteps
    this.adapterOptions = { kpScale, rootKp, rootOrientationKp, friction, selfCollision, balance, plantFeet, plantKp }
    // 引擎模式下参考层只是意图生成器：网格级窄相自碰撞（meshContact）每子步要多次
    // 试摆蒙皮，运行时宿主实测占每步 27ms（参考层 32.65 → 5.19ms，整步 43.7 → 14.4ms）。
    // 解析级手臂碰撞照旧开；关掉窄相后 8 预设参考姿势最大差 2.2°、手臂穿深差 ≤ 1.4mm，
    // 物理层的接触 / 摩擦 / 自碰撞由引擎负责。补丁模式（PoseSolver 默认）不受影响。
    this.ref = new PoseSolver(host, { ...rest, meshContact: rest.meshContact ?? false })
    this.model = buildAdapterModel(host)
  }

  getTargets(): PoseTargets {
    return cloneTargets(this.targets)
  }

  setTargets(targets: PoseTargets, opts: { reset?: boolean } = {}): void {
    const reset = opts.reset ?? !this.initialized
    this.initialized = true
    this.active = true
    this.targets = cloneTargets(targets)
    this.dirtyStep = true
    this.ref.externalColliders = this.externalColliders
    this.ref.setTargets(this.targets, { reset })
    if (reset) {
      // 规范复位时把参考层先收敛干净：连续步进下参考层每帧只推 1 子步，历史状态会让
      // 「同一目标 + reset」的初值随上一次姿势漂移（clip 跳转确定性门禁）；一次 settle
      // 把参考姿势拉回与夹具求解同一位形，物理层从同一初态开始，逐位可复现。
      this.ref.settle()
      // 规范复位：丢弃引擎历史，保证同目标两次求解逐位一致
      this.adapter = null
      this.resetPending = true
      this.output = null
    }
  }

  joints(): JointRotations {
    if (this.adapter !== null && !this.resetPending && this.output !== null) return this.output.joints
    return this.ref.joints()
  }

  effectiveRoot(): Vec3 {
    if (this.adapter !== null && !this.resetPending && this.output !== null) return this.output.root
    return this.ref.effectiveRoot()
  }

  settled(): boolean {
    if (!this.active) return true
    if (this.resetPending || this.adapter === null || this.dirtyStep) return false
    // 输出是引擎体段反解出来的关节表：引擎位姿在时间窗内不再漂移即算落定。
    // 参考层可能还在自家子步上限上来回微抖（fuzz case-8 实测 480 子步仍不落定），
    // 但引擎收敛后输出已经不动，不能拿参考层的状态拖住对外结论。
    return this.adapter.settled()
  }

  clearTargets(): void {
    this.active = false
    this.resetPending = false
    this.adapter = null
    this.output = null
    this.ref.clearTargets()
  }

  /** 推进 n 个引擎子步（等价 dt = n × cfg.dt / substepsPerStep）并同步引擎；参考层在有模型时每帧推进 1 子步。 */
  step(substeps = this.cfg.substepsPerStep): JointRotations {
    if (!this.active) return this.ref.joints()
    this.ref.externalColliders = this.externalColliders
    // 参考层只给意图姿势：模型存在时每帧推进 1 个参考子步就够（引擎物理层按 dt 走完整
    // substeps；参考层在交互更新里本来就逐帧收敛，8 子步会把每帧耗时翻几倍）。意图没变
    // 且参考层已落定时不再空跑；无质量模型的退化路径仍按原语义推进 substeps。
    const refSubsteps = this.model === null ? substeps : 1
    const refJoints = this.dirtyStep || !this.ref.settled() ? this.ref.step(refSubsteps) : this.ref.joints()
    const refState = { root: this.ref.effectiveRoot(), joints: clonePose(refJoints) }
    if (this.model === null) {
      this.output = refState
      return refState.joints
    }
    const dt = (substeps * this.cfg.dt) / this.cfg.substepsPerStep
    // 动态连续动作的支撑脚水平锚定需要更细的接触子步才能把落地撞击穿透压住（8 → 16 子步，
    // 实测 run 最大穿深 8.3mm → 4.6mm）；静态姿势与交互拖动仍走传入的 substeps。
    const engineSubsteps = this.targets.balance === 'dynamic' && this.adapterOptions.plantFeet !== false ? substeps * 2 : substeps
    if (this.adapter === null || this.resetPending) {
      this.adapter = new EnginePoseAdapter(this.model, refState, {
        groundY: this.cfg.groundY,
        zSign: this.host.binding.zSign,
        ...this.adapterOptions,
      })
      this.adapter.setIntent(refState, {
        targets: this.targets,
        externalColliders: this.externalColliders,
      }, true)
      this.resetPending = false
    } else {
      this.adapter.setIntent(refState, {
        targets: this.targets,
        externalColliders: this.externalColliders,
      }, false)
    }
    this.adapter.step(dt, engineSubsteps)
    this.dirtyStep = false
    this.output = snapshotOutput(this.adapter)
    return this.output.joints
  }

  /** 先让参考层收敛，再让引擎在落定预算内收敛；返回引擎输出关节表。 */
  settle(): JointRotationsResult {
    if (!this.active) {
      return { joints: this.ref.joints(), settled: true }
    }
    this.ref.externalColliders = this.externalColliders
    this.ref.settle()
    const refState = { root: this.ref.effectiveRoot(), joints: clonePose(this.ref.joints()) }
    if (this.model === null) {
      this.output = refState
      return { joints: refState.joints, settled: this.ref.settled() }
    }
    if (this.adapter === null || this.resetPending) {
      this.adapter = new EnginePoseAdapter(this.model, refState, {
        groundY: this.cfg.groundY,
        zSign: this.host.binding.zSign,
        ...this.adapterOptions,
      })
      this.adapter.setIntent(refState, {
        targets: this.targets,
        externalColliders: this.externalColliders,
      }, true)
      this.resetPending = false
    } else {
      this.adapter.setIntent(refState, {
        targets: this.targets,
        externalColliders: this.externalColliders,
      }, false)
    }
    const dtFrame = this.cfg.dt
    for (let i = 0; i < this.engineMaxSteps; i++) {
      this.adapter.step(dtFrame, this.cfg.substepsPerStep)
      if (this.adapter.settled()) break
    }
    this.dirtyStep = false
    this.output = snapshotOutput(this.adapter)
    return { joints: this.output.joints, settled: this.adapter.settled() }
  }

  debugRootOffset(): Vec3 {
    const root = this.effectiveRoot()
    return {
      x: root.x - this.targets.root.x,
      y: root.y - this.targets.root.y,
      z: root.z - this.targets.root.z,
    }
  }

  /** 引擎适配层（测试 / 诊断用；未初始化时为 null）。 */
  engineAdapter(): EnginePoseAdapter | null {
    return this.adapter
  }

  /**
   * 引擎体段反解后的质心与支撑多边形（与 `debugZmp` 同一口径）。
   *
   * 质心取引擎 16 体段质量加权（`engine.centerOfMass`）；支撑多边形按声明的支撑体段
   * （缺省双脚）的碰撞球在 groundY 平面上的投影凸包构造，与旧求解器按目标脚骨构造
   * 支撑点的口径相近，但跟的是引擎实际体段位置而不是参考表。
   */
  debugCenterOfMass(): { com: THREE.Vector3; support: THREE.Vector3[]; margin: number } {
    const adapter = this.adapter
    if (adapter === null || this.output === null) return this.ref.debugCenterOfMass()
    const com = adapter.centerOfMass()
    const support = this.engineSupportHull(adapter)
    const margin = support.length >= 3 ? pointInHullXZ(com, support) : Infinity
    return { com, support, margin }
  }

  debugZmp(accelOverride?: Vec3): {
    zmp: THREE.Vector3; com: THREE.Vector3; support: THREE.Vector3[]; margin: number; shift: number
  } {
    const adapter = this.adapter
    if (adapter === null || this.output === null) return this.ref.debugZmp(accelOverride)
    const { com, support } = this.debugCenterOfMass()
    const probe = com.clone()
    const a = accelOverride ?? this.targets.comAccel
    if (this.targets.balance === 'dynamic' && a !== undefined) {
      const h = Math.max(0.3, com.y - this.cfg.groundY)
      probe.x -= (h / 9.81) * a.x
      probe.z -= (h / 9.81) * a.z
    }
    return {
      zmp: probe,
      com,
      support,
      margin: support.length >= 3 ? pointInHullXZ(probe, support) : Infinity,
      shift: Math.hypot(
        this.effectiveRoot().x - this.targets.root.x,
        this.effectiveRoot().z - this.targets.root.z,
      ),
    }
  }

  private engineSupportHull(adapter: EnginePoseAdapter): THREE.Vector3[] {
    const declared = this.targets.support
    const names = declared === undefined
      ? ['footL', 'footR']
      : declared.filter((s) => s !== 'hip')
    const pts: THREE.Vector3[] = []
    for (const name of names) {
      const idx = adapter.model.bodies.findIndex((b) => b.name === name)
      if (idx < 0) continue
      const spec = adapter.model.bodies[idx]!
      const body = adapter.engine.bodies[idx]!
      for (const sp of spec.spheres) {
        const c = sp.center.clone().applyQuaternion(body.d).add(body.x)
        const r = sp.radius
        // 碰撞球足迹的外接正方形四角（投影到地面平面），近似圆在 xz 上的支撑范围
        pts.push(
          new THREE.Vector3(c.x + r, this.cfg.groundY, c.z + r),
          new THREE.Vector3(c.x + r, this.cfg.groundY, c.z - r),
          new THREE.Vector3(c.x - r, this.cfg.groundY, c.z + r),
          new THREE.Vector3(c.x - r, this.cfg.groundY, c.z - r),
        )
      }
    }
    if (pts.length === 0) return this.ref.debugCenterOfMass().support
    return convexHullXZ(pts)
  }

  // ── 其余公开面委托参考层（舒适度 / 摩擦 / 力矩等读数） ─────────────
  currentFingerExtras() { return this.ref.currentFingerExtras() }
  debugMetrics() { return this.ref.debugMetrics() }
  debugState() { return this.ref.debugState() }
  debugChain() { return this.ref.debugChain() }
  debugComfort() { return this.ref.debugComfort() }
  debugFriction(): FrictionReading { return this.ref.debugFriction() }
  debugEffort() { return this.ref.debugEffort() }
}

function clonePose(j: JointRotations): JointRotations {
  const out: JointRotations = {}
  for (const [k, r] of Object.entries(j)) out[k] = { x: r.x, y: r.y, z: r.z }
  return out
}

function snapshotOutput(adapter: EnginePoseAdapter): CachedOutput {
  const state = adapter.read()
  return { root: state.root, joints: state.joints }
}
