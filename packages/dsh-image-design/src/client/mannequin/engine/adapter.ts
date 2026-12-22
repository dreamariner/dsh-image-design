// issue 011 M5：意图适配层（引擎侧）。
//
// 求解器（solver.ts）仍然负责把 PoseTargets 解成一份参考姿势（关节表 + 根位）；
// 适配层把这份参考姿势搬进引擎：
//   · 初始状态：按引擎 16 体段树做正向运动学（bridge.ts），不读宿主实时骨位；
//   · 意图：每个引擎关节的驱动目标 = 参考表里对应关节链的局部旋转；根位 / 骨盆朝向
//     用世界锚定软驱动（balance 关闭）或内部分配给支撑体段的根驱动 + Balancer（平衡模式）；
//   · 接触：地面平面（groundY）+ 外部碰撞体（ExternalCollider → StaticCollider）；
//   · 输出：引擎体段的实时位姿反解回 21 关节表 + 根位。
//
// 驱动刚度取 M3 门禁那套 KP 的倍率（默认 4×），世界根位 / 朝向驱动取高刚度（大刚度但
// 仍是软约束，被接触顶住时会按 compliance / 接触力让位）。引擎自碰撞默认关闭：求解器
// 的椭圆柱碰撞云目前比引擎的等体积球串精确得多，开启会把「手贴大腿」这类合法接触顶开
// （实测 sit 脊柱被顶弯 4.3°）；等引擎接触换成碰撞云口径后再打开。

import * as THREE from 'three'
import type { ExternalCollider } from '../external.ts'
import type { JointRotations } from '../poses.ts'
import type { PoseTargets, SolverHost } from '../solver.ts'
import {
  Balancer,
  Engine,
  buildEngineModel,
  type EngineModel,
  type EngineSphere,
  type JointDrive,
  type RootDrive,
  type StaticCollider,
} from './index.ts'
import {
  bodyStateToPose,
  jointLocalQuat,
  poseToBodyState,
  tableQuat,
  type PoseState,
} from './bridge.ts'

/** 引擎适配层的驱动刚度表（N·m/rad；与 engine-m3 门禁同一套，乘 kpScale）。 */
const JOINT_KP: Record<string, number> = {
  hip: 3200,
  knee: 2400,
  ankle: 2400,
  spine: 3200,
  chest: 3200,
  neck: 800,
  shoulder: 1200,
  elbow: 640,
  wrist: 160,
}

export interface EngineAdapterOptions {
  /** 地面高度（模型空间，米）。 */
  groundY: number
  /** 角色左手方向符号（与 RigBinding.zSign 同源）。 */
  zSign: number
  /** 关节驱动刚度倍率（默认 4；姿态跟踪精度与稳定性之间的折中）。 */
  kpScale?: number
  /** 世界锚定根位驱动刚度（N/m，默认 120000）。 */
  rootKp?: number
  /** 世界锚定骨盆朝向驱动刚度（N·m/rad，默认 50000）。 */
  rootOrientationKp?: number
  /** 平衡模式（balance static / dynamic）的根位驱动刚度（N/m，默认 3000，保留兼容用）。 */
  balanceRootKp?: number
  /** 引擎自碰撞（默认 false，见文件头）。 */
  selfCollision?: boolean
  /** 是否启用平衡控制器（默认 true；false 时一律用世界锚定根驱动跟踪参考姿势）。 */
  balance?: boolean
  /** 动态连续动作的支撑脚水平锚定（默认 true）：锁住支撑脚水平位移，竖直仍由接触决定。 */
  plantFeet?: boolean
  /** 支撑脚水平锚定刚度（N/m，默认 1000000）。 */
  plantKp?: number
  /** 地面 / 外部碰撞体的摩擦系数（默认 0.6）。 */
  friction?: number
  /**
   * 连续更新（reset=false）时每次更新驱动目标的最大角步长（度，默认 10）。
   * 参考层偶尔会因 pole 翻面 / 接触切换一跳几十度；物理层的位置驱动如果直接
   * 吃下这个阶跃，肢体一帧跳 40° 以上（实测 stand→sit 中间帧肘 99°、平滑抬手
   * 中途肩 64°）。按步限速后引擎把阶跃变成几帧的加速，输出连续。
   */
  maxTargetStepDeg?: number
}

export interface PoseAdapterIntent {
  targets?: PoseTargets
  externalColliders?: readonly ExternalCollider[]
}

/**
 * 用宿主能力建引擎模型（体段质量来自 bodyMass；骨骼绑定位取自 binding.boneRest）。
 *
 * 足部碰撞球按**绑定态真实足部顶点**分成 4 段 × 2 列取每格最低点摆球（球底贴住该点），
 * 不再用包围盒八角：跪姿趾背贴地时包围盒角点偏离真实脚面 18.3mm，引擎会先把脚顶出
 * 地面再回正（实测 kneel 根位漂 15mm、膝角抖 4.6° 永不落定）。
 */
export function buildAdapterModel(host: SolverHost): EngineModel | null {
  const mass = host.bodyMass()
  if (mass === null) return null
  const rest = host.binding.boneRest
  const footSpheresOf = (name: string): EngineSphere[] | undefined => {
    if (!name.startsWith('foot') || host.bindVertexAt === undefined) return undefined
    const id = name.endsWith('L') ? 'footL' : 'footR'
    const ids = new Set<number>([...host.effectorVolumeVerts(id), ...host.effectorProbes(id)])
    if (ids.size < 6) return undefined
    const pts: THREE.Vector3[] = []
    for (const i of ids) {
      const p = host.bindVertexAt(i)
      if (p !== null) pts.push(new THREE.Vector3(p.x, p.y, p.z))
    }
    if (pts.length < 6) return undefined
    const origin = rest.get(name === 'footL' ? 'mixamorigLeftFoot' : name === 'footR' ? 'mixamorigRightFoot' : name)
    if (origin === undefined) return undefined
    let loX = Infinity, hiX = -Infinity, loY = Infinity, hiY = -Infinity, loZ = Infinity, hiZ = -Infinity
    for (const p of pts) {
      loX = Math.min(loX, p.x); hiX = Math.max(hiX, p.x)
      loY = Math.min(loY, p.y); hiY = Math.max(hiY, p.y)
      loZ = Math.min(loZ, p.z); hiZ = Math.max(hiZ, p.z)
    }
    const r = Math.max(0.008, Math.min(0.02, Math.min(hiX - loX, hiY - loY) * 0.18))
    const midX = (loX + hiX) / 2
    const out: EngineSphere[] = []
    for (let zi = 0; zi < 4; zi++) {
      const z0 = loZ + ((hiZ - loZ) * zi) / 4
      const z1 = loZ + ((hiZ - loZ) * (zi + 1)) / 4
      for (const side of [-1, 1]) {
        let low: THREE.Vector3 | null = null
        let high: THREE.Vector3 | null = null
        for (const p of pts) {
          if (p.z < z0 || p.z > z1) continue
          if (side < 0 ? p.x > midX : p.x < midX) continue
          if (low === null || p.y < low.y) low = p
          if (high === null || p.y > high.y) high = p
        }
        if (low === null || high === null) continue
        const thick = high.y - low.y
        if (thick >= 2 * r) {
          // 足底球与足背球：球底切最低点、球顶切最高点，两侧都不越出真实脚面
          out.push({ center: new THREE.Vector3(low.x, low.y + r, low.z).sub(origin), radius: r })
          out.push({ center: new THREE.Vector3(high.x, high.y - r, high.z).sub(origin), radius: r })
        } else {
          // 薄格（趾尖等）：单球以半厚度为半径、中心在中间，同时贴住上下两面，不越出脚底
          const r2 = Math.max(0.004, thick / 2)
          out.push({
            center: new THREE.Vector3(
              (low.x + high.x) / 2,
              (low.y + high.y) / 2,
              (low.z + high.z) / 2,
            ).sub(origin),
            radius: r2,
          })
        }
      }
    }
    return out.length >= 4 ? out : undefined
  }
  return buildEngineModel({
    segments: mass.segments,
    bonePos: (name) => {
      const p = rest.get(name)
      if (p === undefined) throw new Error(`引擎适配层缺绑定位骨 ${name}`)
      return p
    },
    spheres: (name) => footSpheresOf(name),
  })
}

function toStaticCollider(c: ExternalCollider): StaticCollider {
  if (c.kind === 'plane') {
    return {
      kind: 'plane',
      point: new THREE.Vector3(c.point.x, c.point.y, c.point.z),
      normal: new THREE.Vector3(c.normal.x, c.normal.y, c.normal.z),
    }
  }
  if (c.kind === 'cylinder') {
    return {
      kind: 'cylinder',
      center: new THREE.Vector3(c.center.x, c.center.y, c.center.z),
      radius: c.radius,
      halfHeight: c.halfHeight,
    }
  }
  return {
    kind: 'box',
    center: new THREE.Vector3(c.center.x, c.center.y, c.center.z),
    half: new THREE.Vector3(c.halfExtents.x, c.halfExtents.y, c.halfExtents.z),
    yaw: ((c.yawDeg ?? 0) * Math.PI) / 180,
  }
}

function meanInertia(model: EngineModel, bodyIndex: number): number {
  const p = model.bodies[bodyIndex]!.principal
  return (p.x + p.y + p.z) / 3
}

function criticalDamping(kp: number, inertia: number): number {
  return 2 * Math.sqrt(kp * inertia)
}

export class EnginePoseAdapter {
  readonly model: EngineModel
  readonly engine: Engine
  private readonly jointsDrives: JointDrive[]
  private rootDrive: RootDrive | null = null
  private balancer: Balancer | null = null
  private reference: PoseState
  private intent: PoseAdapterIntent = {}
  private readonly kpScale: number
  private readonly rootKp: number
  private readonly rootOrientationKp: number
  private readonly balanceRootKp: number
  private readonly useBalance: boolean
  private readonly plantFeet: boolean
  private readonly plantKp: number
  private readonly groundY: number
  private readonly zSign: number
  private readonly maxTargetStepRad: number
  private drivesInitialized = false
  /** 最近一次同步的关节局部目标（按引擎关节下标；测试 / 调试用）。 */
  readonly driveTargets: THREE.Quaternion[]
  private settledNow = false
  /** 时间窗内的体段状态快照（落定判据：与 ≥0.15s 前的漂移；与步长无关）。 */
  private readonly history: { t: number; snap: Float64Array }[] = []
  private settleClock = 0

  constructor(model: EngineModel, reference: PoseState, options: EngineAdapterOptions) {
    this.model = model
    this.reference = {
      root: { ...reference.root },
      joints: cloneJoints(reference.joints),
    }
    this.kpScale = options.kpScale ?? 4
    this.rootKp = options.rootKp ?? 120000
    this.rootOrientationKp = options.rootOrientationKp ?? 50000
    this.balanceRootKp = options.balanceRootKp ?? 3000
    this.useBalance = options.balance ?? true
    this.plantFeet = options.plantFeet ?? true
    this.plantKp = options.plantKp ?? 1000000
    this.groundY = options.groundY
    this.zSign = options.zSign
    this.maxTargetStepRad = ((options.maxTargetStepDeg ?? 10) * Math.PI) / 180
    this.engine = new Engine(model)
    this.engine.selfCollision = options.selfCollision ?? false
    this.engine.friction = options.friction ?? 0.6
    this.driveTargets = model.joints.map(() => new THREE.Quaternion())
    this.jointsDrives = model.joints.map((j, idx) => {
      const key = j.name.replace(/[LR]$/, '')
      const kp = (JOINT_KP[key] ?? 100) * this.kpScale
      return {
        target: this.driveTargets[idx]!,
        kp,
        kd: criticalDamping(kp, meanInertia(model, j.child)),
      }
    })
    this.setColliders([])
    this.resetToReference()
    this.syncDrives(true)
  }

  /** 当前参考意图（只读语义；通过 setIntent 更新）。 */
  getReference(): PoseState {
    return { root: { ...this.reference.root }, joints: cloneJoints(this.reference.joints) }
  }

  /** 设置 / 更新意图。reset=true 时规范性复位到参考姿势（同目标与历史无关）。 */
  setIntent(reference: PoseState, intent: PoseAdapterIntent = {}, reset = false): void {
    this.reference = { root: { ...reference.root }, joints: cloneJoints(reference.joints) }
    this.intent = intent
    this.setColliders(intent.externalColliders ?? [])
    if (reset) this.resetToReference()
    this.syncDrives(reset)
  }

  /** 推进 dt 秒（拆成 substeps 个引擎子步）。 */
  step(dt: number, substeps = 16): void {
    this.engine.step(dt, substeps)
    if (this.balancer !== null) this.balancer.update()
    this.settleClock += dt
    this.updateSettled()
  }

  /** 当前输出姿势（引擎体段 → 21 关节表 + 根位）。 */
  read(): PoseState {
    const x = this.engine.bodies.map((b) => b.x)
    const d = this.engine.bodies.map((b) => b.d)
    return bodyStateToPose(this.model, x, d, this.reference.joints, this.zSign)
  }

  joints(): JointRotations {
    return this.read().joints
  }

  effectiveRoot(): { x: number; y: number; z: number } {
    return this.read().root
  }

  /** 引擎是否已落定（体段位姿在 0.15s 时间窗内的净漂移低于阈值，滤掉接触高频微抖）。 */
  settled(): boolean {
    return this.settledNow
  }

  /** 世界质心（模型空间）。 */
  centerOfMass(): THREE.Vector3 {
    return this.engine.centerOfMass(new THREE.Vector3())
  }

  private resetToReference(): void {
    this.history.length = 0
    this.settleClock = 0
    this.drivesInitialized = false
    const bs = poseToBodyState(this.model, this.reference, this.zSign)
    this.engine.reset()
    for (let i = 0; i < this.model.bodies.length; i++) {
      const b = this.engine.bodies[i]!
      b.x.copy(bs.x[i]!)
      b.d.copy(bs.d[i]!)
      b.v.set(0, 0, 0)
      b.w.set(0, 0, 0)
      b.xPrev.copy(b.x)
      b.dPrev.copy(b.d)
    }
    this.settledNow = false
  }

  private setColliders(external: readonly ExternalCollider[]): void {
    this.engine.colliders.length = 0
    this.engine.colliders.push({
      kind: 'plane',
      point: new THREE.Vector3(0, this.groundY, 0),
      normal: new THREE.Vector3(0, 1, 0),
    })
    for (const c of external) this.engine.colliders.push(toStaticCollider(c))
  }

  private syncDrives(reset: boolean): void {
    const zSign = this.zSign
    const clamp = !reset && this.drivesInitialized
    this.model.joints.forEach((j, idx) => {
      const desired = jointLocalQuat(j.name, this.reference.joints, zSign)
      const cur = this.driveTargets[idx]!
      if (clamp) {
        const dot = Math.abs(cur.dot(desired))
        const angle = 2 * Math.acos(Math.min(1, dot))
        if (angle > this.maxTargetStepRad && angle > 1e-9) {
          cur.slerp(desired, this.maxTargetStepRad / angle)
          return
        }
      }
      cur.copy(desired)
    })
    this.drivesInitialized = true
    const bs = poseToBodyState(this.model, this.reference, zSign)
    const pelvisIdx = this.model.bodies.findIndex((b) => b.parent < 0)
    const pelvisSpec = this.model.bodies[pelvisIdx]!
    const pelvisCom = bs.x[pelvisIdx]!.clone().add(pelvisSpec.com.clone().applyQuaternion(bs.d[pelvisIdx]!))
    const balance = this.intent.targets?.balance
    // 只有静态平衡走适配层的 Balancer：它把根目标改成「当前骨盆质心 + 朝支撑质心偏差」，
    // 不保留参考根轨迹。动态平衡（走 / 跑）下这样会每帧把根目标拉向支撑质心、与参考
    // 步态脱节（实测连续 walk 走 80 帧就偏出 0.5m、最终倒地）；动态连续动作先用世界
    // 锚定根驱动跟踪参考姿势（稳定、不穿地），把动态平衡留给后续真正的步行控制器。
    if (this.useBalance && balance === 'static') {
      const support = supportBodies(this.intent.targets?.support)
      if (support.length > 0) {
        const kp = this.balanceRootKp
        const kpO = this.rootOrientationKp * 0.1
        this.rootDrive = {
          target: pelvisCom,
          kp,
          kd: criticalDamping(kp, this.model.totalMass),
          support,
          orientation: {
            target: tableQuat(this.reference.joints.pelvis, zSign),
            kp: kpO,
            kd: criticalDamping(kpO, meanInertia(this.model, pelvisIdx)),
          },
        }
        this.balancer = new Balancer(this.engine, {
          support,
          gain: 0.5,
          dynamic: false,
        })
        this.engine.setDrive(this.jointsDrives, this.rootDrive)
        return
      }
    }
    this.rootDrive = {
      world: true,
      target: pelvisCom,
      kp: this.rootKp,
      kd: criticalDamping(this.rootKp, this.model.totalMass),
      support: [],
      orientation: {
        target: tableQuat(this.reference.joints.pelvis, zSign),
        kp: this.rootOrientationKp,
        kd: criticalDamping(this.rootOrientationKp, meanInertia(this.model, pelvisIdx)),
      },
    }
    this.balancer = null
    const anchors = this.plantFeet && balance === 'dynamic'
      ? supportBodies(this.intent.targets?.support).flatMap((name) => {
        if (name !== 'footL' && name !== 'footR') return []
        const idx = this.model.bodies.findIndex((b) => b.name === name)
        if (idx < 0) return []
        const spec = this.model.bodies[idx]!
        const target = spec.com.clone().applyQuaternion(bs.d[idx]!).add(bs.x[idx]!)
        return [{ body: name, target, kp: this.plantKp, kd: criticalDamping(this.plantKp, spec.mass) }]
      })
      : []
    this.engine.setDrive(this.jointsDrives, this.rootDrive, anchors)
  }

  private updateSettled(): void {
    const bcount = this.engine.bodies.length
    const snap = new Float64Array(bcount * 7)
    this.engine.bodies.forEach((b, i) => {
      const o = i * 7
      snap[o] = b.x.x; snap[o + 1] = b.x.y; snap[o + 2] = b.x.z
      snap[o + 3] = b.d.x; snap[o + 4] = b.d.y; snap[o + 5] = b.d.z; snap[o + 6] = b.d.w
    })
    const now = this.settleClock
    // 只保留 0.15s 窗口内快照；找最旧的不晚于 now − 0.15s 的一帧做对照
    const cutoff = now - 0.15
    while (this.history.length > 0 && this.history[0]!.t < cutoff - 0.1) this.history.shift()
    let ref: { t: number; snap: Float64Array } | null = null
    for (const h of this.history) {
      if (h.t <= cutoff) ref = h
      else break
    }
    this.history.push({ t: now, snap })
    if (ref === null) {
      this.settledNow = false
      return
    }
    let maxPos = 0
    let maxRot = 0
    const old = ref.snap
    for (let i = 0; i < bcount; i++) {
      const o = i * 7
      const dx = snap[o]! - old[o]!
      const dy = snap[o + 1]! - old[o + 1]!
      const dz = snap[o + 2]! - old[o + 2]!
      maxPos = Math.max(maxPos, Math.hypot(dx, dy, dz))
      const dot = Math.abs(snap[o + 3]! * old[o + 3]! + snap[o + 4]! * old[o + 4]! + snap[o + 5]! * old[o + 5]! + snap[o + 6]! * old[o + 6]!)
      maxRot = Math.max(maxRot, 2 * Math.acos(Math.min(1, dot)))
    }
    this.settledNow = maxPos < 0.0025 && maxRot < 0.03
  }
}

function cloneJoints(j: JointRotations): JointRotations {
  const out: JointRotations = {}
  for (const [k, r] of Object.entries(j)) out[k] = { x: r.x, y: r.y, z: r.z }
  return out
}

function supportBodies(support: PoseTargets['support'] | undefined): string[] {
  const list = support ?? ['footL', 'footR']
  const out: string[] = []
  for (const s of list) {
    if (s === 'hip') continue
    if (!out.includes(s)) out.push(s)
  }
  return out
}
