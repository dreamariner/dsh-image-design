// 姿势求解器：意图 → 目标投影 → IK → 解剖限位 → 根位修正 → 关节表。
//
// 三层架构（issue 005 起，2026-12-11 按现状重写）：
//   ① 意图层 `PoseTargets` —— 作者只声明高层目标（末端落点 / 骨盆位置 / 支撑声明），
//      不是关节角；
//   ② 求解层 —— 每个子步：
//        a. 目标投影：可达域 ∩ 体外 ∩ 地面上（`refreshGoals`），叠加各条**持久偏移**
//           （链节投影 / 手接触 / 地面抬升 / 腿链），偏移按施密特触发器累积与衰减；
//        b. IK（`solveIk`）：肩肘腕 / 髋膝踝 / 脊柱朝向，目标跟踪**投影后的目标**；
//        c. 解剖夹取（`clampAnatomyAll`）：swing-twist 限位，按体型能力缩放；
//        d. 根位修正：平衡投影（质心落回支撑多边形）+ 全身接触（体段陷进地面 / 外部盒
//           就把根顶出来）；
//        e. 落定判据（`updateSettled`）：关节变化量 + 根位是否还在动。
//   ③ 表现层 —— 输出仍是 `JointRotations`（21 关节欧拉表），与既有姿势表同构，
//      所以 viewer / ref.json / 现有门禁测试都不用改。
//
// **粒子层已于 2026-12-11 删除**（本文件里 `particles` 只剩「末端状态」的意义：目标 +
// 朝向 + pole 提示）。原设计是「末端 = 有质量的弹簧-阻尼粒子，受重力 / 接触 / 摩擦，
// IK 跟踪粒子位置」，但 2026-11-18 起 IK 改为跟踪**投影后的目标**（跟踪粒子会与目标
// 投影形成反馈环，实测震荡不落定），此后粒子的位置 / 速度 / 质量 / 刚度 / 摩擦**没有任何
// 读取方**（只剩 debugState），重力 / 阻尼比 / 刚度 / 摩擦这几个配置旋钮也全是空转。
// 接触的职责改由上面 a 条的持久偏移承担（手接触修正是这一批补上的：投影用的手系是
// **估算**的，实际摆位下指尖仍可能陷进身体 14cm，此前没有任何东西兜住）。
// 真正的全身物理（体段刚体 + 质量 / 惯量 + 关节角约束 + ZMP）是 Phase 3 的事，
// 届时这里会换引擎，不是把粒子层接回来。
//
// 确定性：定步长（DT）+ 固定子步上限 + 落定早退 → 同一目标两次求解结果一致，
// 参考图归档仍可逐字节复现。

import * as THREE from 'three'
import { BONE, JOINT_NAMES, type JointName } from './body.ts'
import type { HandShape } from './fingers.ts'
import type { BodyMass } from './mass.ts'
import { STANDARD_CAPABILITY, type Capability } from './capability.ts'
import { MASS_SEGMENTS } from './mass.ts'
import type { PoseExtras } from './rig.ts'
import { JOINT_BONES, JOINT_CHILD, type RigBinding } from './rig.ts'
import type { JointRotations } from './poses.ts'
import {
  solveTwoBone, solveTwoBoneAnatomical, chainFrameOf, solveHandOrientation, makeHandFrame,
  localQuatToPoseEuler, swingTwist, type TwoBoneAnatomy, type ArmChain,
  type HandFrame, type TwoBoneSolution,
} from './ik.ts'
import type { EllipsoidSegment } from './contact.ts'
import type { ArmDepth, ArmGap, MeshSelfContact, SelfContactAnchors } from './selfcontact.ts'
import type { BodyCloud } from './sphere-cloud.ts'
import { ANATOMY_LIMITS, clampJointAnatomy, jointComfort, type JointAnatomy } from './anatomy.ts'
import {
  colliderDistance, colliderFootprintContains, colliderPushOut, colliderTopY,
  convexHullXZ, pointInHullXZ, type ExternalCollider,
} from './external.ts'

export type EndEffectorId = 'handL' | 'handR' | 'footL' | 'footR'

/**
 * 意图目标的深拷贝（全部字段）。
 *
 * 拷贝而不是引用：片段采样、面板、求解器都拿得到同一份意图，一处改了另一处不该
 * 跟着变；而且必须**逐字段**带上骨盆 / 手型 / 平衡 / 接触（Phase 2/3 的意图字段），
 * 只拷 root + effectors + head 会把这些声明悄悄抹掉。
 *
 * ⚠ 2026-12-11 从 viewer.ts 搬来：片段（clips.ts）的端点采样原先只做浅拷贝
 * （`{ ...keys[0].targets }`），root / effectors / head 与关键帧**共享同一个对象**；
 * `lerpEffector` 的 `{ ...near }` 与 `out.pos = near.pos` 同样共享。回放时任何一处
 * 写入都会改掉片段本身，而 `expect(sampleClip(clip, 0)).toEqual(A)` 这种门禁又在
 * 拿「浅拷贝」和「原件」比，恒真。
 */
export function cloneTargets(t: PoseTargets): PoseTargets {
  const effectors: PoseTargets['effectors'] = {}
  for (const [k, v] of Object.entries(t.effectors)) {
    if (v === undefined) continue
    const e: EndEffectorTarget = { ...v }
    if (v.pos !== undefined) e.pos = { ...v.pos }
    if (v.forward !== undefined) e.forward = { ...v.forward }
    if (v.normal !== undefined) e.normal = { ...v.normal }
    if (v.upperDir !== undefined) e.upperDir = { ...v.upperDir }
    if (v.anchor !== undefined) e.anchor = { ...v.anchor }
    effectors[k as keyof PoseTargets['effectors']] = e
  }
  const out: PoseTargets = { root: { ...t.root }, effectors }
  if (t.head !== undefined) out.head = { ...t.head }
  if (t.pelvis !== undefined) out.pelvis = { ...t.pelvis }
  if (t.handShape !== undefined) out.handShape = { ...t.handShape }
  if (t.balance !== undefined) out.balance = t.balance
  if (t.contact !== undefined) out.contact = t.contact
  if (t.support !== undefined) out.support = [...t.support]
  if (t.comAccel !== undefined) out.comAccel = { ...t.comAccel }
  return out
}

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface EndEffectorTarget {
  /** 固定位置（模型空间，米）：腕（手）/ 踝（脚）的目标点。与 anchor 二选一。 */
  pos?: Vec3
  /**
   * 语义锚点：贴在某体段上（求解时按**当前几何**解析）。
   *
   * 锚点描述的是**接触点**（手掌的触点 / 脚掌的触点），不是腕或踝的位置 ——
   * 求解器会按身体尺寸（手长、掌厚、踝高）换算成腕/踝目标。
   * 这样「手搭在大腿上」与体型、腿长无关；写死坐标换个腿长就错位了。
   */
  anchor?: {
    /** 体段 id：leftThigh / rightThigh / leftShin / rightShin / torso。 */
    part: string
    /** 轴向参数 [0,1]（0 = 近根端，1 = 近远端）。 */
    t: number
    /** 径向偏角（度）：0 = 体段正上方，正 = 朝身体外侧。 */
    radialDeg: number
    /** 离面间隙（米，正 = 在表面外侧）。 */
    gapM: number
  }
  /** 指向前方（手：指尖方向；脚：脚尖方向）。缺省：锚点给出体段轴方向。 */
  forward?: Vec3
  /** 掌心 / 脚掌法向（缺省：锚点给出「贴向表面」的方向）。 */
  normal?: Vec3
  /** 踝的跖屈角（度，脚尖朝后用；跪坐 ≈52）。 */
  pitchDeg?: number
  /**
   * 肘的朝向提示（只给「倾向」，最终由物理在候选里挑一个不撞身体的）：
   *  · 'back'（默认）：肘朝后
   *  · 'out'：肘朝身体外侧（手搭大腿时用 —— 肘不外撇，前臂会插进肋骨）
   *  · 'up'：肘朝上（手举高时用）
   */
  poleHint?: 'back' | 'backOut' | 'out' | 'up'
  /**
   * **声明式上臂方向**（模型空间，肩→肘）：预设按解剖声明，肘位不再由求解器猜。
   *
   * 为什么加（2026-11-23）：跑者摆臂原来靠「手位 + pole 提示」让求解器反推肘位，
   * 而 pole 候选的横向分量（back 0.5 / backOut 0.6）与竖直成 ~30° → 上臂外展
   * 33°（实机实测 upper x ±0.51~0.57）= 肘像鸡翅膀张开，用户连报「扭曲」。
   * 更糟的是我曾把「已外展的解」当意图基准写回 forward（循环论证），把外展固化。
   * 声明式：作者给解剖值（上臂前/后下 25~35°、外展 6°），手位按几何自洽算出
   *   （肩 + 上臂长·上臂向 + 前臂长·前臂向），IK 解即声明值（pole = 上臂向时
   *   solveTwoBone 的上臂方向 = 声明值，几何自洽下逐位成立 ✓）。
   */
  upperDir?: Vec3
}

/** 目标解析结果：末端（腕/踝）的目标点 + 期望朝向。 */
interface ResolvedGoal {
  pos: THREE.Vector3
  forward: THREE.Vector3 | null
  normal: THREE.Vector3 | null
}

/**
 * 身体尺寸（从绑定姿态量出来，姿势无关）：
 *  · 腕→掌心沿手轴距离、手轴到掌心的垂距（掌厚）：手目标点要按它换算；
 *  · 踝离脚底的高度：脚目标点要按它换算。
 */
interface BodyMetrics {
  hand: { along: number; offset: number }
  foot: { height: number }
}

/** 意图层：一次姿势调整的全部高层输入（可序列化，进 ref.json）。 */
export interface PoseTargets {
  /** 根（骨盆）在模型空间的位置：x=0 居中，y=离地高度，z=前后。 */
  root: Vec3
  /** 各末端目标（模型空间，米）。缺省者不参与求解。 */
  effectors: Partial<Record<EndEffectorId, EndEffectorTarget>>
  /** 头部目标（模型空间，米）——驱动脊柱朝向。 */
  head?: Vec3
  /**
   * 骨盆旋转意图（度，issue 010 Phase 2 增量 3）。缺省 = 不声明，由求解器按两髋
   * 屈曲差自动给侧倾；声明了就在自动侧倾之上叠加。
   */
  pelvis?: { yawDeg?: number; rollDeg?: number; pitchDeg?: number }
  /**
   * 手型意图（issue 010 Phase 2 增量 4）。缺省时按末端类型给默认：锚在面上的手
   * （坐 / 跪的手搭大腿）摊平（指尖本来就贴面，再卷会扎进腿面），自由手给「放松」。
   */
  handShape?: { handL?: HandShape; handR?: HandShape }
  /**
   * 平衡模式（issue 010 Phase 3a）：
   *   · `'static'` = 质心必须落在支撑多边形内，否则平移根位把它拉回来；
   *   · `'off'`（缺省）= 不做平衡投影。
   *
   * ⚠ 缺省是 `'off'`：站立时平移骨盆确实能把质心拉回支撑多边形（门禁实测有效），
   * 但**被外部盒托住髋骨的姿势（坐姿）不能这么做** —— 该平衡的是躯干前倾，不是把
   * 屁股在椅子上滑动（实测 sit 预设手臂穿深 36mm、脚扎地 52mm）。坐姿的平衡要靠
   * 躯干 / 踝策略，属于 Phase 3b 的全身动力学；动态步态由 Phase 5 的 ZMP 判据接管。
   */
  balance?: 'static' | 'dynamic' | 'off'
  /**
   * 接触范围（issue 010 Phase 3c）：
   *   · `'body'`（缺省）= 全身接触：膝盖 / 臀 / 手 / 躯干任何体段陷进地面或外部盒，
   *     都把根位顶出来；
   *   · `'effector'` = 只管四个末端（手 / 脚）的粒子接触。
   *
   * 缺省是 `'body'`（2026-12-10 改）：把「末端目标在新根位下重投影」补齐之后实测是净收益
   * —— fuzz 基体 24 例：手臂链穿深 max 37.1 → 24.3mm、手穿深 10.8 → 5.2mm、下肢穿深
   * 47.1 → 41.1mm，落定率不变（24/24）；随机体型 12 例逐位不变。
   * 之前是 `'effector'` 缺省，那时全身接触会「顶飞」身体：根位被一路顶到 +46cm
   * （脚的目标钉在地上，顶根位救不了它 ⇒ 修正量只增不减就棘轮了），手跟着大腿被拽进
   * 身体（177.8mm）。现在三件事都补上了：
   *   ① 落地集合**剔掉足部顶点**（足入地由脚自己的地面钳制 + 累积抬升负责）；
   *   ② 根位修正**限速 + 双向**（顶过头会放回去，不再棘轮）；
   *   ③ 末端目标在**新根位下重投影**（地面抬升累积器 + 腿链投影的持久偏移）。
   */
  contact?: 'effector' | 'body'
  /**
   * **支撑声明**（issue 010 Phase 3 的意图层扩展）：这一帧哪些部位在承重。
   *
   *   · `'footL'` / `'footR'`：该脚踩在地上（脚掌四角进支撑多边形）；
   *   · `'hip'`：髋骨被外部碰撞体托住（座面 / 凳面顶进支撑多边形）；
   *   · `'handL'` / `'handR'`：手撑着（手的位置进支撑多边形）。
   *
   * 缺省 = **双脚都算**（与旧版逐位一致）。为什么要有：摆动腿、抬起的脚、单脚站立
   * 都不是支撑，但旧口径一律把双脚都算进支撑多边形 ⇒ 质心裕度被**高估**，
   * 「质心落在支撑多边形内」这条门禁对单脚姿势形同虚设。
   */
  support?: Array<'footL' | 'footR' | 'hip' | 'handL' | 'handR'>
  /**
   * 质心的水平加速度（m/s²，模型空间），`balance: 'dynamic'` 时用。
   *
   * 步态是**动态平衡**：质心本来就跑到支撑多边形外（倒立摆），该落进支撑多边形的是
   * **ZMP**（零力矩点）= 质心 − (质心高 / g)·质心水平加速度。片段层按相邻帧的根位
   * 二阶差分给出这个量（静态姿势没有它，缺省 0）。
   */
  comAccel?: Vec3
}

/** 求解器需要的宿主能力（viewer / 测试夹具各自实现一份）。 */
export interface SolverHost {
  /** 骨架绑定（骨、restLocal、zSign）。 */
  binding: RigBinding
  /**
   * 应用姿势（模型空间）并返回**指定顶点**的蒙皮后位置（xyz 连续）。
   *
   * 只蒙皮需要的顶点（碰撞探针，几十个）——全身蒙皮 1.9 万顶点 × 240 子步要好几秒，
   * 拖拽根本跟不动。
   */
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
  /** 全身落地点候选顶点（issue 010 Phase 3c；未知返回空数组）。 */
  groundVerts(): number[]
  /** 体型决定的质量属性（issue 010 Phase 3a；未知返回 null ⇒ 用标准成年人的默认量）。 */
  bodyMass(): BodyMass | null
  /** 体型决定的能力（力矩上限 / 活动度 / 平衡裕度；未知返回 null ⇒ 标准成年人）。 */
  capability(): Capability | null
  /** 骨的世界位置（模型空间）。 */
  boneAt(name: string): THREE.Vector3
  /** 骨的父骨世界朝向（局部欧拉要用）。 */
  boneParentQuat(name: string): THREE.Quaternion
  /** 骨自身的世界朝向（锚点的解剖正面要用；宿主给不出就返回 undefined）。 */
  boneQuat(name: string): THREE.Quaternion | undefined
  /** 末端碰撞探针的顶点索引（少量：掌心 + 指尖 / 脚掌）。 */
  effectorProbes(id: EndEffectorId): number[]
  /**
   * 一侧腿的**表面顶点**（大腿 + 小腿；不含足），用于腿间接触测量。
   *
   * 为什么不复用腿链投影的轴点：见 `LEG_CONTACT` 的实测记录 —— 轴点量不到「两段
   * 粗肢体互相压」。宿主没给就返回空数组（退化为只有轴点口径）。
   */
  legProbes(side: 'Left' | 'Right'): number[]
  /**
   * 一只脚的**趾**顶点（由趾骨主导）。趾关节的接触判据量的是「趾放平时这些顶点的最低点」
   * （见 `toesInContact`）。
   * 宿主给不出就不做趾关节（趾跟着脚走）。
   */
  toeProbes?(id: 'footL' | 'footR'): number[]
  /**
   * 末端的**整块体积顶点**（手 = 全部手指/手掌顶点）。
   *
   * 与 effectorProbes 的区别：探针是「掌心 + 指尖」几个点，用于探接触；
   * 体积顶点用于算手的**外形包络**（凸包角点）—— 只用探针会漏掉掌缘角点
   * （walk 实测右手指尖入腿 53mm，探针只判 5mm）✓。
   */
  effectorVolumeVerts(id: EndEffectorId): number[]
  /**
   * 体段球云（issue 009 Phase 1）：运行时碰撞的**单一事实源**。
   *
   * 球从形变网格自动导出（每体段 k-means 聚类，球心 = 最刚顶点的蒙皮位置、
   * 半径 = 绑定 p90），渲染成什么样碰撞就是什么样 —— 旧解析代理与网格双源
   * 手工同步的全部口径补丁（双收缩、锁骨补录、SAFE 1.5cm）就此删除 ✓。
   * 体型 morph 后 host.rebind 重测，球云自动跟上新体型 ✓。
   */
  cloudVerts(): number[]
  cloud(): BodyCloud
  /**
   * 语义锚点用的**整段**解析代理（leftThigh / rightThigh / leftShin / rightShin / torso）。
   *
   * 锚点要的是「沿轴量表面」（surfaceAlong），保留解析形式；碰撞本体走球云 ✓。
   */
  anchorSegment(name: string): EllipsoidSegment | undefined
  /** 手部静息系（掌心法向 + 手轴），用于把掌心摆到目标朝向上。 */
  restHandFrame(side: 'Left' | 'Right'): HandFrame
  /**
   * 骨名 → **绑定姿态的世界朝向**（常量）。
   *
   * 腕的局部旋转要乘它（手骨朝向 ↔ 手部解剖系之间有绑定姿态的固定偏移；
   * 漏掉则手臂离开绑定姿态时腕的世界朝向整体错位 —— 掌心翻体外）。
   */
  restBoneQuat(name: string): THREE.Quaternion | undefined
  /**
   * 手部尺寸：腕→掌心沿手轴的距离（along）、掌面到手轴的距离（offset ≈ 掌厚）。
   *
   * 语义锚点描述的是**接触点**（掌面触点），要换算成腕的位置就得知道这两个量 ✓。
   * 由宿主按网格量（手掌区域取沿手轴 25%~60% 的顶点）✓ —— 不能拿「离腕 45% 最远的
   * 顶点」当掌心：这个模型的手指是张开的，最远顶点落在指尖，掌心会被算到手掌外 ✗。
   */
  handMetrics(side: 'Left' | 'Right'): { along: number; offset: number }
  /**
   * 手臂在轴向位置 `tFrac` 处的半径（米，该处角向剖面的最大值）。
   *
   * 碰撞云里没有手臂段，链净空必须自己减半径（issue 010 Phase 3b 余项②）。
   */
  armRadiusAt(side: 'Left' | 'Right', seg: 'upper' | 'fore', tFrac: number): number
  /** 绑定姿态顶点位置（模型空间；引擎适配层做贴体碰撞球用；宿主给不出返回 null）。 */
  bindVertexAt?(i: number): { x: number; y: number; z: number } | null
  /**
   * 网格级自碰撞窄相（issue 010 Phase 3 前置；可选）。给不出（返回 null）时求解器
   * 退回纯代理口径，行为不变。
   */
  selfContact?(): MeshSelfContact | null
}

export interface SolverConfig {
  /** 重力加速度（模型空间，m/s²，y 向下为负）。 */
  gravity: number
  /** 固定子步长（秒）。 */
  dt: number
  /** 单次 step() 的子步数上限。 */
  substepsPerStep: number
  /** settle() 的子步上限。 */
  maxSubsteps: number
  /** 落定判据：单子步关节变化上限（弧度）。0.01°/子步 ≈ 1.2°/s，肉眼静止。 */
  settleJointDelta: number
  /** 地面高度（模型空间，米）。 */
  groundY: number
  /**
   * 解剖两骨 IK（issue 010 Phase 2）：
   *   'off' = 最短弧骨朝向（旧行为）；
   *   'arm' = 手臂走 swing-twist + 纯铰链；
   *   'all' = 腿也走（髋 twist 只有 ±45°，骨盆 6-DOF 到位前部分姿势会被夹住）。
   */
  anatomicalIk: 'off' | 'arm' | 'all'
  /**
   * 手臂链接触解析（issue 010 Phase 3b）：肘位穿模时绕「肩→腕」轴扫 swivel 取更空的肘位。
   * 关掉只用于门禁对拍（证明它确实在起作用）。
   */
  armContact: boolean
  /**
   * 网格级自碰撞窄相（issue 010 Phase 3 前置）。宿主给不出 `selfContact()` 时本项无效。
   * 关掉只用于门禁对拍（证明它确实在起作用）。
   */
  meshContact: boolean
  /**
   * 锚定手的肘位让位（issue 010 Phase 3）：按**实际**网格读数搜索偏角（见
   * `updateAnchoredRelief`）。默认开；关掉只用于门禁对拍。宿主给不出窄相时本项无效。
   */
  meshAnchored: boolean
  /**
   * 躯干让位（issue 010 Phase 3）：手臂链穿进躯干 / 头时，按**网格**口径评估脊柱侧弯 /
   * 扭转的让位候选。默认开（宿主给不出 `trialPose()` 时无效）。
   */
  trunkYield: boolean
  /**
   * 锚定手的外推（issue 010 Phase 3）：手 / 前臂按真网格读数仍陷在体段里时，把锚定手的
   * 目标沿穿模点的外推方向顶出去（见 `updateAnchorPush`）。默认开；关掉只用于门禁对拍。
   */
  anchorPush: boolean
  /**
   * 趾关节（MTP，issue 010 Phase 2）：脚跟抬起而前脚掌还在支撑面上时，趾留在面上。
   * 默认开；关掉只用于门禁对拍。宿主给不出 `toeProbes()` 时本项无效（趾跟着脚走）。
   */
  toeJoint: boolean
  /**
   * 静态力矩上限（issue 010 Phase 3 余项）：肢体**悬空**时，维持它需要的力矩（远端体段链
   * 质量 × g × 水平力臂）超过这个体型的力矩上限，就把整条肢体绕近端关节朝下转到刚好撑得住
   * 的角度（见 `applyStrengthLimit`）。默认关；关掉时行为与旧版逐位一致。
   */
  strengthLimit: boolean
  /**
   * 支撑面可用的摩擦系数（issue 010 Phase 3 余项「摩擦」）：`debugFriction()` 拿它判
   * 「这个姿势撑不撑得住」。只用于读数，不改姿势。缺省 0.6（鞋底对干燥地面约 0.5~0.8）。
   */
  friction: number
}

/**
 * 两骨链的静息偏移（近端关节骨 → 远端关节骨，模型空间，米）。
 *
 * ⚠ 不能用 `restLocal`（子骨相对**父骨**的局部位移）：官方骨架在关节之间插了扭转骨
 *   （大腿 = UpLeg → UpLegTwist → Leg，小腿 / 上臂 / 前臂同理），`restLocal(kneeL)`
 *   只是大腿的**后半段** ⇒ IK 把骨长算成一半 ⇒ 目标被判「够不着」⇒ 腿被拉直，
 *   而真实骨骼是全长（实测坐姿大腿下垂 38°、踝扎到地面以下 16cm）✗。
 *   绑定姿态下所有骨的局部旋转都是单位阵，所以模型空间的静息位移就等于父骨局部系
 *   里的偏移向量 ✓（morph 后随 rebindRig 刷新）。
 */
function chainOffset(binding: RigBinding, from: JointName, to: JointName): THREE.Vector3 {
  const a = binding.restWorld.get(from)
  const b = binding.restWorld.get(to)
  if (a === undefined || b === undefined) return new THREE.Vector3()
  return b.clone().sub(a)
}

/** 支撑面摩擦读数（`debugFriction()`）。 */
export interface FrictionReading {
  /** 各支撑点所在支撑面的倾角（度）与外法向（平地 = 0）。 */
  surfaces: Array<{ tiltDeg: number; normal: THREE.Vector3 }>
  /** 需要的摩擦系数：单一支撑面 = tan(倾角)；多面时取最陡那个（保守上界）。 */
  mu: number
  /** 各支撑点不在同一面上：真值在 0 与 `mu` 之间。 */
  mixed: boolean
  /** 假定可用的摩擦系数（`cfg.friction`）。 */
  muLimit: number
  /** `mu ≤ muLimit`：这个姿势在给定摩擦下撑得住。 */
  feasible: boolean
}

export const DEFAULT_SOLVER_CONFIG: SolverConfig = {
  gravity: 9.81,
  dt: 1 / 120,
  substepsPerStep: 8,
  // 子步预算（落定上限）。⚠ 2026-12-10 从 240 提到 480：能力接进宿主后，弱体型的
  // 关节角速度被力矩上限夹住（jointStepCap = ω·sqrt(力矩比)），同一个目标要多花
  // 1/sqrt(比) 倍的子步才能到位 —— 最弱档（比值夹到 0.3）要 240/sqrt(0.3) ≈ 438。
  // 预算不够时求解器如实报「未落定」，但那不是物理结论，只是没给够时间。
  // 落定的用例在 isSettled 时就 break，所以这个上限只影响本来就不落定的用例。
  maxSubsteps: 480,
  settleJointDelta: (0.01 * Math.PI) / 180,
  groundY: 0,
  anatomicalIk: 'all',
  armContact: true,
  meshContact: true,
  meshAnchored: true,
  trunkYield: true,
  anchorPush: true,
  toeJoint: true,
  strengthLimit: false,
  friction: 0.6,
}

/**
 * 肘的候选朝向（相对身体左侧为正的横向分量在下面按侧别取符号）。
 *
 * 为什么要有候选：肘在两骨 IK 里是**欠定**的自由度（手的位置定了，肘可以绕手臂轴转）。
 * 写死一个 pole 就会在某些姿势里把前臂插进肋骨（实测坐姿 12.6mm）——
 * 所以让物理来挑：候选逐个解 IK，看肘与前臂中点离躯干/腿多远，取最空的 ✓。
 */
/** 换肘朝向要领先多少（米）才换：防抖用。 */
const POLE_SWITCH_MARGIN = 0.03
/**
 * 骨盆段（碰撞云里的 `torsoLower`）：**腿的查询一律排除它**。
 *
 * 为什么（2026-12-08 实测）：骨盆段补齐之后（此前骨盆整段不在碰撞云里，hips 主导的
 * 104 个顶点里 73 个离云 > 20mm），大腿近端按解剖本来就在骨盆段的范围里（髋关节
 * 铰接），小腿中段 / 膝在屈髋时也贴着它。腿的查询（脚目标投影、腿链投影、脚探针接触）
 * 一旦把它算进去，就会每子步把脚目标往外推 3cm、累积到 15cm，与意图对顶 → 永不落定
 * （实测基体 24 例里 4 例不落定）。髋关节的活动度由解剖限位管，腿 vs 躯干的穿深由
 * 真网格审计把关（`groupPenetration`），这里不重复管 ✓。
 * **手臂 / 手照常把骨盆当障碍**（手插进骨盆是真穿模）✓。
 */
const PELVIS_PART = 'torsoLower'
/**
 * 链节目标投影的施密特触发器（米）：穿深 < `enterM` 才推；推过之后净空要到
 * `releaseM` 才允许衰减。
 *
 * 释放带要宽（2026-12-09 实测）：原来「≥ −6mm 就衰减」在链贴着身体的位置形成极限环
 *（推 3cm → 清空 → 衰减 15% → 又穿 → 再推；体型 case-4 的手 goal 偏移在 24~122mm
 * 之间来回摆、肩关节每子步跳 250°+、永不落定）。释放带放到 +2cm 之后，偏移停在
 * 「刚好推出去」的位置不再回弹 ✓。
 */
const CHAIN_PROJECT = { enterM: -0.006, releaseM: 0.02 } as const
/**
 * 手接触修正的施密特触发器（米）与链节投影同口径：实际摆位下手的探针陷进身体才推
 * （< `enterM`），净空到 `releaseM` 才允许衰减（释放带放宽到 +2cm，否则贴着身体的
 * 位置会形成极限环，见 CHAIN_PROJECT 的实测记录）。
 */
/** 网格链节投影的参数（米 / 子步）。 */
const MESH_CHAIN = {
  /** 链的网格穿深超过它、而代理说没穿时，由网格接管推手目标。 */
  enterM: 0.006,
  /** 推完链的网格穿深比推之前差这么多就退回。 */
  worseM: 0.005,
  /**
   * 退回之后多少个子步内不再用网格信号；每被退回一次翻倍，封顶到子步预算
   *（= 这一次求解里这只手不再用网格链节投影）。实测第一版固定 40 子步：推、退每
   * 43 个子步一轮，23 例永不落定（落定 77/100）。
   */
  blockSubsteps: 40,
  /** 推完之后连续几个子步复查（目标偏移要过一个子步才反映到链上）。 */
  recheckSubsteps: 2,
  /** 再推一次的前提：链的网格穿深比上一次推的时候至少变小这么多（改善即收）。 */
  improveM: 0.001,
  /** 试探收回的步长（米）。 */
  trialPullM: 0.001,
  /** 每隔几个子步量一次（两侧错开）。 */
  everySubsteps: 3,
} as const
/** 网格手接触的链否决参数（米 / 子步）。 */
const MESH_HAND = {
  /** 推手之后链的网格穿深比推之前差这么多就退回。 */
  chainWorseM: 0.005,
  /** 退回之后多少个子步内不再用网格信号（防「推—退」来回摆）。 */
  blockSubsteps: 40,
} as const
/**
 * 锚定手肘位让位的参数（米 / 弧度 / 次）。目标值与躯干让位同一口径：
 * max(链穿深, 手穿深 − `handTolM`)，按**实际**网格读数爬山（见 `updateAnchoredRelief`）。
 */
const ANCHOR_RELIEF = {
  /** 实际目标值超过它才动肘。 */
  enterM: 0.006,
  /** 探一步之后要领先这么多才留下（防抖）。 */
  betterM: 0.003,
  /** 探完之后的实际值比见过的最好值差这么多，就重新探（姿势因躯干让位等变了）。 */
  worseM: 0.003,
  /** 一次探多少（弧度）；也是单子步的限速。 */
  stepRad: (20 * Math.PI) / 180,
  /** 偏角总量上限（弧度）。 */
  maxRad: (100 * Math.PI) / 180,
  /** 一轮搜索探的偏角（相对基线，度）：由近及远、正负交替。 */
  sweepDeg: [20, -20, 40, -40, 60, -60, 80, -80],
  /** 最多探几轮（第一轮没解决、姿势又变了，再给一轮）。 */
  maxRounds: 2,
  /** 前几个子步不探（根位 / 躯干还在大幅过渡）。 */
  warmup: 8,
  /**
   * **手**穿深容差（米）：锚点按解析代理量表面，审计按真网格量，两者差 5~12mm ——
   * 手「贴在锚点体段上」在网格口径上会读成几毫米到十几毫米的穿深。超过它才算真穿
   * （手扎进别的体段）。
   */
  handTolM: 0.006,
  /**
   * 手的陷深在比较里的权重：比较用 `主项 + handWeight × 手穿深`，主项仍是
   * max(链穿深, 手穿深 − 容差)。权重小 ⇒ 链穿深主导；同分时候选里手陷得浅的胜出
   * （实测 36 组 case-18：链 4.2 → 0.0mm、手 1.6 → 11.0mm，主项只差 0.8mm，不加
   * 这一项就选了个手陷得更深的）。
   */
  handWeight: 0.5,
} as const

/** 锚定手肘位让位的搜索状态（每侧一份）。 */
interface AnchorReliefState {
  phase: 'idle' | 'move' | 'judge' | 'settle' | 'done'
  /** 还没探过的偏角（绝对值，由近及远、正负交替）。 */
  queue: number[]
  /** 基线偏角与基线目标值。 */
  from: number
  base: number
  /** 探到的最好偏角与它的目标值。 */
  bestAng: number
  bestScore: number
  /** 落定在最好偏角之后的对照值（姿势因躯干让位等变了就再探一轮）。 */
  best: number
  /** 探过几轮（预算）。 */
  rounds: number
  /** 搜索期间冻结的基准 pole（`chooseArmPole` 换候选会让「同一个偏角」解出另一个姿势）。 */
  pole: THREE.Vector3 | null
}

function freshAnchorRelief(): AnchorReliefState {
  return {
    phase: 'idle', queue: [], from: 0, base: 0, bestAng: 0, bestScore: 0, best: Infinity, rounds: 0, pole: null,
  }
}

/**
 * 锚定手外推的参数（米 / 子步；见 `updateAnchorPush`）。
 *
 * 锚点按解析代理（椭圆柱云）定位，审计按真网格量：手「贴在锚点体段上」在网格口径上会
 * 读成 5~12mm 的穿深（实测 100 组 case-22 手 10.3mm、case-52 手 12.8mm，都穿在指尖）。
 * 前臂还会另外穿过别处（case-70 靠腕处陷躯干 19.4mm、case-19 前臂中段 29.5mm）。所以
 * 锚定目标也要按真网格读数往外顶：沿**穿模点的外推方向**（体段轴心 → 顶点），不是锚点
 * 径向（实测 case-19 沿锚点径向抬 30mm 只从 29.5 降到 26.2mm，两个方向夹角大）。
 */
const ANCHOR_PUSH = {
  /** 间隙小于 −`enterM` 才推（贴面时网格读数有几个毫米的负值属正常）。 */
  enterM: 0.004,
  /** 推的目标：把间隙拉到 −`targetM`（留一点贴面，不追求 0）。 */
  targetM: 0.001,
  /** 间隙大于 `releaseM` 才把偏移往回收（施密特触发，中间不动 ⇒ 不抖）。 */
  releaseM: 0.006,
  /** 单子步最多推多少。 */
  maxStepM: 0.004,
  /** 单子步最多收多少。 */
  maxReleaseM: 0.001,
  /** 推的增益（< 1：目标挪 1mm，间隙改善不到 1mm）。 */
  gain: 0.7,
  /** 小于它的推不动（噪声量级）。 */
  minStepM: 0.0005,
  /** 偏移总量上限。 */
  maxM: 0.05,
  /** 前几个子步不推（根位 / 躯干还在大幅过渡）。 */
  warmup: 8,
} as const

/**
 * 趾关节（MTP）的量程与接触判据（弧度 / 米；见 `solveIk` 里的趾关节段）。
 *
 * 脚跟抬起而前脚掌还在支撑面上时，趾留在面上（MTP 背屈）；脚掌本来就贴地（踝按
 * 「脚掌贴地」规则解）或趾不在面上（摆动腿）时，趾跟着脚走。
 */
const TOE_HINGE = ANATOMY_LIMITS.toesL!.hinge!
const TOE_JOINT = {
  /** 背屈上限（趾相对足背上翘；解剖表里是铰链的反半球量程）。 */
  dorsiMaxRad: (TOE_HINGE.antiMaxDeg * Math.PI) / 180,
  /** 跖屈上限（趾相对足底下扣；解剖表里是铰链的屈曲侧量程）。 */
  plantarMaxRad: (TOE_HINGE.maxDeg * Math.PI) / 180,
  /** 趾放平时（跟着足骨走）的最低点离支撑面不超过这么多才算「趾在面上」。 */
  contactM: 0.015,
  /**
   * 已经在面上之后，放回要等这个最低点离面超过这么多（施密特滞回）。
   *
   * 判据**不能**读当前姿势的趾顶点：趾一背屈趾尖就抬起来，抬起来又判成「不在面上」，
   * 下一子步放平又贴回地面，趾角每子步翻一次永不落定（2026-12-15 实测：walk 片段
   * 第 161 帧 `toesR` 每子步跳 60°）。判据读的是「趾放平时」的最低点，只取决于足骨
   * 的位姿，与趾角无关。
   */
  releaseM: 0.021,
} as const

/**
 * 躯干让位的参数（米 / 弧度 / 子步）。
 *
 * v2（代理口径）撤回的教训：让位能挣到的净空只有几毫米，而代理与真网格有 ±8mm 的方向性
 * 偏差，「代理说变好、网格说变差」是必然的。v3 的候选评估整条链都走真网格（`trialPose`
 * 把候选脊柱摆上去 → 刷新目标面 → 两侧手臂按锁骨节律与当前肘位重解 → `armDepth`）。
 */
const TRUNK_YIELD = {
  /** 网格目标值超过它才评估候选（米）。 */
  enterM: 0.006,
  /** 候选要比当前领先这么多才采纳（防抖）。 */
  betterM: 0.003,
  /** 让位之后**实际**姿势的真网格目标值比让位前差这么多，就退回让位前的量并上锁。 */
  worseM: 0.003,
  /** 候选的探测步长（弧度）。 */
  probeRad: (3 * Math.PI) / 180,
  /** 单子步最多挪多少（弧度）：持久状态，限速防正反馈。 */
  maxStepRad: (1.5 * Math.PI) / 180,
  /** 总量上限（解剖上限由 `clampAnatomyAll` 兜底，这里更保守）。 */
  maxRollRad: (12 * Math.PI) / 180,
  maxYawRad: (14 * Math.PI) / 180,
  /** 需求消失后每子步慢收多少（弧度）。 */
  relaxPerSubstepRad: (0.2 * Math.PI) / 180,
  /** 不许原路折返的窗口（子步）。比肘位的 24 长：让位量两个方向来回换会一直动、落不了定。 */
  flipWindow: 60,
  /**
   * 两次评估之间至少隔几个子步（每次 5 个候选 × 两侧手臂，约 60ms，必须有节拍）。
   *
   * 候选只在「其余修正已经静下来」（不带状态的修正没动、关节变化够得上落定判据）的
   * 那个子步末尾评估 —— 也就是求解器**本来就要宣布落定**的那一刻。
   *
   * 教训（36 组门禁 case-26）：在**过渡姿势**上评估会让让位锁进一个更差的终态 ——
   * 子步 5 时实际穿深 32.1mm（落定后是 16.0mm），试摆说能降，于是让位定在 −3°，
   * 落定时硬接触 24.6mm、手 7.4mm，比不让位差 8.6mm；安全阀看不出来（让位之后实际值
   * 从没低于让位前的对照）。
   */
  everySubsteps: 3,
  /** 一次求解里最多评估这么多次。 */
  maxScans: 8,
} as const
const HAND_CONTACT = {
  enterM: -0.006,
  releaseM: 0.02,
  /** 单子步最多推多少（米）。 */
  stepM: 0.02,
  /** 总量封顶（米）。 */
  maxM: 0.15,
  /** 清空后的衰减比例（留残余，避免在边界上来回跳）。 */
  decay: 0.85,
} as const
/**
 * 腿间接触修正的施密特触发器（米），与手接触同口径。
 *
 * 腿与**对侧**腿是骨对骨的硬接触：两条腿不能互相穿过。2026-12-11 实测（随机体型
 * fuzz）：脚目标跨过中线时两侧大腿互相陷进 33mm，小腿陷进对侧大腿 51.5mm，而
 * `projectFootGoal` 的腿链投影**量不到** —— 它量的是大腿 / 膝 / 小腿的**轴点**，
 * 轴点离对侧腿的代理表面还有 5~8mm 净空（没到 −8mm 的触发线），而皮肤表面早已
 * 重叠 3~5cm。轴点对轴点这种量法对「两段粗肢体互相压」天生迟钝，必须量表面。
 */
/** 腹股沟区半径（米）：大腿近端离髋关节这么近的皮肤不参与腿间接触（与审计同口径）。 */
const HIP_ZONE_M = 0.12
const LEG_CONTACT = {
  /**
   * 陷进对侧腿超过这么多才推（米）。
   *
   * ⚠ −6mm → **−3mm**（2026-12-13）：大腿内侧的碰撞云比真网格瘦 2~3mm（与手判据
   * 保真度同源），云口径 −6mm 时真网格已经压进去 8mm（实测随机体型 case-1：8.02mm，
   * 门禁 8mm）。判据改成「云口径留 3mm 正净空」把这段误差吃掉。
   */
  enterM: -0.003,
  /** 试探收回的步长下限（米 / 子步）。 */
  trialPullM: 0.001,
  /** 试探收回的步长上限（米 / 子步）：净空很富余时快步收。 */
  trialPullMaxM: 0.008,
  /** 推过之后多少个子步内不再试探收回（防推 / 收交替抖动）。 */
  pullBlockSubsteps: 120,
  /** 单子步最多推多少（米）。 */
  stepM: 0.02,
  /** 总量封顶（米）。 */
  maxM: 0.15,
  /** 比例增益（推与收同用）：回路增益必须 < 1 才收敛。 */
  gain: 0.5,
} as const
/** 腿侧查询的排除谓词：同侧腿段 + 骨盆段。 */
const legExclude = (side: 'Left' | 'Right'): ((part: string) => boolean) => {
  const prefix = side === 'Left' ? 'left' : 'right'
  return (part: string): boolean => part.startsWith(prefix) || part === PELVIS_PART
}
/** 锚定手的「前臂同向」打分差多少才换肘（无量纲，防抖用）。 */
const POLE_ALIGN_MARGIN = 0.02
/**
 * 换肘位后多少个子步内不许换回刚离开的那个（防两个候选交替领先造成的 2 周期翻转）。
 * 24 子步 = 0.2s（dt = 1/120）：比一次落定所需时间短得多，不会压住该换的肘位。
 */
const POLE_FLIP_WINDOW = 24
/**
 * 一次求解里每侧最多换几次肘候选（2026-12-14 实测 case-23：候选表有 4 个方向，
 * 「刚离开的那个不许立刻换回去」只挡 2 周期，3 个候选轮着换是 3 周期 —— 每子步都
 * 记一次 `stateMoved`，永不落定）。换够这么多次说明肘位景观本身在转圈：锁住当前候选，
 * 让求解器落定（宁可停在一个次优肘位，也比永不落定强）。
 */
const POLE_MAX_SWITCHES = 6
/** 手臂 swivel 偏角不许原路折返的窗口（子步）。与 pole 的翻转窗口同量级。 */
const ARM_SWIVEL_FLIP_WINDOW = 24

/**
 * 手臂链接触解析（issue 010 Phase 3b）：绕「肩→腕」轴扫肘位（swivel）。
 *
 * · `scanSteps`：单侧扫描步数（正负各扫一遍，循环到 2×）；
 * · `maxRad`：最大扫角（π = 整圈）；
 * · `switchMarginM`：新肘位要领先这么多净空才换（防抖）；
 * · `goodEnoughM`：链净空达到它就算「链解开了」（手判据只在这个档位上做平局裁剪）；
 * · `minClearM`：净空低于它才扫（球云并不处处比网格胖，留点余量）。
 *
 * ⚠ 链优先：手朝向默认顺前臂，换肘位会带着手转，而目标投影与指尖避让是在旧肘位下算的，
 * 所以手判据**只能做平局裁剪、不能否决链的修复**（当硬约束实测会把解析器整个废掉：
 * 贴胸链 7.9 → 14.4mm、体型 case-4 链 23.3 → 40.1mm）。手的穿深仍要靠「新肘位下重跑投影」
 * 解决，那会把「手朝向 → 目标 → 肘位」的反馈环接回来，记为后续项。
 */
export const ARM_CONTACT = {
  scanSteps: 24,
  maxRad: Math.PI,
  /**
   * 三个阈值都是**半径口径**（手臂表面到身体面的距离）：净空低于 `minClearM` 才扫、
   * 新肘位要领先 `switchMarginM` 才换、扫到 `goodEnoughM` 早停。
   * 半径口径比轴口径小一个手臂粗细（3~5cm），阈值相应下调（轴口径时是 20 / 10 / 30mm）。
   */
  switchMarginM: 0.01,
  goodEnoughM: 0.02,
  minClearM: 0.005,
  /** 单子步最多转多少（弧度）：偏角是持久状态，限速防正反馈（2026-12-09）。 */
  maxRateRad: (20 * Math.PI) / 180,
  /**
   * 「手不许变差」的容忍（米）：新肘位下手的净空不得比当前肘位低超过这么多。
   *
   * 手朝向默认顺前臂 ⇒ 换肘位会带着手转，链让开了手可能反而扎进去（Phase 3b 余项②）。
   * 5mm 盖住判据自身的噪声（静态手形状与活体手形状实测差 ≤ 2.7mm）✓。
   */
  handTolM: 0.005,
}


/**
 * 体段表面在某截面角处的**切向**（沿轴向）：手搭在上面时顺着它走。
 *
 * 取法：同一截面角上取 t±ε 两个表面点，差向即切向 ✓。肢体是锥形（大腿近膝更细），
 * 顶面沿长度下沉，切向自带坡度 → 手掌能平贴在面上、掌根不抬、指尖不扎 ✓。
 * 退化（代理没有表面点）时回退到段轴 ✓。
 */
function surfaceTangent(seg: EllipsoidSegment, t: number, dir: THREE.Vector3): THREE.Vector3 {
  const axis = seg.b.clone().sub(seg.a)
  const fallback = axis.lengthSq() > 1e-12 ? axis.normalize() : new THREE.Vector3(0, 0, 1)
  const eps = 0.02
  const p0 = seg.surfaceAlong(Math.max(0, t - eps), dir)
  const p1 = seg.surfaceAlong(Math.min(1, t + eps), dir)
  if (p0 === null || p1 === null) return fallback
  const tan = p1.point.clone().sub(p0.point)
  if (tan.lengthSq() < 1e-10) return fallback
  tan.normalize()
  // 方向朝段的远端（指尖朝膝 / 朝下）✓
  if (tan.dot(fallback) < 0) tan.negate()
  return tan
}

// pole 候选 ≈ **绑定姿态的上臂方向**（外下，z 分量小）：肘该在肩下是解剖事实
//（2026-11-19 实测 run 双肘 dy≈0、上臂水平外展 90°），但纯世界向下的 pole 会把
// 紧张臂（a-pose，链松弛仅 3cm）的肘也拉向后 → 前臂为够到原手位前折 44°，
// 手顺前臂 → 整条臂看着像腕折（用户多轮截图的真身）。近似绑定上臂方向时：
// 紧张臂肘 ≈ 绑定位 ✓，松弛臂（run）肘垂到肩下 ✓，'up' 保留（叉腰类）。
/** 腿的 IK pole：膝盖永远朝前（不反关节，与 solveIk 的腿段同一口径 ✓）。 */
const LEG_POLE = new THREE.Vector3(0, 0, 1).normalize()

/** 绑定姿态近乎伸直时的屈曲方向提示：前臂屈曲往 +z（体前），小腿屈曲往 −z（体后）。 */
const ARM_FLEX_DIR = new THREE.Vector3(0, 0, 1)
const LEG_FLEX_DIR = new THREE.Vector3(0, 0, -1)

const POLE_CANDIDATES: readonly { key: string; dir: [number, number, number] }[] = [
  { key: 'back', dir: [0.5, -0.85, -0.15] },
  { key: 'out', dir: [1, -0.85, -0.1] },
  { key: 'backOut', dir: [0.6, -0.75, -0.6] },
  { key: 'up', dir: [0.3, 0.9, -0.4] },
]

/** 关节限位（解剖范围）：超限的目标被夹回可达域，而不是报错。 */
export const JOINT_LIMITS = {
  /** 肘屈曲上限（度）：过伸超过 5° 就是反关节。 */
  elbowFlexMaxDeg: 150,
  /**
   * 膝屈曲上限（度）。
   *
   * 跪坐（正坐）对 THIS 体型的实测需求是 ~158°：大腿前下 33° 时大腿-小腿
   * 内夹角只剩 22°（2026-11-19 实测：155° 的可达域夹取会把跪坐的踝目标沿
   * 髋→踝方向推低 20mm，脚底跟着沉进地里，调目标常数治不了 —— 夹取只保证
   * 距离下限、方向不变）。159° 给正坐留 7mm 距离余量，同时离反折（180°）
   * 还很远 ✓。深蹲/跪姿拖拽也被此上限兜住。
   */
  kneeFlexMaxDeg: 159,
  /** 踝跖屈上限（度）。 */
  anklePlantarMaxDeg: 60,
  /** 踝背屈上限（度）。 */
  ankleDorsiflexMaxDeg: 45,
}

/**
 * 腕的解剖区间：**掌屈/背伸**与**尺桡偏折**是两个独立自由度，要分开限。
 *
 * 人腕：掌屈 ~80°、背伸 ~70°、尺桡偏 ~30°。
 *
 * ⚠ 之前夹的是「前臂轴 ↔ 手轴」的**总夹角**（40°）：手掌平贴在面上时，
 * 前臂与手之间本来就有几十度的横向偏折，总夹角把偏折算成了腕屈 → 背伸被夹 →
 * 掌翘起来、指尖扎进腿面（实测 sit 指尖入腿 50mm、kneel 入腿 13mm）。
 * 分开夹之后：坐姿要的是背伸 33° + 偏折 21°，都在解剖范围内 ✓。
 */
export const WRIST_LIMITS = {
  /** 掌屈上限（度）：手向掌侧折（超过就摊成一把耙子，实机像折断）。 */
  flexionMaxDeg: 40,
  /** 背伸上限（度）：手向背侧折（手掌平贴在面上时需要的正是这个角度）。 */
  extensionMaxDeg: 70,
  /** 尺/桡偏折上限（度）：手在额状面内偏向小指侧/拇指侧。 */
  deviationMaxDeg: 40,
  /**
   * 腕**总折角**上限（度）：前臂轴 ↔ 手轴的总夹角，per-axis 上限的组合兜底。
   *
   * 单轴夹住挡不住组合：背伸 70° + 偏折 40° 可合成 ~75° 总折（arccos
   * cos70°·cos40°），视觉上还是「手耙下去」（2026-11-23 用户奔跑截图，
   * 「限制可扭曲角度」的系统性要求）。45° 的取值：坐/跪贴面指尖要
   * 背伸 33° + 偏折 21° = 总 38.5°，留余量 ✓；跑/走/拖拽的自然手
   * ≤ 25°，45° 只在极端意图下兜底 ✓。
   */
  totalMaxDeg: 45,
  /**
   * 前臂**旋前/旋后**上限（度）：掌心朝向该转的是前臂的轴，不是腕。
   *
   * 人腕没有轴向滚转自由度（那是前臂的旋前/旋后，解剖上限 ~80~90°）。求解器
   * 过去把「掌心朝向与静息朝向的差」全塞进腕 ⇒ 腕绕前臂轴拧几十度 = 手拧成
   * 耙子（2026-11-23 用户：「哪个人的手可以这样扭曲」）。现在这笔滚转搬到
   * 前臂骨（elbow 局部四元数里绕自身轴的那一段），腕只留屈伸/偏折 ✓。
   */
  forearmPronationMaxDeg: 85,
}

/**
 * 末端状态（每只手 / 每只脚一份）。
 *
 * ⚠ 名字还叫 Particle，但它**不再有位置 / 速度 / 质量 / 刚度**：那些字段属于一层
 * 早已不参与求解的弹簧-阻尼粒子（2026-12-11 删除，见文件头「粒子层」一节）。IK 跟踪的
 * 是 `goal`（投影后的目标），末端与身体 / 地面的接触由各条持久偏移（chainOffsets /
 * handContactOffsets / groundLift / legChainOffsets）承担。
 */
interface Particle {
  id: EndEffectorId
  goal: THREE.Vector3
  /**
   * 上次投影时的**原始意图**位置（固定位置目标用；锚点目标恒为 null）。
   *
   * 固定位置意图没变就不重新投影（见 refreshGoals 的 2-周期注释）✓。
   */
  lastRawGoal: THREE.Vector3 | null
  /** 期望朝向（锚点推导或显式给出；null = 保持静息朝向）。 */
  forward: THREE.Vector3 | null
  normal: THREE.Vector3 | null
  /** 肘的朝向提示。 */
  poleHint: 'back' | 'backOut' | 'out' | 'up'
  /** 声明式上臂方向（模型空间）：预设按解剖声明时给出，肘位不再猜。 */
  upperDir: THREE.Vector3 | null
}

/**
 * 肩肱节律（issue 010 Phase 2 增量 3）。
 *
 * 上臂抬升超过 `start` 之后，抬升量里约 1/3 来自锁骨 / 肩胛（盂肱关节 : 肩胛胸壁
 * ≈ 2 : 1），锁骨上抬上限 `maxDeg`。数值是常规人体测量学的工程近似，Phase 3 接入
 * 实测活动度时只改这三个数。
 */
export const SCAPULAR_RHYTHM = { startDeg: 30, gain: 1 / 3, maxDeg: 30 } as const

/**
 * 骨盆侧倾（obliquity）：两髋屈曲差 → 骨盆在冠状面内倾斜。
 *
 * 步态里摆动侧（屈髋更多的那侧）的骨盆下沉约 5°，对应增益约 0.17。这里**故意取
 * 更小的 0.1**：骨盆一倾，躯干跟着倾，而手臂链 vs 躯干还没有网格级接触（Phase 3），
 * 增益 0.17 实测把 run 预设的手臂穿深从 13.6mm 顶到 16.8mm。接触补齐后可以调回
 * 步态量级（届时审计器里剩下的 9 个 `pelvis-static` 结构缺口会清零）。
 */
export const PELVIS_OBLIQUITY = { gain: 0.1, maxDeg: 8 } as const

/**
 * 手型卷曲量的间隙门（米）：手离身体云表面的最小间隙低于 `minM` 不卷，
 * 高于 `fullM` 全卷。采样点沿手轴（腕 → 指尖）取三个。
 */
/**
 * 关节角速度的生理上限（rad/s）：约 690°/s，接近人体快速屈伸的峰值。
 *
 * 力矩上限给的是**角加速度**上限（α = τ/I）；从静止加速到生理峰值需要时间，
 * 所以每个子步允许的最大角位移 = min(ω_physio·dt, 由 α 推出来的值)。
 * 标准成年人下 α 足够大，第二项不绑定（行为与旧版一致）；弱体质（肌肉少 / 年纪大）
 * 下第二项绑定 ⇒ 关节「慢半拍」，体型 → 能力 → 动作的耦合真正进了求解器。
 */
const JOINT_OMEGA_PHYSIO = 12

/**
 * 力矩角速度夹取：**当前关闭**（2026-12-10）。
 *
 * 原本的设计：弱体质的关节角速度按 sqrt(力矩比) 放慢（Hill 型肌肉功率随力量走），
 * 于是「体型 → 力量 → 动作」真的耦合。能力接进宿主之前它一直空转（宿主恒返回
 * null，求解器用 STANDARD_CAPABILITY，ratio 恒为 1 ⇒ 死区恒不触发），
 * 所以从没被真正执行过。2026-12-10 把能力接线之后，实测它**会破坏求解**：
 *
 *   · 随机体型 fuzz（seed 990117）12 例里：case-6 永不落定（地面抬升积分器被
 *     滞后的腿拖进极限环：footR 抬升量在 0 ↔ 300mm 上限之间来回翻），
 *     case-10 手臂穿深从 0.0mm 变成 85.8mm，case-2 从 0.0 变成 23.9mm。
 *   · 关掉夹取后 12 例全部落定，穿深与未接线时**逐例相同**。
 *
 * 根因：夹取是「每子步最大角位移」，它让骨位**滞后于** IK 解；而肘位（pole）解析、
 * 手臂收回触发器、链节投影都按**上一子步的骨位**做离散决策，滞后的骨位让它们
 * 在两个解之间来回翻（stateMoved 恒真 ⇒ 永不落定），链节投影的「改善即收」也因为
 * 手臂跟不上而冻结，手臂就停在躯干里。
 *
 * 所以在把「速率限制」与「离散状态机」理顺之前（issue 010 Phase 3 的余项），
 * 力量这条耦合只走 `debugEffort()`（静态力矩利用率，如实报告这个体型撑不住这个
 * 姿势），不参与求解。活动度（rom）那条耦合照常生效。
 */
const TORQUE_CLAMP_ENABLED = false

/**
 * 力矩夹取死区（TORQUE_CLAMP_ENABLED 打开时用）：力量 ≥ 标准值 80% 的体型不夹。
 *
 * 实测（能力按瘦体重口径重标后）：默认体型力矩比恰为 1.000，未形变的 base 网格
 * 0.84~1.05，弱体型（muscle 0）0.50~0.66，壮体型 1.22~1.46。死区要盖住
 * 「略瘦于平均」这一档（0.84），又不能盖住弱体质（≤ 0.66）。
 */
const TORQUE_CLAMP_DEADBAND = 0.8

/** 静态力矩上限每子步最多让肢体塌多少（弧度）：防一次性大跳，20° 足够在几个子步内到位。 */
const STRENGTH_SAG_MAX_RAD = (20 * Math.PI) / 180

/** 关节 → 力矩上限的键（capability.torque）与质量段的段名（bodyMass.segments）。 */
const JOINT_TORQUE_KEY: Partial<Record<JointName, keyof Capability['torque']>> = {
  shoulderL: 'shoulder', shoulderR: 'shoulder',
  elbowL: 'elbow', elbowR: 'elbow',
  hipL: 'hip', hipR: 'hip',
  kneeL: 'knee', kneeR: 'knee',
  pelvis: 'spine', spine: 'spine', chest: 'spine', neck: 'spine', head: 'spine',
}
/** 关节 → 它要撑住的**远端体段链**（体段名，见 mass.ts 的 MASS_SEGMENTS）。 */
const JOINT_CHAIN: Partial<Record<JointName, readonly string[]>> = {
  shoulderL: ['upperArmL', 'foreArmL', 'handL'],
  shoulderR: ['upperArmR', 'foreArmR', 'handR'],
  elbowL: ['foreArmL', 'handL'],
  elbowR: ['foreArmR', 'handR'],
  hipL: ['thighL', 'shinL', 'footL'],
  hipR: ['thighR', 'shinR', 'footR'],
  kneeL: ['shinL', 'footL'],
  kneeR: ['shinR', 'footR'],
  pelvis: ['abdomen', 'chest', 'head'],
  spine: ['abdomen', 'chest', 'head'],
  chest: ['chest', 'head'],
  neck: ['head'],
  head: ['head'],
}

/**
 * 按体型能力缩放关节限位（只缩「屈曲方向」：髋前屈 / 脊柱前屈 / 肩上举 / 膝屈）。
 *
 * `RomScale` 的四个系数各管一个动作；摆动锥只缩 +z（前方 = 屈曲侧），膝的铰链量程整体缩。
 */
export function scaledAnatomy(base: JointAnatomy, joint: string, rom: Capability['rom']): JointAnatomy {
  const k = joint.startsWith('hip')
    ? rom.hipFlexion
    : joint === 'spine' || joint === 'chest' || joint === 'pelvis'
      ? rom.spineFlexion
      : joint.startsWith('shoulder')
        ? rom.shoulderFlexion
        : joint.startsWith('knee')
          ? rom.kneeFlexion
          : 1
  if (Math.abs(k - 1) < 1e-9) return base
  const out: JointAnatomy = { ...base }
  if (base.swing !== undefined) out.swing = { ...base.swing, posZ: base.swing.posZ * k }
  if (base.hinge !== undefined) out.hinge = { ...base.hinge, maxDeg: base.hinge.maxDeg * k }
  return out
}

/** 重力加速度（m/s²）：ZMP 的线性倒立摆近似要用。 */
const GRAVITY = 9.81
/** 平衡投影：每子步最多平移根位这么多（米），总量封顶（米）。 */
const BALANCE_SHIFT = { perSubstepM: 0.002, maxTotalM: 0.1 } as const

/**
 * 末端目标被地面顶起的累积量（issue 010 Phase 3c 余项 D；脚与手同一套）。
 *
 * `gain` 是积分增益：每子步按「上一子步探针最低点陷进地面多少」累加。回路增益必须
 * < 1（脚踝抬高 → 腿型变 → 脚朝向变 → 最低点跟着变，实测放大 1.9 倍），0.6 会
 * 2 周期振荡不落定 ✗；0.25 收敛 ✓。`maxM` 是总量封顶（脚不可能被顶到腰上）。
 */
const GROUND_LIFT = { gain: 0.25, maxM: 0.3, deadbandM: 0.004, releaseM: 0.01 } as const

/**
 * 腿链投影的持久偏移（issue 010 Phase 3c 余项 D）：
 *   · `triggerM` = 链（大腿中点 / 膝 / 小腿中点）穿进躯干或对侧腿超过这么多才往外挪；
 *   · `releaseM` = 留出这么多余量才把偏移慢慢收回（施密特触发，中间不动 ⇒ 不抖）；
 *   · `maxPushM` / `maxTotalM` = 每子步挪动上限 / 偏移总量上限。
 */
const LEG_CHAIN = {
  triggerM: -0.008,
  releaseM: 0.01,
  relax: 0.85,
  maxPushM: 0.06,
  maxTotalM: 0.2,
} as const

/**
 * 全身接触的根位修正（issue 010 Phase 3c 余项 D）：
 *   · `perSubstepM` = 每子步最多顶起多少（米）。**必须限速**：第 1 个子步的姿势还没
 *     收敛（关节从绑定姿态出发），瞬时修正会把整个身体一步顶飞；
 *   · `relaxPerSubstepM` / `deadbandM` = 顶过头了（全身最低点高出地面超过死区）就放回去，
 *     放回不越过 0（意图本身悬空的姿势不会被拉回地面）；
 *   · `maxTotalM` = 总量封顶（只当 runaway 保险：脚已剔出落地集合、手目标有地面抬升，
 *     剩下的体段都跟着根位走，实测响应 1:1，不会棘轮）。
 */
const CONTACT_LIFT = {
  perSubstepM: 0.006,
  relaxPerSubstepM: 0.003,
  deadbandM: 0.003,
  maxTotalM: 0.6,
} as const

const FINGER_CLEARANCE = {
  // minM 取 3cm：手垂在体侧时拇指离大腿面约 2.5~3cm，再给卷曲量就会扎进去
  // （实测 stand：minM = 2cm ⇒ 拇指扎进腿面 8.1mm，门禁 8mm）。
  minM: 0.03,
  fullM: 0.07,
  /** 沿手轴的采样距离（米）。 */
  samples: [0.04, 0.09, 0.14],
  /** 拇指侧采样：沿手轴的位置 + 横向伸出量。 */
  thumbSamples: [0.04, 0.09],
  thumbReachM: 0.05,
} as const

const tmpA = new THREE.Vector3()
const tmpB = new THREE.Vector3()
const tmpC = new THREE.Vector3()
const tmpD = new THREE.Vector3()
/** 未投影过目标的哨兵（新粒子的 goal 是哨兵，首轮必定重投影）。 */
const ZERO_GOAL = new THREE.Vector3(1e9, 1e9, 1e9)

/**
 * 可达域夹取：把末端目标限制在两骨链的可达范围内（对应关节屈曲/伸展上限）。
 * 超限的意图不是报错，而是**被夹住**（够不到就够不到，但肘不会反折）。
 *
 * 链长公式（f = 屈曲角，0 = 伸直）：d² = L1² + L2² + 2·L1·L2·cos(f)。
 * ⚠ 上下限别搞反：最大距离是**伸直**时（L1+L2），最小距离才是**最大屈曲**时。
 *   写反的后果：肘/膝永远伸不直（实测膝角卡在 135°，站姿都是弯腿）。
 */
export function clampToReach(
  chainPos: THREE.Vector3,
  target: THREE.Vector3,
  upperLen: number,
  lowerLen: number,
  maxFlexDeg: number,
  maxExtendDeg = 0,
): THREE.Vector3 {
  const flex = (maxFlexDeg * Math.PI) / 180
  const extend = (maxExtendDeg * Math.PI) / 180
  const base = upperLen * upperLen + lowerLen * lowerLen
  const two = 2 * upperLen * lowerLen
  const maxDist = Math.sqrt(base + two * Math.cos(extend))
  const minDist = Math.sqrt(Math.max(1e-6, base + two * Math.cos(flex)))
  const dir = target.clone().sub(chainPos)
  const d = dir.length()
  if (d < 1e-9) return target.clone()
  dir.divideScalar(d)
  const clamped = Math.min(Math.max(d, minDist), maxDist)
  return chainPos.clone().addScaledVector(dir, clamped)
}

/**
 * 姿势求解器（状态化：速度跨帧保留 → 拖动有惯性）。
 */
export class PoseSolver {
  private readonly host: SolverHost
  private readonly cfg: SolverConfig
  private readonly particles = new Map<EndEffectorId, Particle>()
  private targets: PoseTargets = { root: { x: 0, y: 0, z: 0 }, effectors: {} }
  private currentJoints: JointRotations = {}
  private readonly restFrames: Record<'Left' | 'Right', HandFrame>
  private isSettled = false
  /** 上一子步的关节表（落定判据：关节变化量；力矩上限的角速度夹取也拿它当起点）。 */
  private prevJoints: JointRotations = {}
  /**
   * 手臂「收回」的施密特触发器（每侧）。
   *
   * 收回与否的判据在边缘情形（上臂贴着体表擦过、间隙在 −5mm 附近）会翻来翻去：
   * 收回 → 目标跳几 cm → 间隙变好 → 不收回 → 跳回去 → …… 2-周期震荡、永不落定
   * （2026-11-18 实测 kneel 落定=否，肩/肘/腕每子步 ±0.15 rad 打摆）。改成
   * 施密特触发器：间隙 < −8mm 才进入收回，间隙 ≥ 0 才退出 ✓（2026-11-19 从
   * −1.5cm 收紧：前臂斜切胸腹角时链间隙只有 −11mm，旧门槛放过了它）。
   */
  private armShrunk: Record<'Left' | 'Right', boolean> = { Left: false, Right: false }
  /** 是否已做过首次 setTargets（决定要不要规范复位）。 */
  private initialized = false
  /** 最近一个子步的链节修正次数（诊断用；debugChain 读）。 */
  private chainCorrectionCount = 0
  /**
   * 链节投影的**持久偏移**（末端 goal 相对意图的附加位移）。
   *
   * 为什么必须是状态：链节（前臂/小腿）穿透时把 goal 沿外向挪，但 refreshGoals
   * 每子步从原始意图重算 goal —— 一次性位移形成「挪→抹→挪」2 周期（2026-11-22
   * 实测：goal 在两点间振荡、姿势不动、永不落定）✗。偏移持久化后单调累积、
   * 链清空后衰减（×0.85/子步）→ 收敛 ✓。setTargets(reset) 清零 ✓。
   */
  private chainOffsets = new Map<EndEffectorId, THREE.Vector3>()
  /**
   * 手接触修正的持久偏移（米）：**实际摆位**下手的探针陷进身体，就把目标沿外向推出来。
   *
   * 为什么目标投影（projectOutOfBody）不够：它用的是**估算**的手系（`foreDirOf` 预算的
   * 前臂方向），而实际肘位由 pole / swivel / 收回兜底决定，两者可以差 40° 以上（实测
   * 随机体型 case-4：估算 (-0.19,0.58,-0.80)，实际 (-0.67,0.37,-0.64)）⇒ 投影以为
   * 指尖在体外，实际整只手在头里 141.9mm。指尖避让（keepFingersOut）封顶 26°，补不上。
   * 注释里「残余穿深交给接触约束兜住」指的是粒子层，而粒子层早已不参与求解（IK 跟踪
   * 的是目标），残余穿深其实没有任何东西兜 —— 这里补上。
   */
  private handContactOffsets = new Map<EndEffectorId, THREE.Vector3>()
  /** 网格级窄相（宿主给不出就是 null）。 */
  private selfContact: MeshSelfContact | null | undefined
  /** 窄相目标面上一次刷新时的各段轴端点（动了才重刷）。 */
  private selfContactAnchors: SelfContactAnchors | null = null
  /** 窄相目标面是否已经刷新过（规范复位时清掉）。 */
  private selfContactReady = false
  /**
   * 网格手接触的**链否决**（每只手一条）：上一子步按网格推了手之后，链的网格穿深变差
   * 超过 `MESH_HAND.chainWorseM` 就把偏移退回推之前的量，并在一段时间内不再用网格信号
   *（2026-12-14 实测 case-11：手推出上胸 9mm，上臂 / 前臂反而扎进上胸 20.8 / 26.3mm）。
   */
  private meshHandGuard = new Map<EndEffectorId, { chainBefore: number; offsetLen: number; blockedUntil: number }>()
  /**
   * 本子步量到的**手**网格间隙（按手记；没量到就不存）。手指卷曲量的间隙门读它：
   * 代理量不出的「手贴着大腿」（stand 实测：手被网格接触推开 8.3mm 之后，代理读数
   * 超过 3cm 的门槛，卷曲量给到 0.24，而网格说手离大腿只有 4.8mm）。
   */
  private handMeshGap = new Map<EndEffectorId, number>()
  /** 网格链节投影的状态（每只手一条；见 `meshChainTakeover`）。 */
  private meshChainState = new Map<EndEffectorId, {
    /** 网格已经接管这个偏移（接管期间代理不许衰减它）。 */
    held: boolean
    /** 上一次推的时候链的网格穿深（改善即收的判据）。 */
    lastDepth: number
    /** 上一轮刚试探着收回了 1mm（再穿就推回去并停手）。 */
    trial: boolean
    /** 停手：这一次求解里这只手不再动这个偏移。 */
    done: boolean
    /** 推完还要复查几个子步。 */
    pending: number
    depthBefore: number
    offsetLen: number
    blockedUntil: number
    /** 已被退回几次（封锁时长翻倍）。 */
    blocks: number
  }>()
  private handPushing = new Map<EndEffectorId, boolean>()
  /** 腿间接触修正的持久偏移（脚目标沿「离对侧腿远」的方向挪）。 */
  private legContactOffsets = new Map<EndEffectorId, THREE.Vector3>()
  private legPushing = new Map<EndEffectorId, boolean>()
  /** 腿间接触：推到这个子步之前不试探收回（见 updateLegContact）。 */
  private legPullBlockedUntil = new Map<EndEffectorId, number>()
  /** 两侧腿的表面顶点在 probePositions 里的区间。 */
  private legRanges = new Map<'Left' | 'Right', { start: number; count: number }>()
  /** 链节投影的施密特状态：正在推（true）时净空不到 +5mm 不衰减。 */
  private chainPushing = new Map<EndEffectorId, boolean>()
  /** 探针顶点的蒙皮后位置（按探针顺序，xyz 连续）。 */
  private probePositions: Float32Array | null = null
  /**
   * 探针相对**粒子位置**的偏移（蒙皮那一刻记录）。
   *
   * 为什么不能拿 probePositions 减当前粒子位置（旧实现的 bug）：probePositions 是
   * 上一子步蒙皮的，粒子那之后又被接触约束挪过 → 两个时刻相减 = 错位的「手体积」，
   * 目标投影推的是一团错位的点（实测跨中线场景怎么推都 107mm）✓。
   */
  private probeOffsets = new Map<EndEffectorId, Float32Array>()
  /**
   * 末端体积采样的**静态**偏移（绑定姿态下量一次，相对腕/踝骨）。
   *
   * 目标投影必须用它：投影用的采样若随姿势变（动态探针），姿势是解给上一帧
   * 目标的 → 采样跟着变 → 投影结果在两个吸引态之间 2-周期震荡（实测目标在
   * 相距 19cm 的两点间永久打摆）。绑定姿态的手形状近似刚体，静态偏移让投影
   * 变成 (意图, 体段) 的确定函数 → 平滑收敛 ✓。
   */
  private staticSamples = new Map<EndEffectorId, THREE.Vector3[]>()
  /** 手部体积采样的静息手系局部坐标（脚为 null）✓ */
  private localSamples = new Map<EndEffectorId, Float32Array | null>()
  /** 手部顶点在静息手系里的局部坐标（支撑点选取前）✓ */
  private localPoints = new Map<EndEffectorId, THREE.Vector3[]>()
  /** 各末端在自己的探针数组里的下标区间。 */
  private probeRanges = new Map<EndEffectorId, { start: number; count: number }>()
  /** 趾上一子步是否判成「在面上」（施密特滞回的状态；每只脚一份）。 */
  private readonly toeContact = new Map<'footL' | 'footR', boolean>()
  /** 静态力矩上限的累积塌落角（弧度）与转轴（见 `applyStrengthLimit`；规范复位时清空）。 */
  private readonly strengthSag = new Map<EndEffectorId, { angle: number; axis: THREE.Vector3 }>()
  /** 身体尺寸（首次复位时量一次）。 */
  private metrics: BodyMetrics = {
    hand: { along: 0.09, offset: 0.025 },
    foot: { height: 0.08 },
  }
  /** 是否已量过身体尺寸。 */
  private metricsReady = false
  /** 当前选定的肘朝向（按侧别；带迟滞，避免子步间抖动）。 */
  private poleChoice: Record<'Left' | 'Right', THREE.Vector3> = {
    Left: new THREE.Vector3(0.25, -0.15, -1).normalize(),
    Right: new THREE.Vector3(-0.25, -0.15, -1).normalize(),
  }

  /**
   * 肘朝向的初始值（规范复位时回到这里）。
   *
   * poleChoice 带迟滞（防肘抖），所以它记着**上一段历史**；规范复位不归位的话，
   * 同一个目标在「中间插过别的姿势」之后会解出另一组肘位（实测 walk 目标在插过
   * sit 之后差 8.6e-4 rad）⇒ seek / 回放不是路径无关的 ✗。迟滞只在**连续推进**
   * 里该起作用，复位后从默认出发重新挑。
   */
  private resetPoleChoice(): void {
    this.poleChoice.Left.set(0.25, -0.15, -1).normalize()
    this.poleChoice.Right.set(-0.25, -0.15, -1).normalize()
    this.polePrev.Left = null
    this.polePrev.Right = null
    this.poleSwitchedAt.Left = -Infinity
    this.poleSwitchedAt.Right = -Infinity
    this.armSwivel.Left = 0
    this.armSwivel.Right = 0
    this.armSwivelBudget.Left = ARM_CONTACT.maxRateRad
    this.armSwivelBudget.Right = ARM_CONTACT.maxRateRad
    // 手臂收回的施密特触发器也是**带历史**的状态：规范复位不归位的话，同一个目标在
    // 「中间插过别的姿势」之后会走另一条兜底路径（触发阈值 −10mm vs 已在收回态的
    // −4mm）⇒ seek / 回放不是路径无关的 ✗（与 poleChoice 同一类问题）。
    this.armShrunk.Left = false
    this.armShrunk.Right = false
  }

  /**
   * 防 2 周期翻转（issue 010 Phase 3c）：不许立刻换回**刚离开**的肘位。
   *
   * 迟滞（分差要领先一截才换）挡不住「两个候选分数几乎相等、姿势微动就交替领先」：
   * fuzz 基体 case-23 的左臂每子步在两个肘位之间翻（肩 12.7° / 肘 4.0° / 腕 25.9°），
   * 求解器永不落定（落定率 23/24）。
   *
   * 为什么不用「换完保持 N 个子步」：实测那样会把**该换的**也压住（预设穿深门禁、
   * 椅子坐姿的手贴腿全挂）—— 需要的是「不许来回翻」，不是「不许动」。
   * 规则：窗口内（`POLE_FLIP_WINDOW` 子步）不允许换回 `polePrev`；换到第三个肘位不受限。
   */
  /**
   * 接触解析器的肘位偏角（绕「肩→腕」轴相对基准 pole 的有符号角，弧度）。
   *
   * 持久状态：每子步在它的邻域里扫、单子步最多转 `ARM_CONTACT.maxRateRad`。
   * 规范复位时归零（否则同一个目标在插过别的姿势之后会解出另一组肘位 ⇒ seek 不路径无关）。
   */
  private armSwivel: Record<'Left' | 'Right', number> = { Left: 0, Right: 0 }
  /** 本子步还剩多少偏角预算（弧度）；每个子步开头重置为 maxRateRad。 */
  private armSwivelBudget: Record<'Left' | 'Right', number> = { Left: ARM_CONTACT.maxRateRad, Right: ARM_CONTACT.maxRateRad }
  private polePrev: Record<'Left' | 'Right', THREE.Vector3 | null> = { Left: null, Right: null }
  private poleSwitchedAt: Record<'Left' | 'Right', number> = { Left: -Infinity, Right: -Infinity }
  /** 一次求解里每侧换过几次肘候选（到 `POLE_MAX_SWITCHES` 就锁住）。 */
  private poleSwitchCount: Record<'Left' | 'Right', number> = { Left: 0, Right: 0 }
  /** 锚定手肘位让位的爬山状态（每侧一份；见 `updateAnchoredRelief`）。 */
  private anchorRelief: Record<'Left' | 'Right', AnchorReliefState> = {
    Left: freshAnchorRelief(), Right: freshAnchorRelief(),
  }
  /** 锚定手目标的外推偏移（每侧一份，模型空间；见 `updateAnchorPush`）。 */
  private anchorOffsets: Record<'Left' | 'Right', THREE.Vector3> = {
    Left: new THREE.Vector3(), Right: new THREE.Vector3(),
  }
  /** 上一子步量到的最小间隙（手 + 前臂；米）。 */
  private anchorPushGap: Record<'Left' | 'Right', number | undefined> = { Left: undefined, Right: undefined }
  /** 上一子步有没有动过外推偏移（只在「推了却没变好」时冻结）。 */
  private anchorPushMoved: Record<'Left' | 'Right', boolean> = { Left: false, Right: false }
  /** 子步计数（翻转窗口用；规范复位时归零）。 */
  private substepCount = 0
  /**
   * 本子步有没有「带状态的修正」在动（肘位偏角 / 肘候选 / 链节偏移 / 收回触发器）。
   *
   * 落定判据只看关节变化量：关节被解剖夹取或可达域夹住时，goal 继续蠕动、肘位扫描
   * 越过阈值都不会体现在关节上，于是「落定」之后下一个子步肘位突然扫出去
   * （实测 run 预设落定后单子步肩关节跳 66°）。有状态修正还在动就不算落定 ✓。
   */
  private stateMoved = false
  /**
   * 本子步「连续型修正」（接触偏移 / 链节偏移的推与收）挪动了多远（米）。
   *
   * 落定不能被**亚毫米**的蠕动一直挡着（2026-12-12 实测 100 组 fuzz 的 case-55：
   * 关节逐位不动，腿间接触的试探收回每子步挪 1mm、地面抬升积分器每子步挪 0.01mm，
   * `stateMoved` 恒真 ⇒ 永不落定）。离散步进（换肘位 / 换折叠平面 / 收回触发器）仍走
   * `stateMoved`；连续量按幅度判：挪动 > 0.2mm 才算「还在动」。
   */
  private movedByM = 0
  private markOffsetMoved(before: THREE.Vector3, after: THREE.Vector3): void {
    const d = before.distanceTo(after)
    if (d > this.movedByM) this.movedByM = d
  }

  /** 记录一次换肘位（供翻转窗口判断）。 */
  private notePoleSwitch(side: 'Left' | 'Right', from: THREE.Vector3, to: THREE.Vector3): void {
    if (from.distanceToSquared(to) < 1e-12) return
    this.poleSwitchCount[side]++
    this.stateMoved = true
    this.polePrev[side] = from.clone()
    this.poleSwitchedAt[side] = this.substepCount
  }

  /** 这个肘位是不是「刚离开的那个」（窗口内换回去 = 2 周期翻转）。 */
  private isFlipBack(side: 'Left' | 'Right', cand: THREE.Vector3): boolean {
    const prev = this.polePrev[side]
    if (prev === null) return false
    if (this.substepCount - this.poleSwitchedAt[side] > POLE_FLIP_WINDOW) return false
    return prev.distanceToSquared(cand) < 1e-12
  }

  /**
   * 外部碰撞体（issue 009 Phase 3b）：场景静态碰撞面（椅子座面/桌面/墙）。
   *
   * 三处参与求解：① 根位支撑（rootForPose：有 rootDrop 的盒托住髋骨）；
   * ② 末端探针接触（applyContacts：探针陷入盒内沿盒面外推）；
   * ③ 末端目标投影（refreshGoals：目标点在盒内推到盒面上）。
   * 链节采样投影暂不含盒（chain projection 只管身体云）。
   */
  externalColliders: ExternalCollider[] = []

  constructor(host: SolverHost, config: Partial<SolverConfig> = {}) {
    this.host = host
    this.cfg = { ...DEFAULT_SOLVER_CONFIG, ...config }
    this.restFrames = {
      Left: host.restHandFrame('Left'),
      Right: host.restHandFrame('Right'),
    }
    this.currentJoints = this.zeroJoints()
  }

  /** 各链上一子步选的折叠平面转角 δ（解剖 IK 的粘性状态）。 */
  private readonly chainDelta = new Map<string, number>()
  /** 手臂 swivel 的翻转窗口状态：上一次转动的方向与子步号。 */
  private armSwivelLastDir: Record<'Left' | 'Right', number> = { Left: 0, Right: 0 }
  private armSwivelSwitchedAt: Record<'Left' | 'Right', number> = { Left: -1000, Right: -1000 }
  /** 躯干让位量（弧度）：脊柱侧弯（roll）与扭转（yaw），一半给 spine、一半给 chest。 */
  private trunkYield = { roll: 0, yaw: 0 }
  /** 本子步评估出来的让位目标（绝对量；null = 没有更好的候选）。 */
  private trunkWish: { roll: number; yaw: number } | null = null
  /** 最近一次评估的网格目标值（需求是否消失看它）。 */
  private trunkScore = 0
  /** 这一轮让位开始那一刻的实际目标值（之后只降不升地记最小值）与让位量（安全阀的对照）。 */
  private trunkRefScore: number | null = null
  private trunkRefYield: { roll: number; yaw: number } | null = null
  private trunkPushing = false
  private trunkDecaying = false
  private trunkLocked = false
  private trunkLastDir = { roll: 0, yaw: 0 }
  private trunkSwitchedAt = { roll: -1000, yaw: -1000 }
  private trunkScans = 0
  /** 躯干让位量本子步动过（单独记：落定要看它，但「其余修正是否已静下来」不能看它）。 */
  private trunkMoved = false
  /** 上一次评估候选的子步号。 */
  private trunkEvalAt = -Infinity
  /** 上一子步的姿势有没有变过（变了安全阀才需要重新量实际值）。 */
  private poseChanged = true
  /** 关节表相对上一子步的最大变化（弧度）。 */
  private jointDelta(): number {
    let max = 0
    for (const [j, r] of Object.entries(this.currentJoints)) {
      const prev = this.prevJoints[j]
      if (prev === undefined) return Infinity
      const d = Math.max(Math.abs(r.x - prev.x), Math.abs(r.y - prev.y), Math.abs(r.z - prev.z))
      if (d > max) max = d
    }
    return max
  }
  /** 规范复位时记下的脊柱基准角（没有头部目标时用）。 */
  private spineBase: {
    spine: { x: number; y: number; z: number }
    chest: { x: number; y: number; z: number }
    neck: { x: number; y: number; z: number }
  } = { spine: { x: 0, y: 0, z: 0 }, chest: { x: 0, y: 0, z: 0 }, neck: { x: 0, y: 0, z: 0 } }
  /** 链解剖参数的缓存（只依赖绑定姿态的静息偏移，体型变才会变）。 */
  private readonly chainAnatomyCache = new Map<string, TwoBoneAnatomy>()

  /**
   * 两骨链的解剖参数：铰链轴（绑定姿态的折叠平面法向）+ 近端 twist 区间 + 屈曲量程。
   *
   * 屈曲量程沿用 ANATOMY_LIMITS 的「相对绑定姿态」口径；伸直位 = 相对绑定姿态转
   * −bindFlex，所以过伸下界是 −(bindFlex + antiMaxDeg)（ik.ts 里按这个夹）。
   */
  private chainAnatomy(kind: 'arm' | 'leg', side: 'Left' | 'Right', chain: ArmChain): TwoBoneAnatomy {
    const key = `${kind}-${side}`
    const hit = this.chainAnatomyCache.get(key)
    if (hit !== undefined) return hit
    // 膝的铰链轴按解剖给（landmark），不按绑定姿态那 8.1° 的小折角推（噪声太大，
    // 见 chainFrameFromBind 的 forceLandmark 说明）。肘仍按绑定折叠平面推。
    const frame = chainFrameOf(chain, kind === 'arm' ? ARM_FLEX_DIR : LEG_FLEX_DIR, kind === 'leg')
    const prox = kind === 'arm' ? (side === 'Left' ? 'shoulderL' : 'shoulderR') : (side === 'Left' ? 'hipL' : 'hipR')
    const dist = kind === 'arm' ? (side === 'Left' ? 'elbowL' : 'elbowR') : (side === 'Left' ? 'kneeL' : 'kneeR')
    // 体型 → 活动度（issue 010 Phase 1d）：腰粗 / 年纪大 ⇒ 髋屈与膝屈上限跟着降。
    // 早先这里读的是**未缩放**的 ANATOMY_LIMITS，于是膝的量程不随体型变（与夹取不同口径）。
    const rom = this.capability().rom
    const a = ANATOMY_LIMITS[prox] === undefined ? undefined : scaledAnatomy(ANATOMY_LIMITS[prox], prox, rom)
    const b = ANATOMY_LIMITS[dist] === undefined ? undefined : scaledAnatomy(ANATOMY_LIMITS[dist], dist, rom)
    const twist = a?.twist ?? [-90, 90]
    const flexMaxDeg = b?.hinge?.maxDeg
      ?? (b?.swing !== undefined ? Math.max(b.swing.posZ, b.swing.negZ, b.swing.posX, b.swing.negX) : 150)
    const extendMaxDeg = b?.hinge?.antiMaxDeg ?? 5
    const rad = Math.PI / 180
    const anat: TwoBoneAnatomy = {
      hinge: frame.hinge,
      twistRange: [twist[0] * rad, twist[1] * rad],
      flexMax: flexMaxDeg * rad,
      extendMax: extendMaxDeg * rad,
      bindFlex: frame.bindFlex,
    }
    this.chainAnatomyCache.set(key, anat)
    return anat
  }

  /** 按配置走解剖 IK 或旧的最短弧 IK。 */
  private solveChain(
    chain: ArmChain, target: THREE.Vector3, pole: THREE.Vector3,
    kind: 'arm' | 'leg', side: 'Left' | 'Right', main = false,
  ): TwoBoneSolution {
    const mode = this.cfg.anatomicalIk
    if (mode === 'off' || (mode === 'arm' && kind === 'leg')) return solveTwoBone(chain, target, pole)
    // 折叠平面转角 δ 的滞回（见 solveTwoBoneAnatomical 的 prevDelta 说明）：只给**主解**
    // 传上一子步的 δ，候选 / 投影用的试探解不传也不写回 —— 否则同一条链在一次子步里
    // 被试七八个候选，每个候选的 δ 都会变成「上一子步的选择」，滞回变成随机游走。
    //
    // ⚠ 只给**腿**用：手臂实测更差（run 预设手臂穿深 14 → 18.7mm、fuzz 基体 case-15
    //   手臂链 34.9 → 53.9mm）。手臂的折叠平面由肘位解析器（swivel）按净空挑选，
    //   滞回会把平面**钉在上一子步**那个「twist 代价差不多」的候选上，肘位解析器
    //   换的肘位就落不了地。腿没有关节空间的 swivel 解析器（只有脚目标投影），
    //   才会出现「两个可行候选每子步翻面」的极限环 —— 两者的修法不同。
    const prev = main && kind === 'leg' ? this.chainDelta.get(`${kind}-${side}`) : undefined
    // 腿**不重选折叠平面**（ik.ts 的 repick 说明）：平面听 pole 的，只把大腿绕自身轴
    // 拧到「膝是纯铰链」为止，膝位与踝位都不变；重选平面会把膝盖甩走、把钉死的脚拖离。
    return solveTwoBoneAnatomical(chain, target, pole, this.chainAnatomy(kind, side, chain), undefined, prev, kind === 'arm')
  }

  /**
   * 骨盆的局部旋转（issue 010 Phase 2 增量 3）。
   *
   * 两个来源：
   *   · 意图（`targets.pelvis` 的 yaw / roll / pitch，度）—— 显式声明才给；
   *   · 自动侧倾：两髋屈曲差 × 增益（屈曲更多的一侧骨盆下沉），上限 ±8°。
   * 髋屈曲读**上一子步的实时骨位**（1 子步滞后，与接触约束同时间尺度，确定性 ✓）。
   * 绕竖直轴的旋转（yaw）只来自意图：自动给会让整个躯干跟着转，Phase 5 接动捕时
   * 由数据驱动。
   */
  private pelvisQuat(): THREE.Quaternion {
    const t = this.targets.pelvis
    const rad = (d: number): number => (d * Math.PI) / 180
    const flexL = this.hipFlexDeg('Left')
    const flexR = this.hipFlexDeg('Right')
    // 屈曲更多的一侧下沉：左髋（+x 侧）下沉 = 绕 +z 负转
    const auto = THREE.MathUtils.clamp(
      -PELVIS_OBLIQUITY.gain * (flexL - flexR),
      -PELVIS_OBLIQUITY.maxDeg,
      PELVIS_OBLIQUITY.maxDeg,
    )
    const roll = rad(t?.rollDeg ?? 0) + rad(auto)
    const pitch = rad(t?.pitchDeg ?? 0)
    const yaw = rad(t?.yawDeg ?? 0)
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'))
  }

  /** 带符号髋屈曲（度）：大腿相对骨盆向前的偏角，前屈为正。 */
  private hipFlexDeg(side: 'Left' | 'Right'): number {
    const up = this.host.boneAt(side === 'Left' ? BONE.upLegL : BONE.upLegR)
    const knee = this.host.boneAt(side === 'Left' ? BONE.legL : BONE.legR)
    const pelvisQuat = this.host.boneParentQuat(side === 'Left' ? BONE.upLegL : BONE.upLegR)
    const down = new THREE.Vector3(0, -1, 0).applyQuaternion(pelvisQuat)
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(pelvisQuat)
    const thigh = knee.clone().sub(up)
    if (thigh.lengthSq() < 1e-12) return 0
    thigh.normalize()
    return (Math.atan2(thigh.dot(fwd), thigh.dot(down)) * 180) / Math.PI
  }

  /**
   * 当前姿势的手型（应用期附加量）。
   *
   * 默认规则（与旧的 handrelax 位移场同语义）：锚在面上的手摊平，自由手「放松」。
   * 公开：门禁要按**求解器实际应用的手型**量穿深（`host.applyPose` 内部也走它）。
   */
  currentFingerExtras(): PoseExtras {
    const t = this.targets
    const shapeOf = (id: 'handL' | 'handR'): HandShape => {
      const explicit = t.handShape?.[id]
      if (explicit !== undefined) return explicit
      return t.effectors[id]?.anchor !== undefined ? 'flat' : 'relaxed'
    }
    // 卷曲量按**手离身体的间隙**缩放：手指卷起来指尖会朝掌心侧走 5cm 上下，
    // 而求解器的手部体积 / 接触是按**摊平手**标定的 —— 手贴着大腿时（站姿 / 叉腰）
    // 不缩放就会把指尖压进腿面（实测 stand 22.8mm、hands-on-hips 14.5mm）。
    // 手指参与接触要等 Phase 3。
    const amountOf = (id: 'handL' | 'handR'): number => {
      const p = this.particles.get(id)
      if (p === undefined) return 0
      const cloud = this.host.cloud()
      const dir = this.foreDirOf(id, p.goal)
      let minGap = Infinity
      for (const s of FINGER_CLEARANCE.samples) {
        minGap = Math.min(minGap, cloud.gap(p.goal.clone().addScaledVector(dir, s)))
      }
      // 网格口径（宿主给得出窄相时）：手被网格接触推开之后代理读数会虚高，
      // 以网格间隙为准（见 `handMeshGap` 的实测）。
      minGap = Math.min(minGap, this.handMeshGap.get(id) ?? Infinity)
      // 拇指侧向支出手轴之外：手垂在体侧时真正贴上大腿的是拇指（stand 实测：只采样
      // 手轴会漏掉它，卷曲量给到 0.39 ⇒ 拇指扎进腿面 14.6mm）⇒ 补两个拇指侧采样点。
      const sideName = id === 'handL' ? 'Left' : 'Right'
      const hand = this.host.boneAt(`mixamorig${sideName}Hand`)
      const thumb = this.host.boneAt(`mixamorig${sideName}HandThumb2`)
      const thumbDir = thumb.clone().sub(hand)
      if (thumbDir.lengthSq() > 1e-8) {
        thumbDir.normalize()
        for (const s of FINGER_CLEARANCE.thumbSamples) {
          minGap = Math.min(minGap, cloud.gap(p.goal.clone().addScaledVector(dir, s).addScaledVector(thumbDir, FINGER_CLEARANCE.thumbReachM)))
        }
      }
      return THREE.MathUtils.clamp(
        (minGap - FINGER_CLEARANCE.minM) / (FINGER_CLEARANCE.fullM - FINGER_CLEARANCE.minM),
        0,
        1,
      )
    }
    return {
      fingers: { Left: shapeOf('handL'), Right: shapeOf('handR') },
      fingerAmounts: { Left: amountOf('handL'), Right: amountOf('handR') },
    }
  }

  /** 平衡投影累积的根位平移（米，xz）。 */
  private rootShift = new THREE.Vector3()
  /** 本子步平衡投影挪了多少（米）：根位在动就不算落定。 */
  private balanceMoved = 0
  /** 全身地面 / 外部盒接触累积的根位修正（米）：把陷进地面或盒里的体段顶出来。 */
  private contactLift = new THREE.Vector3()
  /** 末端目标被地面顶起的累积量（米，按末端记；见 applyGroundLift）。 */
  private groundLift = new Map<EndEffectorId, number>()
  /** 上一子步的「陷进地面多少」（米，按末端记；改善判据用）。 */
  private groundDig = new Map<EndEffectorId, number>()
  /** 腿链投影的持久偏移（米，按脚记；见 projectFootGoal ②）。 */
  private legChainOffsets = new Map<EndEffectorId, THREE.Vector3>()
  /** 本子步接触修正挪了多少（米）。 */
  private contactMoved = 0
  /** 地面候选顶点在 probePositions 里的区间。 */
  private groundRange: { start: number; count: number } | null = null
  /** 宿主能力缓存（每子步取一次）。 */
  private capabilityCache: Capability | null | undefined

  /** 体型决定的能力（宿主给不出就用标准成年人）。 */
  private capability(): Capability {
    if (this.capabilityCache === undefined) this.capabilityCache = this.host.capability()
    return this.capabilityCache ?? STANDARD_CAPABILITY
  }

  /**
   * 关节每子步允许的最大角位移（弧度）：生理峰值角速度 × 力量系数 × 子步时长。
   *
   * 力量系数 = sqrt(τ_max / τ_标准)：Hill 型肌肉的功率随力量走，力量减半 ⇒ 最高角速度
   * 约 0.71 倍。标准体型下系数为 1（行为与旧版一致），弱体质下关节「慢半拍」，
   * 极端姿势可能来不及在子步预算内到位（求解器如实报「未落定」）。
   */
  private jointStepCap(j: JointName): number {
    const key = JOINT_TORQUE_KEY[j]
    if (key === undefined) return Infinity
    if (!TORQUE_CLAMP_ENABLED) return Infinity
    const ratio = this.capability().torque[key] / STANDARD_CAPABILITY.torque[key]
    // 标准体型（力量不弱于标准值）不夹：夹了会让落定判据（关节变化量）提前满足，
    // 姿势还没到位就退出（实测 sit 穿深 36mm、kneel 不落定）—— 那不是物理，是 bug。
    if (ratio >= TORQUE_CLAMP_DEADBAND) return Infinity
    const dtSub = this.cfg.dt / this.cfg.substepsPerStep
    return JOINT_OMEGA_PHYSIO * Math.sqrt(Math.max(0.01, ratio)) * dtSub
  }

  /** 按力矩上限夹住关节角速度（就地改 joints）。当前恒不生效（见 TORQUE_CLAMP_ENABLED）。 */
  private capJointRates(joints: JointRotations): void {
    if (!TORQUE_CLAMP_ENABLED) return
    const zSign = this.host.binding.zSign
    for (const j of JOINT_NAMES) {
      const now = joints[j]
      const prev = this.prevJoints[j]
      if (now === undefined || prev === undefined) continue
      const qNow = new THREE.Quaternion().setFromEuler(new THREE.Euler(now.x, now.y, now.z * zSign, 'XYZ'))
      const qPrev = new THREE.Quaternion().setFromEuler(new THREE.Euler(prev.x, prev.y, prev.z * zSign, 'XYZ'))
      const angle = qNow.angleTo(qPrev)
      const cap = this.jointStepCap(j)
      if (angle <= cap || angle < 1e-9) continue
      joints[j] = localQuatToPoseEuler(qPrev.slerp(qNow, cap / angle), zSign)
    }
  }

  private zeroJoints(): JointRotations {
    const t: JointRotations = {}
    for (const j of JOINT_NAMES) t[j] = { x: 0, y: 0, z: 0 }
    return t
  }

  /** 当前目标（意图层）。 */
  getTargets(): PoseTargets {
    return cloneTargets(this.targets)
  }

  /**
   * 设置新目标。
   *
   * `reset = true`（或首次调用）→ **规范复位**：骨骼回到绑定姿态、粒子回到目标、
   * 速度清零。这样同一组目标的求解结果与历史无关 → 确定性（参考图可复现）。
   * `reset = false`（拖动过程中的连续微调）→ 保留速度 → 有惯性滞后 ✓。
   */
  setTargets(targets: PoseTargets, opts: { reset?: boolean } = {}): void {
    const reset = opts.reset ?? !this.initialized
    this.initialized = true
    // 深拷贝：调用方之后改自己的意图对象（面板拖拽 / 片段采样复用）不该改到求解器
    this.targets = cloneTargets(targets)

    for (const [id, p] of this.particles) {
      const t = this.targets.effectors[id]
      if (t === undefined) { this.particles.delete(id); this.dropEffectorState(id); continue }
      const g = this.resolveGoal(id, t)
      if (g === null) continue
      this.applyGoal(p, g, reset, t.poleHint, t.upperDir)
    }
    for (const [id, t] of Object.entries(this.targets.effectors) as [EndEffectorId, EndEffectorTarget][]) {
      if (this.particles.has(id)) continue
      const g = this.resolveGoal(id, t)
      if (g === null) continue
      const isHand = id === 'handL' || id === 'handR'
      this.particles.set(id, {
        id,
        goal: ZERO_GOAL.clone(),
        lastRawGoal: null,
        forward: g.forward?.clone() ?? null,
        normal: g.normal?.clone() ?? null,
        poleHint: t.poleHint ?? 'back',
        upperDir: t.upperDir !== undefined
          ? new THREE.Vector3(t.upperDir.x, t.upperDir.y, t.upperDir.z).normalize()
          : null,
      })
    }
    this.isSettled = false
    if (reset) {
      // 规范复位：骨骼先回到绑定姿态（零关节表），再由粒子解算接管
      this.strengthSag.clear()
      this.chainOffsets.clear()
      this.chainPushing.clear()
      this.handContactOffsets.clear()
      this.handPushing.clear()
      this.poleSwitchCount.Left = 0
      this.poleSwitchCount.Right = 0
      this.anchorRelief = { Left: freshAnchorRelief(), Right: freshAnchorRelief() }
      this.anchorOffsets.Left.set(0, 0, 0)
      this.anchorOffsets.Right.set(0, 0, 0)
      this.anchorPushGap = { Left: undefined, Right: undefined }
      this.anchorPushMoved = { Left: false, Right: false }
      this.meshHandGuard.clear()
      this.meshChainState.clear()
      this.handMeshGap.clear()
      this.selfContactReady = false
      this.legContactOffsets.clear()
      this.legPushing.clear()
      this.legPullBlockedUntil.clear()
      this.chainDelta.clear()
      this.chainAnatomyCache.clear()
      this.armSwivelLastDir = { Left: 0, Right: 0 }
      this.armSwivelSwitchedAt = { Left: -1000, Right: -1000 }
      this.trunkYield = { roll: 0, yaw: 0 }
      this.trunkWish = null
      this.trunkScore = 0
      this.trunkRefScore = null
      this.trunkRefYield = null
      this.trunkPushing = false
      this.trunkDecaying = false
      this.trunkLocked = false
      this.trunkLastDir = { roll: 0, yaw: 0 }
      this.trunkSwitchedAt = { roll: -1000, yaw: -1000 }
      this.trunkScans = 0
      this.trunkMoved = false
      this.trunkEvalAt = -Infinity
      this.poseChanged = true
      this.spineBase = {
        spine: { ...this.currentJoints.spine },
        chest: { ...this.currentJoints.chest },
        neck: { ...this.currentJoints.neck },
      }
      this.resetPoleChoice()
      this.substepCount = 0
      this.currentJoints = this.zeroJoints()
      this.prevJoints = this.zeroJoints()
      this.rootShift.set(0, 0, 0)
      this.contactLift.set(0, 0, 0)
      this.groundLift.clear()
      this.groundDig.clear()
      this.legChainOffsets.clear()
      this.capabilityCache = undefined
      this.host.applyPose(this.currentJoints, this.rootForPose(), [], this.currentFingerExtras())
      // ⚠ 碰撞云必须跟着回到绑定姿态：它按**实时骨位**刷新，不刷新的话下一个求解器的
      // 第一个子步读到的是**上一个姿势**的云（实测同一 t 两次求解手臂关节差 0.0025 rad，
      // 腿一致 —— 正是「云滞后一帧」的特征）⇒ 确定性破了。
      this.host.cloud().refresh()
      // 身体尺寸要在绑定姿态下量（量完目标点要按尺寸重算一次）
      this.computeMetrics()
      for (const [id, p] of this.particles) {
        const t = this.targets.effectors[id]
        if (t === undefined) continue
        const g = this.resolveGoal(id, t)
        if (g === null) continue
        this.applyGoal(p, g, true, t.poleHint, t.upperDir)
      }
    }
  }

  /**
   * 末端被删掉时，把它名下的**持久状态**一起清掉。
   *
   * ⚠ 早先只 `particles.delete(id)`：链节投影偏移 / 地面抬升 / 地面下陷 / 腿链偏移
   * 都留在各自的 Map 里，末端回来时（同一段动作里手目标被摘掉又加回来）带着上一段
   * 历史的偏移 ⇒ 同一个目标解出不同的姿势。
   */
  private dropEffectorState(id: EndEffectorId): void {
    this.strengthSag.delete(id)
    this.chainOffsets.delete(id)
    this.chainPushing.delete(id)
    this.handContactOffsets.delete(id)
    this.handPushing.delete(id)
    this.legContactOffsets.delete(id)
    this.legPushing.delete(id)
    this.legPullBlockedUntil.delete(id)
    this.probeOffsets.delete(id)
    this.probeRanges.delete(id)
    this.groundLift.delete(id)
    this.groundDig.delete(id)
    this.legChainOffsets.delete(id)
    if (id === 'footL' || id === 'footR') this.toeContact.delete(id)
    if (id === 'handL' || id === 'handR') {
      const side = id === 'handL' ? 'Left' : 'Right'
      this.armShrunk[side] = false
      this.armSwivel[side] = 0
      this.armSwivelBudget[side] = ARM_CONTACT.maxRateRad
      this.anchorRelief[side] = freshAnchorRelief()
      this.anchorOffsets[side].set(0, 0, 0)
      this.anchorPushGap[side] = undefined
      this.anchorPushMoved[side] = false
    }
  }

  /** 目标落到粒子：位置变了就清速度（意图跳变不甩尾）。 */
  private applyGoal(
    p: Particle,
    g: ResolvedGoal,
    reset: boolean,
    hint?: 'back' | 'backOut' | 'out' | 'up',
    upperDir?: Vec3 | undefined,
  ): void {
    // 朝向无条件覆盖（含置空）：目标换了形态就该丢掉旧朝向 ✓
    p.forward = g.forward === null ? null : g.forward.clone()
    p.normal = g.normal === null ? null : g.normal.clone()
    if (hint !== undefined) p.poleHint = hint
    // 声明式上臂方向也要**跟着预设切换更新**（2026-11-23）：粒子在 A-pose 时创建
    //   （upperDir = null），切到奔跑预设时若不更新，声明就丢了 ⇒ 实机仍走候选表
    //   猜肘位 ⇒ 上臂外展 25.7°（离线每次新建求解器所以不复现 ⇒ 离线/实机差）。
    p.upperDir = upperDir === undefined
      ? null
      : new THREE.Vector3(upperDir.x, upperDir.y, upperDir.z).normalize()
    p.goal.copy(g.pos)
  }

  /**
   * 目标解析：语义锚点 → 当前几何上的具体坐标。
   *
   * 锚点每子步重解析（体段的轴随姿势变）→ 预设可以写「手贴大腿」而不写死坐标 ✓。
   */
  private resolveGoal(id: EndEffectorId, t: EndEffectorTarget): ResolvedGoal | null {
    const isHand = id === 'handL' || id === 'handR'
    if (t.anchor !== undefined) {
      const seg = this.host.anchorSegment(t.anchor!.part)
      if (seg === undefined) return null
      const axis = seg.b.clone().sub(seg.a).normalize()
      // 「上」= 体段的**解剖正面**，随骨一起转；「外」= 远离身体中线。
      //
      // 2026-12-12 改（原来取「世界竖直在段轴的垂直分量」）：大腿绕自身轴转了之后
      // （膝要是纯铰链，髋就得内 / 外旋），「世界竖直方向上的大腿表面」会从股四头肌
      // 那一侧滑到内收肌隆起那一侧，半径差 1~3cm，锚在大腿上的手于是被抬进下腹的
      // 褶皱里（实测 fuzz 基体 case-13：拇指入躯干 68.4mm）。「手搭大腿」说的是搭在
      // **股四头肌那一面**，与大腿绕自身轴转了多少无关 ⇒ 径向 0° 取解剖正面：
      //   · 大腿 / 小腿：绑定姿态的**前面**（+z，伸侧），随骨朝向转动；
      //   · 躯干：绑定姿态的**上面**（+y）。
      // 大腿竖直（站立）时两者与旧口径一致（旧代码的退化分支就是取 +z）✓。
      const part = t.anchor.part
      const isLeg = part.includes('Thigh') || part.includes('Shin')
      const aBone = part === 'leftThigh' ? BONE.upLegL
        : part === 'rightThigh' ? BONE.upLegR
          : part === 'leftShin' ? BONE.legL
            : part === 'rightShin' ? BONE.legR
              : BONE.hips
      const boneQ = this.host.boneQuat(aBone)
      const up = isLeg ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0)
      if (boneQ !== undefined) up.applyQuaternion(boneQ)
      up.addScaledVector(axis, -up.dot(axis))
      if (up.lengthSq() < 1e-9) {
        up.set(0, 1, 0).addScaledVector(axis, -axis.y)
        if (up.lengthSq() < 1e-9) up.set(0, 0, 1).addScaledVector(axis, -axis.z)
      }
      up.normalize()
      // 「外」= 远离身体中线。⚠ 不能用段中点的 x 符号：躯干这种**居中**的段
      //   中点在 x=0，左右手会解析到同一侧（右臂穿到身体另一侧，实测 168mm 穿插）。
      //   方向必须由**末端自身在哪一侧**决定。
      const outward = new THREE.Vector3(id === 'handL' || id === 'footL' ? 1 : -1, 0, 0)
      outward.addScaledVector(axis, -outward.dot(axis))
      if (outward.lengthSq() < 1e-9) outward.copy(up)
      outward.normalize()
      const theta = (t.anchor.radialDeg * Math.PI) / 180
      const dir = up.multiplyScalar(Math.cos(theta)).addScaledVector(outward, Math.sin(theta)).normalize()
      const hit = seg.surfaceAlong(t.anchor.t, dir)
      if (hit === null) return null
      // 锚点描述的是**接触点**（手掌触点 / 脚掌触点）
      const contact = hit.point.clone().addScaledVector(dir, t.anchor.gapM)

      // 指尖方向：没给就顺着**体段的表面切向**（不是段轴）。
      //
      // 为什么不能直接用段轴：肢体是锥形的（大腿近膝更细），顶面沿长度下沉；
      // 手掌平贴在上面时，指尖要跟着坡度走，掌根（腕后那截）才不会被抬离面、
      // 指尖才不扎进面（实测：按段轴放 → 掌根入面 9mm、掌心离面 10mm ✗）。
      const forward = t.forward !== undefined
        ? new THREE.Vector3(t.forward.x, t.forward.y, t.forward.z).normalize()
        : surfaceTangent(seg, t.anchor.t, dir)
      const normal = t.normal !== undefined
        ? new THREE.Vector3(t.normal.x, t.normal.y, t.normal.z).normalize()
        : dir.clone().negate()
      if (isHand) {
        // 触点 → 腕：沿手轴回退「腕→掌心」，再沿掌心法向退「掌厚」
        const m = this.metrics.hand
        const pos = contact.clone().addScaledVector(forward, -m.along).addScaledVector(normal, -m.offset)
        return { pos, forward, normal }
      }
      // 脚：脚掌触点在地面 → 踝在触点上方「踝高」处
      const pos = contact.clone().addScaledVector(new THREE.Vector3(0, 1, 0), this.metrics.foot.height)
      return { pos, forward, normal }
    }
    if (t.pos === undefined) return null
    const forward = t.forward !== undefined
      ? new THREE.Vector3(t.forward.x, t.forward.y, t.forward.z).normalize()
      : null
    const normal = t.normal !== undefined
      ? new THREE.Vector3(t.normal.x, t.normal.y, t.normal.z).normalize()
      : null
    return { pos: new THREE.Vector3(t.pos.x, t.pos.y, t.pos.z), forward, normal }
  }

  /**
   * 量身体尺寸（绑定姿态下量一次，姿势无关）：
   *  · 腕→掌心沿手轴距离 + 掌厚（手目标点的换算依据）；
   *  · 踝离脚底的高度（脚目标点的换算依据）。
   *
   * 探针约定：`effectorProbes(id)[0]` = 掌心/脚掌中心的顶点索引。
   */
  private computeMetrics(): void {
    if (this.metricsReady) return
    const root = this.rootForPose()
    const zero = this.zeroJoints()
    for (const side of ['Left', 'Right'] as const) {
      const m = this.host.handMetrics(side)
      this.metrics.hand = { along: m.along, offset: m.offset }
    }
    for (const side of ['Left', 'Right'] as const) {
      const id: EndEffectorId = side === 'Left' ? 'footL' : 'footR'
      const probes = this.host.effectorProbes(id)
      if (probes.length === 0) continue
      const pos = this.host.applyPose(zero, root, probes)
      let minY = Infinity
      for (let i = 0; i < probes.length; i++) minY = Math.min(minY, pos[i * 3 + 1])
      const ankle = this.host.boneAt(`mixamorig${side}Foot`)
      this.metrics.foot = { height: Math.max(0.01, ankle.y - minY) }
    }
    this.metricsReady = true
  }

  /**
   * 当前关节表（表现层输出）。
   *
   * 返回**深拷贝**：此前直接返回内部 `currentJoints` 引用，调用方（或测试里
   * `const prev = solver.joints()`）与求解器共享同一对象，下一次 step 会同时改掉
   * 调用方手里的「旧值」→ 连续动作的帧间差与腕稳定性门禁恒为 0（issue 011 已知
   * 局限第 5 条的测试别名掩盖）。表现层仍拿到逐位相同的数值。
   */
  joints(): JointRotations {
    const out: JointRotations = {}
    for (const [j, r] of Object.entries(this.currentJoints)) out[j] = { x: r.x, y: r.y, z: r.z }
    return out
  }

  /**
   * 支撑夹取后的有效根位：外部盒（rootDrop 语义）托住髋骨。
   *
   * 坐姿接触发生在**皮肤**（臀最低点），髋骨悬在座面上方 rootDrop（臀落差，
   * 宿主量网格得出）—— 所以 root 的下限 = 盒顶 + rootDrop，不是盒顶本身。
   * 根是运动学的（跟随意图），支撑夹取在这里做成硬约束：意图把骨盆放进座面
   * 也托出来（stand 拖到椅子上不穿座 ✓）。
   */
  private rootForPose(): Vec3 {
    const root = this.targets.root
    // 平衡投影（Phase 3a）+ 全身接触修正（Phase 3c）累积的根位偏移
    const base: Vec3 = {
      x: root.x + this.rootShift.x + this.contactLift.x,
      y: root.y + this.contactLift.y,
      z: root.z + this.rootShift.z + this.contactLift.z,
    }
    if (this.externalColliders.length === 0) return base
    const out: Vec3 = { ...base }
    const p = tmpA.set(base.x, base.y, base.z)
    for (const c of this.externalColliders) {
      if (c.rootDrop === undefined) continue
      // 根的 xz 落在脚印内（外扩 6cm 容臀缘悬出）才支撑；斜面没有脚印边界
      if (!colliderFootprintContains(p, c, 0.06)) continue
      const floor = colliderTopY(c, p.x, p.z) + c.rootDrop
      if (out.y < floor) out.y = floor
    }
    return out
  }

  /** 调试：身体尺寸（手：腕→掌心沿手轴距离、掌厚；脚：踝高）。 */
  debugMetrics(): { hand: { along: number; offset: number }; foot: { height: number } } {
    return {
      hand: { ...this.metrics.hand },
      foot: { ...this.metrics.foot },
    }
  }

  /**
   * **渲染用**：求解器实际生效的根位（意图根 + 平衡投影 + 接触抬升 + 外部碰撞体托底）。
   *
   * ⚠ 渲染必须用它，不能用 `targets.root`：求解器内部所有几何（探针、粒子、接触、
   *   穿深）都按 `rootForPose()` 算，渲染却按意图根摆髋骨的话，画面与求解器量到的
   *   姿势会差出 7~10cm（实测脚滑），而且差多少取决于平衡与接触修正在当帧挪了多少
   *   —— 看起来就是「脚在地面上随机滑」。
   */
  effectiveRoot(): Vec3 {
    return this.rootForPose()
  }

  /**
   * 调试：根位被物理约束挪了多少（米）—— 平衡投影（xz）+ 全身接触（xyz）。
   * 门禁用它确认「约束真的生效」而不是只看最终姿势。
   */
  debugRootOffset(): Vec3 {
    return {
      x: this.rootShift.x + this.contactLift.x,
      y: this.contactLift.y,
      z: this.rootShift.z + this.contactLift.z,
    }
  }

  /** 调试：各末端的目标（IK 跟踪的就是它；粒子层已删除，只剩目标）。 */
  debugState(): Record<string, { goal: THREE.Vector3 }> {
    const out: Record<string, { goal: THREE.Vector3 }> = {}
    for (const [id, p] of this.particles) {
      out[id] = { goal: p.goal.clone() }
    }
    return out
  }

  /** 是否已落定（速度低于阈值）。 */
  settled(): boolean {
    return this.isSettled
  }

  /**
   * 清空意图目标：求解器停摆（视口不再改姿势）。
   *
   * 用途：从归档回放「钉死的关节表」——旧档没有意图，只能直接钉关节角；
   * 这时求解器必须让位，否则下一帧又把它解回去 ✓。
   */
  clearTargets(): void {
    this.targets = { root: { x: 0, y: 0, z: 0 }, effectors: {} }
    this.isSettled = true
  }

  /** 推进 n 个子步（默认 substepsPerStep），返回当前关节表深拷贝。 */
  step(substeps = this.cfg.substepsPerStep): JointRotations {
    // 已落定：再 step 不应把已稳定的姿势重新唤醒（补丁层的有状态修正会在落定后
    // 继续蠕动：sit 反复 step(1) 曾出现腕关节 13° 的周期震荡，门禁因引用别名没看见）。
    if (this.isSettled) return this.joints()
    for (let i = 0; i < substeps; i++) {
      this.chainCorrectionCount = 0
      this.substep()
      if (this.isSettled) break
    }
    return this.joints()
  }

  /** 诊断：最近一个子步的链节修正触发次数。 */
  debugChain(): number {
    return this.chainCorrectionCount
  }

  /** 推进到落定（固定子步上限 → 确定性），返回关节表深拷贝。 */
  settle(): JointRotationsResult {
    if (!this.isSettled) {
      for (let i = 0; i < this.cfg.maxSubsteps; i++) {
        this.substep()
        if (this.isSettled) break
      }
    }
    return { joints: this.joints(), settled: this.isSettled }
  }

  // ── 单个子步 ───────────────────────────────────────────────────────
  private substep(): void {
    this.substepCount++
    this.stateMoved = false
    this.trunkMoved = false
    this.movedByM = 0
    this.armSwivelBudget.Left = ARM_CONTACT.maxRateRad
    this.armSwivelBudget.Right = ARM_CONTACT.maxRateRad
    // 能力缓存每子步清一次：体型 morph / rebind 之后宿主的能力会变
    this.capabilityCache = undefined
    this.refreshGoals()
    this.solveIk()
    // 躯干让位放在 IK **之后**：评估的是这个子步刚算出来的姿势，而且正好赶在落定判据
    // 之前 —— 其余修正已经静下来的那一刻（放 IK 之前评估的是上一子步的姿势，且那之后
    // 求解器直接宣布落定，评估根本轮不到）。
    if (this.cfg.trunkYield) {
      this.evaluateTrunkYield()
      this.updateTrunkYield()
    }
    if (this.cfg.meshAnchored) this.updateAnchoredRelief()
    if (this.cfg.anchorPush) this.updateAnchorPush()
    this.updateSettled()
  }

  /**
   * 挑肘的朝向：候选逐个解 IK，用「上臂中点 + 肘 + 前臂中点离躯干/腿的间隙」评分。
   *
   * ⚠ 必须把**上臂中点**也算进去（2026-11-18 实机事故）：只看肘与前臂时，
   * 目标在身体另一侧的场景会让 IK 把**上臂从躯干里穿过去** ——
   * 实测上臂插进胸口 112mm，手是好的但整条胳膊穿模 ✓。
   *
   * 提示（poleHint）只给偏好分，不强制 —— 提示与身体冲突时物理优先 ✓。
   */
  /**
   * 臂的 pole 统一入口（2026-11-23）：**声明优先**。
   *
   * 预设声明了 upperDir（上臂解剖方向）时，所有路径（主解 / 收回候选 / 方向
   * 扫掠）都必须用它 —— 早先只在主解用声明，回退路径仍走候选表，于是实机上
   * 收缩触发时 pole 退回 'back'（横向 0.5）⇒ 上臂外展 25.7°（离线 6°、实机
   * 25.7° 的差就出在这里）。声明被旁路 = 预设的解剖意图在回退时丢失 ✓
   */
  private armPole(
    side: 'Left' | 'Right',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    target: THREE.Vector3,
    hint: 'back' | 'backOut' | 'out' | 'up',
    align: THREE.Vector3 | null,
    upperDir: THREE.Vector3 | null,
    /** false = 候选评估（收回 / 方向扫掠）：只套用当前偏角，不扫、不改状态。 */
    commit = true,
  ): THREE.Vector3 {
    const anchored = this.targets.effectors[side === 'Left' ? 'handL' : 'handR']?.anchor !== undefined
    // 锚定手在搜索期间用冻结的基准 pole（见 `updateAnchoredRelief`）。
    const frozen = anchored ? this.anchorRelief[side].pole : null
    const pole = upperDir !== null ? upperDir.clone() : (frozen ?? this.chooseArmPole(side, chain, target, hint, align))
    if (!this.cfg.armContact) return pole
    // **锚定手不参与代理口径的肘位让路**（issue 010 Phase 3b 余项②）：锚点语义就是接触
    //（手搭腿 / 手贴面），链贴着身体正是姿势本身；让代理解析器去扫肘位会把前臂从腿上掀起来
    //（实测 sit：手-腿间隙 −11.8mm、手入大腿 18mm）✓。锚定手的偏角只由
    // `updateAnchoredRelief`（子步末、按实际网格读数爬山）改，这里只负责把当前偏角套上去。
    if (anchored) {
      const axis = target.clone().sub(chain.shoulderPos)
      if (axis.lengthSq() < 1e-10) return pole
      return pole.clone().applyAxisAngle(axis.normalize(), this.armSwivel[side])
    }
    return this.resolveArmContact(side, chain, target, pole, commit)
  }

  /**
   * 手臂链对躯干 / 腿的接触解析（issue 010 Phase 3b）。
   *
   * 肘是欠定自由度：手位定了，肘可以绕「肩→腕」轴转。候选表只有 4 个方向，穿模时
   * 靠 `projectChainGoals` 把**目标**往外挪（目标空间补丁）等于改意图：手跑到别处
   * 去了，肘仍然贴着肋骨。真正的接触约束要在关节空间里解：扫 swivel 角，取链上
   * 净空最大的肘位（解剖 twist 超限由 `solveTwoBoneAnatomical` 自己重选折叠平面）✓。
   *
   * 只在当前肘位净空低于 `minClearM` 时扫，新肘位要领先 `switchMarginM` 才换（防抖：
   * 否则两个肘位来回翻 → 肘抖），扫到 `goodEnoughM` 就早停。
   * **不写回 `poleChoice`**：手朝向（`foreDirOf`）读它，写回会让手按新前臂摆朝向，
   * 而目标投影 / 指尖避让没在新肘位下重跑 ⇒ 手反而扎进身体（实测拇指入躯干 96mm）✗。
   *
   * **偏角是持久状态 + 速率限制**（2026-12-09）：无状态的「每子步从基准 pole 重新扫」
   * 在骨盆 / 上胸补进碰撞云之后会把求解器拖进混沌（实测体型 case-4：右肩每子步跳
   * 300°，永不落定）—— 手朝向跟着前臂走、目标投影又跟着手朝向走，扫出来的肘位每
   * 子步都不同，形成正反馈。改成「偏角 `armSwivel` 持久 + 单子步最多转 `maxRateRad`」
   * 之后反馈环被限速，既能扫满整圈找到空位，又不会来回翻 ✓。
   * 基准 pole 本身够空（≥ goodEnoughM）时偏角直接归零：意图变回「肘在解剖位」时不留
   * 上一段历史的偏角 ✓（归零后净空仍 ≥ goodEnoughM，不会再被扫回去 ⇒ 不产生 2 周期）。
   */
  private resolveArmContact(
    side: 'Left' | 'Right',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    target: THREE.Vector3,
    pole: THREE.Vector3,
    commit = true,
  ): THREE.Vector3 {
    const axis = target.clone().sub(chain.shoulderPos)
    if (axis.lengthSq() < 1e-10) return pole
    axis.normalize()
    const at = (ang: number): THREE.Vector3 => pole.clone().applyAxisAngle(axis, ang)
    const handId: EndEffectorId = side === 'Left' ? 'handL' : 'handR'
    const ikAt = (ang: number): TwoBoneSolution => this.solveChain(chain, target, at(ang), 'arm', side)
    const chainClearOf = (ik: TwoBoneSolution): number =>
      this.armChainClearance(ik, target, chain.shoulderPos, side)
    const handClearOf = (ik: TwoBoneSolution): number =>
      this.handClearanceAt(handId, side, chain.shoulderPos, target, ik.elbowPos)
    const cur = this.armSwivel[side]
    const curIk = ikAt(cur)
    const curClear = chainClearOf(curIk)
    const curHand = handClearOf(curIk)
    const tol = ARM_CONTACT.handTolM
    if (curClear >= ARM_CONTACT.minClearM) {
      // 当前肘位够空：不动；基准 pole 很空时**逐步**放松回基准（回到解剖意图）。
      // 逐步而不是一步归零：一步归零会在「落定后的下一个子步」把肘位甩出去几十度
      //（实测 run 预设落定后单子步关节变化 66°）；每步还要验「下一个角度仍够空」，
      // 否则放松会撞回紧位、被扫掠推回去形成 2 周期 ✓。
      // 放松同样受「手不许变差」约束：肘往身体收回去时前臂转向身体，手可能跟着扎进去。
      if (cur !== 0 && chainClearOf(ikAt(0)) >= ARM_CONTACT.goodEnoughM) {
        const budget = this.armSwivelBudget[side]
        const stepAng = -Math.sign(cur) * Math.min(Math.abs(cur), budget)
        const next = cur + stepAng
        if (stepAng !== 0) {
          const nextIk = ikAt(next)
          if (
            chainClearOf(nextIk) >= ARM_CONTACT.minClearM &&
            handClearOf(nextIk) >= curHand - tol
          ) {
            this.armSwivel[side] = next
            this.armSwivelBudget[side] = budget - Math.abs(stepAng)
            this.stateMoved = true
          }
        }
      }
      return at(this.armSwivel[side])
    }
    // 扫掠：**链优先，手只做平局裁剪**（issue 010 Phase 3b 余项②）。
    //   · 链：原口径 —— 由近及远、正负交替，净空领先 `switchMarginM` 才换
    //     （保持「肘动得最少」的偏好，防抖）；
    //   · 手：只在**链已经解开**（≥ goodEnoughM）的候选之间挑手最不差的那个，且要
    //     领先 `handTolM` 才换（滞回：不因噪声来回翻）。
    // ⚠ 手判据**不能否决链的修复**（2026-12-09 实测）：代理手判据与真网格差 8~12mm，
    //   把「手不许变差」当硬约束时链的修复被整个拦掉 —— 实测体型 case-4 链穿深
    //   23.3 → 40.1mm，手却一点没变好（基体 8.0 → 8.8mm、体型 14.0 → 14.0mm）✗。
    //   限速后的中间落点同样不能逐个把关（实测贴胸：目的地手 −4.1mm，但每个 20° 落点
    //   都过不了「不差于当前 +22mm − 5mm」⇒ 解析器等于被关掉，链 7.9 → 14.4mm）✗。
    const cands: { ang: number; c: number; ik: TwoBoneSolution }[] = []
    let chainAng = cur
    let chainClear = curClear
    for (let i = 1; i <= ARM_CONTACT.scanSteps * 2; i++) {
      // 由近及远、正负交替：先试小角度（离当前肘位最近）
      const k = Math.ceil(i / 2)
      const ang = cur + (i % 2 === 0 ? 1 : -1) * (k / ARM_CONTACT.scanSteps) * ARM_CONTACT.maxRad
      if (Math.abs(ang) > ARM_CONTACT.maxRad) continue
      const ik = ikAt(ang)
      const c = chainClearOf(ik)
      cands.push({ ang, c, ik })
      if (c > chainClear + ARM_CONTACT.switchMarginM) {
        chainClear = c
        chainAng = ang
      }
    }
    let pickAng = chainAng
    if (chainClear >= ARM_CONTACT.goodEnoughM) {
      let bestH = chainAng === cur ? curHand : handClearOf(ikAt(chainAng))
      for (const cand of cands) {
        if (cand.c < ARM_CONTACT.goodEnoughM) continue
        const h = handClearOf(cand.ik)
        if (h > bestH + tol) {
          bestH = h
          pickAng = cand.ang
        }
      }
    }
    // 候选评估（收回 / 方向扫掠的每个候选目标）：照常扫，但**不改状态、不耗预算** ——
    // 偏角是相对「肩→腕」轴的角度，不同候选目标的轴不同，让候选改状态就会把它搅乱
    //（实测基体 case-18：偏角在 120~135° 之间 4 周期翻转、永不落定）✓。
    if (!commit) return at(pickAng)
    return at(this.commitSwivel(side, cur, pickAng))
  }

  /**
   * 脊柱 / 胸 / 颈的基准角：有头部目标时按前倾角分摊，否则用规范复位时记下的基准角。
   */
  private spineBaseAngles(): {
    spine: { x: number; y: number; z: number }
    chest: { x: number; y: number; z: number }
    neck: { x: number; y: number; z: number }
  } {
    if (this.targets.head === undefined) return this.spineBase
    const pelvis = this.host.boneAt('mixamorigHips')
    const dir = tmpA.set(this.targets.head.x, this.targets.head.y, this.targets.head.z).sub(pelvis).normalize()
    // 与世界竖直的夹角 = 前倾角（正值 = 前倾 ✓，与 poses.ts 的 spine.x 语义一致）
    const pitch = Math.atan2(dir.z, Math.max(1e-6, dir.y))
    const share = 0.4
    return {
      spine: { x: pitch * share, y: 0, z: 0 },
      chest: { x: pitch * share, y: 0, z: 0 },
      neck: { x: pitch * (1 - share * 2), y: 0, z: 0 },
    }
  }

  /**
   * 躯干让位候选的网格目标值（越小越好）：把候选让位量写进脊柱 → 摆上去 → 刷新窄相
   * 目标面 → **两侧**手臂按锁骨节律与当前肘位各重解一次 → 量
   * max(链穿深, 手穿深 − 容差)，取两侧里最差的。
   *
   * 两侧都量：躯干一转两条手臂一起变，只量穿透的那一侧会让「修好左手、弄坏右手」的
   * 候选蒙混过关（v2 第一版实测 case-48 软接触 36.0 → 52.6mm）。手也计入：躯干一动头
   * 跟着动，手相对头的位置会变（v2 第一版实测 case-44 拇指入头 0 → 66.3mm）。
   */
  private trunkTrialScore(roll: number, yaw: number): number {
    const sc = this.refreshSelfContact()
    const trial = this.host.trialPose
    if (sc === null || trial === undefined) return 0
    const joints = this.currentJoints
    const binding = this.host.binding
    const zSign = binding.zSign
    const root = this.rootForPose()
    const extras = this.currentFingerExtras()
    const saved = {
      spine: joints.spine, chest: joints.chest, clavicleL: joints.clavicleL, clavicleR: joints.clavicleR,
    }
    const base = this.spineBaseAngles()
    joints.spine = { x: base.spine.x, y: base.spine.y + yaw * 0.5, z: base.spine.z + roll * 0.5 }
    joints.chest = { x: base.chest.x, y: base.chest.y + yaw * 0.5, z: base.chest.z + roll * 0.5 }
    let worst = 0
    try {
      trial(joints, root, [], extras, () => {
        // 骨架此刻停在候选脊柱上（嵌套的 trial 用完还原到候选姿势）
        const at = (name: string): THREE.Vector3 => this.host.boneAt(name)
        sc.refreshTargets((verts) => trial(joints, root, verts, extras), {
          hips: at(BONE.hips), spine3: at(BONE.spine3), neck: at(BONE.neck), headTop: at(BONE.headTop),
          hipL: at(BONE.upLegL), kneeL: at(BONE.legL), ankleL: at(BONE.footL),
          hipR: at(BONE.upLegR), kneeR: at(BONE.legR), ankleR: at(BONE.footR),
        })
        for (const side of ['Left', 'Right'] as const) {
          const id: EndEffectorId = side === 'Left' ? 'handL' : 'handR'
          const p = this.particles.get(id)
          if (p === undefined) continue
          const sJoint = side === 'Left' ? 'shoulderL' : 'shoulderR'
          const eJoint = side === 'Left' ? 'elbowL' : 'elbowR'
          const wJoint = side === 'Left' ? 'wristL' : 'wristR'
          const cJoint = side === 'Left' ? 'clavicleL' : 'clavicleR'
          const upperOffset = chainOffset(binding, sJoint, eJoint)
          const foreOffset = chainOffset(binding, eJoint, wJoint)
          const clavBone = JOINT_BONES[cJoint]
          const chestQuat = this.host.boneParentQuat(clavBone)
          const clavPos = this.host.boneAt(clavBone)
          const shoulderLive = this.host.boneAt(JOINT_BONES[sJoint])
          const toGoal = p.goal.clone().sub(shoulderLive)
          const chestDown = new THREE.Vector3(0, -1, 0).applyQuaternion(chestQuat)
          const elevationDeg = toGoal.lengthSq() < 1e-12
            ? 0
            : (toGoal.normalize().angleTo(chestDown) * 180) / Math.PI
          const clavUpDeg = THREE.MathUtils.clamp(
            SCAPULAR_RHYTHM.gain * Math.max(0, elevationDeg - SCAPULAR_RHYTHM.startDeg),
            0,
            SCAPULAR_RHYTHM.maxDeg,
          )
          const fwdAxis = new THREE.Vector3(0, 0, 1).applyQuaternion(chestQuat)
          const sideSign = (side === 'Left' ? 1 : -1) * zSign
          const clavQ = new THREE.Quaternion().setFromAxisAngle(fwdAxis, sideSign * (clavUpDeg * Math.PI) / 180)
          const clavWorld = chestQuat.clone().multiply(clavQ)
          const armRest = binding.boneRest.get(JOINT_BONES[sJoint])
          const clavRest = binding.boneRest.get(clavBone)
          const armOff = armRest !== undefined && clavRest !== undefined
            ? armRest.clone().sub(clavRest)
            : new THREE.Vector3()
          const shoulderPos = clavPos.clone().add(armOff.applyQuaternion(clavWorld))
          const chain = { shoulderPos, parentQuat: clavWorld, upperOffset, foreOffset }
          const target = clampToReach(
            shoulderPos, p.goal, upperOffset.length(), foreOffset.length(), JOINT_LIMITS.elbowFlexMaxDeg,
          )
          const pole = this.currentArmPole(side, chain, target)
          const ik = this.solveChain(chain, target, pole, 'arm', side)
          const anchored = this.targets.effectors[id]?.anchor !== undefined
          const arm = this.trialArmEulers(side, chain, target, ik, anchored)
          const trialJoints: JointRotations = {
            ...joints,
            [cJoint]: localQuatToPoseEuler(clavQ, zSign),
            [sJoint]: localQuatToPoseEuler(ik.shoulderLocal, zSign),
            [eJoint]: arm.elbow,
            [wJoint]: arm.wrist,
          }
          const d = sc.armDepth(side, (verts) => trial(trialJoints, root, verts, extras), shoulderPos)
          worst = Math.max(worst, d.chain, Math.max(0, d.hand - ANCHOR_RELIEF.handTolM))
        }
      })
    } finally {
      joints.spine = saved.spine
      joints.chest = saved.chest
      joints.clavicleL = saved.clavicleL
      joints.clavicleR = saved.clavicleR
      // 目标面被候选刷新过：强制下一次 `refreshSelfContact` 按当前姿势重建
      this.selfContactReady = false
    }
    return worst
  }

  /**
   * 躯干让位：每子步先核验**实际**姿势（安全阀），其余修正静下来之后才按节拍评估候选
   * （roll ± / yaw ± 各 `probeRad`），挑明显更好的那个记成让位目标。
   */
  private evaluateTrunkYield(): void {
    const cur = this.trunkYield
    const delta = this.jointDelta()
    const changed = this.stateMoved || this.movedByM > 0 || this.balanceMoved > 0 || this.contactMoved > 0 || delta > 0
    let actual: number | null = null
    // 安全阀（每子步，不等节拍）：候选是**预测**出来的（试摆里手臂的重解与主路径不完全
    // 同一条链），让位之后实际姿势反而变差就退回并上锁。对照 = 这一轮里见到的**最小**
    // 实际值，退回到那个值对应的让位量（不是退回零：让位是 1.5°/子步挪过去的，退回零
    // 会把已经挣到的净空一起丢掉）。
    //
    // 两条实测教训：
    //   · 36 组门禁 case-2：让位给另一条手臂腾了位置，这条手臂的前臂反而扎进躯干
    //     23.7mm（试摆没预见到）；
    //   · 100 组 case-95：子步 22 让位再挪 1.5°，实际穿深从 4.6mm 跳到 33.8mm，子步 24
    //     就落定了 —— 核验原先只挂在评估节拍上（每 3 子步），根本没赶上。
    // 姿势没变过就沿用上次的读数（量一次要蒙皮 + 两侧窄相，约 3ms）。
    if (this.trunkRefScore !== null && this.trunkRefYield !== null && changed) {
      actual = this.trunkActualScore()
      if (actual > this.trunkRefScore + TRUNK_YIELD.worseM) {
        this.trunkYield = { ...this.trunkRefYield }
        this.trunkWish = null
        this.trunkLocked = true
        this.trunkPushing = true
        this.trunkRefScore = null
        this.trunkRefYield = null
        this.trunkMoved = true
        return
      }
      if (actual < this.trunkRefScore) {
        this.trunkRefScore = actual
        this.trunkRefYield = { ...cur }
      }
    }
    // 上锁之后不再评估候选（退回让位量只是止损，再扫会把躯干重新推走）。
    if (this.trunkLocked) return
    // 其余修正静下来（= 够得上落定判据）才评估候选；让位量自己在挪的时候不评估。
    const quiet = !this.stateMoved && this.movedByM <= 2e-4 && this.balanceMoved <= 1e-4 && this.contactMoved <= 1e-4
      && delta < this.cfg.settleJointDelta
    if (!quiet) return
    if (this.substepCount - this.trunkEvalAt < TRUNK_YIELD.everySubsteps) return
    this.trunkEvalAt = this.substepCount
    if (this.trunkScans >= TRUNK_YIELD.maxScans) return
    if (actual === null) actual = this.trunkActualScore()
    const now = this.trunkTrialScore(cur.roll, cur.yaw)
    this.trunkScore = now
    // 这一轮结束：没有穿模可修，或没有更好的候选了。让位量还没收回零之前对照继续留着
    // （慢收的过程同样要核验，否则「收回去之后又变差」没人管）。
    const endEpisode = (): void => {
      this.trunkWish = null
      if (this.trunkYield.roll === 0 && this.trunkYield.yaw === 0) {
        this.trunkRefScore = null
        this.trunkRefYield = null
      }
    }
    // 实际与试摆必须**都**看见穿模才动躯干：试摆里手臂的重解不含主路径的链节投影与接触
    // 偏移，两者不一致时候选的排序没有意义。实测 biomech fuzz 的 case-55 / case-76：实际
    // 穿深 0.0mm、试摆说超过 6mm，让位一动就把求解拖进永不落定的翻转。
    if (actual <= TRUNK_YIELD.enterM || now <= TRUNK_YIELD.enterM) {
      endEpisode()
      return
    }
    this.trunkScans++
    const probe = TRUNK_YIELD.probeRad
    const cands: Array<[number, number]> = [[probe, 0], [-probe, 0], [0, probe], [0, -probe]]
    let best = now
    let bestAt: [number, number] | null = null
    for (const [dr, dy] of cands) {
      const r = THREE.MathUtils.clamp(cur.roll + dr, -TRUNK_YIELD.maxRollRad, TRUNK_YIELD.maxRollRad)
      const y = THREE.MathUtils.clamp(cur.yaw + dy, -TRUNK_YIELD.maxRollRad, TRUNK_YIELD.maxYawRad)
      if (Math.abs(r - cur.roll) < 1e-6 && Math.abs(y - cur.yaw) < 1e-6) continue
      const c = this.trunkTrialScore(r, y)
      if (c < best - TRUNK_YIELD.betterM) {
        best = c
        bestAt = [r, y]
      }
    }
    if (bestAt === null) {
      endEpisode()
      return
    }
    this.trunkWish = { roll: bestAt[0], yaw: bestAt[1] }
    if (this.trunkRefScore === null) {
      this.trunkRefScore = actual
      this.trunkRefYield = { ...cur }
    }
  }

  /** 实际姿势（当前关节表蒙皮出来的）两条手臂的真网格目标值，取最差的。 */
  private trunkActualScore(): number {
    const sc = this.refreshSelfContact()
    if (sc === null) return 0
    let worst = 0
    for (const side of ['Left', 'Right'] as const) {
      const shoulder = this.host.boneAt(side === 'Left' ? BONE.armL : BONE.armR)
      const d = sc.armDepth(side, (verts) => this.meshSkin(verts), shoulder)
      worst = Math.max(worst, d.chain, Math.max(0, d.hand - ANCHOR_RELIEF.handTolM))
    }
    return worst
  }

  /**
   * 按评估出来的目标挪躯干让位量：限速 + 每根轴的翻转窗口；需求消失后慢收，收的过程
   * 里再被推就上锁不再收（否则「推—收」来回摆、落不了定）。
   */
  private updateTrunkYield(): void {
    const roll0 = this.trunkYield.roll
    const yaw0 = this.trunkYield.yaw
    const wish = this.trunkWish
    const allow = (axis: 'roll' | 'yaw', dir: number): number => {
      if (dir === 0) return 0
      if (
        this.trunkLastDir[axis] !== 0
        && dir !== this.trunkLastDir[axis]
        && this.substepCount - this.trunkSwitchedAt[axis] < TRUNK_YIELD.flipWindow
      ) return 0
      this.trunkLastDir[axis] = dir
      this.trunkSwitchedAt[axis] = this.substepCount
      return dir
    }
    if (wish !== null) {
      this.trunkPushing = true
      if (this.trunkDecaying) this.trunkLocked = true
      this.trunkDecaying = false
      const dR = wish.roll - roll0
      const dY = wish.yaw - yaw0
      const stepR = allow('roll', Math.sign(dR)) * Math.min(Math.abs(dR), TRUNK_YIELD.maxStepRad)
      const stepY = allow('yaw', Math.sign(dY)) * Math.min(Math.abs(dY), TRUNK_YIELD.maxStepRad)
      this.trunkYield.roll = THREE.MathUtils.clamp(roll0 + stepR, -TRUNK_YIELD.maxRollRad, TRUNK_YIELD.maxRollRad)
      this.trunkYield.yaw = THREE.MathUtils.clamp(yaw0 + stepY, -TRUNK_YIELD.maxRollRad, TRUNK_YIELD.maxYawRad)
    } else {
      if (this.trunkPushing && this.trunkScore <= TRUNK_YIELD.enterM) this.trunkPushing = false
      if (!this.trunkPushing && !this.trunkLocked) {
        const r = TRUNK_YIELD.relaxPerSubstepRad
        this.trunkYield.roll = Math.abs(roll0) <= r ? 0 : roll0 - Math.sign(roll0) * r
        this.trunkYield.yaw = Math.abs(yaw0) <= r ? 0 : yaw0 - Math.sign(yaw0) * r
        if (this.trunkYield.roll !== roll0 || this.trunkYield.yaw !== yaw0) this.trunkDecaying = true
      }
    }
    if (Math.abs(this.trunkYield.roll - roll0) > 1e-9 || Math.abs(this.trunkYield.yaw - yaw0) > 1e-9) {
      this.trunkMoved = true
    }
  }

  /**
   * 锚定手在**基准肘位**（偏角 0）下的指尖方向（肘 → 腕）。
   *
   * 手搭在面上时朝向由面决定，不该跟着肘位让位转：主路径与试摆都按它摆腕（再按腕的
   * 解剖限度夹取），所以肘让开多少，手在世界里基本不动。
   */
  private anchoredHandForward(
    side: 'Left' | 'Right',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    target: THREE.Vector3,
  ): THREE.Vector3 {
    const p = this.particles.get(side === 'Left' ? 'handL' : 'handR')
    const base = p?.upperDir != null ? p.upperDir.clone() : this.poleChoice[side].clone()
    const ik0 = this.solveChain(chain, target, base, 'arm', side)
    const d = target.clone().sub(ik0.elbowPos)
    return d.lengthSq() > 1e-12 ? d.normalize() : new THREE.Vector3(0, -1, 0)
  }

  /**
   * 候选肘位下按主路径同一套规则摆出的肘 / 腕关节（欧拉）。
   *
   * 试摆里若只换肩 / 肘、腕沿用上一子步的值，候选肘位下的手朝向就是**错的** —— 实际
   * 求解里手跟着前臂转（实测：试摆判手不穿、实际摆出来手扎进躯干 46mm）。这里把主路径
   * 的手系推导照搬一遍：手顺前臂 + 掌心朝体侧 → 腕夹取 → 腕滚转搬到前臂（截到解剖上限
   * 85°，截断时手的朝向会变）。指尖避让（keepFingersOut）依赖上一子步的探针偏移，试摆
   * 里不重跑。
   */
  private trialArmEulers(
    side: 'Left' | 'Right',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    target: THREE.Vector3,
    ik: TwoBoneSolution,
    anchored = true,
  ): { elbow: { x: number; y: number; z: number }; wrist: { x: number; y: number; z: number } } {
    const zSign = this.host.binding.zSign
    const p = this.particles.get(side === 'Left' ? 'handL' : 'handR')
    const foreDir = target.clone().sub(ik.elbowPos)
    if (foreDir.lengthSq() < 1e-12) foreDir.set(0, -1, 0)
    foreDir.normalize()
    // 锚定手：手朝向按基准肘位下的前臂方向（不跟肘走）；自由手：跟着候选前臂走。
    const forward = p?.forward != null
      ? p.forward.clone()
      : anchored ? this.anchoredHandForward(side, chain, target) : foreDir.clone()
    const normal = p?.normal != null ? p.normal.clone() : this.inwardPalmDir(chain.shoulderPos, side)
    const desired = makeHandFrame(clampWristPose(forward, foreDir, normal), normal)
    const elbowWorld = chain.parentQuat.clone().multiply(ik.shoulderLocal).multiply(ik.elbowLocal)
    const wristLocal = solveHandOrientation(this.restFrames[side], desired, elbowWorld)
    const restQuat = this.host.restBoneQuat(BONE[side === 'Left' ? 'foreArmL' : 'foreArmR'])
    if (restQuat !== undefined) wristLocal.multiply(restQuat)
    // 腕的轴向滚转搬到前臂（与主路径同一套代数）
    const R = elbowWorld.clone().multiply(wristLocal).multiply(elbowWorld.clone().invert())
    const { twistDeg } = swingTwist(R, foreDir)
    const capped = THREE.MathUtils.clamp(twistDeg, -WRIST_LIMITS.forearmPronationMaxDeg, WRIST_LIMITS.forearmPronationMaxDeg)
    const twistWorld = new THREE.Quaternion().setFromAxisAngle(foreDir, (capped * Math.PI) / 180)
    const shoulderWorld = chain.parentQuat.clone().multiply(ik.shoulderLocal)
    const qShoulder = shoulderWorld.clone().invert().multiply(twistWorld).multiply(shoulderWorld)
    const elbowLocal = ik.elbowLocal.clone().premultiply(qShoulder)
    const twistLocal = elbowWorld.clone().invert().multiply(twistWorld).multiply(elbowWorld)
    return {
      elbow: localQuatToPoseEuler(elbowLocal, zSign),
      wrist: localQuatToPoseEuler(twistLocal.clone().invert().multiply(wristLocal), zSign),
    }
  }

  /**
   * 锚定手的肘位让位（issue 010 Phase 3）：手钉在锚点上，肘绕「肩→腕」轴让开。
   *
   * **按实际读数搜索，不靠试摆预测**（2026-12-15 改）：锚定手的目标点不会被别的修正挪动
   * （手接触 / 链节投影 / 代理肘位解析都跳过锚定手），偏角是这条手臂唯一的状态 ⇒ 姿势是
   * 偏角的确定函数。所以直接「把偏角挪到候选 → 下一个子步量实际网格穿深 → 记下最好的 →
   * 落定到最好的那个」。试摆预测对手有 ±6mm 的偏差（锚点按代理量表面、审计按真网格量），
   * 压不住手项，这是上一版四道闸之后仍是交易的原因。
   *
   * 搜索期间**冻结基准 pole**：`chooseArmPole` 按净空与对齐挑候选并写回 `poleChoice`，
   * 偏角一挪它就可能换候选，于是「退回同一个偏角」解出来的是另一个姿势（实测 100 组
   * case-31：偏角退回 0° 之后手从 24.2mm 变成 66.5mm）。
   *
   * 放在子步末（IK 之后）跑：量的是这个子步刚算出来的姿势。
   */
  private updateAnchoredRelief(): void {
    if (!this.cfg.meshContact || !this.cfg.meshAnchored) return
    const sc = this.refreshSelfContact()
    if (sc === null) return
    const rate = ANCHOR_RELIEF.stepRad
    for (const side of ['Left', 'Right'] as const) {
      if (this.targets.effectors[side === 'Left' ? 'handL' : 'handR']?.anchor === undefined) continue
      const st = this.anchorRelief[side]
      const cur = this.armSwivel[side]
      const { main, cost: score } = this.armMeshScore(sc, side)
      const moveToward = (ang: number): boolean => {
        const delta = THREE.MathUtils.clamp(ang - this.armSwivel[side], -rate, rate)
        if (Math.abs(delta) < 1e-9) return true
        this.armSwivel[side] += delta
        this.stateMoved = true
        return Math.abs(ang - this.armSwivel[side]) < 1e-9
      }
      switch (st.phase) {
        case 'idle': {
          if (this.substepCount < ANCHOR_RELIEF.warmup) break
          if (main <= ANCHOR_RELIEF.enterM) { st.best = score; break }
          if (st.rounds >= ANCHOR_RELIEF.maxRounds) { st.best = score; st.phase = 'done'; break }
          if (st.pole === null) st.pole = this.poleChoice[side].clone()
          st.rounds++
          st.from = cur
          st.base = score
          st.bestAng = cur
          st.bestScore = score
          st.queue = ANCHOR_RELIEF.sweepDeg
            .map((d) => cur + (d * Math.PI) / 180)
            .filter((a) => Math.abs(a) <= ANCHOR_RELIEF.maxRad)
          st.phase = 'move'
          break
        }
        case 'move':
          // 偏角到位之后，这一步的姿势要到下一个子步才解出来：那时才判。
          if (moveToward(st.queue[0]!)) st.phase = 'judge'
          break
        case 'judge': {
          if (score < st.bestScore - ANCHOR_RELIEF.betterM) {
            st.bestAng = cur
            st.bestScore = score
          }
          st.queue.shift()
          st.phase = st.queue.length === 0 ? 'settle' : 'move'
          break
        }
        case 'settle':
          if (moveToward(st.bestAng)) {
            st.best = st.bestScore
            st.phase = 'done'
          }
          break
        case 'done':
          // 冻结之后姿势还会因躯干让位 / 根位变：比落定时的读数差太多就再探一轮。
          if (score > st.best + ANCHOR_RELIEF.worseM && st.rounds < ANCHOR_RELIEF.maxRounds) st.phase = 'idle'
          break
      }
    }
  }

  /**
   * 一侧手臂在**当前姿势**下的网格读数：`main` = max(链穿深, 手穿深 − 容差)（要不要
   * 动肘看它），`cost` = main + 权重 × 手穿深（候选之间比这个）。
   */
  /**
   * 这只脚的**趾**是不是在支撑面上：取上一子步的姿势、把两个趾关节放平（趾跟着足骨走）
   * 重新蒙皮，量趾顶点的最低点；离 `groundY` 不超过 `TOE_JOINT.contactM` 算「在面上」，
   * 已经在面上之后要离面超过 `TOE_JOINT.releaseM` 才算离开（施密特滞回）。
   *
   * 判据刻意不读**当前**的趾顶点：趾角一变趾尖就动，判据跟着变，下一子步又反过来 ——
   * 那是周期 2 的翻来覆去（见 `TOE_JOINT.releaseM` 的实测记录）。放平的趾只取决于足骨
   * 的位姿，与趾角无关。
   */
  private toesInContact(id: 'footL' | 'footR'): boolean {
    const toe = this.host.toeProbes?.(id) ?? []
    if (toe.length === 0) return false
    const flat = { ...this.prevJoints, toesL: { x: 0, y: 0, z: 0 }, toesR: { x: 0, y: 0, z: 0 } } as JointRotations
    const pos = this.host.applyPose(flat, this.rootForPose(), toe, this.currentFingerExtras())
    let minY = Infinity
    for (let k = 0; k < toe.length; k++) minY = Math.min(minY, pos[k * 3 + 1]!)
    if (!Number.isFinite(minY)) return false
    const h = minY - this.cfg.groundY
    const was = this.toeContact.get(id) ?? false
    const now = was ? h <= TOE_JOINT.releaseM : h <= TOE_JOINT.contactM
    this.toeContact.set(id, now)
    return now
  }

  private armMeshScore(sc: MeshSelfContact, side: 'Left' | 'Right'): { main: number; cost: number } {
    const shoulder = this.host.boneAt(side === 'Left' ? BONE.armL : BONE.armR)
    const d = sc.armDepth(side, (verts) => this.meshSkin(verts), shoulder)
    const main = Math.max(d.chain, Math.max(0, d.hand - ANCHOR_RELIEF.handTolM))
    return { main, cost: main + ANCHOR_RELIEF.handWeight * d.hand }
  }

  /**
   * 锚定手的外推（子步末；累积积分器，写法同地面抬升 `applyGroundLift`）。
   *
   * 锚定手的目标点此前被整个排除在接触修正之外（锚点语义 = 贴在面上），于是两处穿模没人
   * 管：① 手陷在**自己的锚点体段**里（锚点按代理表面定位，审计按真网格量，差 5~12mm）；
   * ② 前臂穿过别处（躯干 / 另一条腿）。这里按真网格的**最小间隙**（手 + 前臂）把目标沿
   * 穿模点的外推方向顶出去。
   *
   * · 推：间隙 < −`enterM` 时加 `gain × (陷深 − targetM)`，单子步限速 `maxStepM`，总量
   *   限 `maxM`。只在**真的变好**时继续推（上一子步推过而间隙没变小 ⇒ 冻结）：目标可能
   *   已到可达域边界，再推手也不动，积分器却一直加（地面抬升实测跑到 +12.7cm）。
   * · 收：间隙 > `releaseM` 才把偏移往回收（施密特触发，中间不动 ⇒ 不抖）。
   * · 肘位让位（`updateAnchoredRelief`）只动偏角、不动目标，两者互不覆盖。
   */
  private updateAnchorPush(): void {
    if (!this.cfg.meshContact || !this.cfg.anchorPush) return
    const sc = this.refreshSelfContact()
    if (sc === null) return
    for (const side of ['Left', 'Right'] as const) {
      const cur = this.anchorOffsets[side]
      const anchored = this.targets.effectors[side === 'Left' ? 'handL' : 'handR']?.anchor !== undefined
      if (!anchored) {
        if (cur.lengthSq() > 1e-12) { cur.set(0, 0, 0); this.stateMoved = true }
        this.anchorPushGap[side] = undefined
        this.anchorPushMoved[side] = false
        continue
      }
      const shoulder = this.host.boneAt(side === 'Left' ? BONE.armL : BONE.armR)
      const g = sc.armGap(side, (verts) => this.meshSkin(verts), shoulder, { classes: ['hand', 'fore'] })
      const prev = this.anchorPushGap[side]
      const moved = this.anchorPushMoved[side]
      this.anchorPushGap[side] = g.outward === null ? undefined : g.gap
      this.anchorPushMoved[side] = false
      const len = cur.length()
      if (g.outward === null || g.gap >= -ANCHOR_PUSH.enterM) {
        // 不陷：间隙够大才把偏移往回收一点（手悬在面上方太多）。
        if (g.gap > ANCHOR_PUSH.releaseM && len > 1e-6) {
          const next = Math.max(0, len - ANCHOR_PUSH.maxReleaseM)
          cur.setLength(next)
          this.anchorPushMoved[side] = true
          this.stateMoved = true
        }
        continue
      }
      if (this.substepCount < ANCHOR_PUSH.warmup) continue
      // 只在真的变好时继续推：上一子步推过而间隙没变小 ⇒ 冻结（目标够不着时就是这样）。
      if (moved && prev !== undefined && g.gap >= prev - 1e-5) continue
      const step = Math.min(ANCHOR_PUSH.maxStepM, ANCHOR_PUSH.gain * (-g.gap - ANCHOR_PUSH.targetM))
      if (step < ANCHOR_PUSH.minStepM || len >= ANCHOR_PUSH.maxM) continue
      cur.addScaledVector(g.outward, step)
      if (cur.length() > ANCHOR_PUSH.maxM) cur.setLength(ANCHOR_PUSH.maxM)
      this.anchorPushMoved[side] = true
      this.stateMoved = true
    }
  }

  private commitSwivel(side: 'Left' | 'Right', cur: number, pickAng: number): number {
    const budget = this.armSwivelBudget[side]
    const delta = THREE.MathUtils.clamp(pickAng - cur, -budget, budget)
    if (Math.abs(delta) > 1e-9) {
      // ⚠ 限速后的**落点**不再单独过手判据（2026-12-09 实测撤回）：目的地已按
      // 「手不许变差 / 两害相权」挑过，而限速把一次大角度拆成若干 20° 的小步，
      // 小步的落点几乎必然比目的地差（实测贴胸用例：目的地手 −4.1mm、链 −4.1mm，
      // 但每个 20° 落点的手都低于当前 +22mm − 5mm）⇒ 逐小步把关等于永远不动
      //（实测贴胸链穿深 7.9 → 14.4mm，等于解析器被关掉）✗。
      // 翻转窗口：刚往一个方向转过，不许马上原路转回去（2 周期极限环）。
      // 2026-12-12 实测 100 组 fuzz 的 case-95：偏角在 1.0908 与 1.4399 之间每子步
      // 来回跳（每次正好是速率上限 20°），右肩每子步跳 75.8°、永不落定 —— 速率上限
      // 是一个**固定大步长**，净空景观在两个落点之间来回「看起来更好」时就会过冲。
      const dir = Math.sign(delta)
      if (
        this.armSwivelLastDir[side] !== 0
        && dir !== this.armSwivelLastDir[side]
        && this.substepCount - this.armSwivelSwitchedAt[side] < ARM_SWIVEL_FLIP_WINDOW
      ) {
        return this.armSwivel[side]
      }
      this.armSwivelBudget[side] = budget - Math.abs(delta)
      this.armSwivel[side] = cur + delta
      this.armSwivelLastDir[side] = dir
      this.armSwivelSwitchedAt[side] = this.substepCount
      this.stateMoved = true
    }
    return this.armSwivel[side]
  }

  /**
   * 某个肘位下**手**的净空（米，负 = 手穿进身体）：支撑点里最深的那一个。
   *
   * 为什么要单独算（issue 010 Phase 3b 余项②）：手朝向默认顺前臂（`foreDir`），
   * 换肘位 = 换前臂方向 = 换手朝向 ⇒ 链让开了，手可能反而扎进去。判据必须与**实际
   * 摆位**同一条链：`clampWristPose` → `keepFingersOut`（自由手 26° 封顶）→ 静态手形状
   * 的支撑点查云。静态手形状够用：活体与静态的差实测 ≤ 2.7mm（tests/hand-metric-fidelity）✓。
   */
  private handClearanceAt(
    id: EndEffectorId,
    side: 'Left' | 'Right',
    shoulderPos: THREE.Vector3,
    target: THREE.Vector3,
    elbowPos: THREE.Vector3,
  ): number {
    const p = this.particles.get(id)
    if (p === undefined) return Infinity
    const foreDir = target.clone().sub(elbowPos)
    if (foreDir.lengthSq() < 1e-12) return Infinity
    foreDir.normalize()
    const forward = p.forward !== null ? p.forward.clone() : foreDir.clone()
    const normal = p.normal !== null ? p.normal.clone() : this.inwardPalmDir(shoulderPos, side)
    const flexClamped = clampWristPose(forward, foreDir, normal)
    const anchored = this.targets.effectors[id]?.anchor !== undefined
    const fingersOut = this.keepFingersOut(target, flexClamped, normal, id, anchored ? 1.22 : 0.45)
    const fingersClamped = clampWristPose(fingersOut, foreDir, normal)
    const cloud = this.host.cloud()
    let clear = Infinity
    for (const off of this.orientedOffsets(id, fingersClamped, normal)) {
      const g = cloud.gap(tmpB.copy(target).add(off))
      if (g < clear) clear = g
    }
    return clear
  }


  private chooseArmPole(
    side: 'Left' | 'Right',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    target: THREE.Vector3,
    hint: 'back' | 'backOut' | 'out' | 'up',
    align: THREE.Vector3 | null = null,
  ): THREE.Vector3 {
    const lateral = side === 'Left' ? 1 : -1
    const cloud = this.host.cloud()
    const current = this.poleChoice[side]
    if (this.poleSwitchCount[side] >= POLE_MAX_SWITCHES) return current.clone()
    // 候选打分保持**原口径**（上臂中 / 肘 / 前臂中，轴到躯干面，不减手臂半径）：
    // 候选表是「挑一个不离身体太近的肘位」，用半径口径会把贴近身体的合法肘位全
    // 判成穿模、把手臂整体推离身体（实测手反而按新的前臂方向扎进躯干 96mm）✗。
    // 半径口径只给接触解析器（resolveArmContact）用 —— 它只在真穿模时才动手。
    const scoreOf = (pole: THREE.Vector3): number => {
      const ik = this.solveChain(chain, target, pole, 'arm', side)
      const upperMid = chain.shoulderPos.clone().add(ik.elbowPos).multiplyScalar(0.5)
      const foreMid = ik.elbowPos.clone().add(target).multiplyScalar(0.5)
      let clearance = Infinity
      for (const p of [upperMid, ik.elbowPos, foreMid]) {
        const d = cloud.gap(p)
        if (d < clearance) clearance = d
      }
      return clearance
    }
    // 锚定手：按「前臂与手掌同向」选肘位（腕伸直 = 手掌平贴面时的真人物理 ✓）
    //
    // 为什么需要这条规则：手掌平贴在面上时，真人的前臂与手是连成一条线的
    // （坐姿搭腿：前臂顺着腿面，腕不折）。只按「链离身体最空」挑肘 → 前臂朝下垂
    // → 要把掌放平得背伸 60°+ → 腕被夹限 → 掌翘起来、指尖扎进腿面
    // （实测 sit 指尖入腿 50mm、kneel 入腿 13mm）✓
    if (align !== null) {
      const alignOf = (pole: THREE.Vector3): number => {
        const ik = this.solveChain(chain, target, pole, 'arm', side)
        const fore = target.clone().sub(ik.elbowPos)
        if (fore.lengthSq() < 1e-12) return -Infinity
        return fore.normalize().dot(align)
      }
      // 候选分两档：离身体有安全余量的（代理 15mm）优先（代理比网格胖，
      // 余量不够时网格会陷进去（实测前臂入胸 11.8mm）✓
      const cands = POLE_CANDIDATES.map((cand) => {
        const pole = new THREE.Vector3(cand.dir[0] * lateral, cand.dir[1], cand.dir[2]).normalize()
        return { pole, clear: scoreOf(pole), key: cand.key }
      }).filter((c) => c.clear >= 0)
      const safe = cands.filter((c) => c.clear >= 0.015)
      const pool = safe.length > 0 ? safe : cands
      if (pool.length > 0) {
        let best = pool[0]
        let bestScore = alignOf(pool[0].pole) + (pool[0].key === hint ? 0.05 : 0)
        for (const c of pool) {
          const s = alignOf(c.pole) + (c.key === hint ? 0.05 : 0)
          if (s > bestScore) {
            bestScore = s
            best = c
          }
        }
        // 迟滞：同分不换（否则两个候选来回翻 → 肘抖 → 目标抖）✓
        // 翻转窗口：刚离开的候选不许立刻换回去（2 周期翻转 → 永不落定）✓
        if (this.isFlipBack(side, best.pole)) return current
        if (best.pole === current || bestScore > alignOf(current) + POLE_ALIGN_MARGIN) {
          this.notePoleSwitch(side, current, best.pole)
          this.poleChoice[side] = best.pole
          return best.pole
        }
        return current
      }
    }
    // 解剖意图优先（2026-11-19 实机修复）：hint 的 pole 无身体冲突就直接用。
    // 纯按「链离身体最远」打分会把松垂摆臂的肘理性地举到肩高（上臂水平外展
    // 90°、实机「支架手」）—— 肘该在肩下方是解剖事实，不是间隙优化题 ✓。
    // 有冲突（hinted 肘/链穿进身体）才回退到按间隙选 ✓。
    const hinted = POLE_CANDIDATES.find((c) => c.key === hint)
    if (hinted !== undefined) {
      const pole = new THREE.Vector3(hinted.dir[0] * lateral, hinted.dir[1], hinted.dir[2]).normalize()
      if (scoreOf(pole) >= 0 && !this.isFlipBack(side, pole)) {
        this.notePoleSwitch(side, current, pole)
        this.poleChoice[side] = pole
        return pole
      }
    }
    let best = current
    let bestScore = scoreOf(current)
    for (const cand of POLE_CANDIDATES) {
      const pole = new THREE.Vector3(cand.dir[0] * lateral, cand.dir[1], cand.dir[2]).normalize()
      // 提示只给一点偏好分：身体冲突时让物理赢
      const score = scoreOf(pole) + (cand.key === hint ? 0.02 : 0)
      if (score > bestScore) {
        bestScore = score
        best = pole
      }
    }
    // ⚠ 迟滞：新候选要比当前的好过一截才换。
    //   不加迟滞会「每个子步换来换去」→ IK 目标抖动 → 求解器发散（实测脚飘到 31cm 高）。
    if (best !== current && scoreOf(best) < scoreOf(current) + POLE_SWITCH_MARGIN) {
      return current
    }
    this.notePoleSwitch(side, current, best)
    this.poleChoice[side] = best
    return best
  }

  /**
   * 本子步**实际会用的**臂 pole（只读：不挑候选、不扫接触、不改任何持久状态）。
   *
   * ⚠ `foreDirOf` 早先直接读 `poleChoice`：那个值只有候选表路径会写，声明了
   * `upperDir`（预设 / 动捕重定向）时它永远停在初值，接触解析器加的 swivel 偏角也
   * 没算进去 ⇒ 体外投影用的手系按一个**陈旧**的肘位算（与实际摆位不是同一条链）。
   * 这里把两件事都补上：声明优先 + 当前偏角。
   */
  private currentArmPole(
    side: 'Left' | 'Right',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    target: THREE.Vector3,
  ): THREE.Vector3 {
    const id: EndEffectorId = side === 'Left' ? 'handL' : 'handR'
    const p = this.particles.get(id)
    const base = p?.upperDir != null
      ? p.upperDir.clone()
      : (this.anchorRelief[side].pole ?? this.poleChoice[side]).clone()
    if (!this.cfg.armContact) return base
    // 锚定手同样带偏角：锚定手的肘位让位（`updateAnchoredRelief`）也是绕
    // 「肩→腕」轴的偏角，手系的估算必须与实际摆位同一条链。
    const axis = target.clone().sub(chain.shoulderPos)
    if (axis.lengthSq() < 1e-10) return base
    return base.applyAxisAngle(axis.normalize(), this.armSwivel[side])
  }

  /**
   * 前臂方向（肘→腕）的预算：按当前 pole 解一次两骨 IK。
   *
   * 用途：让体外投影用的手系与**实际姿势**一致（实际腕部朝向默认沿前臂）。
   * 用当前 pole（不重新挑）→ 便宜且与实际解出的肘一致 ✓。
   */
  private foreDirOf(id: EndEffectorId, goal: THREE.Vector3): THREE.Vector3 {
    const isHand = id === 'handL' || id === 'handR'
    if (!isHand) return goal.clone().sub(this.host.boneAt(JOINT_BONES[id === 'footL' ? 'hipL' : 'hipR'])).normalize()
    const side = id === 'handL' ? 'Left' : 'Right'
    const binding = this.host.binding
    const shoulderPos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'shoulderL' : 'shoulderR'])
    const parentQuat = this.host.boneParentQuat(JOINT_BONES[side === 'Left' ? 'shoulderL' : 'shoulderR'])
    const upperOffset = chainOffset(binding, side === 'Left' ? 'shoulderL' : 'shoulderR', side === 'Left' ? 'elbowL' : 'elbowR')
    const foreOffset = chainOffset(binding, side === 'Left' ? 'elbowL' : 'elbowR', side === 'Left' ? 'wristL' : 'wristR')
    const target = clampToReach(shoulderPos, goal, upperOffset.length(), foreOffset.length(), JOINT_LIMITS.elbowFlexMaxDeg)
    const chain = { shoulderPos, parentQuat, upperOffset, foreOffset }
    const pole = this.currentArmPole(side, chain, target)
    const ik = this.solveChain(chain, target, pole, 'arm', side)
    const dir = target.clone().sub(ik.elbowPos)
    if (dir.lengthSq() < 1e-12) return target.clone().sub(shoulderPos).normalize()
    return dir.normalize()
  }

  /**
   * 语义锚点随体段移动 → 每子步刷新一次目标（体段的轴随姿势变 ✓）。
   */
  /**
   * 静态力矩上限（issue 010 Phase 3 余项）：撑不住的悬空手臂塌到撑得住的角度。
   *
   * 物理：手臂绕肩悬空时，重力矩 = 链质量 × g × 链质心到肩的**水平**力臂。力量不够（弱体质、
   * 或者手臂太重）就撑不住，手臂绕肩在「链质心与竖直方向」这个竖直面里朝下转，直到水平力臂
   * 缩到 τ_max / (M·g)。
   *
   * 为什么不是速率限制：Phase 3a 的「每子步最大角位移」实测会破坏求解（骨位滞后于 IK，
   * 肘位解析 / 收回触发器 / 链节投影这些离散状态机在两个解之间来回翻，case-6 永不落定）。
   *
   * 做法（累积角 + 比例修正，规范复位时清空）：
   *   · 每子步按上一子步的骨位量一次力臂：撑不住就得到「还差多少角度」Δ（朝下转为正）；
   *     塌过头（力臂小于上限的九成）就朝撑得住的边界退一半；
   *   · 累积角 angle += clamp(Δ, ±20°)，再把目标绕肩转 angle（不低于 0）。
   *   · 不能「每子步把 Δ 直接作用在目标上」：那样收敛到**一半**（实测 T-pose 只塌了 182mm，
   *     利用率停在 1.40）。
   *   · 撑得住的角度是两头（垂在身侧、举过头），举过头的手臂不算「撑不住」。
   *
   * 只管两件事，其余照旧：
   *   · 只管**悬空的**手臂：锚定在面上的手（手搭大腿、扶桌）由那个面托着，不塌；
   *   · 只管**肩**的整条链；肘单独超限、腿（静态姿势里腿几乎总是由地面托着）与脊柱前屈超限
   *     仍只由 `debugEffort()` 如实报告。
   *
   * @param goal 末端目标（就地修改）
   * @param anchored 末端是否锚定在某个面上（锚定 = 有支撑，不塌）
   */
  private applyStrengthLimit(id: EndEffectorId, goal: THREE.Vector3, anchored: boolean): void {
    if (id !== 'handL' && id !== 'handR') return
    if (anchored) { this.strengthSag.delete(id); return }
    const mass = this.host.bodyMass()
    if (mass === null) return
    const joint: JointName = id === 'handL' ? 'shoulderL' : 'shoulderR'
    const key = JOINT_TORQUE_KEY[joint]
    const chain = JOINT_CHAIN[joint]
    if (key === undefined || chain === undefined) return
    const p = this.host.boneAt(JOINT_BONES[joint])
    let st = this.strengthSag.get(id)
    if (st !== undefined && st.angle > 0) goal.sub(p).applyAxisAngle(st.axis, st.angle).add(p)
    const c = new THREE.Vector3()
    let total = 0
    for (const segName of chain) {
      const def = MASS_SEGMENTS.find((d) => d.name === segName)
      const seg = mass.segments.find((sg) => sg.name === segName)
      if (def === undefined || seg === undefined) continue
      const mid = this.host.boneAt(def.aBone).clone().add(this.host.boneAt(def.bBone)).multiplyScalar(0.5)
      c.addScaledVector(mid, seg.mass)
      total += seg.mass
    }
    if (total <= 0) return
    c.multiplyScalar(1 / total)
    const dx = c.x - p.x
    const dy = c.y - p.y
    const dz = c.z - p.z
    const lever = Math.hypot(dx, dz)
    const len = Math.hypot(lever, dy)
    if (len < 1e-6 || lever < 1e-6) return
    const leverMax = this.capability().torque[key] / (total * this.cfg.gravity)
    // φ = 链质心方向与「竖直朝下」的夹角。sin φ = 力臂 / 链长 有两个解：撑得住的角度是
    // **两头** [0, φ_lo] ∪ [φ_hi, π]（手臂垂在身侧 φ_lo 以内，或举过头 φ_hi 以外），
    // 中间那段（φ_lo < φ < φ_hi）才是撑不住的。举过头的弱体质手臂不该被当成「撑不住」
    // 往下拉（第一版没分两头，实测 100 组里 44 组姿势变了、22 组不落定，而它们的力矩
    // 利用率全都不到 0.2）。
    // 余量 ≥ 链长（怎么举都撑得住）时 Δ 恒为 0。
    let delta = 0
    if (leverMax < len) {
      const phi = Math.atan2(lever, -dy)
      const phiLo = Math.asin(Math.min(1, leverMax / len))
      const phiHi = Math.PI - phiLo
      if (lever > leverMax) {
        // 撑不住：转到**最近的**撑得住角度（正角 = 朝下转；举过头那侧是往上转）
        delta = phi < Math.PI / 2 ? phi - phiLo : phi - phiHi
      } else if (lever < leverMax * 0.9 && st !== undefined && st.angle > 0) {
        // 塌过头了（目标变低 / 换了目标）：朝最近的边界退一半，不越过（不留极限环）
        delta = (phi < Math.PI / 2 ? -(phiLo - phi) : phi - phiHi) * 0.5
      }
    }
    delta = THREE.MathUtils.clamp(delta, -STRENGTH_SAG_MAX_RAD, STRENGTH_SAG_MAX_RAD)
    if (st === undefined) {
      if (Math.abs(delta) < 1e-9) return
      st = { angle: 0, axis: new THREE.Vector3(dz / lever, 0, -dx / lever) }
      this.strengthSag.set(id, st)
    }
    // 绕「水平且垂直于力臂」的轴转：轴 = (h.z, 0, −h.x)，h = 力臂方向；正角把 h 转向朝下
    st.axis.set(dz / lever, 0, -dx / lever)
    st.angle = Math.max(0, st.angle + delta)
  }

  private refreshGoals(): void {
    for (const [id, p] of this.particles) {
      const t = this.targets.effectors[id]
      if (t === undefined) continue
      const g = this.resolveGoal(id, t)
      if (g === null) continue
      // 目标 = **可达域 ∩ 体外 ∩ 地面上**：三者的交集才算「手臂够得到、不穿身体、
      // 不插进地里」。只做体外投影 → 目标可能压根够不着 → 手臂被拉直横扫身体
      // （实测上臂插进胸口 112mm）；只做可达域夹取 → 目标可能落在身体里 → 手插进
      // 身体；脚目标不做地面钳制 → 可达域夹取在目标过近时沿方向外推到地下
      // （fuzz 实测 sole −134mm）✓。两步交替两轮 → 逼近交集（确定性 ✓）。
      // 采样用绑定姿态的静态手形状（volumeSamples）→ 投影是 (意图, 体段) 的
      // 确定函数，没有「姿势 → 采样 → 目标 → 姿势」的反馈环 → 平滑收敛 ✓。
      {
        const goal = g.pos.clone()
        // 锚点目标跳过体积投影（2026-11-19）：锚点语义 = 接触点**贴在面上**
        //（gapM 就是作者要的间隙），体积投影按整手采样往外推会和锚点打架 ——
        // 掌心朝腿的坐姿手被推得悬空 37mm（HM08 指卷朝掌侧，掌朝腿时采样必
        // 戳进腿面）。贴面 rests 由接触约束兜住 ✓；非锚点目标（裸位置拖拽）
        // 仍要投影（拖进身体的目标必须推出体外 ✓）。
        const anchored = this.targets.effectors[id]?.anchor !== undefined
        // 投影要按**意图手系**定向采样（2026-11-19）：绑定朝向的采样看不见
        // 「掌心朝内时指尖戳进大腿」→ 投影判体外、实际穿模 ✓。
        // 手系必须与**实际姿势**一致：实际指尖方向默认沿**前臂**（foreDir），
        // 所以这里用同一条 IK 预算前臂方向，不能用「肩→目标」糊弄
        // （run 实测：糊弄 → 投影判体外、实际入躯干 35mm）✓。
        const side = id === 'handL' || id === 'footL' ? 'Left' : 'Right'
        const isHand = id === 'handL' || id === 'handR'
        const shoulder = this.host.boneAt(JOINT_BONES[isHand
          ? (side === 'Left' ? 'shoulderL' : 'shoulderR')
          : (side === 'Left' ? 'hipL' : 'hipR')])
        const projNormal = g.normal !== null
          ? g.normal.clone()
          : this.inwardPalmDir(shoulder, side)
        for (let i = 0; i < 2; i++) {
          goal.copy(this.clampToReachOf(id, goal))
          const projForward = g.forward !== null
            ? g.forward.clone()
            : this.foreDirOf(id, goal)
          if (!anchored) this.projectOutOfBody(goal, id, projForward, projNormal)
        }
        if (!isHand) this.projectFootGoal(side, goal)
        // 手没有地面钳制（projectFootGoal 只管脚）：整只手可以按进地里，
        // 而全身接触顶根位救不了它（手的网格跟着目标走，不跟根位走）⇒ 这里补上。
        else this.applyGroundLift(id, goal)
        // 外部盒目标投影（Phase 3b）：目标点在盒内推到盒面上（留 4mm）。
        // 锚点目标也投影：锚点贴的体段若被盒托住（坐姿大腿在座面上方），
        // 锚点本身不会进盒；拖拽目标进盒必须推出（手搁到桌面上 ✓）。
        for (const c of this.externalColliders) {
          const d = colliderDistance(goal, c)
          if (d < 0.004) {
            const mtv = colliderPushOut(goal, c, 0.004)
            goal.add(mtv)
          }
        }
        // 锚定手的网格外推偏移（`updateAnchorPush`；锚定目标不做体积投影，偏移直接叠加）
        if (anchored && (id === 'handL' || id === 'handR')) {
          const aoff = this.anchorOffsets[id === 'handL' ? 'Left' : 'Right']
          if (aoff.lengthSq() > 1e-12) goal.add(aoff)
        }
        // 链节投影持久偏移（在投影**之后**叠加：偏移方向朝体外，不会被投影抵消）
        const off = this.chainOffsets.get(id)
        if (off !== undefined && off.lengthSq() > 1e-12) goal.add(off)
        // 手接触修正的持久偏移（实际摆位下的残余穿深；同口径，投影之后叠加）
        const hoff = this.handContactOffsets.get(id)
        if (hoff !== undefined && hoff.lengthSq() > 1e-12) goal.add(hoff)
        // 腿间接触修正的持久偏移（只对脚：两条腿不能互相穿过）
        const loff = this.legContactOffsets.get(id)
        if (loff !== undefined && loff.lengthSq() > 1e-12) goal.add(loff)
        // 静态力矩上限（issue 010 Phase 3 余项）：撑不住的悬空肢体塌到撑得住的角度。
        // 放在最后：绕近端关节转不改变到关节的距离，可达域不会被破坏。
        if (this.cfg.strengthLimit) this.applyStrengthLimit(id, goal, anchored)
        p.goal.copy(goal)
      }
      // 朝向**无条件**刷新（含置空）：目标从「带朝向」换成「只有位置」时，
      // 必须把旧朝向丢掉，否则手会一直保持上一个姿势的手型（拧着）。
      p.forward = g.forward === null ? null : g.forward.clone()
      p.normal = g.normal === null ? null : g.normal.clone()
    }
  }

  /**
   * 末端目标的地面抬升（累积积分器，issue 010 Phase 3c 余项 D）。
   *
   * 意图只说「手 / 脚在哪」，没说「不许插进地里」；而 IK 跟踪的是**目标**（粒子上的
   * 接触推挤管不到姿势）。脚踝高度钳制只是粗夹取（脚尖点地 / 脚跟点地 / 踝被解剖限位
   * 夹住时脚底高度 ≠ 踝高），手则完全没有地面项 —— 实测 fuzz 脚尖扎地 109mm、
   * 手可以整只按进地里。这里按上一子步探针的最低点把目标顶起来。
   *
   * ⚠ 抬升量必须**累积**：目标每子步都从意图重解析，比例项加在原始目标上 ⇒ 不动点
   * 只补回赤字的 1/3（goal = raw + 0.25·dig，dig 随 goal 1:1 减小 ⇒ 稳态
   * goal − raw = dig₀/3），实测 109mm 一直没人管（门禁 140mm 放过了）✗。
   * 阻尼 0.25：探针滞后 1 子步，且目标在伸直边界附近时腿的响应被放大（实测抬 7.8mm
   * ⇒ 脚底升 14.6mm）⇒ 回路增益必须 < 1 才收敛，0.6 实测 2 周期振荡不落定 ✗。
   * dig < 0（末端悬空）时同一积分器把抬升量退回去，夹在 [0, maxM] ⇒ 意图本来就悬空的
   * 脚（walk 的摆动腿）不会被拉回地面 ✓。
   *
   * ⚠ **只在真的变好时才继续加**（改善即收）：抬升量加到目标上，目标可能因为超出腿的
   *   可达域而**够不着**（平衡投影把根位挪走后就是这样）⇒ 脚实际没抬起来 ⇒ dig 不变 ⇒
   *   积分器继续加 ⇒ 目标越跑越高（实测跑到 +12.7cm），脚始终在地下 38mm，而挂在
   *   大腿上的手被一起拽进身体。实测 fuzz 一例：手 10.8 → 39.3mm、且不落定 ✗。
   *   判据：dig 比上一次**没变小**就不再加（冻结）；dig 变小才继续加 ✓。
   */
  private applyGroundLift(id: EndEffectorId, goal: THREE.Vector3): void {
    const range = this.probeRanges.get(id)
    if (range === undefined || this.probePositions === null) return
    let minY = Infinity
    for (let k = range.start; k < range.start + range.count; k++) {
      minY = Math.min(minY, this.probePositions[k * 3 + 1])
    }
    if (!Number.isFinite(minY)) return
    const dig = this.cfg.groundY - minY
    const prev = this.groundLift.get(id) ?? 0
    const prevDig = this.groundDig.get(id)
    // 死区：|dig| < 4mm 时**不动**积分器。没有死区的话积分器永远在 ±0.1mm 上抖，
    // 而腿链投影 / 肘位解析器对这种微扰是**双稳**的（实测随机体型一例：右脚抬升量
    // 抖 0.1mm，左脚目标在两个相差 13cm 的解之间来回翻，永不落定）✗。
    // 死区取 4mm 而不是 1mm：近乎伸直的腿**病态**（膝位对目标位置极敏感，目标挪
    // 0.45mm ⇒ 踝角变 1.9°），dig 在 −2.8 ~ +1.9mm 之间跨着 1mm 死区来回翻 ⇒
    // 抬升量跟着翻 ⇒ 右踝 3 周期极限环、永不落定（实测 biomech fuzz 随机体型一例）✗。
    // 4mm 死区把这条反馈整段掐掉：残余入地 ≤ 4mm（fuzz 门禁 −20mm，余量够）✓。
    const improving = prevDig === undefined || dig < prevDig
    // 离地时**放回**抬升量要有余量（施密特）：脚离地 4~10mm 时不放。实测 case-21：腿近乎
    // 伸直（目标挪 1mm、脚的最低点挪 9mm，且响应不连续 —— 抬 0.8mm 脚离地 3.4~7.5mm、
    // 放掉脚入地 6.5mm，中间没有落在死区里的抬升量），旧的「离地 4mm 就放」让抬升量在
    // 0 ↔ 1.6mm 之间每 7 子步翻一轮、永不落定。试过两种修法（每翻一次步长减半 / 翻时取
    // 中点），前者跨次求解残留状态、片段回放的「同 t 可复现」门禁红，后者在这个不连续的
    // 响应上照样翻。留 10mm 余量后停在「脚离地几毫米」这一支：不穿地是物理上更该选的一支。
    const release = dig <= -GROUND_LIFT.releaseM
    const candidate = Math.abs(dig) < GROUND_LIFT.deadbandM || !improving || (dig < 0 && !release)
      ? prev
      : Math.min(GROUND_LIFT.maxM, Math.max(0, prev + dig * GROUND_LIFT.gain))
    const next = candidate
    this.groundLift.set(id, next)
    this.groundDig.set(id, dig)
    goal.y += next
  }

  /**
   * 脚目标的地面钳制 + 腿链投影（Phase 3a，2026-11-22）。
   *
   * ① 地面钳制：踝目标不得低于「踝高 × 0.8」。可达域夹取在目标比 minDist 还近时
   *   会沿方向**外推**（保持方向、拉到可达边界），方向朝下时踝被推到地下
   *   （fuzz 实测 sole −134mm）✓。0.8 系数给 pitch 留量（跪坐 pitch 52° 时踝
   *   合法高度 0.131 > 0.8×踝高 ✓；平脚贴地时踝正好在踝高 ✓）。
   * ② 腿链投影：膝 / 小腿中点不得插进躯干与对侧腿。旧架构里下肢**没有任何**
   *   接触约束（fuzz 实测大腿入躯干 98mm）—— 把脚目标沿最深穿点的外向挪，
   *   IK 重解时膝跟着让出（「改善即收」：每轮验证穿深变浅才继续，2 轮上限）✓。
   */
  private projectFootGoal(side: 'Left' | 'Right', goal: THREE.Vector3): void {
    // ① 地面钳制
    const floor = this.cfg.groundY + this.metrics.foot.height * 0.8
    if (goal.y < floor) goal.y = floor
    // ①b 脚底贴地：按上一子步脚探针的最低点把目标抬高（脚尖点地 / 脚跟点地的姿势，
    //    踝高 ≠ 脚底高度；足朝向按世界系给定时脚掌是平的，抬多少脚底就升多少 ✓）。
    const footId: EndEffectorId = side === 'Left' ? 'footL' : 'footR'
    this.applyGroundLift(footId, goal)
    // ② 腿链投影：**持久偏移 + 施密特触发**（issue 010 Phase 3c 余项 D 改写）
    const binding = this.host.binding
    const hJoint = side === 'Left' ? 'hipL' : 'hipR'
    const kJoint = side === 'Left' ? 'kneeL' : 'kneeR'
    const aJoint = side === 'Left' ? 'ankleL' : 'ankleR'
    const upperOffset = chainOffset(binding, hJoint, kJoint)
    const foreOffset = chainOffset(binding, kJoint, aJoint)
    const hipPos = this.host.boneAt(JOINT_BONES[hJoint])
    const parentQuat = this.host.boneParentQuat(JOINT_BONES[hJoint])
    const chain = { shoulderPos: hipPos, parentQuat, upperOffset, foreOffset }
    // 腿链不与**自己**碰撞（大腿/小腿邻接）；躯干、头、对侧腿照常挡路 ✓
    const ownPrefix = side === 'Left' ? 'left' : 'right'
    const exclude = (part: string): boolean => part.startsWith(ownPrefix)
    const cloud = this.host.cloud()
    const off = this.legChainOffsets.get(footId) ?? new THREE.Vector3()
    // ⚠ 链要在「**当前真正用的目标**」（意图 + 已累积偏移）上量，不能在原始意图上量：
    //   旧写法每子步从原始意图重解一次链、量穿深、再把挪动量丢掉 —— 量的是「没挪之前的链」
    //   撞「挪完之后的身体」，两个状态不一致 ⇒ 穿 / 不穿交替出现。实测随机体型一例：
    //   脚目标在两个相差 13cm 的解之间每子步翻一次，永不落定（地面抬升积分器一动就触发）✗。
    const probe = goal.clone().add(off)
    const target = clampToReach(hipPos, probe, upperOffset.length(), foreOffset.length(), JOINT_LIMITS.kneeFlexMaxDeg)
    if (target.y < floor) target.y = floor
    const ik = this.solveChain(chain, target, LEG_POLE, 'leg', side)
    // 链采样：大腿中点 / 膝 / 小腿中点
    const samples = [
      hipPos.clone().add(ik.elbowPos).multiplyScalar(0.5),
      ik.elbowPos.clone(),
      ik.elbowPos.clone().add(target).multiplyScalar(0.5),
    ]
    let deepest = Infinity
    let outward: THREE.Vector3 | null = null
    for (const s of samples) {
      const hit = cloud.deepest(s, exclude)
      if (hit !== null && hit.gap < deepest) { deepest = hit.gap; outward = hit.outward }
    }
    if (outward !== null && deepest < LEG_CHAIN.triggerM) {
      // 触发：沿外向把目标挪出去（每子步封顶 6cm）
      off.addScaledVector(outward, Math.min(LEG_CHAIN.maxPushM, -deepest * 1.5))
    } else if (deepest > LEG_CHAIN.releaseM) {
      // 释放：留出余量才慢慢收回（施密特：触发 −8mm / 释放 +10mm，中间不动）
      off.multiplyScalar(LEG_CHAIN.relax)
    }
    if (off.length() > LEG_CHAIN.maxTotalM) off.setLength(LEG_CHAIN.maxTotalM)
    this.legChainOffsets.set(footId, off)
    goal.add(off)
    if (goal.y < floor) goal.y = floor
  }

  /**
   * 方向扫掠：目标方向穿过身体时，绕竖直轴向**肩侧**拐，直到链路不穿。
   *
   * 物理含义：手被胸口挡住，沿胸面滑到最近的可及点（2026-11-18 实测「手拖过中线」
   * 上臂插进胸口 107mm —— 全伸时肘没有摆动自由度，pole 救不了，只能拐方向）。
   *
   * 拐的角度 = 从目标方向到「肩的正侧向」的有符号角的分位数（0.15 → 1.0 全拐到
   * 正侧向），取第一个不穿的角度 → 滑动距离最小 ✓。确定性：同样的输入同样的拐法 ✓。
   */
  private sweepTargetToSide(
    side: 'Left' | 'Right',
    shoulderPos: THREE.Vector3,
    target: THREE.Vector3,
    hint: 'back' | 'backOut' | 'out' | 'up',
    chain: { shoulderPos: THREE.Vector3; parentQuat: THREE.Quaternion; upperOffset: THREE.Vector3; foreOffset: THREE.Vector3 },
    upperDir: THREE.Vector3 | null = null,
  ): { target: THREE.Vector3; pole: THREE.Vector3; ik: TwoBoneSolution } | null {
    const dirFull = target.clone().sub(shoulderPos)
    const len = dirFull.length()
    if (len < 1e-6) return null
    const dirH = new THREE.Vector3(dirFull.x, 0, dirFull.z)
    const shoulderH = new THREE.Vector3(shoulderPos.x, 0, shoulderPos.z)
    if (dirH.lengthSq() < 1e-10 || shoulderH.lengthSq() < 1e-10) return null
    dirH.normalize()
    shoulderH.normalize()
    // 有符号角：dirH 绕 +Y 转 δ 后与 shoulderH 对齐（右手系，从上往下看逆时针为正）。
    // ⚠ δ = atan2(cross(dirH, shoulderH).y, dot)，cross.y = a.z·b.x − a.x·b.z。
    //   早先写的是 a.x·b.z − a.z·b.x（符号反了）：扫掠把目标转到**肩的另一侧**，
    //   于是「拐到同侧」这条兜底永远找不到净空足够的位置（实测全部返回 null）。
    const sinD = dirH.z * shoulderH.x - dirH.x * shoulderH.z
    const cosD = dirH.dot(shoulderH)
    const delta = Math.atan2(sinD, cosD)
    for (const k of [0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1.0]) {
      const rotH = dirH.clone().applyAxisAngle(tmpA.set(0, 1, 0), delta * k)
      const candDir = new THREE.Vector3(rotH.x, dirFull.y / len, rotH.z).normalize()
      const cand = shoulderPos.clone().addScaledVector(candDir, len)
      const candPole = this.armPole(side, chain, cand, hint, null, upperDir, false)
      const candIk = this.solveChain(chain, cand, candPole, 'arm', side)
      // 安全余量：球云略有欠覆盖（p90 半径），留 8mm 缓冲
      const clear = this.armClearance(candIk, cand, shoulderPos)
      if (clear >= 0.010) {
        return { target: cand, pole: candPole, ik: candIk }
      }
    }
    return null
  }

  /**
   * 末端目标的可达域夹取（与 IK 里同一套口径 ✓）。
   *
   * 为什么要对**目标**也夹：目标不可达时，IK 会把关节角推到极限，手臂被拉直，
   * 整条胳膊横扫身体（实测上臂插进胸口 112mm）—— 真实的手臂是「够不到就停在
   * 身前」，不是「穿过去」✓。
   */
  private clampToReachOf(id: EndEffectorId, p: THREE.Vector3): THREE.Vector3 {
    const binding = this.host.binding
    const isHand = id === 'handL' || id === 'handR'
    const rootJoint = isHand
      ? (id === 'handL' ? 'shoulderL' : 'shoulderR')
      : (id === 'footL' ? 'hipL' : 'hipR')
    const midJoint = isHand
      ? (id === 'handL' ? 'elbowL' : 'elbowR')
      : (id === 'footL' ? 'kneeL' : 'kneeR')
    const tipJoint = isHand
      ? (id === 'handL' ? 'wristL' : 'wristR')
      : (id === 'footL' ? 'ankleL' : 'ankleR')
    const rootPos = this.host.boneAt(JOINT_BONES[rootJoint])
    const L1 = chainOffset(binding, rootJoint, midJoint).length()
    const L2 = chainOffset(binding, midJoint, tipJoint).length()
    const limit = isHand ? JOINT_LIMITS.elbowFlexMaxDeg : JOINT_LIMITS.kneeFlexMaxDeg
    return clampToReach(rootPos, p, L1, L2, limit)
  }

  /**
   * 掌心朝向的默认参考：朝体侧（手臂垂下时掌心贴大腿 ✓）。
   *
   * 取「肩→体中线」的水平方向：角色左 = +x，故左肩（x>0）的朝体内方向是 −x ✓。
   */
  private inwardPalmDir(shoulderPos: THREE.Vector3, side: 'Left' | 'Right'): THREE.Vector3 {
    const dir = new THREE.Vector3(-shoulderPos.x, 0, 0)
    if (dir.lengthSq() < 1e-9) dir.set(side === 'Left' ? -1 : 1, 0, 0)
    return dir.normalize()
  }

  /**
   * 手臂（肩→肘→腕）离身体的间隙（米）：负 = 穿进身体了。
   *
   * 取样：上臂中点、肘、前臂中点 3/4、前臂中点、腕 —— 五处都要不穿才算手臂没穿模 ✓
   * （球云口径：gap 就是到形变网格的近似带符号距离）。
   */
  /**
   * 手臂链的**半径口径**净空（米）：采样点处「轴到身体面的距离 − 该处手臂半径」。
   *
   * 与 `armClearance`（轴口径）的区别：碰撞云里没有手臂段，轴口径比手臂表面乐观一个
   * 手臂粗细（3~5cm）—— 贴胸用例实测链的顶点已在胸代理里 21.8mm，轴口径却 ≥ 2cm，
   * 接触解析器根本不触发（issue 010 Phase 3b 余项②）。
   * 半径取该轴向位置各角度的最大值（保守），所以这个读数偏保守：宁可多触发一次让位。
   */
  private armChainClearance(
    ik: TwoBoneSolution,
    target: THREE.Vector3,
    shoulderPos: THREE.Vector3,
    side: 'Left' | 'Right',
  ): number {
    const cloud = this.host.cloud()
    const r = (seg: 'upper' | 'fore', t: number): number => this.host.armRadiusAt(side, seg, t)
    const samples: Array<[THREE.Vector3, number]> = [
      [shoulderPos.clone().lerp(ik.elbowPos, 0.25), r('upper', 0.25)],
      [shoulderPos.clone().lerp(ik.elbowPos, 0.5), r('upper', 0.5)],
      [shoulderPos.clone().lerp(ik.elbowPos, 0.75), r('upper', 0.75)],
      [ik.elbowPos.clone(), Math.max(r('upper', 1), r('fore', 0))],
      [ik.elbowPos.clone().lerp(target, 0.25), r('fore', 0.25)],
      [ik.elbowPos.clone().lerp(target, 0.5), r('fore', 0.5)],
      [ik.elbowPos.clone().lerp(target, 0.75), r('fore', 0.75)],
      [target.clone(), r('fore', 1)],
    ]
    let worst = Infinity
    for (const [p, rad] of samples) {
      const d = cloud.gap(p) - rad
      if (d < worst) worst = d
    }
    return worst
  }

  private armClearance(
    ik: TwoBoneSolution,
    target: THREE.Vector3,
    shoulderPos: THREE.Vector3,
  ): number {
    const cloud = this.host.cloud()
    // 上臂 1/4、1/2、3/4 + 肘 + 前臂 1/4、1/2、3/4 + 腕：只量中点会漏掉
    // 「上臂近肩段贴着肋骨」「前臂远端贴腹」这两类穿模（fuzz 实测）✓
    //
    // ⚠ 量的是「轴到躯干面」，**没减手臂自己的半径**（碰撞云里没有手臂段）：
    //   判据因此乐观一个手臂粗细（3~5cm）。减半径的版本试过（armChainClearance），
    //   链穿深确实再降 25%，但**手**的穿深反而放大（实测手入大腿 66mm）——
    //   手的净空判据（静态张开手 + 球云）与真网格差得太远，还不能拿它做取舍。
    //   半径口径要等「手部判据保真」之后再来（Phase 3b 余项）。
    const samples = [
      shoulderPos.clone().lerp(ik.elbowPos, 0.25),
      shoulderPos.clone().add(ik.elbowPos).multiplyScalar(0.5),
      shoulderPos.clone().lerp(ik.elbowPos, 0.75),
      ik.elbowPos.clone(),
      ik.elbowPos.clone().lerp(target, 0.25),
      ik.elbowPos.clone().add(target).multiplyScalar(0.5),
      ik.elbowPos.clone().lerp(target, 0.75),
      target.clone(),
    ]
    let worst = Infinity
    for (const p of samples) {
      const d = cloud.gap(p)
      if (d < worst) worst = d
    }
    return worst
  }

  /**
   * 把目标点投影到体外：意图落在身体内部（拖进大腿里）时，不是报错也不是硬塞 ——
   * 而是**投影到表面**（和可达域夹取同一套思路：越界的意图被夹住，不被拒绝）。
   *
   * 不做这一步的后果：弹簧每步往里拉、接触每步往外推，两股力顶着抖，
   * 速度永远不归零（求解器不落定，实测 |v|≈1.2m/s 的极限环）。
   *
   * ⚠ 按**末端的体积**投影，不是只推腕点（2026-11-18 实机事故）：
   * 手还有 19cm 的指节伸出腕外，腕在腿外 1cm 不代表手没插进腿。
   * 所以要把「掌心 + 指尖」几个采样点一起推到体外 ✓。
   */
  private projectOutOfBody(p: THREE.Vector3, id: EndEffectorId, forward: THREE.Vector3, normal: THREE.Vector3): void {
    const cloud = this.host.cloud()
    const samples = this.orientedOffsets(id, forward, normal)
    // 脚跳过**同侧**腿段与骨盆段（与 applyContacts 同规则，见 PELVIS_PART）：脚的静置
    // 摆动就在自己的小腿/大腿球云旁，静态脚样本一伸进去就被往外推 → 目标漂移不落定
    //（实测 walk/run/kneel 落定=否）✓。
    const skipOwnLeg = id === 'footL' || id === 'footR'
    const side = id === 'footL' || id === 'handL' ? 'Left' : 'Right'
    const exclude = skipOwnLeg ? legExclude(side) : undefined
    // 逐采样点迭代推出：每个采样点用它**自己**的外向（球云 deepest 给）。
    for (let iter = 0; iter < 4; iter++) {
      let moved = false
      for (const s of samples) {
        const q = tmpB.copy(p).add(s)
        const hit = cloud.deepest(q, exclude)
        if (hit === null || hit.gap >= 0) continue
        // 推到球云表面外侧 8mm：球有 ±8mm 偏差带，推 5mm 仍可能停在真面内侧；
        // 正好贴面的话接触每步都在临界触发 → 目标点乱抖 → 求解发散。
        p.addScaledVector(hit.outward, -hit.gap + 0.005)
        moved = true
      }
      if (!moved) break
    }
  }

  /**
   * 末端（手）的长度（米）：从上一子步蒙皮探针量「腕 → 最远探针」的距离。
   *
   * 指尖修正用：把「腕 + forward × 手长」查碰撞才知道指尖有没有戳进去。
   * 探针没算出来时退化为 0（不修正）。
   */
  private handLenOf(id: EndEffectorId): number {
    // 活体探针优先：指尖修正量的是**真实摆位**的手长（静态采样取绑定姿态的
    // 张开手指，手长多 ~4cm，在贴腿姿势会把指尖修正误触发成大腕屈 ✓ 实测）。
    const offsets = this.probeOffsets.get(id)
    if (offsets !== undefined) {
      let best = 0
      for (let k = 0; k < offsets.length / 3; k++) {
        const d = Math.hypot(offsets[k * 3], offsets[k * 3 + 1], offsets[k * 3 + 2])
        if (d > best) best = d
      }
      if (best > 0.01) return best
    }
    let best = 0
    for (const v of this.volumeSamples(id)) {
      const d = v.length()
      if (d > best) best = d
    }
    return best
  }

  /**
   * 指尖不戳进身体：把 forward 沿「朝外」方向旋出，直到指尖点在体外。
   *
   * 为什么必须做（2026-11-18 实测）：目标没给朝向时手沿前臂方向延伸，前臂指向
   * 身体（跨中线够东西、手按体表）时指尖插进躯干/腿 62~117mm。真实的手按在
   * 面上时腕背伸、指尖顺面滑 ✓。
   *
   * 判据用**意图手系定向的静态手形状**（orientedOffsets），不用上一子步的
   * 活体探针（2026-11-19 系统性修复）：活体探针是「上一子步姿势」的结果 ——
   * 腕转 → 探针动 → 判据翻转 → 腕反转 → 二值判断形成 2 周期震荡
   * （实机「手腕拧成那样」：实测腕关节每子步摆 9°，求解器永不落定）✓。
   * 静态定向采样是 (意图, 体段) 的纯函数 → 每子步同输入同结果 ✓ 收敛 ✓。
   *
   * 偏角封顶：腕背伸解剖极限 ~70°；封顶后仍有残余穿深就交给接触约束兜住
   *（腕折 90° 把手折断的观感更差）。
   */
  private keepFingersOut(
    wristPos: THREE.Vector3,
    forward: THREE.Vector3,
    normal: THREE.Vector3,
    id: EndEffectorId,
    /** 指尖避让的腕偏转上限（弧度）：锚定手 1.22 = 背伸解剖极限（指尖顺面滑需要）；
     *  自由手 0.45 = 26°。原来自由手也用解剖极限当工作上限，手垂在臀后指尖探针
     *  扎进身体时腕被旋到 40~70° = 用户实机截图的「爪形手」（009 验收轮）；
     *  自由手残余的碰撞交给接触约束**推手**，不折腕 ✓ */
    maxTheta = 1.22,
  ): THREE.Vector3 {
    const cloud = this.host.cloud()
    const offsets = this.orientedOffsets(id, forward, normal)
    if (offsets.length === 0) return forward.clone()
    // 同侧腿段用深触发（−2cm）：手贴着自己的腿路过是常态（stand 垂手），球云
    // 贴着腿面时会把「擦边」误判体内 → 大腕屈（实测 stand 腕屈 7°→57°）；真把手
    // 戳进自己腿里的穿深在 2cm+。躯干与对侧肢体不豁免（跨中线/按胸口是真问题）✓
    //（球云 = 形变网格口径，死区从代理时代的 −4cm/−1.5cm 收窄到 −2cm/−6mm ✓）。
    const ownPrefix = id === 'handL' ? 'left' : 'right'
    const isOwnLegPart = (part: string): boolean =>
      part.startsWith(ownPrefix) && (part.includes('Thigh') || part.includes('Shin'))
    const deadbandFor = (part: string): number => (isOwnLegPart(part) ? -0.02 : -0.008)
    let deepest = 0
    let outward: THREE.Vector3 | null = null
    let deepestOffset: THREE.Vector3 | null = null
    for (const off of offsets) {
      const q = tmpB.copy(wristPos).add(off)
      const hit = cloud.deepest(q)
      if (hit === null) continue
      if (hit.gap < deepest && hit.gap < deadbandFor(hit.part)) {
        deepest = hit.gap
        outward = hit.outward
        deepestOffset = off.clone()
      }
    }
    if (outward === null || deepestOffset === null) {
      return forward.clone()
    }
    // TS 收窄：闭包里的可变捕获要落成 const（deepestSeg possibly null ✗）
    const offset0 = deepestOffset
    const axis = new THREE.Vector3().crossVectors(forward, outward)
    if (axis.lengthSq() < 1e-10) return forward.clone()
    axis.normalize()
    const out = forward.clone()
    const rotated = new THREE.Vector3()
    // 「改善即收」：转一个小角度只要让指尖深度**变浅**就接受。
    // ⚠ 上限被调用方裁剪：自由手 26° 封顶（见 maxTheta 注），锚定手全量 70°。
    for (const theta of [0.2, 0.4, 0.7, 1.0, 1.22].filter((t) => t <= maxTheta)) {
      out.copy(forward).applyAxisAngle(axis, theta)
      // 手是刚体：手指偏移向量跟着手系一起转（绕同一轴、同一角）
      rotated.copy(offset0).applyAxisAngle(axis, theta)
      const tipQ = tmpB.copy(wristPos).add(rotated)
      const worst = cloud.gap(tipQ)
      if (worst > deepest + 0.002) return out
    }
    return forward.clone()
  }

  /**
   * 末端的体积采样偏移（相对腕/踝，模型空间）：掌心、指尖、掌根…
   *
   * 用上一子步蒙皮后的探针位置减去腕的位置得到 → 手长、掌厚自动跟着模型走
   *（换体型不用改常数）✓。探针没算出来时退化成「只有腕点」。
   */
  private volumeSamples(id: EndEffectorId): THREE.Vector3[] {
    const cached = this.staticSamples.get(id)
    if (cached !== undefined) return cached
    const probes = this.host.effectorProbes(id)
    if (probes.length === 0) return [new THREE.Vector3()]
    // 绑定姿态下量一次（零关节表）：手形状近似刚体，偏移与姿势无关 ✓
    const posed = this.host.applyPose(this.zeroJoints(), this.rootForPose(), probes)
    const side = id === 'handL' || id === 'footL' ? 'Left' : 'Right'
    const isHand = id === 'handL' || id === 'handR'
    const wrist = this.host.boneAt(`mixamorig${side}${isHand ? 'Hand' : 'Foot'}`)
    const all: THREE.Vector3[] = [new THREE.Vector3(0, 0, 0)]
    for (let k = 0; k < probes.length; k++) {
      all.push(new THREE.Vector3(
        posed[k * 3] - wrist.x,
        posed[k * 3 + 1] - wrist.y,
        posed[k * 3 + 2] - wrist.z,
      ))
    }
    // 稀疏化：最多 8 个（零偏移 + 均匀 6 个 + 最远的指尖）
    const out: THREE.Vector3[] = [all[0]]
    const rest = all.slice(1)
    const step = Math.max(1, Math.ceil(rest.length / 6))
    for (let k = 0; k < rest.length; k += step) out.push(rest[k])
    let far = rest[0]
    let farD = -1
    for (const v of rest) {
      const d = v.lengthSq()
      if (d > farD) { farD = d; far = v }
    }
    out.push(far.clone())
    this.staticSamples.set(id, out)
    return out
  }

  /**
   * 手部体积采样的**静息手系局部坐标**（[forward 分量, normal 分量, side 分量]）。
   *
   * 为什么要有局部坐标（2026-11-19 系统性修复）：体积采样之前是「绑定姿态下的
   * 世界偏移」，于是**手一转就失真**：
   *   ① 体外投影按绑定朝向判穿模 → 手掌朝内时指尖其实戳进大腿，投影看不见；
   *   ② keepFingersOut 按**上一子步姿势**的探针判 → 腕转 → 探针动 → 再转 …
   *      二值判断形成 2 周期震荡（实机「手腕拧成那样」，实测腕关节每子步摆 9°，
   *      求解器永不落定）✓。
   * 存成局部坐标后，采样点可按**意图手系**实时定向 → 判据成为 (意图, 体段) 的
   * 纯函数，没有「姿势 → 采样 → 目标 → 姿势」反馈环 ✓。
   *
   * 采样点取**支撑点**（26 个方向上的极值顶点，≈ 手的凸包角点）：
   * 原来只取探针（掌心 + 指尖）会漏掉「掌缘角点」—— walk 实测右手指尖入腿
   * 53mm 而投影判 5mm（角点比指尖更靠内）✓。
   */
  private handVolumeLocal(id: EndEffectorId): Float32Array | null {
    const cached = this.localSamples.get(id)
    if (cached !== undefined) return cached
    const isHand = id === 'handL' || id === 'handR'
    if (!isHand) {
      this.localSamples.set(id, null)
      return null
    }
    const side = id === 'handL' ? 'Left' : 'Right'
    const rest = this.restFrames[side]
    const local: number[] = []
    for (const v of this.handLocalPoints(id)) {
      local.push(v.x, v.y, v.z)
    }
    const arr = new Float32Array(local)
    this.localSamples.set(id, arr)
    return arr
  }

  /**
   * 手部顶点在静息手系里的局部坐标（全部顶点，不稀疏化）。
   *
   * 支撑点选取：26 个方向（6 轴 + 12 棱 + 8 角）上投影最大的顶点 → 覆盖手的
   * 各个「极角」（掌缘、拇指根、指尖）✓。
   */
  private handLocalPoints(id: EndEffectorId): THREE.Vector3[] {
    const cached = this.localPoints.get(id)
    if (cached !== undefined) return cached
    const side = id === 'handL' ? 'Left' : 'Right'
    const rest = this.restFrames[side]
    const probes = this.host.effectorVolumeVerts(id)
    const posed = this.host.applyPose(this.zeroJoints(), this.rootForPose(), probes)
    const wrist = this.host.boneAt(`mixamorig${side}Hand`)
    const all: THREE.Vector3[] = []
    for (let k = 0; k < probes.length; k++) {
      const rel = new THREE.Vector3(
        posed[k * 3] - wrist.x,
        posed[k * 3 + 1] - wrist.y,
        posed[k * 3 + 2] - wrist.z,
      )
      all.push(new THREE.Vector3(rel.dot(rest.forward), rel.dot(rest.normal), rel.dot(rest.side)))
    }
    // 支撑点：26 个方向上的极值顶点（去重）
    const dirs: THREE.Vector3[] = []
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
      dirs.push(new THREE.Vector3(x, y, z).normalize())
    }
    const picked = new Map<string, THREE.Vector3>()
    for (const d of dirs) {
      let best = all[0]
      let bestD = -Infinity
      for (const v of all) {
        const dot = v.dot(d)
        if (dot > bestD) { bestD = dot; best = v }
      }
      picked.set(`${best.x.toFixed(4)},${best.y.toFixed(4)},${best.z.toFixed(4)}`, best)
    }
    const out = Array.from(picked.values())
    this.localPoints.set(id, out)
    return out
  }

  /**
   * 按意图手系定向后的体积采样偏移（相对腕，世界方向）。
   *
   * @param forward 指尖方向（手轴）
   * @param normal 掌心法向
   */
  private orientedOffsets(
    id: EndEffectorId,
    forward: THREE.Vector3,
    normal: THREE.Vector3,
  ): THREE.Vector3[] {
    const local = this.handVolumeLocal(id)
    if (local === null) return this.volumeSamples(id)
    const f = forward.clone().normalize()
    const n = normal.clone().addScaledVector(f, -normal.dot(f))
    if (n.lengthSq() < 1e-12) return this.volumeSamples(id)
    n.normalize()
    const s = new THREE.Vector3().crossVectors(f, n).normalize()
    const out: THREE.Vector3[] = []
    for (let i = 0; i < local.length / 3; i++) {
      out.push(
        f.clone().multiplyScalar(local[i * 3])
          .addScaledVector(n, local[i * 3 + 1])
          .addScaledVector(s, local[i * 3 + 2]),
      )
    }
    return out
  }

  /**
   * 落定判据：只看**关节**（2026-11-18 起）+ 根位是否还在被物理约束挪动。
   *
   * 渲染的是关节 —— 关节稳定 = 视觉已稳定 ✓（且关节冻结 → 探针 / 采样 / 锚点全部
   * 冻结 → 目标也冻结，全链路收敛 ✓）。早先还看粒子速度，粒子每子步被接触约束推挤
   * （恒定位移 → 恒定速度）永远差一点；粒子层删除后这条判据只剩余关节与根位两项。
   */
  private updateSettled(): void {
    let maxJointDelta = this.jointDelta()
    this.prevJoints = JSON.parse(JSON.stringify(this.currentJoints)) as JointRotations
    // 根位还在被平衡投影 / 接触修正挪（> 0.1mm/子步）就不算落定：关节表可以不动，骨盆在动
    if (this.balanceMoved > 1e-4 || this.contactMoved > 1e-4) maxJointDelta = Infinity
    const restMoved = this.stateMoved || this.movedByM > 2e-4 || this.balanceMoved > 1e-4 || this.contactMoved > 1e-4
    this.poseChanged = restMoved || this.trunkMoved
    if (this.poseChanged) maxJointDelta = Infinity
    this.isSettled = maxJointDelta < this.cfg.settleJointDelta
  }

  /** IK：粒子的落定位置 → 关节角（肩肘腕 / 髋膝踝 / 脊柱朝向）。 */
  private solveIk(): void {
    const joints = this.currentJoints
    const binding = this.host.binding
    const zSign = binding.zSign

    // 链节目标投影（Phase 3a）：必须在 IK 读 goal **之前**（refreshGoals 每子步
    // 会从原始意图重算 goal，末尾的位移会被覆盖——2026-11-22 实测零效果）✓。
    // 采样点用当前骨位（= 上一子步姿势，1 子步滞后，确定性 ✓）。
    this.projectChainGoals()

    // 骨盆 / 锁骨是每子步重算的派生量：先清零（某个末端没目标时它们必须回到零位）
    joints.pelvis = { x: 0, y: 0, z: 0 }
    joints.clavicleL = { x: 0, y: 0, z: 0 }
    joints.clavicleR = { x: 0, y: 0, z: 0 }

    // 骨盆：局部旋转 + 髋关节的解析位置（不等下一子步的实时骨位）
    const pelvisQ = this.pelvisQuat()
    joints.pelvis = localQuatToPoseEuler(pelvisQ, zSign)
    const rootQuat = this.host.boneParentQuat(BONE.hips)
    const hipsWorld = rootQuat.clone().multiply(pelvisQ)
    const hipsPos = this.host.boneAt(BONE.hips)
    const hipsRest = binding.boneRest.get(BONE.hips)
    const hipFrame = (hipBone: string): { pos: THREE.Vector3; quat: THREE.Quaternion } => {
      const rest = binding.boneRest.get(hipBone)
      const off = rest !== undefined && hipsRest !== undefined
        ? rest.clone().sub(hipsRest)
        : new THREE.Vector3()
      return { pos: hipsPos.clone().add(off.applyQuaternion(hipsWorld)), quat: hipsWorld }
    }

    for (const side of ['Left', 'Right'] as const) {
      const p = this.particles.get(side === 'Left' ? 'handL' : 'handR')
      if (p === undefined) continue
      const sJoint = side === 'Left' ? 'shoulderL' : 'shoulderR'
      const eJoint = side === 'Left' ? 'elbowL' : 'elbowR'
      const wJoint = side === 'Left' ? 'wristL' : 'wristR'
      const cJoint = side === 'Left' ? 'clavicleL' : 'clavicleR'
      const upperOffset = chainOffset(binding, sJoint, eJoint)
      const foreOffset = chainOffset(binding, eJoint, wJoint)
      // 肩肱节律：先按目标方向估上举角 → 锁骨上抬 → 肩位与父朝向按新锁骨解析重算
      const clavBone = JOINT_BONES[cJoint]
      const chestQuat = this.host.boneParentQuat(clavBone)
      const clavPos = this.host.boneAt(clavBone)
      const shoulderLive = this.host.boneAt(JOINT_BONES[sJoint])
      const toGoal = p.goal.clone().sub(shoulderLive)
      const chestDown = new THREE.Vector3(0, -1, 0).applyQuaternion(chestQuat)
      const elevationDeg = toGoal.lengthSq() < 1e-12
        ? 0
        : (toGoal.normalize().angleTo(chestDown) * 180) / Math.PI
      const clavUpDeg = THREE.MathUtils.clamp(
        SCAPULAR_RHYTHM.gain * Math.max(0, elevationDeg - SCAPULAR_RHYTHM.startDeg),
        0,
        SCAPULAR_RHYTHM.maxDeg,
      )
      // 上抬 = 绕胸廓前后轴转：左肩（+x 侧）往 +y 走 = 绕 +z 正转；镜像骨架（zSign = −1）反之
      const fwdAxis = new THREE.Vector3(0, 0, 1).applyQuaternion(chestQuat)
      const sideSign = (side === 'Left' ? 1 : -1) * zSign
      const clavQ = new THREE.Quaternion().setFromAxisAngle(fwdAxis, sideSign * (clavUpDeg * Math.PI) / 180)
      joints[cJoint] = localQuatToPoseEuler(clavQ, zSign)
      const clavWorld = chestQuat.clone().multiply(clavQ)
      const armRest = binding.boneRest.get(JOINT_BONES[sJoint])
      const clavRest = binding.boneRest.get(clavBone)
      const armOff = armRest !== undefined && clavRest !== undefined
        ? armRest.clone().sub(clavRest)
        : new THREE.Vector3()
      const shoulderPos = clavPos.clone().add(armOff.applyQuaternion(clavWorld))
      const parentQuat = clavWorld
      const chain = { shoulderPos, parentQuat, upperOffset, foreOffset }
      // IK 目标跟踪**已投影的目标**（p.goal），不跟踪粒子位置：
      // 粒子被接触约束推挤、每子步在跳，IK 跟它 = 与目标投影形成反馈环 → 震荡不落定
      // （实测腹部场景落定=否）。目标本身已做「可达 ∩ 体外」，跟踪它是稳定且合法的 ✓；
      // 粒子的惯性表现（拖动滞后）由物理层保留，关节走稳定的目标 ✓。
      let target = clampToReach(shoulderPos, p.goal, upperOffset.length(), foreOffset.length(), JOINT_LIMITS.elbowFlexMaxDeg)
      // 肘的朝向：候选里挑一个离躯干/腿最空的（提示只作偏好，不作命令 ✓）
      // ⚠ 前臂方向对齐（009 实机验收轮）：**显式给了 forward 意图的手**统一吃
      //   「前臂对齐 forward」评分。原来只对锚定手生效，run 的自由摆臂没有这条
      //   约束，肘位由候选表的外展分量决定（实测后摆上臂架到肩高、正面看手臂
      //   外展上抬 ✗）。摆臂的 forward = 指尖方向 = 腕伸直时的前臂方向（005 的
      //   「前臂与手掌同向」规则对自由摆臂同样成立）✓。无 forward 的目标
      //   p.forward 为 null → align null → 原评分路径，行为不变 ✓
      const align = p.forward ?? null
      // 声明式上臂方向（2026-11-23）：预设按解剖声明时直接拿它当 pole ——
      // solveTwoBone 的上臂方向 = f·cosα + poleDir·sinα，手位与上臂向几何自洽
      // 时解即声明值 ✓（不再让候选表猜肘位 ⇒ 不再有外展 33° 的鸡翅膀）。
      let pole = this.armPole(side, chain, target, p.poleHint, align, p.upperDir)
      // 接触解析器换肘位后可能重投影了手目标（p.goal 变了）：目标要重新夹一次可达域，
      // 否则这一子步的 IK 还追着旧目标，手朝向却按新前臂摆 ⇒ 两头对不上 ✗
      target = clampToReach(shoulderPos, p.goal, upperOffset.length(), foreOffset.length(), JOINT_LIMITS.elbowFlexMaxDeg)
      let ik: TwoBoneSolution = this.solveChain(chain, target, pole, 'arm', side, true)
      // 手臂要穿过身体时把目标收回来 / 拐到同侧：真实的手臂会「撞到胸口就滑不动」✓
      // （不处理的话 IK 只能让上臂从躯干里穿过去 —— 实测插进胸口 112mm）。
      // 两段兜底，先试哪个能解开：
      //   ① 收回（沿肩→目标方向缩短）：目标太远横跨身体时，缩短后肘有摆动空间，
      //      配合 pole 能绕开；
      //   ② 方向扫掠（绕竖直轴向肩侧转）：方向本身穿过胸腔时（跨中线够东西），
      //      缩短救不了（射线整条在体内），必须把方向拐回来 —— 这就是「手沿胸口
      //      滑到能滑到的最远处」的物理行为 ✓。
      // 触发用施密特触发器（见 armShrunk 的注释）：间隙 < −8mm 进入收回、
      // ≥ 0 退出；边缘擦碰不再每子步翻转 ✓。阈值从 −1.5cm 收紧到 −8mm
      // （2026-11-19 实测）：前臂斜切胸腹角时，链间隙只有 −11mm（代理口径），
      // −1.5cm 的门槛让纠正完全不触发 → 前臂 56mm 插进躯干网格。全部候选
      // 失败时保持原目标（goal 已是「可达 ∩ 体外」，擦碰比把腕塞进体内好 ✓）。
      // ⚠ 收回 / 方向扫掠的触发**保持轴口径**（2026-12-09 实测撤回）：换成半径口径之后
      // 「链贴着身体」几乎必然触发，手被往肩那边收、整条前臂被拉过身体 ——
      // 实测基体手穿深 8.0 → 96.0mm、stand 预设手入躯干 42.7mm、基体 / 体型各一例不落定。
      // 半径口径只用在**关节空间**的肘位解析器里（它换的是肘位、不动目标）✓。
      const fullClear = this.armClearance(ik, target, shoulderPos)
      // 球云对椭圆截面有 ~±8mm 方向性偏差：触发 −15mm（真穿深 ~7mm+ 才收回）、
      // 退出 ≥ −5mm（施密特滞回；退出带要盖住「贴面 −8mm」的偏差读数，否则
      // 贴着躯干的链会永远留在收回态）。
      // ⚠ 「深穿」补充触发也**撤回**了（2026-12-09 第二次实测）：手臂表面陷进体段 ≥ 35mm 时
      // 也走兜底，结果基体 24 例里 1 例不落定、链穿深 max 36.3 → **75.6mm**（case-18 前臂入头），
      // 体型 case-4 链 23.3 → 43.5mm。更敏感的档（−10 / −4mm）更糟（基体手穿深 8.0 → 96.0mm、
      // stand 42.7mm、两例不落定）。结论：目标空间兜底**只能用轴口径触发**，链的深穿交给
      // 肘位解析器（它换肘位、不动目标）；「手在脑后」这类解不开的用例是它的固有边界。
      const shouldTry = this.armShrunk[side] ? fullClear < -0.004 : fullClear < -0.010
      if (shouldTry) {
        let resolved = false
        // 角向剖面残余偏差 ~±5mm：候选留 10mm 安全余量
        const SAFE = 0.010
        // 无解时退而求其次：取「最不穿」的候选，而不是原样保留（更少穿模 ✓）
        let bestTarget: THREE.Vector3 | null = null
        let bestPole: THREE.Vector3 | null = null
        let bestIk: TwoBoneSolution | null = null
        let bestClear = -Infinity
        const dir = target.clone().sub(shoulderPos)
        for (const t of [0.85, 0.7, 0.55, 0.4]) {
          const shrunk = shoulderPos.clone().addScaledVector(dir, t)
          const candPole = this.armPole(side, chain, shrunk, p.poleHint, null, p.upperDir, false)
          const candIk = this.solveChain(chain, shrunk, candPole, 'arm', side)
          const clear = this.armClearance(candIk, shrunk, shoulderPos)
          if (clear > bestClear) {
            bestClear = clear
            bestTarget = shrunk
            bestPole = candPole
            bestIk = candIk
          }
          if (clear >= SAFE) {
            target = shrunk
            pole = candPole
            ik = candIk
            resolved = true
            break
          }
        }
        if (!resolved) {
          const swept = this.sweepTargetToSide(side, shoulderPos, target, p.poleHint, chain, p.upperDir)
          if (swept !== null) {
            target = swept.target
            pole = swept.pole
            ik = swept.ik
            resolved = true
          }
        }
        if (!resolved && bestTarget !== null && bestPole !== null && bestIk !== null && bestClear > fullClear) {
          // 收回法解不开时至少退到「最不穿」的候选 ✓
          target = bestTarget
          pole = bestPole
          ik = bestIk
        }
        if (this.armShrunk[side] !== resolved) this.stateMoved = true
        this.armShrunk[side] = resolved
      } else {
        if (this.armShrunk[side]) this.stateMoved = true
        this.armShrunk[side] = false
      }
      joints[sJoint] = localQuatToPoseEuler(ik.shoulderLocal, zSign)
      joints[eJoint] = localQuatToPoseEuler(ik.elbowLocal, zSign)
      this.noteChainDelta('arm', side, ik)
      // 腕：始终给一个**确定**的朝向。
      //
      // 为什么不能「没给朝向就摆零位」：腕关节零位 = 保持前臂的静息朝向，于是手
      // 只能跟着前臂乱转 —— 实机截图里手拧成耙子（2026-11-18），而且手指会转进
      // 身体里（实测「手拖过中线」穿插 112mm）。
      //
      // 缺省朝向推导「自然手」：指尖沿前臂方向延伸（腕不折）+ 掌心朝体侧
      //（手臂垂下时掌心贴大腿 ✓）。目标给了 forward/normal 就按它摆 ✓。
      const foreDir = tmpA.subVectors(target, ik.elbowPos).normalize()
      const handId = side === 'Left' ? 'handL' : 'handR'
      const anchored = this.targets.effectors[handId]?.anchor !== undefined
      // 锚定手的手朝向不跟肘位让位走（issue 010 Phase 3）：手搭在面上时朝向由面决定，
      // 肘绕「肩→腕」轴让开之后，腕在解剖限度内把手摆回基准肘位下的朝向 —— 否则肘一
      // 让位手就跟着前臂拧进锚点体段（实测 36 组门禁 case-26：手入大腿 2.7 → 23.7mm）。
      const forward = p.forward !== null
        ? p.forward.clone()
        : anchored && this.armSwivel[side] !== 0
          ? this.anchoredHandForward(side, chain, target)
          : foreDir.clone()
      const normal = p.normal !== null ? p.normal.clone() : this.inwardPalmDir(shoulderPos, side)
      const flexClamped = clampWristPose(forward, foreDir, normal)
      // 指尖别戳进身体：前臂指向身体时（跨中线够东西 / 手按在体表），指尖沿前臂
      // 方向延伸会插进躯干/腿 —— 实测手插进胸口 62~117mm（2026-11-18）。
      // 修法：把指尖点查一遍碰撞，戳进去就把 forward 沿「朝外」方向旋出（腕背伸，
      // 真实的手按在面上时指尖是顺着面滑的）。总偏角封顶 70°（腕背伸的解剖极限），
      // 残余的穿深由接触约束兜住（比腕折 90° 好看）。
      // 指尖避让上限：锚定手 70°（贴面指尖顺面滑）；自由手 26° 封顶（爪形手修复，
      // 残余碰撞由接触约束推手，不折腕 ✓）
      const fingersOut = this.keepFingersOut(target, flexClamped, normal, handId, anchored ? 1.22 : 0.45)
      // keepFingersOut 的旋出再夹一次腕屈（2026-11-19 实测 run 右腕 44° > 上限：
      // 旋出方向未必顺着眼前的屈曲面，叠加后能越过 40° 上限 → 视觉上又是耙子）
      const fingersClamped = clampWristPose(fingersOut, foreDir, normal)
      const desired = makeHandFrame(fingersClamped, normal)
      const elbowWorld = parentQuat.clone().multiply(ik.shoulderLocal).multiply(ik.elbowLocal)
      // 腕的局部旋转 = （前臂当前朝向⁻¹ × 期望系）× **手骨绑定朝向**
      //   后者是「手部解剖系 ↔ 手骨自身朝向」的固定偏移（rig.ts boneRestQuat）：
      //   漏掉它，手臂离开绑定姿态时（跑姿前臂转 139°）腕的世界朝向整体错一个
      //   绑定角 ⇒ 掌心翻到体外、手指反折（实机用户反馈「左手向后扭曲」）。
      const wristLocal = solveHandOrientation(this.restFrames[side], desired, elbowWorld)
      const restQuat = this.host.restBoneQuat(BONE[side === 'Left' ? 'foreArmL' : 'foreArmR'])
      if (restQuat !== undefined) wristLocal.multiply(restQuat)
      // ── 腕的轴向滚转搬到前臂（解剖修正，2026-11-23）────────────────────
      //
      // 人腕**没有**轴向滚转自由度：掌心朝向的改变靠前臂的旋前/旋后。求解器
      // 过去把「掌心朝向 vs 静息朝向」的差全塞进腕 ⇒ 后摆手腕绕前臂轴拧 20°+
      // （t-pose 更是 80°）= 手拧成耙子（用户 2026-11-23：「哪个人的手可以这样
      // 扭曲，你告诉我」）。本 rig 的前臂骨能绕自身轴转 ⇒ 把这笔滚转搬到前臂：
      //   · 手的**最终世界朝向不变**（掌心照旧朝向意图，碰撞/指尖避让不变），
      //   · 手相对前臂只剩屈伸/偏折（人腕真有的自由度）⇒ 手不再被拧 ✓。
      //
      // 代数（F = 前臂世界朝向、W = 腕局部、H = 手世界朝向 = F·W）：
      //   R = H·F⁻¹ = F·W·F⁻¹，绕**前臂世界轴**分解出 twist（= 滚转）
      //   twistWorld = 绕该轴的旋前/旋后（角度截到解剖上限 85°）
      //   F' = twistWorld·F（前臂在世界系里绕自身轴转 ⇒ 轴向不变 ✓）
      //   腕局部 W' = twistLocal⁻¹·W（twistLocal = F⁻¹·twistWorld·F = 同一段
      //     滚转在前臂局部系里的写法）⇒ 腕里不再有滚转，只剩屈伸/偏折 ✓
      //   校验：F'·W' = twistWorld·F·twistLocal⁻¹·W = twistWorld·F·F⁻¹·twistWorld⁻¹·F·W = F·W = H ✓
      {
        const R = elbowWorld.clone().multiply(wristLocal).multiply(elbowWorld.clone().invert())
        const { twistDeg } = swingTwist(R, foreDir)
        const capped = THREE.MathUtils.clamp(
          twistDeg,
          -WRIST_LIMITS.forearmPronationMaxDeg,
          WRIST_LIMITS.forearmPronationMaxDeg,
        )
        const twistWorld = new THREE.Quaternion().setFromAxisAngle(
          foreDir,
          (capped * Math.PI) / 180,
        )
        // 前臂：世界系里绕自身轴转（放在屈肘之后 ⇒ 轴向不变）
        const shoulderWorld = parentQuat.clone().multiply(ik.shoulderLocal)
        const qShoulder = shoulderWorld.clone().invert().multiply(twistWorld).multiply(shoulderWorld)
        ik.elbowLocal.premultiply(qShoulder)
        joints[eJoint] = localQuatToPoseEuler(ik.elbowLocal, zSign)
        // 腕：同一段滚转在前臂局部系里扣掉（余下的只是屈伸/偏折）
        const twistLocal = elbowWorld.clone().invert().multiply(twistWorld).multiply(elbowWorld)
        joints[wJoint] = localQuatToPoseEuler(twistLocal.clone().invert().multiply(wristLocal), zSign)
      }
    }

    for (const side of ['Left', 'Right'] as const) {
      const p = this.particles.get(side === 'Left' ? 'footL' : 'footR')
      if (p === undefined) continue
      const hJoint = side === 'Left' ? 'hipL' : 'hipR'
      const kJoint = side === 'Left' ? 'kneeL' : 'kneeR'
      const aJoint = side === 'Left' ? 'ankleL' : 'ankleR'
      const upperOffset = chainOffset(binding, hJoint, kJoint)
      const foreOffset = chainOffset(binding, kJoint, aJoint)
      // 髋位与父朝向按**本子步的骨盆旋转**解析重算（实时骨位是上一子步的，滞后一帧）
      const frame = hipFrame(JOINT_BONES[hJoint])
      const hipPos = frame.pos
      const parentQuat = frame.quat
      // 与手臂同理由：IK 跟踪已投影的目标（p.goal），不跟踪被接触推挤的粒子 ✓
      const target = clampToReach(hipPos, p.goal, upperOffset.length(), foreOffset.length(), JOINT_LIMITS.kneeFlexMaxDeg)
      // 上一子步脚探针的最低点（1 子步滞后，与接触约束同时间尺度 ✓）
      const footId = side === 'Left' ? 'footL' : 'footR'
      const range = this.probeRanges.get(footId)
      let probeMinY = Infinity
      let probeMinIdx = -1
      if (range !== undefined && this.probePositions !== null) {
        for (let k = range.start; k < range.start + range.count; k++) {
          const y = this.probePositions[k * 3 + 1]
          if (y < probeMinY) { probeMinY = y; probeMinIdx = k }
        }
      }
      // 地面钳制钉在**解出的 target** 上（不只是 goal）：可达域夹取在目标过近时
      // 沿方向外推，外推点可以低过 goal（fuzz 实测 sole −134mm，goal 钳制拦不住）✓
      //
      // ⚠ 姿势跟踪的是 target，粒子上的地面推挤（applyContacts）管不到姿势 ⇒ 地面必须
      //   在这里夹（踝高的粗夹取）。按脚底最低点的抬升放在**目标层**（projectFootGoal，
      //   可达域夹取之前）：加在夹取之后会让伸直边界上的腿在两个解之间来回翻
      //   （实测 2 周期振荡、不落定）✗。
      {
        const floor = this.cfg.groundY + this.metrics.foot.height * 0.8
        if (target.y < floor) target.y = floor
      }
      // 膝的 pole：向前（膝盖永远朝前，不会反关节 ✓）；**足部朝向成为意图**（Phase 2b）：
      // 目标给了 forward（脚尖方向）就按它定膝的朝向 —— 真人脚尖外八时膝盖跟着朝外，
      // 脚尖内扣时膝盖跟着朝内，膝与足是同一根胫骨的朝向。缺省仍是 (0,0,1)。
      const footTarget = this.targets.effectors[footId] as EndEffectorTarget | undefined
      const legPole = tmpC.set(0, 0, 1).normalize()
      // 只在**足底朝下**（承重的平脚）时让膝跟随足：跪坐时足底朝上、脚尖朝后，
      // 膝仍然必须朝前（否则膝盖会翻到小腿后面去）。
      const soleDown = footTarget?.normal == null || footTarget.normal.y < -0.5
      if (footTarget?.forward != null && soleDown) {
        const f = new THREE.Vector3(footTarget.forward.x, footTarget.forward.y, footTarget.forward.z)
        const axis = target.clone().sub(hipPos)
        if (f.lengthSq() > 1e-10 && axis.lengthSq() > 1e-10) {
          axis.normalize()
          f.addScaledVector(axis, -f.dot(axis))
          if (f.lengthSq() > 1e-8) legPole.copy(f.normalize())
        }
      }
      const ik = this.solveChain({ shoulderPos: hipPos, parentQuat, upperOffset, foreOffset }, target, legPole, 'leg', side, true)
      joints[hJoint] = localQuatToPoseEuler(ik.shoulderLocal, zSign)
      joints[kJoint] = localQuatToPoseEuler(ik.elbowLocal, zSign)
      this.noteChainDelta('leg', side, ik)
      const t = this.targets.effectors[side === 'Left' ? 'footL' : 'footR'] as EndEffectorTarget | undefined
      const pitch = THREE.MathUtils.clamp(
        t?.pitchDeg ?? 0,
        -JOINT_LIMITS.ankleDorsiflexMaxDeg,
        JOINT_LIMITS.anklePlantarMaxDeg,
      )
      joints[aJoint] = { x: (pitch * Math.PI) / 180, y: 0, z: 0 }
      // 踝（issue 010 Phase 1）：两种语义，都**无状态**（无反馈环、确定性 ✓）。
      //
      //   · 没给 pitchDeg ⇒ 脚掌贴地：期望的足世界朝向 = 绑定朝向（单位阵，绑定姿态
      //     的脚掌本来就是平的），踝的局部旋转 = 小腿世界朝向⁻¹ ∘ 单位阵。
      //     ⚠ 不能让脚跟着小腿倾斜：实测小腿前倾 18° 就把脚尖压进地里 8mm；而
      //     「按探针反馈修踝角」会陷入趾/跟来回翻转的极限环（实测 3 周期振荡、不落定）✗。
      //   · 给了 pitchDeg ⇒ 踝的**解剖角**（相对小腿）：walk/run/kneel 的脚型是按这个
      //     语义调出来的（kneel 的 52° 是小腿放平时的跖屈），不能改成世界系 ✗。
      {
        const qShank = parentQuat.clone().multiply(ik.shoulderLocal).multiply(ik.elbowLocal)
        if (footTarget?.forward != null) {
          // 足部朝向成为意图（Phase 2b）：脚尖方向 = forward，足底法向 = normal
          //（缺省朝下 = 脚掌贴地）。与手同一套解法（静息足系 → 目标足系），
          // 解剖限位照常由 clampAnatomyAll 兜住（踝：背屈 45 / 跖屈 60 / 内外翻 ±20 / 内外旋 ±30）。
          // 给了 forward / normal 时**优先于** pitchDeg（pitchDeg 是「相对小腿的解剖角」，
          // 两者同时给是冲突的声明）。
          const f = new THREE.Vector3(footTarget.forward.x, footTarget.forward.y, footTarget.forward.z).normalize()
          const n = footTarget.normal != null
            ? new THREE.Vector3(footTarget.normal.x, footTarget.normal.y, footTarget.normal.z)
            : new THREE.Vector3(0, -1, 0)
          joints[aJoint] = localQuatToPoseEuler(
            solveHandOrientation(this.restFootFrame(side), makeHandFrame(f, n), qShank),
            zSign,
          )
        } else if (t?.pitchDeg === undefined) {
          // 脚掌贴着**支撑面**：平地上是水平足；站在斜坡 / 斜的台面上时足跟着面倾斜
          //（2026-12-12 实测：15° 的坡上脚掌仍按水平摆，脚尖扎进坡面 39mm）。
          const n = this.supportNormalAt(target)
          if (n.y > 0.9999) {
            joints[aJoint] = localQuatToPoseEuler(qShank.clone().invert(), zSign)
          } else {
            const fwd = new THREE.Vector3(0, 0, 1).addScaledVector(n, -n.z).normalize()
            joints[aJoint] = localQuatToPoseEuler(
              solveHandOrientation(this.restFootFrame(side), makeHandFrame(fwd, n.clone().negate()), qShank),
              zSign,
            )
          }
        } else {
          joints[aJoint] = { x: (pitch * Math.PI) / 180, y: 0, z: 0 }
        }
      }
      // 趾关节（MTP，issue 010 Phase 2）：脚跟抬起而前脚掌还在支撑面上时，趾留在面上。
      //
      // 规则（确定性）：踝按「脚掌贴地」规则解时脚本来就是平的，趾不动；给了 `pitchDeg`
      // 或足部朝向时，看上一子步的姿势里**趾放平**（跟着足骨走）时趾的最低点：离支撑面
      // 1.5cm 以内就算「趾在面上」（已经在面上之后要离面超过 2.1cm 才算离开），把足底法向
      // 相对竖直朝前倒的角度（= 脚尖朝下多少）整个交给趾关节背屈，夹在量程里。
      // 骨位滞后一子步，与链节投影同口径。
      {
        const tJoint = side === 'Left' ? 'toesL' : 'toesR'
        let toeX = 0
        const flatByRule = !this.cfg.toeJoint || (t?.pitchDeg === undefined && footTarget?.forward == null)
        const r = joints[aJoint]
        if (!flatByRule && r !== undefined && this.toesInContact(side === 'Left' ? 'footL' : 'footR')) {
          // 只管平地（斜面 / 盒面上的脚趾跟着脚走）
          if (this.supportNormalAt(target).y > 0.9999) {
            const qFoot = parentQuat.clone().multiply(ik.shoulderLocal).multiply(ik.elbowLocal).multiply(
              new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z * zSign, 'XYZ')),
            )
            // 足底法向（绑定姿态朝下）转到世界系：绕横轴正转（脚尖朝下）时它朝**后**倒
            // （(0, −cosθ, −sinθ)）⇒ 脚尖朝下多少 = atan2(−sole.z, −sole.y)。
            const sole = new THREE.Vector3(0, -1, 0).applyQuaternion(qFoot)
            // 只管足底大致朝下的脚（跪坐时足底朝上，趾跟着脚走）。
            if (sole.y < -0.3) {
              const toeDown = Math.atan2(-sole.z, -sole.y)
              // 关节表 x 正 = 趾相对足底下扣（与踝同号），背屈取负
              toeX = -THREE.MathUtils.clamp(toeDown, -TOE_JOINT.plantarMaxRad, TOE_JOINT.dorsiMaxRad)
            }
          }
        }
        joints[tJoint] = { x: toeX, y: 0, z: 0 }
      }
    }

    // 脊柱：头部目标 → 胸口朝向（按比例分配到 spine / chest / neck）；让位量叠在基准角上。
    // 没有头部目标且让位量为零时**不写**（沿用旧行为：保留上一子步的关节角）。
    const yieldActive = this.cfg.trunkYield && (this.trunkYield.roll !== 0 || this.trunkYield.yaw !== 0)
    if (this.targets.head !== undefined || yieldActive) {
      const base = this.spineBaseAngles()
      joints.spine = {
        x: base.spine.x,
        y: base.spine.y + this.trunkYield.yaw * 0.5,
        z: base.spine.z + this.trunkYield.roll * 0.5,
      }
      joints.chest = {
        x: base.chest.x,
        y: base.chest.y + this.trunkYield.yaw * 0.5,
        z: base.chest.z + this.trunkYield.roll * 0.5,
      }
      joints.neck = { x: base.neck.x, y: base.neck.y, z: base.neck.z }
    }

    // 力矩上限（issue 010 Phase 3a）：关节角速度按力量缩放夹住。
    // 放在解剖夹取之前：夹取是「解剖上能不能到」，力矩是「来得及来不及到」。
    this.capJointRates(joints)

    // 解剖夹取（Phase 4）：全部关节角落定后过一遍 swing-twist 限位
    //（欧拉区间的替代表达：屈曲角/扭转角直接成为约束变量，方向依赖锥
    // 天然表达「髋前屈 120°、后伸只有 30°」这类解剖事实 ✓）
    this.clampAnatomyAll()

    // 平衡投影（issue 010 Phase 3a）：质心落在支撑多边形外就把根位拉回来。
    this.updateBalance()

    // 应用姿势 → 只蒙皮碰撞探针 + 球云球心顶点（碰撞测量用）
    const allProbes: number[] = []
    this.probeRanges.clear()
    for (const [id, p] of this.particles) {
      const idxs = this.host.effectorProbes(id)
      this.probeRanges.set(id, { start: allProbes.length, count: idxs.length })
      allProbes.push(...idxs)
    }
    // 两侧腿的表面顶点（大腿 + 小腿）一起蒙皮：腿间接触要量**皮肤表面**而不是轴点
    //（见 LEG_CONTACT）。足部不进集合：脚由脚自己的钳制与探针负责。
    this.legRanges.clear()
    for (const side of ['Left', 'Right'] as const) {
      const idxs = this.host.legProbes(side)
      this.legRanges.set(side, { start: allProbes.length, count: idxs.length })
      allProbes.push(...idxs)
    }
    // 全身落地点候选（膝盖 / 臀 / 手 / 脚）一起蒙皮：接触约束要量的是**全身**最低点
    const groundIdx = this.host.groundVerts()
    this.groundRange = groundIdx.length > 0
      ? { start: allProbes.length, count: groundIdx.length }
      : null
    allProbes.push(...groundIdx)
    this.probePositions = this.host.applyPose(joints, this.rootForPose(), allProbes, this.currentFingerExtras())
    this.updateBodyContact()
    // 碰撞云跟随当前骨位（段端点/截面基从骨取，零蒙皮开销 ✓）
    this.host.cloud().refresh()
    // 手接触修正：云刷新之后量（云按实时骨位，量到的才是这一子步的摆位）
    this.updateHandContact()
    this.updateLegContact()
    // 记录「蒙皮那一刻」探针相对**腕/踝骨**的偏移（体积投影 / 指尖修正用）。
    // ⚠ 必须挂在骨上、不能挂在粒子上：IK 解出的腕骨不一定落在粒子位置
    //   （可达域夹取 / 接触推挤都会让两者分开），挂粒子上 offset 整体错位，
    //   采样点变成「上一帧的手的绝对位置」→ 投影判「全在体外」→ 目标回到
    //   体内（实测跨中线场景怎么推都 107mm）✓。
    for (const [id] of this.particles) {
      const range = this.probeRanges.get(id)
      if (range === undefined) continue
      const side = id === 'handL' || id === 'footL' ? 'Left' : 'Right'
      const isHand = id === 'handL' || id === 'handR'
      const anchor = this.host.boneAt(`mixamorig${side}${isHand ? 'Hand' : 'Foot'}`)
      const offsets = new Float32Array(range.count * 3)
      for (let k = 0; k < range.count; k++) {
        const idx = range.start + k
        offsets[k * 3] = this.probePositions[idx * 3] - anchor.x
        offsets[k * 3 + 1] = this.probePositions[idx * 3 + 1] - anchor.y
        offsets[k * 3 + 2] = this.probePositions[idx * 3 + 2] - anchor.z
      }
      this.probeOffsets.set(id, offsets)
    }
  }

  /**
   * 解剖夹取（Phase 4）：关节表的局部旋转过 swing-twist 限位。
   *
   * @param joints 就地修改
   */
  private clampAnatomyAll(): void {
    const joints = this.currentJoints
    const zSign = this.host.binding.zSign
    const rom = this.capability().rom
    for (const j of JOINT_NAMES) {
      const base = ANATOMY_LIMITS[j]
      if (base === undefined) continue
      const axis = this.childAxisOf(j)
      if (axis === null) continue
      const r = joints[j]
      if (r === undefined) continue
      // 铰链关节（肘 / 膝）由解剖 IK **精确**求解：肘 / 膝的局部旋转就是绕铰链轴的
      // 单参数转动，量程在 IK 里按 [−(bindFlex + 过伸), 屈曲上限] 夹过。这里再按
      // 「绕子骨轴的 swing-twist」分解一次是**错口径**：膝的铰链轴由绑定几何推导
      // （实测 (0.93, ±0.12, ∓0.34)），与子骨轴不重合，分解出来的 twist 会超过
      // 胫骨 ±25° 的后盾而被夹掉（腿的解剖 IK 当年撤回的第二条原因）。
      if (this.isHingeSolvedByIk(j)) continue
      // 体型 → 活动度（issue 010 Phase 1d 的耦合在这里真正生效）：腰粗 → 髋屈 / 弯腰
      // 受限，年纪大 → 整体活动度下降。标准体型下系数全为 1（行为不变）。
      const anatomy = scaledAnatomy(base, j, rom)
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z * zSign, 'XYZ'))
      const clamped = clampJointAnatomy(q, axis, anatomy)
      joints[j] = localQuatToPoseEuler(clamped, zSign)
    }
  }

  /** 这个关节是否是「由解剖 IK 精确求解的铰链」（肘恒是；膝取决于 anatomicalIk）。 */
  private isHingeSolvedByIk(joint: string): boolean {
    // 肘**暂不豁免**（2026-12-11 实测）：豁免之后 run 预设手臂穿深 14 → 18.7mm、
    // fuzz 基体 case-15 手臂链 34.9 → 53.9mm —— 肘的后盾夹取（按前臂轴分解的
    // swing 帽 150° / twist ±90°）在斜轴骨架上事实上还承担着「把肘位从躯干里拉出来」
    // 的作用，撤掉之后纯铰链肘位只由 pole / swivel 决定，手臂链贴躯干更近。
    // 真要撤，得先让手臂链的接触解析（swivel）在纯铰链下达标 —— 记为待办。
    if (joint === 'elbowL' || joint === 'elbowR') return false
    // 膝：解剖 IK 已经把它解成绕铰链轴的单参数转动并夹过量程（[−(bindFlex+3°), 159°]），
    // 再按子骨轴分解一次是错口径（膝的铰链轴由绑定几何推导，与子骨轴不重合）。
    if (joint === 'kneeL' || joint === 'kneeR') return this.cfg.anatomicalIk === 'all'
    return false
  }

  /**
   * 记下这条链**最终采用**的解的折叠平面转角 δ（解剖 IK 的滞回状态）。
   *
   * 只在主解选定之后调用：候选 / 试探解不写回（见 solveChain 的说明）。
   */
  private noteChainDelta(kind: 'arm' | 'leg', side: 'Left' | 'Right', sol: TwoBoneSolution): void {
    const delta = (sol as { delta?: number }).delta
    if (delta === undefined) return
    const key = `${kind}-${side}`
    if (this.chainDelta.get(key) !== delta) this.stateMoved = true
    this.chainDelta.set(key, delta)
  }

  /**
   * 脚下的支撑面法向（模型空间）：外部碰撞体里离得最近的那个面的外法向；没有就返回
   * 竖直向上（平地）。只认**斜面**（盒 / 圆柱的顶面都是水平的，与缺省一致）。
   */
  private supportNormalAt(p: THREE.Vector3): THREE.Vector3 {
    const up = new THREE.Vector3(0, 1, 0)
    for (const c of this.externalColliders) {
      if (c.kind !== 'plane') continue
      if (Math.abs(colliderDistance(p, c)) > 0.15) continue
      return new THREE.Vector3(c.normal.x, c.normal.y, c.normal.z).normalize()
    }
    return up
  }

  /**
   * 静息足系（绑定姿态）：forward = 踝 → 趾根方向，normal = 足底法向（朝外 = 向下）。
   *
   * 与 `restHandFrame` 同一套口径（`makeHandFrame` 的三轴：forward / normal / side），
   * 足部朝向意图按它解算踝的局部旋转。
   */
  private restFootFrame(side: 'Left' | 'Right'): HandFrame {
    const cached = this.restFootFrameCache.get(side)
    if (cached !== undefined) return cached
    const rest = this.host.binding.boneRest
    const ankle = rest.get(`mixamorig${side}Foot`)
    const toe = rest.get(`mixamorig${side}ToeBase`)
    const forward = ankle !== undefined && toe !== undefined
      ? toe.clone().sub(ankle)
      : new THREE.Vector3(0, 0, 1)
    if (forward.lengthSq() < 1e-12) forward.set(0, 0, 1)
    const frame = makeHandFrame(forward.normalize(), new THREE.Vector3(0, -1, 0))
    this.restFootFrameCache.set(side, frame)
    return frame
  }
  private readonly restFootFrameCache = new Map<'Left' | 'Right', HandFrame>()

  /** 关节的 twist 轴（子骨方向，bind 局部系）。 */
  private childAxisOf(joint: string): THREE.Vector3 | null {
    const binding = this.host.binding
    // 末端关节（腕/踝）的子骨不在 JOINT_CHILD 里，用骨局部位置（HandEnd/ToeBase）
    const boneChildOf: Record<string, string> = {
      wristL: 'mixamorigLeftHandEnd', wristR: 'mixamorigRightHandEnd',
      ankleL: 'mixamorigLeftToeBase', ankleR: 'mixamorigRightToeBase',
      // 骨盆 / 锁骨（issue 010 Phase 2 增量 3）：子骨不在 JOINT_CHILD 里
      pelvis: BONE.spine,
      clavicleL: BONE.armL, clavicleR: BONE.armR,
      // 脊柱 / 胸 / 颈（2026-12-11）：JOINT_CHILD 只覆盖四肢，这三个关节的
      // childAxisOf 一直返回 null ⇒ ANATOMY_LIMITS 里它们的 swing 锥与 twist 区间
      // **从未生效**（脊柱前屈 45° / 扭转 30° 的后盾等于不存在）。子骨按骨链取：
      // spine(Spine1) → Spine2、chest(Spine3) → Neck、neck(Neck) → Head。
      spine: BONE.spine2,
      chest: BONE.neck,
      neck: BONE.head,
    }
    const boneChild = boneChildOf[joint]
    if (boneChild !== undefined) {
      const v = binding.boneRestLocal.get(boneChild)
      return v !== undefined && v.lengthSq() > 1e-12 ? v.clone().normalize() : null
    }
    const childJoint = JOINT_CHILD[joint as keyof typeof JOINT_CHILD]
    if (childJoint === undefined) return null
    const v = chainOffset(binding, joint as JointName, childJoint)
    return v.lengthSq() > 1e-12 ? v.normalize() : null
  }

  /** 舒适度（Phase 4）：各关节的限位利用率（0 = 舒适，1 = 顶死）。 */
  debugComfort(): Record<string, { swing: number; twist: number }> {
    const out: Record<string, { swing: number; twist: number }> = {}
    const zSign = this.host.binding.zSign
    for (const j of JOINT_NAMES) {
      const base = ANATOMY_LIMITS[j]
      if (base === undefined) continue
      const axis = this.childAxisOf(j)
      const r = this.currentJoints[j]
      if (axis === null || r === undefined) continue
      // 与 clampAnatomyAll 同口径：体型缩放后的限位（否则读数与实际夹取不是一回事）
      const anatomy = scaledAnatomy(base, j, this.capability().rom)
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z * zSign, 'XYZ'))
      const c = jointComfort(q, axis, anatomy)
      out[j] = { swing: c.swingUtil, twist: c.twistUtil }
    }
    return out
  }

  /**
   * 平衡投影（issue 010 Phase 3a）：质心落在支撑多边形外时，把根位朝多边形质心平移。
   *
   * 支撑多边形 = 双脚**脚掌**的四个角（踝 → 趾方向定前后）+ 托住髋骨的外部盒顶面点。
   * 质心按 `bodyMass()` 的体段质量加权（没有就退回 Winter 的人体测量学占比）。
   * 每子步最多挪 2mm、总量封顶 10cm —— 失衡的姿势会被慢慢拉回平衡，而不是瞬间跳变；
   * `targets.balance === 'off'` 时完全不投影（动态步态交给 Phase 5 的 ZMP 判据）。
   *
   * ⚠ **根位只能挪到「脚还够得到」的范围内**（issue 010 Phase 3c 余项 D）：
   *   脚的目标是**绝对**的（钉在地上），根挪远了腿伸不到 ⇒ 脚被拖着走 ⇒
   *   支撑多边形跟着根走 ⇒ 投影与支撑一起平移，margin 不变 ⇒ 棘轮到总量上限，
   *   而手臂为了够绝对目标被拽过身体。实测 fuzz 一例：手臂链 37.1 → 49.3mm、
   *   手 10.8 → 39.3mm、脚扎地 −38.5mm、且不落定 ✓（余量按两脚的剩余可达距离取小）。
   */
  private updateBalance(): void {
    this.balanceMoved = 0
    const mode = this.targets.balance
    if (mode !== 'static' && mode !== 'dynamic') return
    // 髋骨被外部盒托住（坐 / 靠）：平衡要靠躯干与踝策略，平移骨盆只会把姿势弄坏
    const root = this.targets.root
    for (const c of this.externalColliders) {
      if (c.rootDrop === undefined) continue
      if (colliderFootprintContains(tmpA.set(root.x, root.y, root.z), c, 0.06)) return
    }
    // 动态平衡：**只报告，不挪骨盆**（2026-12-13 实测）。ZMP 的判据量是
    // 「质心 − 质心高/g · 质心水平加速度」，而质心加速度目前只能由片段层按根位二阶
    // 差分给出 —— 钉地锚切换处的根位跳变会让它爆出几十 m/s²（封顶后仍有长尾：
    // walk 的 ZMP 裕度 p10 −335mm、p50 −4mm）。拿这么粗的估计去平移骨盆只会把钉死的
    // 脚拖走（实测 walk 脚滑动 0.5 → 43mm）。所以 dynamic 模式下求解器不改姿势，
    // 读数走 `debugZmp()`；等有了真正的质心轨迹（片段层解出质心再差分）再开修正。
    if (mode === 'dynamic') return
    const { com, support } = this.centerOfMass()
    // （静态）判据量质心。
    // 线性倒立摆：ZMP = c − (z_c / (g + z̈_c))·c̈ ≈ c − (z_c / g)·c̈（竖直加速度远小于 g）。
    const probe = com.clone()
    const margin = support.length >= 3 ? pointInHullXZ(probe, support) : Infinity
    if (support.length < 3 || !Number.isFinite(margin) || margin >= 0) return
    const c = new THREE.Vector3()
    for (const p of support) c.add(p)
    c.multiplyScalar(1 / support.length)
    const dir = new THREE.Vector3(c.x - probe.x, 0, c.z - probe.z)
    const len = dir.length()
    if (len < 1e-6) return
    dir.divideScalar(len)
    const before = this.rootShift.clone()
    // 根位能挪多远：不能把「钉在地上的脚」拖到够不着（见 balanceStepLimit）
    const limit = this.balanceStepLimit(dir)
    const step = Math.min(-margin, BALANCE_SHIFT.perSubstepM, limit)
    if (step <= 0) return
    this.rootShift.addScaledVector(dir, step)
    if (this.rootShift.length() > BALANCE_SHIFT.maxTotalM) {
      this.rootShift.setLength(BALANCE_SHIFT.maxTotalM)
    }
    this.balanceMoved = this.rootShift.distanceTo(before)
  }

  /**
   * 平衡投影一步能挪多远（米）：**不能把钉在地上的脚拖到够不着**。
   *
   * 脚的目标是绝对的。根位朝 `dir` 挪 `d`：
   *   · 离脚更近（dir · (goal − hip) > 0）⇒ 距离变短 ⇒ 不限（挪过去反而让腿好伸）；
   *   · 离脚更远 ⇒ 距离变长 d·|cos|，必须 ≤ 剩余可达余量（腿长 − 当前距离），
   *     否则脚会被拖着走 ⇒ 支撑多边形跟着根走 ⇒ 投影与支撑一起平移，margin 永远不闭合
   *     ⇒ 棘轮到上限（实测 fuzz 一例：手臂链 24.3 → 46.1mm、脚扎地 −5.5 → −59.8mm）✗。
   */
  private balanceStepLimit(dir: THREE.Vector3): number {
    const binding = this.host.binding
    let limit = Infinity
    for (const side of ['Left', 'Right'] as const) {
      const p = this.particles.get(side === 'Left' ? 'footL' : 'footR')
      if (p === undefined) continue
      const hJoint = side === 'Left' ? 'hipL' : 'hipR'
      const kJoint = side === 'Left' ? 'kneeL' : 'kneeR'
      const aJoint = side === 'Left' ? 'ankleL' : 'ankleR'
      const legLen = chainOffset(binding, hJoint, kJoint).length()
        + chainOffset(binding, kJoint, aJoint).length()
      const hip = this.host.boneAt(JOINT_BONES[hJoint])
      const toGoal = p.goal.clone().sub(hip)
      const d = toGoal.length()
      if (d < 1e-6) continue
      const cos = dir.dot(toGoal.divideScalar(d))
      if (cos >= 0) continue // 离脚更近 ⇒ 不受限
      const slack = legLen - d
      if (slack <= 0) return 0 // 已经够不着了，不能再离脚远
      limit = Math.min(limit, slack / -cos)
    }
    return limit === Infinity ? Infinity : Math.max(0, limit)
  }

  /**
   * 全身接触（issue 010 Phase 3c）：膝盖 / 臀 / 手 / 躯干**任何**体段陷进地面或外部盒，
   * 就把根位顶出来（不再只管四个末端的粒子）。
   *
   * 为什么必须：末端粒子只代表手 / 脚，跪坐的膝盖、坐姿的臀、撑地的手都没有接触 ⇒
   * fuzz 实测脚离地 −108mm（腿被目标拽进地里）、坐姿臀陷进座面。根位是全身上下唯一的
   * 公共自由度：顶根位 = 整个身体被地面托住，腿 / 脊柱自然跟着弯。
   *
   * ⚠ **脚不在这个集合里**（宿主的 `groundVerts` 要剔掉足部顶点）：脚的目标被钉在
   * 地面上，顶根位救不了它 —— 实测 fuzz case-6 的根位被一路顶到 +46cm（脚始终陷在
   * 地下 14mm，顶多少都没用，修正量只增不减就棘轮了）。脚入地由「脚自己的地面钳制 +
   * 探针反馈的累积抬升」负责（projectFootGoal ①b）。
   *
   * 修正量累积在 `contactLift`，**限速 + 双向**（见 CONTACT_LIFT）：顶起限速是因为
   * 第 1 个子步姿势还没收敛；放回（超过死区才放，且不越过 0）是因为顶过头的量不会
   * 自己消失。根位在动就不算落定（见 updateVelocities）。
   */
  private updateBodyContact(): void {
    this.contactMoved = 0
    if ((this.targets.contact ?? 'body') !== 'body') return
    const range = this.groundRange
    const pos = this.probePositions
    if (range === null || pos === null) return
    const before = this.contactLift.clone()
    const want = new THREE.Vector3()
    // 地面：全身最低点
    let minY = Infinity
    for (let k = range.start; k < range.start + range.count; k++) {
      const y = pos[k * 3 + 1]
      if (y < minY) minY = y
    }
    if (Number.isFinite(minY)) {
      if (minY < this.cfg.groundY) {
        want.y = this.cfg.groundY - minY
      } else if (
        this.externalColliders.length === 0
        && minY > this.cfg.groundY + CONTACT_LIFT.deadbandM
      ) {
        // 顶过头了：放回去。有外部盒时不放（盒托着的姿势不该被地面拉下去）。
        want.y = -(minY - this.cfg.groundY - CONTACT_LIFT.deadbandM)
      }
    }
    // 外部盒：陷得最深的顶点沿盒面外推
    for (const c of this.externalColliders) {
      let deepest = 0
      let push: THREE.Vector3 | null = null
      for (let k = range.start; k < range.start + range.count; k++) {
        const p = tmpD.set(pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2])
        const d = colliderDistance(p, c)
        if (d < -deepest) {
          deepest = -d
          push = colliderPushOut(p, c, 0.002)
        }
      }
      if (push !== null) want.add(push)
    }
    // 限速（顶起 / 放回分开限）
    want.y = THREE.MathUtils.clamp(want.y, -CONTACT_LIFT.relaxPerSubstepM, CONTACT_LIFT.perSubstepM)
    const horiz = Math.hypot(want.x, want.z)
    if (horiz > CONTACT_LIFT.perSubstepM) {
      want.x *= CONTACT_LIFT.perSubstepM / horiz
      want.z *= CONTACT_LIFT.perSubstepM / horiz
    }
    this.contactLift.add(want)
    if (this.contactLift.y < 0) this.contactLift.y = 0
    if (this.contactLift.length() > CONTACT_LIFT.maxTotalM) {
      this.contactLift.setLength(CONTACT_LIFT.maxTotalM)
    }
    this.contactMoved = this.contactLift.distanceTo(before)
  }

  /** 质心与支撑多边形（质量驱动；`debugCenterOfMass` 是它的公开出口）。 */
  private centerOfMass(): { com: THREE.Vector3; support: THREE.Vector3[]; margin: number } {
    const at = (name: string) => this.host.boneAt(name)
    const mid = (a: string, b: string) => at(a).clone().add(at(b)).multiplyScalar(0.5)
    const mass = this.host.bodyMass()
    const segs: Array<{ p: THREE.Vector3; m: number }> = []
    if (mass !== null && mass.segments.length > 0) {
      for (const def of MASS_SEGMENTS) {
        const seg = mass.segments.find((s) => s.name === def.name)
        if (seg === undefined) continue
        segs.push({ p: mid(def.aBone, def.bBone), m: seg.mass })
      }
    }
    if (segs.length === 0) {
      // 退回人体测量学占比（Winter）
      const sides = [
        { arm: BONE.armL, fore: BONE.foreArmL, hand: BONE.handL, up: BONE.upLegL, leg: BONE.legL, foot: BONE.footL },
        { arm: BONE.armR, fore: BONE.foreArmR, hand: BONE.handR, up: BONE.upLegR, leg: BONE.legR, foot: BONE.footR },
      ]
      segs.push({ p: mid(BONE.hips, BONE.spine3), m: 0.467 }, { p: mid(BONE.spine3, BONE.head), m: 0.081 })
      for (const s of sides) {
        segs.push(
          { p: mid(s.arm, s.fore), m: 0.028 }, { p: mid(s.fore, s.hand), m: 0.022 }, { p: at(s.hand), m: 0.006 },
          { p: mid(s.up, s.leg), m: 0.1 }, { p: mid(s.leg, s.foot), m: 0.0465 }, { p: at(s.foot), m: 0.0145 },
        )
      }
    }
    let total = 0
    const com = new THREE.Vector3()
    for (const seg of segs) {
      com.addScaledVector(seg.p, seg.m)
      total += seg.m
    }
    if (total > 0) com.divideScalar(total)

    // 支撑点：按**支撑声明**取（缺省 = 双脚都算）；髋 / 手见下面两段
    const support: THREE.Vector3[] = []
    const declared = this.targets.support
    const footOn = (id: 'footL' | 'footR'): boolean =>
      declared === undefined || declared.includes(id)
    for (const [foot, toe] of [[BONE.footL, BONE.toeL], [BONE.footR, BONE.toeR]] as const) {
      if (!footOn(foot === BONE.footL ? 'footL' : 'footR')) continue
      const p = at(foot)
      const t = at(toe)
      const fwd = t.clone().sub(p)
      fwd.y = 0
      const len = fwd.length()
      const dir = len > 1e-6 ? fwd.divideScalar(len) : new THREE.Vector3(0, 0, 1)
      const side = new THREE.Vector3(dir.z, 0, -dir.x)
      const halfFwd = len + 0.04
      const halfBack = 0.05
      const halfWidth = 0.045
      support.push(
        p.clone().addScaledVector(dir, halfFwd).addScaledVector(side, halfWidth),
        p.clone().addScaledVector(dir, halfFwd).addScaledVector(side, -halfWidth),
        p.clone().addScaledVector(dir, -halfBack).addScaledVector(side, halfWidth),
        p.clone().addScaledVector(dir, -halfBack).addScaledVector(side, -halfWidth),
      )
    }
    const root = tmpA.set(this.targets.root.x, this.targets.root.y, this.targets.root.z)
    if (declared === undefined || declared.includes('hip')) {
      for (const c of this.externalColliders) {
        if (c.rootDrop === undefined) continue
        if (!colliderFootprintContains(root, c, 0.06)) continue
        support.push(new THREE.Vector3(root.x, colliderTopY(c, root.x, root.z), root.z))
      }
    }
    // 手撑地 / 撑桌：手的位置进支撑多边形（只认声明了的那几只）
    if (declared !== undefined) {
      for (const id of ['handL', 'handR'] as const) {
        if (!declared.includes(id)) continue
        const b = id === 'handL' ? BONE.handL : BONE.handR
        support.push(at(b))
      }
    }
    const hull = convexHullXZ(support)
    const margin = hull.length >= 3 ? pointInHullXZ(com, hull) : Infinity
    return { com, support: hull, margin }
  }

  /**
   * 支撑面摩擦读数（issue 010 Phase 3 余项「摩擦」；**只报告，不改姿势**）。
   *
   * 静力学里只有重力的姿势，支撑面要提供的合力恒为竖直向上：落在倾角 θ 的面上时，
   * 法向分量 N = Mg·cos θ、切向分量 T = Mg·sin θ，所以**需要的摩擦系数 = tan θ**，
   * 与姿势无关（质心在支撑多边形内就站得住，剩下的只取决于坡有多陡）。
   *   · 平地：0；
   *   · 单一斜面：tan θ（精确）；
   *   · 各支撑点不在同一面上（一只脚平地、一只脚斜坡）：静不定，真值在 0 与「最陡那个
   *     面的 tan θ」之间，要线性规划才算得准，这里给保守上界并标 `mixed`。
   *
   * 为什么要这道读数：摩擦是 Phase 3 验收里「斜面可求解」的物理前提。35° 的坡
   * （tan = 0.70）穿着普通鞋就站不住，求解器却照样给出一个「不穿模、落定」的姿势。
   * 真正的摩擦约束（接触点切向不滑动）要等全身物理引擎；这里先把判据立起来。
   */
  debugFriction(): FrictionReading {
    const declared = this.targets.support
    const pts: THREE.Vector3[] = []
    const on = (id: 'footL' | 'footR' | 'hip' | 'handL' | 'handR'): boolean =>
      declared === undefined || declared.includes(id)
    if (on('footL')) pts.push(this.host.boneAt(BONE.footL))
    if (on('footR')) pts.push(this.host.boneAt(BONE.footR))
    if (declared !== undefined) {
      for (const id of ['handL', 'handR'] as const) {
        if (declared.includes(id)) pts.push(this.host.boneAt(id === 'handL' ? BONE.handL : BONE.handR))
      }
    }
    const root = tmpA.set(this.targets.root.x, this.targets.root.y, this.targets.root.z)
    if (on('hip')) {
      for (const c of this.externalColliders) {
        if (c.rootDrop === undefined) continue
        if (!colliderFootprintContains(root, c, 0.06)) continue
        pts.push(new THREE.Vector3(root.x, colliderTopY(c, root.x, root.z), root.z))
      }
    }
    const surfaces = pts.map((p) => {
      const n = this.supportNormalAt(p).clone()
      const tilt = Math.acos(THREE.MathUtils.clamp(n.y, -1, 1))
      // n.y ≤ 0：面朝下或竖直，承不了重
      const mu = n.y > 1e-6 ? Math.sqrt(Math.max(0, 1 - n.y * n.y)) / n.y : Infinity
      return { tiltDeg: (tilt * 180) / Math.PI, normal: n, mu }
    })
    const mu = surfaces.reduce((acc, sf) => Math.max(acc, sf.mu), 0)
    let mixed = false
    for (let i = 0; i < surfaces.length && !mixed; i++) {
      for (let j = i + 1; j < surfaces.length; j++) {
        if (surfaces[i]!.normal.angleTo(surfaces[j]!.normal) > (1 * Math.PI) / 180) { mixed = true; break }
      }
    }
    const muLimit = this.cfg.friction
    return {
      surfaces: surfaces.map((sf) => ({ tiltDeg: sf.tiltDeg, normal: sf.normal })),
      mu,
      mixed,
      muLimit,
      feasible: mu <= muLimit,
    }
  }

  /**
   * 质心与支撑多边形（Phase 3b）：质心 xz 落在支撑凸包内 = 平衡。
   *
   * 段质量 = 人体测量学占比（Winter 数据），段质心 = 骨对中点（骨架级近似：
   * 骨是刚体，段质心跟着骨走，确定性 ✓）。支撑点 = 双脚踝 + 托住髋骨的外部
   * 盒顶面点。margin = 质心到凸包边的最小有符号距离（米；负 = 失衡超出）。
   */
  debugCenterOfMass(): { com: THREE.Vector3; support: THREE.Vector3[]; margin: number } {
    return this.centerOfMass()
  }

  /**
   * ZMP（零力矩点）与它到支撑多边形的裕度：`balance: 'dynamic'` 的判据量。
   * 没声明动态平衡时 ZMP = 质心（加速度按 0 算）。
   *
   * @param accelOverride 显式给质心水平加速度（m/s²）。片段层解出**逐帧质心**再差分
   *   出来的加速度走这里 —— 动态模式只报告不修正，所以换一个加速度**不改变姿势**，
   *   读数可以事后重算（`balance: 'dynamic'` 的帧才生效，其余帧 ZMP = 质心）。
   */
  debugZmp(accelOverride?: Vec3): { zmp: THREE.Vector3; com: THREE.Vector3; support: THREE.Vector3[]; margin: number; shift: number } {
    const { com, support } = this.centerOfMass()
    const probe = com.clone()
    const a = accelOverride ?? this.targets.comAccel
    if (this.targets.balance === 'dynamic' && a !== undefined) {
      const h = Math.max(0.3, com.y - this.cfg.groundY)
      probe.x -= (h / GRAVITY) * a.x
      probe.z -= (h / GRAVITY) * a.z
    }
    return {
      zmp: probe,
      com,
      support,
      margin: support.length >= 3 ? pointInHullXZ(probe, support) : Infinity,
      shift: this.rootShift.length(),
    }
  }

  /**
   * 各关节的**静态力矩利用率**（issue 010 Phase 3a）：维持当前姿势所需的力矩 ÷ 力矩上限。
   *
   * 需求力矩 = 远端体段质量 × g × 关节到体段质心的水平力臂。> 1 = 这个体型**举不动 /
   * 撑不住**这个姿势（求解器目前如实报告，不自动改姿势：让姿势「塌下来」需要动力学，
   * 记在 Phase 3b）。
   */
  debugEffort(): Record<string, number> {
    const cap = this.capability()
    const mass = this.host.bodyMass()
    const out: Record<string, number> = {}
    if (mass === null) return out
    const g = this.cfg.gravity
    for (const j of JOINT_NAMES) {
      const key = JOINT_TORQUE_KEY[j]
      const chain = JOINT_CHAIN[j]
      if (key === undefined || chain === undefined) continue
      const jointPos = this.host.boneAt(JOINT_BONES[j])
      let need = 0
      for (const segName of chain) {
        const def = MASS_SEGMENTS.find((d) => d.name === segName)
        const seg = mass.segments.find((s) => s.name === segName)
        if (def === undefined || seg === undefined) continue
        const com = this.host.boneAt(def.aBone).clone().add(this.host.boneAt(def.bBone)).multiplyScalar(0.5)
        // 水平力臂（重力竖直向下 ⇒ 只有水平距离做功）
        need += seg.mass * g * Math.hypot(com.x - jointPos.x, com.z - jointPos.z)
      }
      const limit = cap.torque[key]
      out[j] = limit > 0 ? need / limit : Infinity
    }
    return out
  }

  /**
   * 链节目标投影（Phase 3a）：按链节采样点的穿透量**移动末端 goal**。
   *
   * 为什么修 goal 而不是修关节角：IK 每子步从 goal 全量重解关节，角度层修正
   * 下一子步就被覆盖（2026-11-22 实测 240 次修正零净效果）—— goal 是求解器的
   * 唯一持久通道（armShrunk / sweep 同模式）✓。
   *
   * 采样：上臂中点/肘/前臂中点+3/4（→ 手 goal）、大腿中点/膝/小腿中点（→ 脚 goal）。
   * 穿透时把 goal 沿外向挪 min(5cm, 穿深)：链被身体挡住时手/脚沿面滑到能停的地方，
   * 「跨中线够物」的 goal 本体已贴体表、前臂斜切躯干的场景由此收拢 ✓。
   * 骨位 1 子步滞后 → 确定性 ✓；「改善即收」（每子步按当前穿透重算）→ 收敛 ✓。
   *
   * 豁免：手臂链不查**同侧**腿（手搭大腿是合法接触）；腿链不查**自己**
   * （大腿/小腿邻接）。躯干、头、对侧肢体照常挡路 ✓。
   */
  /**
   * 手接触修正（2026-12-11）：按**实际摆位**的手探针把目标沿外向推出来。
   *
   * 量的是这一子步蒙皮出来的手探针（腕 / 掌 / 指），不是估算的手系 ⇒ 估算错也不漏。
   * 锚定手跳过：锚点语义就是「贴在面上」（gapM 是作者要的间隙），推出去等于把
   * 「手搭大腿」掀起来（同 armPole 里锚定手不参与肘位让路的理由）。
   */
  /**
   * 窄相蒙皮：按**当前关节表**蒙皮一批顶点（与探针同一时刻的摆位）。
   *
   * 只在窄相要用的时候调：调用方（`updateHandContact` / 之后的链与肘位）已经让宿主
   * 应用过这一子步的姿势，这里再调一次 `applyPose` 是幂等的。
   */
  private meshSkin(verts: number[]): Float32Array {
    const root = this.rootForPose()
    const extras = this.currentFingerExtras()
    const trial = this.host.trialPose
    return trial !== undefined
      ? trial(this.currentJoints, root, verts, extras)
      : this.host.applyPose(this.currentJoints, root, verts, extras)
  }

  /** 窄相的目标面刷新：躯干 / 头 / 腿的轴端点动过才重建（实测约 3.5ms）。 */
  private refreshSelfContact(): MeshSelfContact | null {
    if (this.selfContact === undefined) {
      this.selfContact = this.cfg.meshContact ? (this.host.selfContact?.() ?? null) : null
    }
    const sc = this.selfContact
    if (sc === null) return null
    const at = (name: string): THREE.Vector3 => this.host.boneAt(name)
    const anchors: SelfContactAnchors = {
      hips: at(BONE.hips), spine3: at(BONE.spine3), neck: at(BONE.neck), headTop: at(BONE.headTop),
      hipL: at(BONE.upLegL), kneeL: at(BONE.legL), ankleL: at(BONE.footL),
      hipR: at(BONE.upLegR), kneeR: at(BONE.legR), ankleR: at(BONE.footR),
    }
    const prev = this.selfContactAnchors
    const moved = prev === null
      || (prev.hips.distanceToSquared(anchors.hips) > 4e-8
        || prev.spine3.distanceToSquared(anchors.spine3) > 4e-8
        || prev.neck.distanceToSquared(anchors.neck) > 4e-8
        || prev.headTop.distanceToSquared(anchors.headTop) > 4e-8
        || prev.hipL.distanceToSquared(anchors.hipL) > 4e-8
        || prev.kneeL.distanceToSquared(anchors.kneeL) > 4e-8
        || prev.ankleL.distanceToSquared(anchors.ankleL) > 4e-8
        || prev.hipR.distanceToSquared(anchors.hipR) > 4e-8
        || prev.kneeR.distanceToSquared(anchors.kneeR) > 4e-8
        || prev.ankleR.distanceToSquared(anchors.ankleR) > 4e-8)
    if (!this.selfContactReady || moved) {
      sc.refreshTargets((verts) => this.meshSkin(verts), anchors)
      this.selfContactAnchors = anchors
      this.selfContactReady = true
    }
    return sc
  }

  /** 链（上臂 + 前臂）的网格级穿深（宿主给不出窄相时返回 0）。 */
  private meshChainDepth(id: 'handL' | 'handR'): number {
    const sc = this.refreshSelfContact()
    if (sc === null) return 0
    const side = id === 'handL' ? 'Left' : 'Right'
    const shoulder = this.host.boneAt(side === 'Left' ? BONE.armL : BONE.armR)
    return sc.armDepth(side, (verts) => this.meshSkin(verts), shoulder).chain
  }


  /** 链（上臂 + 前臂）的网格级最小间隙（宿主给不出窄相时返回 null）。 */
  private meshChainGap(id: 'handL' | 'handR'): ArmGap | null {
    const sc = this.refreshSelfContact()
    if (sc === null) return null
    const side = id === 'handL' ? 'Left' : 'Right'
    const shoulder = this.host.boneAt(side === 'Left' ? BONE.armL : BONE.armR)
    const g = sc.armGap(side, (verts) => this.meshSkin(verts), shoulder, { classes: ['upper', 'fore'] })
    return g.outward === null ? null : g
  }

  /**
   * 链节投影的网格接管：代理说没穿、网格说链穿进去了，就按网格把**手目标**推出去。
   *
   * 与手接触同一套纪律（2026-12-14）：只在代理看不见时接管；推完连续两个子步复查链的
   * 网格穿深，变差超过 `MESH_CHAIN.worseM` 就把偏移退回推之前的量，并在逐次翻倍的封锁
   * 期内不再用网格信号。返回 true = 这一子步的链节投影已由网格处理（代理不许再衰减）。
   *
   * 接管之后怎么停（实测出来的三条）：
   *   · **接管期间代理不许衰减**（第一版没有：网格每 6 个子步推一次、代理每子步按 0.85
   *     衰减，偏移在 5 ~ 11mm 之间来回摆，23 例永不落定）；
   *   · **改善即收**：推了之后链的网格穿深没有变小就不再推（否则偏移一路加到 15cm 封顶，
   *     手离意图越来越远，穿深一点没变好）；
   *   · **试探收回**：穿深回到门槛以内时每次把偏移缩短 1mm，再穿就推回去并停手（与腿间
   *     接触同一套），找到「刚好不穿」的最小偏移后落定。
   */
  private meshChainTakeover(goalId: 'handL' | 'handR', cur: THREE.Vector3): boolean {
    const st = this.meshChainState.get(goalId)
    if (st !== undefined && st.pending > 0) {
      const g = this.meshChainGap(goalId)
      const now = g === null ? 0 : Math.max(0, -g.gap)
      if (now > st.depthBefore + MESH_CHAIN.worseM) {
        const before = cur.clone()
        if (st.offsetLen < 1e-6) cur.set(0, 0, 0)
        else cur.setLength(st.offsetLen)
        this.chainOffsets.set(goalId, cur)
        this.stateMoved = true
        const blocks = st.blocks + 1
        const span = Math.min(this.cfg.maxSubsteps, MESH_CHAIN.blockSubsteps * 2 ** (blocks - 1))
        this.meshChainState.set(goalId, {
          ...st, held: false, pending: 0, blocks, blockedUntil: this.substepCount + span,
        })
        return true
      }
      this.meshChainState.set(goalId, { ...st, pending: st.pending - 1 })
      return true
    }
    if ((st?.blockedUntil ?? 0) > this.substepCount) return false
    if ((this.substepCount + (goalId === 'handL' ? 0 : 1)) % MESH_CHAIN.everySubsteps !== 0) {
      return st?.held === true
    }
    const g = this.meshChainGap(goalId)
    const depth = g === null ? 0 : Math.max(0, -g.gap)
    const base = st ?? {
      held: false, lastDepth: 0, trial: false, done: false, pending: 0, depthBefore: 0, offsetLen: 0,
      blockedUntil: 0, blocks: 0,
    }
    const push = (amount: number): void => {
      this.chainPushing.set(goalId, true)
      const lenBefore = cur.length()
      cur.addScaledVector(g!.outward!, amount)
      if (cur.length() > 0.15) cur.setLength(0.15)
      this.chainOffsets.set(goalId, cur)
      this.stateMoved = true
      this.meshChainState.set(goalId, {
        ...base, held: true, trial: false, lastDepth: depth, depthBefore: depth, offsetLen: lenBefore,
        pending: MESH_CHAIN.recheckSubsteps,
      })
    }
    if (depth > MESH_CHAIN.enterM) {
      if (base.trial) {
        // 试探收回后又穿了：只把刚收掉的量补回去（再多 1mm）然后停手。
        // ⚠ 不能按穿深全额推回去（实测 case-45 / case-56：每次试探 1mm、穿了就推 6mm，
        // 偏移在 53 ↔ 59mm 之间每 20 个子步摆一轮，永不落定）。
        const before = cur.clone()
        cur.addScaledVector(g!.outward!, MESH_CHAIN.trialPullM * 2)
        if (cur.length() > 0.15) cur.setLength(0.15)
        this.chainOffsets.set(goalId, cur)
        this.stateMoved = true
        this.meshChainState.set(goalId, { ...base, held: true, trial: false, done: true, pending: 0 })
        return true
      }
      if (base.done || (base.held && depth > base.lastDepth - MESH_CHAIN.improveM)) {
        // 已停手 / 推了没变好：停手，保持偏移
        this.meshChainState.set(goalId, { ...base, held: true, trial: false, done: true })
        return true
      }
      push(Math.min(0.03, depth))
      return true
    }
    if (!base.held) {
      // 网格说没穿、也没接管过：代理照常处理
      this.meshChainState.set(goalId, { ...base, lastDepth: 0 })
      return false
    }
    // 接管过、现在不穿：试探收回 1mm（收完就停手在最小偏移上）
    const len = cur.length()
    if (base.done || len <= 0) {
      this.meshChainState.set(goalId, { ...base, held: len > 0, done: true })
      return len > 0
    }
    const before = cur.clone()
    const next = len - MESH_CHAIN.trialPullM
    if (next < 0.001) cur.set(0, 0, 0)
    else cur.multiplyScalar(next / len)
    this.chainOffsets.set(goalId, cur)
    this.stateMoved = true
    this.meshChainState.set(goalId, { ...base, held: true, trial: true })
    return true
  }

  /** 手的网格级最小间隙（宿主给不出窄相时返回 null ⇒ 走探针 + 代理的旧口径）。 */
  private meshHandGap(id: 'handL' | 'handR'): ArmGap | null {
    const sc = this.refreshSelfContact()
    if (sc === null) return null
    const side = id === 'handL' ? 'Left' : 'Right'
    const shoulder = this.host.boneAt(side === 'Left' ? BONE.armL : BONE.armR)
    const g = sc.armGap(side, (verts) => this.meshSkin(verts), shoulder, { classes: ['hand'] })
    return g.outward === null ? null : g
  }

  private updateHandContact(): void {
    const pos = this.probePositions
    if (pos === null) return
    const cloud = this.host.cloud()
    for (const id of ['handL', 'handR'] as const) {
      const range = this.probeRanges.get(id)
      if (range === undefined || this.particles.get(id) === undefined) continue
      if (this.targets.effectors[id]?.anchor !== undefined) continue
      let deepest = Infinity
      let outward: THREE.Vector3 | null = null
      let meshPush: { chainBefore: number; offsetLen: number } | null = null
      // 网格口径（issue 010 Phase 3 前置）：整只手的所有顶点对**真网格**的最小间隙。
      // 探针 + 代理的旧口径只量掌心与指尖几个点，且代理在肩 / 腋 / 上胸外侧是盲区
      //（实测 36 组 fuzz：穿进去 > 5mm 的手部顶点里有 523 个代理读数 ≥ 20mm）。
      for (let k = 0; k < range.count; k++) {
        const idx = range.start + k
        const hit = cloud.deepest(tmpB.set(pos[idx * 3], pos[idx * 3 + 1], pos[idx * 3 + 2]))
        if (hit !== null && hit.gap < deepest) { deepest = hit.gap; outward = hit.outward }
      }
      // 网格只在**代理说没穿**的时候接管：代理看得见的穿模沿用它量出来的外推方向
      //（2026-12-14 实测：两种信号都报穿模时改用网格方向，case-11 / case-44 的手是
      // 推出去了，上臂 / 前臂却因此扎进躯干 20.8 / 42.5mm）。
      const cur = this.handContactOffsets.get(id) ?? new THREE.Vector3()
      const pushing = this.handPushing.get(id) === true
      // 链否决：上一子步推过手 → 这一子步先量链的网格穿深，变差就退回
      const guard = this.meshHandGuard.get(id)
      if (guard !== undefined) {
        const chainNow = this.meshChainDepth(id)
        if (chainNow > guard.chainBefore + MESH_HAND.chainWorseM) {
          const before = cur.clone()
          if (guard.offsetLen < 1e-6) cur.set(0, 0, 0)
          else cur.setLength(guard.offsetLen)
          this.handContactOffsets.set(id, cur)
          this.markOffsetMoved(before, cur)
          this.meshHandGuard.set(id, { ...guard, blockedUntil: this.substepCount + MESH_HAND.blockSubsteps })
          continue
        }
        this.meshHandGuard.delete(id)
      }
      const meshBlocked = (this.meshHandGuard.get(id)?.blockedUntil ?? 0) > this.substepCount
      const mesh = deepest >= HAND_CONTACT.enterM && !meshBlocked ? this.meshHandGap(id) : null
      if (mesh === null) this.handMeshGap.delete(id)
      else this.handMeshGap.set(id, mesh.gap)
      if (mesh !== null && mesh.gap < deepest) {
        deepest = mesh.gap
        outward = mesh.outward
        meshPush = { chainBefore: this.meshChainDepth(id), offsetLen: cur.length() }
      }
      const decay = (): void => {
        this.handPushing.set(id, false)
        if (cur.lengthSq() > 1e-10) {
          const before = cur.clone()
          cur.multiplyScalar(HAND_CONTACT.decay)
          if (cur.length() < 0.004) cur.set(0, 0, 0)
          this.handContactOffsets.set(id, cur)
          this.markOffsetMoved(before, cur)
        }
      }
      if (outward === null || deepest >= HAND_CONTACT.releaseM) { decay(); continue }
      if (deepest >= HAND_CONTACT.enterM) {
        if (!pushing) decay()
        continue
      }
      this.handPushing.set(id, true)
      const before = cur.clone()
      cur.addScaledVector(outward, Math.min(HAND_CONTACT.stepM, -deepest))
      if (cur.length() > HAND_CONTACT.maxM) cur.setLength(HAND_CONTACT.maxM)
      this.handContactOffsets.set(id, cur)
      this.markOffsetMoved(before, cur)
      if (meshPush !== null) this.meshHandGuard.set(id, { ...meshPush, blockedUntil: 0 })
    }
  }

  /**
   * 腿间接触修正（2026-12-11）：按**实际摆位**的腿表面顶点把脚目标推离对侧腿。
   *
   * 障碍物只有**对侧腿**（左 / 右大腿与小腿的云段）：
   *   · 同侧腿段排除（大腿 / 小腿邻接）；
   *   · 躯干与头**不参与**：大腿陷进腹部是髋褶处的软组织压缩（坐姿 / 抱膝），不是
   *     骨对骨的硬接触，推脚目标等于把坐姿的脚从地上拖走（实测 sit 预设大腿入腹
   *     37.1mm、随机体型 fuzz 最大 69.7mm，全是这一类）。躯干对腿的阻挡由
   *     `projectFootGoal` 的腿链投影负责（轴点口径，够用）。
   * 锚定脚跳过：锚点语义是「贴在某体段上」，推出去等于把锚点撕开。
   */
  private updateLegContact(): void {
    const pos = this.probePositions
    if (pos === null) return
    const cloud = this.host.cloud()
    for (const side of ['Left', 'Right'] as const) {
      const id: EndEffectorId = side === 'Left' ? 'footL' : 'footR'
      const range = this.legRanges.get(side)
      if (range === undefined || range.count === 0 || this.particles.get(id) === undefined) continue
      if (this.targets.effectors[id]?.anchor !== undefined) continue
      const other = side === 'Left' ? 'right' : 'left'
      // 腹股沟区豁免（与审计的 HIP_ZONE_M 同口径）：大腿**近端**的皮肤与对侧大腿 /
      // 裆部在解剖上连续，真人走路时两侧大腿根就是贴在一起的。把这一段算成「穿进
      // 对侧腿」会让接触修正去推**脚**目标 —— 而接触点在大腿根，脚挪 1cm 它几乎不动，
      // 于是偏移一路累积到封顶（实测 walk 动捕的脚被推离钉点 25~58mm，脚滑动门禁红）。
      const hip = this.host.boneAt(side === 'Left' ? 'mixamorigLeftUpLeg' : 'mixamorigRightUpLeg')
      let deepest = Infinity
      let outward: THREE.Vector3 | null = null
      for (let k = 0; k < range.count; k++) {
        const idx = range.start + k
        tmpB.set(pos[idx * 3], pos[idx * 3 + 1], pos[idx * 3 + 2])
        if (tmpB.distanceToSquared(hip) < HIP_ZONE_M * HIP_ZONE_M) continue
        // 只认**对侧**腿的云段：`deepest` 的 exclude 谓词返回 true = **排除**，
        // 所以这里排除「不是对侧腿」的一切（同侧腿 / 躯干 / 头）。
        // ⚠ 谓词写反过一次（`part.startsWith(other)`）：那等于拿左腿的探针去撞
        //   **左腿自己**的代理和躯干 —— 大腿顶进腹部（软组织类，57mm）被当成腿间
        //   接触，偏移直接顶到 15cm 封顶、脚被推离钉点 14cm。
        const hit = cloud.deepest(tmpB, (part) => !part.startsWith(other))
        if (hit !== null && hit.gap < deepest) { deepest = hit.gap; outward = hit.outward }
      }
      const cur = this.legContactOffsets.get(id) ?? new THREE.Vector3()
      if (outward === null) continue
      // 比例控制器（不是手接触那种施密特带）：陷进去按比例推、净空富余按比例收，
      // 中间带 [enterM, marginM] 不动（代理误差 ±5mm 的死区）。
      //
      // 为什么腿不能照抄手的施密特带（−6mm 进 / +20mm 出 / 15% 衰减）：动捕逐帧
      // 「规范复位 → 求解」时，两条腿从绑定姿态摆到目标的过程中会**互相穿过**
      // （摆动腿经过支撑腿），偏移在过渡里被推到几厘米；到了目标位净空其实有
      // +5~10mm，但施密特带要 +20mm 才放，于是偏移**永远不收**，钉死的脚被推离
      // 25~58mm（实测 walk 帧 23~25 / 94~98）。按比例收就回到「刚好不穿」的最小偏移，
      // 目标本身不穿时偏移归零、脚回到钉点 ✓。
      if (deepest < LEG_CONTACT.enterM) {
        // 陷进去了：按比例推；推过之后**停手**一段时间不再试探收回（否则推 / 收每
        // 子步交替，偏移 ±0.1mm 地抖、永不落定）。
        this.legPushing.set(id, true)
        this.legPullBlockedUntil.set(id, this.substepCount + LEG_CONTACT.pullBlockSubsteps)
        const before = cur.clone()
        cur.addScaledVector(outward, Math.min(LEG_CONTACT.stepM, -deepest * LEG_CONTACT.gain))
        if (cur.length() > LEG_CONTACT.maxM) cur.setLength(LEG_CONTACT.maxM)
        this.markOffsetMoved(before, cur)
      } else if (cur.lengthSq() > 1e-10 && this.substepCount >= (this.legPullBlockedUntil.get(id) ?? 0)) {
        // 净空在容差里：**试探性**把偏移缩短 1mm，看下一子步还够不够。
        //
        // 为什么不能「净空 > margin 就按比例收」：净空落在容差带 [enterM, marginM] 里时
        // 控制器分不清「这个偏移是必需的」还是「过渡里攒下的」—— 实测动捕逐帧求解时
        // 两条腿从绑定姿态摆到目标会互相穿过，偏移在过渡里攒到 2~5cm，到目标位净空
        // 其实在容差内，于是偏移**永远不收**、钉死的脚被推离 2~5cm。试探收回能找到
        // 「刚好不穿」的最小偏移：目标本身不穿就归零，要穿就停在最小必需量上 ✓。
        this.legPushing.set(id, false)
        const len = cur.length()
        // 试探步长随净空自适应（1~8mm）：净空很富余说明偏移多半是过渡里攒下的，
        // 快步收（15cm 也只要 20 来个子步）；贴着容差就 1mm 慢慢试。
        const step = Math.min(LEG_CONTACT.trialPullMaxM,
          Math.max(LEG_CONTACT.trialPullM, (deepest - LEG_CONTACT.enterM) * 0.5))
        const next = Math.max(0, len - step)
        const before = cur.clone()
        if (next < 0.001) cur.set(0, 0, 0)
        else cur.multiplyScalar(next / len)
        this.markOffsetMoved(before, cur)
      } else {
        continue
      }
      this.legContactOffsets.set(id, cur)
    }
  }

  private projectChainGoals(): void {
    const cloud = this.host.cloud()

    const MAX_OFFSET = 0.15
    const shiftOf = (
      samples: THREE.Vector3[],
      exclude: (part: string) => boolean,
      goalId: EndEffectorId,
      isArm = false,
    ): void => {
      if (this.particles.get(goalId) === undefined) return
      let deepest = Infinity
      let outward: THREE.Vector3 | null = null
      for (const s of samples) {
        const hit = cloud.deepest(s, exclude)
        if (hit !== null && hit.gap < deepest) { deepest = hit.gap; outward = hit.outward }
      }
      this.chainCorrectionCount++
      const cur = this.chainOffsets.get(goalId) ?? new THREE.Vector3()
      // 施密特触发器（2026-12-09）：穿深 < −6mm 才推、净空 ≥ +5mm 才衰减，中间保持。
      // 原来「≥ −6mm 就衰减」在链贴着身体的位置会形成极限环：推 3cm → 清空 → 衰减
      // 15% → 又穿 → 再推（实测体型 case-4 的手 goal 偏移在 60~135mm 之间来回摆，
      // 肩关节每子步跳 250°+、永不落定）✓。
      const pushing = this.chainPushing.get(goalId) === true
      const decay = (): void => {
        this.chainPushing.set(goalId, false)
        // 链已清空：偏移衰减（让手/脚回到意图附近；完全清零会来回跳，留残余）
        if (cur.lengthSq() > 1e-10) {
          cur.multiplyScalar(0.85)
          if (cur.length() < 0.004) cur.set(0, 0, 0)
          this.chainOffsets.set(goalId, cur)
          this.stateMoved = true
        }
      }
      if (outward !== null && deepest < CHAIN_PROJECT.enterM) {
        // 穿透：偏移沿外向累积（单步 ≤3cm、总量 ≤15cm）
        this.chainPushing.set(goalId, true)
        const step = Math.min(0.03, -deepest)
        cur.addScaledVector(outward, step)
        if (cur.length() > MAX_OFFSET) cur.setLength(MAX_OFFSET)
        this.chainOffsets.set(goalId, cur)
        this.stateMoved = true
        return
      }
      // 代理说没穿：手臂链再问一次**网格**（代理在肩 / 腋 / 上胸外侧是盲区，实测
      // 36 组 fuzz 里有 523 个穿进去 > 5mm 的顶点代理读数 ≥ 20mm）。
      // 锚定手不参与：锚点语义就是「贴在面上」，推手目标等于把搭在腿上的手掀起来
      //（实测 sit 右手被推离腿面 17.7mm）。
      const anchoredHand = this.targets.effectors[goalId]?.anchor !== undefined
      if (isArm && !anchoredHand && (goalId === 'handL' || goalId === 'handR') && this.meshChainTakeover(goalId, cur)) return
      if (outward === null || deepest >= CHAIN_PROJECT.releaseM) { decay(); return }
      // 中间带：正在推就**保持**（不推也不衰减；推的状态下哪怕只剩 0.1mm 的残余
      // 穿深也不再微调，否则偏移会每子步 ±0.2mm 地摆，肩关节跟着 3 周期微抖、永不
      // 落定 —— 实测体型 case-4）；没在推就照常衰减 ✓
      if (!pushing) decay()
    }

    const armSelfLeg = (side: 'Left' | 'Right'): (part: string) => boolean => {
      const prefix = side === 'Left' ? 'left' : 'right'
      return (part: string): boolean => part.startsWith(prefix) && (part.includes('Thigh') || part.includes('Shin'))
    }
    const legSelf = legExclude

    for (const side of ['Left', 'Right'] as const) {
      // 手臂链 → 手 goal
      {
        const shoulderPos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'shoulderL' : 'shoulderR'])
        const elbowPos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'elbowL' : 'elbowR'])
        const wristPos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'wristL' : 'wristR'])
        shiftOf(
          [
            shoulderPos.clone().add(elbowPos).multiplyScalar(0.5),
            elbowPos,
            elbowPos.clone().add(wristPos).multiplyScalar(0.5),
            elbowPos.clone().lerp(wristPos, 0.75),
          ],
          armSelfLeg(side),
          side === 'Left' ? 'handL' : 'handR',
          true,
        )
      }
      // 腿链 → 脚 goal
      {
        const hipPos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'hipL' : 'hipR'])
        const kneePos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'kneeL' : 'kneeR'])
        const anklePos = this.host.boneAt(JOINT_BONES[side === 'Left' ? 'ankleL' : 'ankleR'])
        shiftOf(
          [
            hipPos.clone().add(kneePos).multiplyScalar(0.5),
            kneePos,
            kneePos.clone().add(anklePos).multiplyScalar(0.5),
          ],
          legSelf(side),
          side === 'Left' ? 'footL' : 'footR',
        )
      }
    }
  }

}

/** settle() 的返回：关节表 + 是否落定。 */
export interface JointRotationsResult {
  joints: JointRotations
  settled: boolean
}

/**
 * 腕姿态夹回解剖区间：**屈伸**与**偏折**分开夹。
 *
 * 分解方式：把「手轴」在「前臂轴 + 掌心法向」张成的平面里拆成屈伸角
 * （掌屈为正、背伸为负）与偏折角（出平面的分量），各自夹回解剖上限，再重组 ✓。
 *
 * @param forward 手轴方向（期望）
 * @param foreDir 前臂轴方向（肘→腕）
 * @param palmNormal 掌心法向（定屈伸平面；缺省则退化成夹总夹角）
 */
export function clampWristPose(
  forward: THREE.Vector3,
  foreDir: THREE.Vector3,
  palmNormal: THREE.Vector3 | null,
): THREE.Vector3 {
  const f = forward.clone().normalize()
  const fd = foreDir.clone().normalize()
  if (palmNormal === null) {
    // 退化口径（没有掌法向）：夹总夹角
    const ang = Math.acos(THREE.MathUtils.clamp(f.dot(fd), -1, 1))
    const maxRad = (WRIST_LIMITS.flexionMaxDeg * Math.PI) / 180
    if (ang <= maxRad) return f
    const axis = new THREE.Vector3().crossVectors(fd, f)
    if (axis.lengthSq() < 1e-10) return f
    axis.normalize()
    return f.applyAxisAngle(axis, -(ang - maxRad))
  }
  // 屈伸方向 = 掌心法向在前臂轴的垂分量（掌屈 = 手轴转向掌心那一侧）
  const flexDir = palmNormal.clone().addScaledVector(fd, -palmNormal.dot(fd))
  if (flexDir.lengthSq() < 1e-10) return f
  flexDir.normalize()
  const planeN = new THREE.Vector3().crossVectors(fd, flexDir).normalize()
  const a = f.dot(fd)
  const b = f.dot(flexDir)
  const c = f.dot(planeN)
  const radial = Math.hypot(a, b)
  // 屈伸角：>0 掌屈、<0 背伸（在屈伸平面内的仰角）；偏折角：出手平面的分量
  const flex = THREE.MathUtils.clamp(
    Math.atan2(b, a),
    -(WRIST_LIMITS.extensionMaxDeg * Math.PI) / 180,
    (WRIST_LIMITS.flexionMaxDeg * Math.PI) / 180,
  )
  const dev = THREE.MathUtils.clamp(
    Math.atan2(c, radial),
    -(WRIST_LIMITS.deviationMaxDeg * Math.PI) / 180,
    (WRIST_LIMITS.deviationMaxDeg * Math.PI) / 180,
  )
  const cosFlex = Math.cos(flex)
  const clamped = new THREE.Vector3()
    .addScaledVector(fd, cosFlex * Math.cos(dev))
    .addScaledVector(flexDir, Math.sin(flex) * Math.cos(dev))
    .addScaledVector(planeN, Math.sin(dev))
    .normalize()
  // 总折角兜底：per-axis 上限的组合（背伸 70°+偏折 40° = 总 ~75°）仍能超出
  // 视觉可接受域，最后按同一旋转平面把总夹角压回 totalMaxDeg（2026-11-23）
  const total = Math.acos(THREE.MathUtils.clamp(clamped.dot(fd), -1, 1))
  const totalMax = (WRIST_LIMITS.totalMaxDeg * Math.PI) / 180
  if (total > totalMax) {
    // 沿同一旋转平面把总夹角压回 totalMax：**垂直分量按比例缩**，不是从 fd 分量里
    // 减角度。⚠ 早先写的是 `clamped − fd·(total − totalMax)` 再归一化：减的是**弧度**
    // 而不是余弦，cos(total) 被减成负数之后夹角反而变大 —— 实测 75° 的输入被「夹」成
    // 105°（越夹越大）。正确做法：新角 = atan2(sin(total)·k, cos(total))，取
    // k = sin(totalMax)/sin(total) 使新角恰为 totalMax。
    const perp = clamped.clone().addScaledVector(fd, -Math.cos(total))
    if (perp.lengthSq() < 1e-12) return clamped
    perp.normalize()
    return new THREE.Vector3()
      .addScaledVector(fd, Math.cos(totalMax))
      .addScaledVector(perp, Math.sin(totalMax))
      .normalize()
  }
  return clamped
}
