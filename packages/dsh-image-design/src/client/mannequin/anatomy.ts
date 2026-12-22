// 解剖关节约束：swing-twist 分解 + 分关节限位表（issue 009 Phase 4）。
//
// 为什么换表达：旧的 JOINT_LIMITS 是「16 关节 × 欧拉三分量的 min/max」。欧拉不是
// 解剖量（AGENTS.md 教训）：欧拉在级联下互相污染，肩 y/z 一转，肘的 x 就不再是
// 屈曲量；腕的掌屈/尺桡偏折是两个自由度，欧拉区间把它们搅在一起（实机踩过
// 「总夹角」坑）。真实关节的结构是：
//   · swing = 绕骨轴**垂直**方向的摆动（屈曲/外展/后伸都属 swing），可行域是一个
//     **方向依赖的锥**（髋前屈 120°、后伸只有 30°）；
//   · twist = 绕骨轴的旋转（前臂旋前旋后、腿内外旋），独立限区间。
// 分解后「屈曲角」直接成为约束变量，锥形限位天然表达「这个方向能摆多少度」✓。
//
// 参考系：绑定姿态下骨的局部旋转全是单位阵 → 关节的 bind 局部系 = 世界轴
// （x=角色左、y=上、z=前）。摆动方向的解剖语义就用这三个轴表达
// （髋前屈 = 膝往 +z 走、膝屈 = 小腿往 −z 折、肘屈 = 前臂往 +z 折……）。
//
// 数值来源：常规人体活动度（医学生理教科书口径），按本骨架的解剖语义换算；
// 膝 159° 沿用实测值（跪坐需要，见 solver.ts JOINT_LIMITS 的注释）。

import * as THREE from 'three'

/** 摆动锥：四方向限位（解剖轴 bind 局部系），方向间线性插值。 */
export interface SwingCone {
  /** +z 方向（前）最大摆角（度）。 */
  posZ: number
  /** −z 方向（后）最大摆角（度）。 */
  negZ: number
  /** +x 方向（角色左）最大摆角（度）。 */
  posX: number
  /** −x 方向（角色右）最大摆角（度）。 */
  negX: number
}

/**
 * 铰链：按摆动方向相对 hinge 方向的半球分类给量程（dir 半球 = 屈曲侧用 maxDeg；
 * 反半球 = 过伸侧用 antiMaxDeg）。
 *
 * ⚠ 方向平面本身不在这里强制：折叠面由 solver 的 pole 机构治理，解剖后盾只管
 * 角度量程。方向改写（把偏离的摆向拉回容差锥面）会跟 pole 抢方向盘，坐姿实测
 * 把手从大腿锚点拽浮（2026-11-22，112mm / 82mm 两轮教训）✗。
 */
export interface HingeLock {
  /** 屈曲半球的方向参考（bind 局部系）：摆向与它的点积 ≥ 0 视为屈曲侧。 */
  dir: THREE.Vector3
  /** 屈曲量程（度）。 */
  maxDeg: number
  /** 过伸量程（度，反半球；肘 ~5° / 膝 ~3° 的生理锁）。 */
  antiMaxDeg: number
}

/** 单关节的解剖限位。 */
export interface JointAnatomy {
  /** 摆动锥（方向依赖的最大摆角；球窝关节用）。 */
  swing?: SwingCone
  /** twist 区间（度，绕骨轴旋转，[负限, 正限]）。 */
  twist: [number, number]
  /** 铰链（可选：膝/肘）。⚠ 铰链关节不能再配 swing 锥：四向插值对铰链语义是错的
   *  （折叠方向偏 30° 时插值给出 30~90° 的低上限，把合法的 150° 屈曲夹掉，
   *  2026-11-22 实测 sit 手浮 82mm 的根因）✗ 铰链 = 半球分类量程 ✓ */
  hinge?: HingeLock
}

const deg = (d: number): number => (d * Math.PI) / 180

/**
 * 分关节解剖限位表（键 = JointName）。
 *
 * 方向语义（bind 局部系）：+z = 身体前方、−z = 后方、+x = 角色左、−x = 角色右。
 * 摆角 = 子骨偏离 bind 方向的角度。
 */
export const ANATOMY_LIMITS: Record<string, JointAnatomy> = {
  // ── 骨盆（issue 010 Phase 2 增量 3：6-DOF 的旋转部分）──
  // 骨盆绕竖直轴的旋转（yaw）±45°、前后倾（pitch）±60°/30°、侧倾（roll）±20°。
  // 求解器只自动给「侧倾」（两髋屈曲差 → 骨盆倾斜）与意图里声明的旋转。
  pelvis: { swing: { posZ: 60, negZ: 30, posX: 20, negX: 20 }, twist: [-45, 45] },
  // ── 锁骨 ──
  // 锁骨的长轴是「胸骨 → 肩」方向，绕长轴的旋转不是真自由度；这里只做后盾（±40°）。
  // 上抬（绕前后轴）与前伸（绕竖直轴）都是 swing，由肩肱节律自己夹，不在这里限。
  clavicleL: { twist: [-40, 40] },
  clavicleR: { twist: [-40, 40] },
  // ── 脊柱 ──
  // 前倾/后仰/侧弯各 ~40-50°，扭转 ±30°。前倾是常用姿势（坐姿前倾 17°）✓
  spine: { swing: { posZ: 45, negZ: 30, posX: 30, negX: 30 }, twist: [-30, 30] },
  chest: { swing: { posZ: 45, negZ: 30, posX: 35, negX: 35 }, twist: [-40, 40] },
  neck: { swing: { posZ: 60, negZ: 60, posX: 45, negX: 45 }, twist: [-70, 70] },
  // ── 肩 ──
  // 全向摆锥 ~170°（上举略超肩平面）、上臂轴向扭转（内外旋）±90°
  shoulderL: { swing: { posZ: 170, negZ: 70, posX: 175, negX: 40 }, twist: [-90, 90] },
  shoulderR: { swing: { posZ: 170, negZ: 70, posX: 40, negX: 175 }, twist: [-90, 90] },
  // ── 肘 ──
  // ⚠ 不能用铰链半球分类（2026-11-22 标定实测）：本骨架 rest 朝向非单位阵
  //   （前臂骨轴 (0.52,−0.46,0.72)），合法屈曲的摆动方向在关节局部系里横跨
  //   近 180°（walk (0.2,0.9,0.4) vs sit (−0.85,−0.22,0.48)，都是过几何门禁的
  //   预设）→ 固定铰链方向必然误判，跪坐肘被当成过伸压到 5°、手浮 112mm ✗。
  //   改方向无关摆角帽 150°（任何方向的总折叠 ≤ 屈曲上限）；肘过伸由
  //   pose-geometry 的预设门禁（关节几何夹角）继续守。
  // 本骨架无尺桡关节，前臂旋前旋后由肘 twist 承担 → ±90°
  elbowL: { swing: { posZ: 150, negZ: 150, posX: 150, negX: 150 }, twist: [-90, 90] },
  elbowR: { swing: { posZ: 150, negZ: 150, posX: 150, negX: 150 }, twist: [-90, 90] },
  // ── 腕 ──
  // ⚠ 腕的后盾限位必须**松于** solver 的 clampWristPose（掌法向感知的精确分型：
  //   掌屈 40/背伸 70/偏折 40）。腕的局部欧拉在本骨架上还承担前臂旋前旋后
  //   （无尺桡关节）+ 掌向补偿，bind 参考系下的 swing/twist 数值天然大于解剖角
  //   （实测 sit 调好掌贴腿时 swing 读数 > 90°）。后盾只拦「解剖不可能」：
  //   swing ±120°、twist ±110° ✓
  wristL: { swing: { posZ: 120, negZ: 120, posX: 120, negX: 120 }, twist: [-110, 110] },
  wristR: { swing: { posZ: 120, negZ: 120, posX: 120, negX: 120 }, twist: [-110, 110] },
  // ── 髋 ──
  // 前屈 120（深蹲极限）、后伸 30、外展 60（角色左腿 +x / 右腿 −x）、内收 30；
  // 腿轴向内外旋 ±45°
  hipL: { swing: { posZ: 120, negZ: 30, posX: 60, negX: 30 }, twist: [-45, 45] },
  hipR: { swing: { posZ: 120, negZ: 30, posX: 30, negX: 60 }, twist: [-45, 45] },
  // ── 膝 ──
  // 铰链：只往 −z（后）折 159°（跪坐实测需求，见 solver.ts），过伸锁 3°。
  // ✓ 方向语义经预设表标定成立：sit/kneel/run 的折叠方向全部 −z 主导
  //   （点积 > 0.89，膝 rest 朝向近世界轴，与肘的斜轴情形不同）
  // 胫骨旋转 ±25°（髋 y/z 级联后膝局部系带偏转）
  kneeL: {
    twist: [-25, 25],
    hinge: { dir: new THREE.Vector3(0, 0, -1), maxDeg: 159, antiMaxDeg: 3 },
  },
  kneeR: {
    twist: [-25, 25],
    hinge: { dir: new THREE.Vector3(0, 0, -1), maxDeg: 159, antiMaxDeg: 3 },
  },
  // ── 踝 ──
  // 背屈 45 / 跖屈 60（沿用 solver JOINT_LIMITS）、内外翻 ±20、内外旋 ±30
  ankleL: { swing: { posZ: 20, negZ: 60, posX: 20, negX: 20 }, twist: [-30, 30] },
  ankleR: { swing: { posZ: 20, negZ: 60, posX: 20, negX: 20 }, twist: [-30, 30] },
  // ── 趾（MTP）──
  // 量程原先硬编码在 solver 的 TOE_JOINT（背屈 60° / 跖屈 20°），011 M1 并进本表：
  // 关节表 x 正 = 趾相对足底下扣（跖屈），背屈取负。趾骨方向约 +z，绕 +x 正转把趾尖
  // 往 −y 带，所以跖屈是屈曲侧（20°），背屈是反半球（60°）。趾是铰链，没有 twist。
  toesL: { twist: [0, 0], hinge: { dir: new THREE.Vector3(0, -1, 0), maxDeg: 20, antiMaxDeg: 60 } },
  toesR: { twist: [0, 0], hinge: { dir: new THREE.Vector3(0, -1, 0), maxDeg: 20, antiMaxDeg: 60 } },
}

/**
 * swing-twist 分解：把关节局部旋转拆成「绕骨轴的 twist」+「垂直骨轴的 swing」。
 *
 * twist 提取（标准公式）：q_twist = normalize((q.x·â.x, q.y·â.y, q.z·â.z, q.w))，
 * q_swing = q ∘ q_twist⁻¹（swing 的旋转轴必 ⊥ â ✓）。
 * q.w < 0 时先取反（四元数双覆盖；保证 twist 提取的符号稳定）。
 *
 * @param q 关节局部旋转
 * @param twistAxis 骨轴（子骨方向，bind 局部系，单位向量）
 */
export function decomposeSwingTwist(
  q: THREE.Quaternion,
  twistAxis: THREE.Vector3,
): { swing: THREE.Quaternion; twistAngle: number } {
  const qq = q.clone()
  if (qq.w < 0) qq.set(-qq.x, -qq.y, -qq.z, -qq.w)
  const a = twistAxis.clone().normalize()
  // twist 分量：把旋转向量部分投影到骨轴
  const dot = qq.x * a.x + qq.y * a.y + qq.z * a.z
  const qTwist = new THREE.Quaternion(a.x * dot, a.y * dot, a.z * dot, qq.w)
  if (qTwist.lengthSq() < 1e-12) {
    qTwist.set(0, 0, 0, 1)
  } else {
    qTwist.normalize()
  }
  const swing = qq.clone().multiply(qTwist.clone().invert())
  // twist 角（带符号）：2·atan2(|投影|, w)，符号 = 投影方向与骨轴的点积
  const twistAngle = 2 * Math.atan2(Math.sqrt(qTwist.x ** 2 + qTwist.y ** 2 + qTwist.z ** 2), qTwist.w) * Math.sign(dot || 1)
  return { swing, twistAngle }
}

/** 方向依赖的最大摆角（度）：四方向线性插值（对角 = 邻边均值）。 */
export function maxSwingForDir(cone: SwingCone, dir: THREE.Vector3): number {
  // dir 在 bind 局部系：取 (x, z) 平面的方向角，四象限插值
  const len = Math.hypot(dir.x, dir.z)
  if (len < 1e-6) return Math.min(cone.posZ, cone.negZ, cone.posX, cone.negX)
  const nx = dir.x / len
  const nz = dir.z / len
  // 四个方向的插值：把 (nx, nz) 拆成四向权重
  const wPosZ = Math.max(0, nz)
  const wNegZ = Math.max(0, -nz)
  const wPosX = Math.max(0, nx)
  const wNegX = Math.max(0, -nx)
  const sum = wPosZ + wNegZ + wPosX + wNegX
  if (sum < 1e-6) return Math.min(cone.posZ, cone.negZ, cone.posX, cone.negX)
  // 对角混入：纯对角方向 (nx,nz)=(0.707,0.707) 时 posZ 与 posX 各占一半 → 邻边均值
  const val = (cone.posZ * wPosZ + cone.negZ * wNegZ + cone.posX * wPosX + cone.negX * wNegX) / sum
  return val
}

/** swing 的旋转轴（四元数向量部分归一化；|v| = sin(θ/2)，θ>0 时恒有定义）。 */
function swingAxisOf(swingQ: THREE.Quaternion): THREE.Vector3 | null {
  const v = new THREE.Vector3(swingQ.x, swingQ.y, swingQ.z)
  if (v.lengthSq() < 1e-14) return null
  return v.normalize()
}

/**
 * 把关节局部旋转夹回解剖区间（就地返回新四元数）。
 *
 * 步骤：① twist 夹回区间；② swing 角超限则绕**原旋转轴**缩回限位角。
 * 只夹角度、不改方向：方向由 solver 的 pole 机构治理（方向改写会跟它抢
 * 方向盘，坐姿实测手浮 112mm 教训）；绕原轴缩回保形不变向 ✓。
 * ⚠ swing 的方向表达必须用「旋转轴」（d = u×child），不能用弦方向
 * （moved−child）：摆角超 90° 后弦会反向（150° 前屈的弦指向后上），
 * 半球分类和量程选择全错（2026-11-22 单测抓出）✗。
 *
 * @param q 关节局部旋转（会被夹）
 * @param childAxis 子骨方向（bind 局部系，单位向量；即 twist 轴）
 * @param anatomy 该关节的解剖限位
 */
export function clampJointAnatomy(q: THREE.Quaternion, childAxis: THREE.Vector3, anatomy: JointAnatomy): THREE.Quaternion {
  // ① twist：分解出规范形（swing ⊥ 骨轴）+ twist 角，twist 夹回区间。
  // ⚠ swing 部分必须用分解产物，不能现算 out·qTwist⁻¹ 再乘回去：那样重组在
  //   构造上恒等于输入，twist 夹取整个失效（2026-11-22 单测抓出）✗。
  const { swing, twistAngle } = decomposeSwingTwist(q, childAxis)
  const [twistLo, twistHi] = anatomy.twist
  const twistClamped = THREE.MathUtils.clamp(twistAngle, deg(twistLo), deg(twistHi))
  const axis = childAxis.clone().normalize()
  const qTwist = new THREE.Quaternion().setFromAxisAngle(axis, twistClamped)
  // ② swing：铰链（半球分类量程）或球窝锥（方向插值限位）
  let swingQ = swing.clone()
  const swingAngle = swingQ.angleTo(IDENTITY_Q)
  if (swingAngle > 1e-6) {
    const u = swingAxisOf(swingQ)
    if (u !== null) {
      const dir = u.clone().cross(axis).normalize() // 摆动方向 = 旋转轴 × 骨轴
      let maxDeg: number
      if (anatomy.hinge !== undefined) {
        const hingeDir = anatomy.hinge.dir.clone().normalize()
        maxDeg = dir.dot(hingeDir) >= 0 ? anatomy.hinge.maxDeg : anatomy.hinge.antiMaxDeg
      } else if (anatomy.swing !== undefined) {
        maxDeg = maxSwingForDir(anatomy.swing, dir)
      } else {
        maxDeg = 180
      }
      if (swingAngle > deg(maxDeg)) {
        swingQ = new THREE.Quaternion().setFromAxisAngle(u, deg(maxDeg))
      }
    }
  }
  // ③ 重组：q = swing ∘ twist
  return swingQ.multiply(qTwist)
}

const IDENTITY_Q = new THREE.Quaternion()

/** 舒适度：关节限位利用率（0 = 舒适，1 = 顶死；≥0.85 提示接近解剖极限）。 */
export function jointComfort(q: THREE.Quaternion, childAxis: THREE.Vector3, anatomy: JointAnatomy): { swingUtil: number; twistUtil: number } {
  const { swing, twistAngle } = decomposeSwingTwist(q, childAxis)
  const angle = swing.angleTo(IDENTITY_Q)
  let swingUtil = 0
  const u = angle > 1e-6 ? swingAxisOf(swing) : null
  if (u !== null) {
    const dir = u.cross(childAxis.clone().normalize()).normalize()
    let maxDeg = 180
    if (anatomy.hinge !== undefined) {
      maxDeg = dir.dot(anatomy.hinge.dir) >= 0 ? anatomy.hinge.maxDeg : anatomy.hinge.antiMaxDeg
    } else if (anatomy.swing !== undefined) {
      maxDeg = maxSwingForDir(anatomy.swing, dir)
    }
    swingUtil = Math.min(1, (angle * 180) / Math.PI / Math.max(1, maxDeg))
  }
  const twistMax = Math.max(Math.abs(anatomy.twist[0]), Math.abs(anatomy.twist[1]))
  const twistUtil = Math.min(1, (Math.abs(twistAngle) * 180) / Math.PI / Math.max(1, twistMax))
  return { swingUtil, twistUtil }
}
