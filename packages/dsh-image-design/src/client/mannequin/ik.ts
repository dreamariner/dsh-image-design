// 手臂两骨 IK + 手掌姿态求解（把「手该在哪」写成目标，角度由解算器算出来）。
//
// 为什么要有这一层（2026-11-18）：姿势表里的关节角全是手拧的，改一个数就要在
// 八个姿势之间反复试错，还试不出「不穿模」的保证——因为角度不是表达「手落点」的
// 正确变量。**手落点**才是：给定「腕关节该在哪、手掌该朝哪」，肩肘角可以解析解出，
// 再用碰撞查询把结果验一遍。于是姿势表的数字从「调参结果」变成「解算结果」。
//
// 适用本仓库自建骨架的两个前提：
//   ① 骨的**局部旋转**在绑定姿态是单位阵 → 静息偏移向量可直接当作局部向量用；
//   ② 姿势欧拉是**级联**的：骨的世界朝向 = 父骨世界朝向 ∘ 自身欧拉。
//      所以「肩的局部四元数」= 父骨世界朝向的逆 ∘ 肩的世界朝向。

import * as THREE from 'three'
import { chainFrameFromBind, signedAngleAbout, type ChainFrame } from './anatomy/frames.ts'

/** 一次两骨链的静息几何（米）。 */
export interface ArmChain {
  /** 肩关节世界位置（不随肩自身旋转变化）。 */
  shoulderPos: THREE.Vector3
  /** 肩骨的父骨世界朝向（肩的局部旋转叠在它之上）。 */
  parentQuat: THREE.Quaternion
  /** 上臂骨 → 肘骨 的静息局部偏移（肩骨局部系）。 */
  upperOffset: THREE.Vector3
  /** 肘骨 → 腕骨 的静息局部偏移（肘骨局部系）。 */
  foreOffset: THREE.Vector3
}

export interface TwoBoneSolution {
  /** 肩的局部四元数（父骨局部系）。 */
  shoulderLocal: THREE.Quaternion
  /** 肘的局部四元数（上臂局部系）。 */
  elbowLocal: THREE.Quaternion
  /** 解出的肘世界位置。 */
  elbowPos: THREE.Vector3
  /** 目标是否可达（false = 已夹到可达边界）。 */
  reached: boolean
}

/**
 * 两骨解析 IK：让腕关节落到 target。
 *
 * @param pole 肘的朝向提示（从肩指向肘应该去的方向，例如「向后、略向外」）。
 *             它决定 IK 解落在弯曲平面的哪一侧。
 */
export function solveTwoBone(chain: ArmChain, target: THREE.Vector3, pole: THREE.Vector3): TwoBoneSolution {
  const L1 = chain.upperOffset.length()
  const L2 = chain.foreOffset.length()
  const toTarget = new THREE.Vector3().subVectors(target, chain.shoulderPos)
  const dist = toTarget.length()
  const dMin = Math.abs(L1 - L2) + 1e-4
  const dMax = L1 + L2 - 1e-4
  const d = THREE.MathUtils.clamp(dist, dMin, dMax)
  const reached = dist <= dMax && dist >= dMin
  const f = toTarget.clone().normalize()

  // 弯曲平面：把 pole 提示投影到垂直于 f 的平面
  const poleDir = pole.clone()
  poleDir.addScaledVector(f, -poleDir.dot(f))
  if (poleDir.lengthSq() < 1e-10) {
    // pole 与目标共线 → 随便取一个垂直方向（确定性：用世界上向量）
    poleDir.set(0, 1, 0).addScaledVector(f, -f.y)
    if (poleDir.lengthSq() < 1e-10) poleDir.set(1, 0, 0)
  }
  poleDir.normalize()

  // 肩角 α：上臂与「肩→目标」连线的夹角
  const cosA = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1)
  const alpha = Math.acos(cosA)
  // 上臂方向 = f 在弯曲平面里朝 pole 一侧偏 α
  //   ⚠ 弯曲平面由 f 与 pole 共同张成，绕 pole 方向本身旋转会把肘甩到**垂直于**
  //     pole 的方向去（实测：肘跑到肩前方 5cm，像反关节）。正确是 f·cosα + pole·sinα。
  const upperDir = f.clone().multiplyScalar(Math.cos(alpha)).addScaledVector(poleDir, Math.sin(alpha)).normalize()
  const elbowPos = chain.shoulderPos.clone().addScaledVector(upperDir, L1)
  const foreDir = new THREE.Vector3().subVectors(target, elbowPos).normalize()

  const qUpperWorld = new THREE.Quaternion().setFromUnitVectors(chain.upperOffset.clone().normalize(), upperDir)
  const shoulderLocal = chain.parentQuat.clone().invert().multiply(qUpperWorld)
  const shoulderWorld = chain.parentQuat.clone().multiply(shoulderLocal)
  const qForeWorld = new THREE.Quaternion().setFromUnitVectors(chain.foreOffset.clone().normalize(), foreDir)
  const elbowLocal = shoulderWorld.clone().invert().multiply(qForeWorld)

  return { shoulderLocal, elbowLocal, elbowPos, reached }
}

/** 解剖两骨 IK 的约束参数。 */
export interface TwoBoneAnatomy {
  /** 铰链轴（绑定姿态模型空间；绕它正转 = 屈曲）。 */
  hinge: THREE.Vector3
  /** 近端关节的 twist 区间（弧度）：把铰链轴对齐折叠平面所需的轴向旋转。 */
  twistRange: [number, number]
  /** 屈曲上限（弧度，相对绑定姿态的附加转角）。 */
  flexMax: number
  /** 过伸上限（弧度，**越过伸直位**多少）：下界 = −(bindFlex + extendMax)。 */
  extendMax: number
  /** 绑定姿态自带的屈曲角（弧度）：伸直位 = 相对绑定姿态转 −bindFlex。 */
  bindFlex: number
}

/** 解剖两骨解（比 TwoBoneSolution 多两个诊断量）。 */
export interface AnatomicalSolution extends TwoBoneSolution {
  /** 近端关节实际用的 twist（弧度）。 */
  twist: number
  /** 铰链轴与折叠平面法向的夹角（弧度）：0 = 结构性保证成立。 */
  hingeErr: number
  /** 是否因为 twist 超限而重选过 pole。 */
  repicked: boolean
  /** 肘屈曲角（弧度，相对绑定姿态；负 = 过伸）。 */
  flex: number
  /** 实际选的折叠平面转角 δ（弧度，相对 pole 提示）。 */
  delta: number
}

/**
 * 解剖两骨 IK（issue 010 Phase 2）：腕/踝落到 target，且**铰链方向结构性成立**。
 *
 * 与 solveTwoBone 的差别在骨朝向的构造：
 *   · 近端骨 = swing（把静息骨轴转到解出的方向）+ twist（绕骨轴转，使**铰链轴**
 *     对齐折叠平面法向）。twist 是显式求解的，不是最短弧的副产品。
 *   · 远端关节 = **纯铰链**：只绕铰链轴转屈曲角，构造上不可能出现「肘/膝往侧面折」。
 *   · twist 超限时**重选 pole**（绕肩→目标轴转折叠平面），而不是把偏差塞给肘。
 *
 * @param chain 静息几何（与 solveTwoBone 同）
 * @param target 腕/踝目标（世界）
 * @param pole 肘/膝朝向提示
 * @param anat 铰链轴与限位
 * @param frame 绑定姿态的解剖系（可选；缺省由 chain 的静息偏移推导）
 */
/**
 * 换折叠平面候选的滞回余量（代价单位 = 弧度）：新候选必须便宜这么多才换。
 *
 * 0.15 弧度 ≈ 8.6°：比「两个可行候选的代价差」（实测千分之几）大一个量级，
 * 又比「真正该换的差」（骨被拧几十度）小一个量级。
 */
const DELTA_HYSTERESIS = 0.15

export function solveTwoBoneAnatomical(
  chain: ArmChain,
  target: THREE.Vector3,
  pole: THREE.Vector3,
  anat: TwoBoneAnatomy,
  frame?: ChainFrame,
  /**
   * 上一子步选的折叠平面转角 δ（弧度）。给了就**粘住**：换候选必须比留在原处
   * 明显更好才换（`DELTA_STICK`）。
   *
   * 为什么需要（2026-12-11 实测）：扫描的代价是「可行性 + |twist| 最小」，两个
   * 可行候选的代价常常只差千分之几，目标挪 1mm 就翻到另一个折叠平面 —— 腿的膝盖
   * 在 15cm 外（实测右膝 x 从 −0.153 跳到 −0.001），整条腿的接触状态跟着翻，腿间
   * 接触偏移再推回来，形成永不落定的极限环（fuzz 基体 case-6、随机体型 case-0）。
   */
  prevDelta?: number,
  /**
   * 折叠平面超限时是否**重选**（绕「肩→目标」轴转 δ）。缺省 true（手臂）。
   *
   * 腿传 false（2026-12-11 实测）：腿的解剖 IK 真正要保证的是「膝是纯铰链」，
   * 而这件事**不需要动折叠平面** —— 把大腿绕自身轴拧到位（实测 100 组 fuzz 需要的
   * 近端扭转在 ±32° 内，只有 1 例超 45°）就够了，膝位与踝位都不变。重选折叠平面
   * 反而会把膝盖甩到别处（实测动捕 walk 的两条大腿因此互相压进去、腿间接触把钉死的
   * 脚推离 2.4~5.2cm）。所以腿是：**平面听 pole 的，扭转夹在髋的活动度内**；
   * 夹到头还差的那一点（1/200）退回最短弧小腿，保住踝位，残余的平面偏离照实报。
   */
  repick = true,
): AnatomicalSolution {
  void frame
  const L1 = chain.upperOffset.length()
  const L2 = chain.foreOffset.length()
  const upperRest = chain.upperOffset.clone().normalize()
  const foreRest = chain.foreOffset.clone().normalize()
  // 铰链轴在**近端骨局部系**里就是模型空间的值（绑定姿态局部旋转全是单位阵）
  const hingeLocal = anat.hinge.clone().normalize()
  // 父骨世界朝向的逆：近端关节的摆动必须在**父骨系**里表达（见下面「为什么在父骨系里摆」）
  const parentInv = chain.parentQuat.clone().invert()

  const toTarget = new THREE.Vector3().subVectors(target, chain.shoulderPos)
  const dist = toTarget.length()
  const dMin = Math.abs(L1 - L2) + 1e-4
  const dMax = L1 + L2 - 1e-4
  const d = THREE.MathUtils.clamp(dist, dMin, dMax)
  const reached = dist <= dMax && dist >= dMin
  const f = toTarget.clone().normalize()
  // 目标夹到可达域后的落点：不可达时腕停在这个边界点上（而不是沿原方向伸出去）
  const goal = chain.shoulderPos.clone().addScaledVector(f, d)

  const basePole = pole.clone()
  basePole.addScaledVector(f, -basePole.dot(f))
  if (basePole.lengthSq() < 1e-10) {
    basePole.set(0, 1, 0).addScaledVector(f, -f.y)
    if (basePole.lengthSq() < 1e-10) basePole.set(1, 0, 0)
  }
  basePole.normalize()

  const cosA = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1)
  const alpha = Math.acos(cosA)

  /** 给定折叠平面转角 δ，算出几何与所需 twist。 */
  const evaluate = (delta: number): {
    upperDir: THREE.Vector3
    elbowPos: THREE.Vector3
    foreDir: THREE.Vector3
    planeNormal: THREE.Vector3
    /** 近端关节的摆动（父骨系；把绑定骨轴转到「父骨系下的骨方向」，零 twist）。 */
    qSwing: THREE.Quaternion
    twist: number
    violation: number
  } => {
    const poleDir = basePole.clone().applyAxisAngle(f, delta)
    const upperDir = f.clone().multiplyScalar(Math.cos(alpha)).addScaledVector(poleDir, Math.sin(alpha)).normalize()
    const elbowPos = chain.shoulderPos.clone().addScaledVector(upperDir, L1)
    const foreDir = new THREE.Vector3().subVectors(goal, elbowPos)
    if (foreDir.lengthSq() < 1e-12) foreDir.copy(upperDir)
    foreDir.normalize()
    const planeNormal = new THREE.Vector3().crossVectors(upperDir, foreDir)
    if (planeNormal.lengthSq() < 1e-10) planeNormal.crossVectors(f, poleDir)
    planeNormal.normalize()
    // 为什么在**父骨系**里摆（2026-12-11，issue 010 Phase 2 余项「腿的解剖 IK」的根因）：
    //   夹取（clampJointAnatomy）分解的是关节的**局部**旋转（相对父骨），而旧写法在
    //   **世界系**里摆 swing、再把 twist 绕摆好后的骨轴施加 ⇒ 父骨一倾斜（骨盆侧倾 /
    //   锁骨上抬），局部旋转的 swing-twist 分解就不是 IK 以为的那一对，夹取把髋夹掉、
    //   踝离开目标、脚扎地（实测 fuzz case-20 脚离地 −27.3mm）。
    //   改在父骨系里摆：局部旋转 = swing ∘ twist(绑定轴)，与夹取的分解**同口径**，
    //   夹取看到的就是 IK 给的 (swing, twist) 两个量。
    const dirLocal = upperDir.clone().applyQuaternion(parentInv)
    const qSwing = new THREE.Quaternion().setFromUnitVectors(upperRest, dirLocal)
    const qWorldSwing = chain.parentQuat.clone().multiply(qSwing)
    // 铰链对齐：twist(upperRest, t)·hingeLocal ∥ qWorldSwing⁻¹·planeNormal。
    // 两个向量都 ⟂ upperRest（hingeLocal 由「上段 × 下段」或 landmark 推导，本就 ⟂；
    // qWorldSwing·upperRest = upperDir 而 planeNormal ⟂ upperDir），所以 t 有闭式解。
    const hTarget = planeNormal.clone().applyQuaternion(qWorldSwing.clone().invert())
    const twist = signedAngleAbout(hingeLocal, hTarget, upperRest)
    const violation = Math.max(0, anat.twistRange[0] - twist, twist - anat.twistRange[1])
    return { upperDir, elbowPos, foreDir, planeNormal, qSwing, twist, violation }
  }

  // 折叠平面怎么选：
  //   · 手臂**弯着**（alpha ≥ 25°）：平面由 pole 决定（pole 是肘位偏好的表达，已经
  //     过碰撞评分）。twist 超限才扫 δ，取离原 pole 最近的可行解。
  //   · 手臂**近乎伸直**（alpha < 25°）：平面在几何上几乎任意（肘位差几毫米），
  //     这时让 twist 最小 = 最接近最短弧（= 绑定姿态的旋向），避免为了一个没有
  //     几何意义的平面把肱骨拧 70°（实测 t-pose 上臂拧进躯干 12.5mm）。
  const STEPS = 72
  const straight = alpha < (25 * Math.PI) / 180
  /** 近端扭转被夹到活动度边界（铰链因此没对齐折叠平面）。 */
  let twistClamped = false
  // 候选代价：可行性压倒一切（violation 权重 1e6），其次 |twist| 最小（骨最接近最短弧
  // 的旋向），最后才轮到离原 pole 近。
  //
  // ⚠ 试过把「弯着」那一支改成**离 pole 近优先**（2026-12-11）：基体手臂链 34.9 →
  // 32.2mm、随机体型 21.1 → 21.7mm，但随机体型 case-4 变成不落定 —— 收益小于代价，
  // 已撤回。手臂链扎进躯干的主因不在这里，见 issue 010「第六批之后」那一节。
  const costOf = (c: ReturnType<typeof evaluate>, delta: number): number =>
    c.violation * 1e6 + Math.abs(c.twist) + Math.abs(delta) * 1e-3
  const at0 = evaluate(0)
  let best = at0
  let bestDelta = 0
  let repicked = false
  if (!repick) {
    // 腿：平面听 pole 的（δ=0），扭转夹在活动度内
    const clamped = THREE.MathUtils.clamp(at0.twist, anat.twistRange[0], anat.twistRange[1])
    if (clamped !== at0.twist) {
      best = { ...at0, twist: clamped }
      twistClamped = true
    }
  } else if (straight || at0.violation > 1e-9) {
    // 伸直或者 δ=0 超限：扫一圈找最优
    let bestCost = costOf(at0, 0)
    for (let i = 1; i <= STEPS; i++) {
      for (const sign of [1, -1]) {
        const delta = sign * (i / STEPS) * Math.PI
        const cand = evaluate(delta)
        const c = costOf(cand, delta)
        if (c < bestCost - 1e-12) { best = cand; bestDelta = delta; bestCost = c }
      }
    }
  }
  // 滞回：上一子步选的 δ 仍然可行、且不比最优差太多，就**留在原处**。
  //
  // 为什么需要（2026-12-11 实测）：两个可行候选的代价常常只差千分之几，目标挪 1mm
  // 就翻到另一个折叠平面 —— 腿的膝盖在 15cm 外（实测右膝 x 从 −0.153 跳到 −0.001），
  // 整条腿的接触状态跟着翻，腿间接触偏移再把它推回来，永不落定（fuzz 基体 case-6、
  // 随机体型 case-0）。
  //
  // ⚠ 不能做成「粘性代价项」：那会让片段回放时上一帧的平面粘到下一帧（walk 落定率
  //   实测掉到 7%）。滞回只比较**这一子步自己的**代价，帧与帧之间互不牵连。
  if (repick && prevDelta !== undefined && Math.abs(prevDelta - bestDelta) > 1e-9) {
    const prev = evaluate(prevDelta)
    if (prev.violation <= 1e-9 && costOf(prev, prevDelta) <= costOf(best, bestDelta) + DELTA_HYSTERESIS) {
      best = prev
      bestDelta = prevDelta
    }
  }
  repicked = Math.abs(bestDelta) > 1e-9

  const { elbowPos, foreDir, planeNormal, twist } = best
  // 近端骨：**父骨系**里的局部旋转 = swing ∘ twist(绑定轴)（twist 把铰链轴对齐折叠
  // 平面法向）。这正是 clampJointAnatomy 的分解形式（q = swing · twist(bindAxis)），
  // 所以夹取读到的 twist 就是这里解出来的 t，不再因为父骨倾斜而错位。
  const qTwist = new THREE.Quaternion().setFromAxisAngle(upperRest, twist)
  const shoulderLocal = best.qSwing.clone().multiply(qTwist)
  const shoulderWorld = chain.parentQuat.clone().multiply(shoulderLocal)
  const qUpperWorld = shoulderWorld

  // 远端关节：纯铰链。屈曲角 = 从「近端骨摆好后的前臂静息方向」到目标方向的带符号夹角
  const foreAfterUpper = foreRest.clone().applyQuaternion(qUpperWorld)
  const hingeWorld = hingeLocal.clone().applyQuaternion(qUpperWorld)
  const flex = signedAngleAbout(foreAfterUpper, foreDir, hingeWorld)
  // 伸直位 = 相对绑定姿态转 −bindFlex；再往下就是过伸，最多 extendMax
  const flexClamped = THREE.MathUtils.clamp(flex, -(anat.bindFlex + anat.extendMax), anat.flexMax)
  let elbowLocal = new THREE.Quaternion().setFromAxisAngle(hingeLocal, flexClamped)
  if (twistClamped) {
    // 近端扭转夹到头 ⇒ 铰链轴没对齐折叠平面，纯铰链转不出目标方向。
    // 这里退回最短弧小腿**保住踝位**（脚钉在地上比膝平面那一点残余重要），
    // 残余的平面偏离由审计照实报出来。
    const qForeWorld = new THREE.Quaternion().setFromUnitVectors(foreRest, foreDir)
    elbowLocal = qUpperWorld.clone().invert().multiply(qForeWorld)
  }

  // 铰链轴与折叠平面法向的残差（twist 被夹 / 全部候选超限时 > 0）
  const hingeErr = Math.acos(THREE.MathUtils.clamp(Math.abs(hingeWorld.dot(planeNormal)), 0, 1))

  return { shoulderLocal, elbowLocal, elbowPos, reached, twist, hingeErr, repicked, flex: flexClamped, delta: bestDelta }
}

/**
 * 由 chain 的静息偏移推导解剖系（铰链轴 + 绑定屈曲角）。
 *
 * @param fallbackFlexDir 近乎伸直时的屈曲方向提示
 */
export function chainFrameOf(chain: ArmChain, fallbackFlexDir: THREE.Vector3, forceLandmark = false): ChainFrame {
  return chainFrameFromBind(chain.upperOffset, chain.foreOffset, fallbackFlexDir, forceLandmark)
}

/** 手的三轴局部系：指向前 / 掌心法向 / 侧向（右手法则：side = forward × normal）。 */
export interface HandFrame {
  forward: THREE.Vector3
  normal: THREE.Vector3
  side: THREE.Vector3
}

export function makeHandFrame(forward: THREE.Vector3, normal: THREE.Vector3): HandFrame {
  const f = forward.clone().normalize()
  const n = normal.clone().addScaledVector(f, -normal.dot(f)).normalize()
  const s = new THREE.Vector3().crossVectors(f, n).normalize()
  return { forward: f, normal: n, side: s }
}

/**
 * 手掌姿态：把静息手系旋到目标手系，输出腕关节的局部四元数。
 *
 * @param parentQuat 腕骨的父骨（上臂/前臂）解出后的世界朝向。
 */
export function solveHandOrientation(rest: HandFrame, desired: HandFrame, parentQuat: THREE.Quaternion): THREE.Quaternion {
  // 腕的局部旋转 = 前臂当前朝向⁻¹ × 手的目标世界朝向 ✓
  //
  // ⚠ 2026-11-23 修正（用户实机「左手向后扭曲」）：旧实现多乘了一个
  //   「手骨绑定朝向」F_rest⁻¹（world = mDesired · mRest⁻¹）—— 腕的局部旋转
  //   于是被整体错开一个绑定角。手臂一旦离开绑定姿态（跑姿后摆 = 前臂转了
  //   139°），腕的世界朝向就等于「期望系 × 绑定朝向」= 掌心翻到体外、手指
  //   反折（实机实测：左手掌心偏离预期 111°，腕折被欧拉分解翻转）。
  //   绑定姿态下两式等价（此时 F_cur = F_rest），所以只有摆臂/贴面这类
  //   「手臂离开绑定姿态」的场景才暴露 ⇒ 一直误判成腕限位问题。
  const mRest = new THREE.Matrix4().makeBasis(rest.forward, rest.normal, rest.side)
  const mDesired = new THREE.Matrix4().makeBasis(desired.forward, desired.normal, desired.side)
  const world = new THREE.Matrix4().multiplyMatrices(mDesired, mRest.clone().invert())
  const qWorld = new THREE.Quaternion().setFromRotationMatrix(world)
  return parentQuat.clone().invert().multiply(qWorld)
}

/** 局部四元数 → 姿势表欧拉（z 要按 zSign 反算：applyRigPose 里是 z × zSign）。 */
export function localQuatToPoseEuler(q: THREE.Quaternion, zSign: number): { x: number; y: number; z: number } {
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ')
  return { x: e.x, y: e.y, z: e.z / zSign }
}

/**
 * swing-twist 分解：把一个旋转拆成「绕 axis 的 twist」+「其余 swing」。
 *
 * 用途（2026-11-23）：腕的局部旋转要区分**屈伸/偏折**（人腕有）与**轴向滚转**
 * （人腕没有 —— 那是前臂的旋前/旋后）。不拆开就分不清「腕屈多了」和「腕在拧」。
 *
 * @param q 待分解的旋转（局部系）
 * @param axis 扭转轴（局部系里的单位向量）
 */
export function swingTwist(q: THREE.Quaternion, axis: THREE.Vector3): {
  swing: THREE.Quaternion
  twist: THREE.Quaternion
  /** twist 的带符号角度（度）：绕 axis，正 = 右手法则。 */
  twistDeg: number
} {
  // 四元数 q 与 −q 是同一个旋转：先规整到 w ≥ 0，角度才落在 (−180°,180°]。
  const src = q.w < 0
    ? new THREE.Quaternion(-q.x, -q.y, -q.z, -q.w)
    : q.clone()
  const d = axis.dot(new THREE.Vector3(src.x, src.y, src.z))
  let twist = new THREE.Quaternion(axis.x * d, axis.y * d, axis.z * d, src.w)
  if (twist.lengthSq() < 1e-12) twist = new THREE.Quaternion(0, 0, 0, 1)
  else twist.normalize()
  // ⚠ twist 角必须用**改写前**的 w：下面 `src.multiply(...)` 就地改写了 src，
  //   再读 src.w 拿到的是 swing 的 w（2026-12-11 审查发现：前臂旋前旋后的搬移量
  //   一直是错的，腕里残留轴向滚转）。
  const w0 = src.w
  const swing = src.multiply(twist.clone().invert())
  const twistDeg = (2 * Math.atan2(d, w0) * 180) / Math.PI
  return { swing, twist, twistDeg }
}
