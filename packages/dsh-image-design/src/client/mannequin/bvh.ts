// CMU 动捕 BVH 重定向（issue 010 Phase 5c）：BVH 关节轨迹 → 意图片段（clips.ts 的 Clip）。
//
// 为什么先转意图而不是直接驱动关节：本工程的姿势单源是「意图 + 求解」（clips.ts 的
// 设计取舍）。动捕给的是关节轨迹，重定向只负责把它翻译成同一层意图：根位、骨盆偏航、
// 头朝向、双手落点与朝向、双脚落点与脚型。肘/膝/腕的扭转与折叠平面交给求解器
// （Phase 2 的 swing-twist 与铰链约束），这里不造关节表。
//
// 口径（全部可复算，确定性）：
//   1. 解析：HIERARCHY 递归解析（ROOT / JOINT / End Site / OFFSET / CHANNELS），
//      MOTION 的 Frames / Frame Time / 逐帧通道值。局部旋转按**通道顺序**依次右乘
//      轴角四元数（Zrotation Yrotation Xrotation 即 Rz·Ry·Rx），与 three 的
//      BVHLoader 同口径；位置通道加在 OFFSET 上，再按父骨朝向变换。
//   2. 骨名映射：BVH 骨名 → 语义部位（髋 / 脊柱 / 颈 / 头 / 上臂 / 前臂 / 手 /
//      大腿 / 小腿 / 足 / 趾）。先按别名表找，缺的按骨架结构推（腕的父亲是肘、
//      肘的父亲是肩、膝的父亲是髋），CMU 与 mixamorig 两套命名都能吃。
//   3. 骨长缩放：根位取 BVH 髋位相对首帧的位移 × 腿长比；踝 / 腕取「根位 + 缩放后
//      的（末端 − 髋）相对偏移」。等价于「保留动捕的关节几何，把骨架整体缩放成
//      本模型的尺寸」，所以每帧目标天然满足模型骨长与可达域。躯干朝向用髋→胸与
//      左右髋两个轴做基变换（basisRotation），肩锚点随躯干旋转。
//   4. 锚点与朝向：T-pose（CMU 转换版插在最前的首帧）只用来量骨长 / 踝高 / 手部
//      静息手系；模型系朝向由**首个动作帧**的左髋方向定（T-pose 的朝向与演员起手
//      的真实朝向可以差 130° 以上，141 号实测 −136°，用 T-pose 定会把整个人转向）。
//      骨盆偏航取髋骨朝向相对首动作帧的绕 y 转角，写进 targets.pelvis.yawDeg。
//   5. 脚接触：脚底离地高度滞回检测（进入 4cm / 退出 5.5cm，排除脚底水平速度
//      > 1.2m/s 的低空掠过帧）。接触段内挑「平足核心」（脚型角 |pitch| ≤ 20° 的帧，
//      没有就取最平的一帧）。核心帧把踝目标钉在「核心中点根位 + 中位数踝偏移」
//      并把脚型置为贴地（不给 pitchDeg，求解器按世界水平摆脚）；核心前后各 2 帧
//      smoothstep 过渡。脚跟抬起 / 脚尖蹬地的滚动帧保留 BVH 轨迹与脚型（钉整段
//      会把腿拉过伸：walk 的滚动段踝位起伏 12cm）。抖动清理用 5 抽头二项式低通
//      （半径 2 帧），接触核心帧不参与滤波。接触段声明 balance='static'。
//   6. 可达域投影：钉地段的脚在世界坐标里固定，而 BVH 髋位在整个支撑期会向前走
//      一个步幅（walk 实测 0.83m），本模型腿长只有 0.80m。逐帧把根位沿「钉点 → 根」
//      拉回到 0.97 倍腿长以内（固定 3 轮、固定左右顺序 ⇒ 确定性），骨盆的净前进
//      变成「半个步幅」，正是真人骨盆轨迹。
//   7. 关节清晰度调整（重定向的必要补偿，不是动捕原样）：本模型胸廓与上臂比 CMU
//      骨架粗，垂臂摆动的腕要横向外移 9cm（上臂朝下时满额，举臂时归零），并在
//      身体高度带内把腕的径向距离压到「肩半宽 + 5cm」以外，否则上臂扭转段会插进
//      胸侧（run 实测 22mm）。配合上臂 pole 外旋 12°（后摆）/16°（前摆）。
//   8. 确定性：纯函数，输入文本 + 本模型尺寸 → 位级一致的 IntentClip；不读时钟、
//      不取随机数、不依赖对象键顺序（平滑、中位数、投影全部是定序运算）。
//
// 数据出处与致谢：CMU Graphics Lab Motion Capture Database（http://mocap.cs.cmu.edu/）。
// "The data used in this project was obtained from mocap.cs.cmu.edu"

import type { PoseTargets, Vec3 } from './solver.ts'
import type { BodyMetrics } from './targets.ts'
import { planarHull, planarMargin, projectOntoPlanes, robustAcceleration, zmpConsistentCom, type HalfPlane, type PlanarPoint, type TrackPoint } from './gait.ts'
import type { Clip, ClipKeyframe } from './clips.ts'

// ── 解析 ─────────────────────────────────────────────────────────────

/** BVH 节点（ROOT / JOINT / End Site）。 */
export interface BvhJoint {
  name: string
  kind: 'root' | 'joint' | 'end'
  /** 相对父骨的局部位移（BVH OFFSET，单位 = BVH 坐标）。 */
  offset: Vec3
  /** 通道名（按 BVH 文件顺序；End Site 为空）。 */
  channels: string[]
  children: BvhJoint[]
  parent: BvhJoint | null
}

/** 解析结果：骨架树 + 通道布局 + 逐帧数据（扁平数组，帧优先）。 */
export interface ParsedBvh {
  root: BvhJoint
  /** 前序遍历的全部节点（含 End Site）。 */
  joints: BvhJoint[]
  /** 节点 → 父节点下标（根为 −1）。 */
  parentIndex: number[]
  /** 每个节点的通道在帧数据里的起始下标。 */
  channelStart: number[]
  channelCount: number
  frameCount: number
  /** 每帧时长（秒）。 */
  frameTime: number
  /** 扁平帧数据：第 f 帧 = data[f*channelCount .. (f+1)*channelCount)。 */
  data: Float64Array
}

const DEG = Math.PI / 180

/**
 * 肘的横向净空（米）：肘离身体中线的横向距离至少为「肩半宽 + 上臂半径 + 余量」。
 *
 * 工程近似（重定向层拿不到网格，只能用骨架尺寸）：上臂半径按 4.5cm 计、余量 1.5cm。
 * 实测依据：walk 帧 92 右臂肘横 0.185m 时扭转段插进躯干 16.5mm；肘横抬到 0.21m 以上
 * 的帧（0.216~0.291m）穿深都在 8mm 以内。待 Phase 4 有网格量出来的体段半径后换成实测值。
 */
const ELBOW_CLEAR_M = 0.06

/** 净空规则的外展角上限（度）：超过它就不再为净空牺牲摆臂姿态。 */
const ELBOW_ABDUCT_MAX_DEG = 30

function parseNode(lines: string[], cursor: { i: number }, parent: BvhJoint | null): BvhJoint {
  const header = lines[cursor.i++].trim()
  const tokens = header.split(/\s+/)
  const upper0 = tokens[0].toUpperCase()
  const upper1 = (tokens[1] ?? '').toUpperCase()
  const kind: BvhJoint['kind'] = upper0 === 'END' ? 'end' : upper0 === 'ROOT' ? 'root' : 'joint'
  if (kind === 'end' && upper1 !== 'SITE') throw new Error(`BVH 解析失败：未知 END 节点 "${header}"`)
  const name = kind === 'end' ? 'EndSite' : tokens[1]
  if (kind !== 'end' && (name === undefined || name === '')) throw new Error(`BVH 解析失败：${upper0} 缺骨名`)
  const open = lines[cursor.i++].trim()
  if (open !== '{') throw new Error(`BVH 解析失败：${name} 后期望 { ，实得 "${open}"`)
  const offsetLine = lines[cursor.i++].trim()
  const offTokens = offsetLine.split(/\s+/)
  if (offTokens[0] !== 'OFFSET' || offTokens.length < 4) throw new Error(`BVH 解析失败：${name} 的 OFFSET 行 "${offsetLine}"`)
  const offset = { x: Number(offTokens[1]), y: Number(offTokens[2]), z: Number(offTokens[3]) }
  if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y) || !Number.isFinite(offset.z)) {
    throw new Error(`BVH 解析失败：${name} 的 OFFSET 不是有限数`)
  }
  const channels: string[] = []
  if (kind !== 'end') {
    const chLine = lines[cursor.i++].trim()
    const chTokens = chLine.split(/\s+/)
    if (chTokens[0] !== 'CHANNELS') throw new Error(`BVH 解析失败：${name} 的 CHANNELS 行 "${chLine}"`)
    const count = Number(chTokens[1])
    if (!Number.isInteger(count) || count < 0 || chTokens.length < 2 + count) {
      throw new Error(`BVH 解析失败：${name} 的通道数 "${chTokens[1]}" 非法`)
    }
    for (let k = 0; k < count; k++) channels.push(chTokens[2 + k])
  }
  const node: BvhJoint = { name, kind, offset, channels, children: [], parent }
  while (true) {
    if (cursor.i >= lines.length) throw new Error(`BVH 解析失败：${name} 的节点没有闭合`)
    const next = lines[cursor.i].trim()
    if (next === '}') {
      cursor.i++
      return node
    }
    if (next === '') {
      cursor.i++
      continue
    }
    node.children.push(parseNode(lines, cursor, node))
  }
}

/** 解析一份 BVH 文本（空行忽略；通道数按声明校验）。 */
export function parseBvh(text: string): ParsedBvh {
  const lines = text.split(/\r?\n/)
  const cursor = { i: 0 }
  while (cursor.i < lines.length && lines[cursor.i].trim() === '') cursor.i++
  if (lines[cursor.i]?.trim() !== 'HIERARCHY') throw new Error('BVH 解析失败：缺 HIERARCHY')
  cursor.i++
  while (cursor.i < lines.length && lines[cursor.i].trim() === '') cursor.i++
  const root = parseNode(lines, cursor, null)
  if (root.kind !== 'root') throw new Error('BVH 解析失败：首个节点不是 ROOT')
  while (cursor.i < lines.length && lines[cursor.i].trim() === '') cursor.i++
  if (lines[cursor.i]?.trim() !== 'MOTION') throw new Error('BVH 解析失败：缺 MOTION')
  cursor.i++
  while (cursor.i < lines.length && lines[cursor.i].trim() === '') cursor.i++
  const framesLine = lines[cursor.i++].trim()
  const framesTokens = framesLine.split(/\s+/)
  if (framesTokens[0] !== 'Frames:') throw new Error(`BVH 解析失败：期望 Frames: ，实得 "${framesLine}"`)
  const frameCount = Number(framesTokens[1])
  if (!Number.isInteger(frameCount) || frameCount < 1) throw new Error(`BVH 解析失败：帧数 "${framesTokens[1]}" 非法`)
  const timeLine = lines[cursor.i++].trim()
  const timeTokens = timeLine.split(/\s+/)
  if (timeTokens[0] !== 'Frame' || timeTokens[1] !== 'Time:') throw new Error(`BVH 解析失败：期望 Frame Time: ，实得 "${timeLine}"`)
  const frameTime = Number(timeTokens[2])
  if (!(frameTime > 0) || !Number.isFinite(frameTime)) throw new Error(`BVH 解析失败：帧时长 "${timeTokens[2]}" 非法`)

  const joints: BvhJoint[] = []
  const parentIndex: number[] = []
  const channelStart: number[] = []
  const indexOf = new Map<BvhJoint, number>()
  let channelCount = 0
  const visit = (node: BvhJoint): void => {
    joints.push(node)
    indexOf.set(node, joints.length - 1)
    parentIndex.push(node.parent === null ? -1 : indexOf.get(node.parent)!)
    channelStart.push(channelCount)
    channelCount += node.channels.length
    for (const child of node.children) visit(child)
  }
  visit(root)

  const data = new Float64Array(frameCount * channelCount)
  for (let f = 0; f < frameCount; f++) {
    while (cursor.i < lines.length && lines[cursor.i].trim() === '') cursor.i++
    if (cursor.i >= lines.length) throw new Error(`BVH 解析失败：第 ${f} 帧缺失`)
    const tokens = lines[cursor.i++].trim().split(/\s+/)
    if (tokens.length < channelCount) {
      throw new Error(`BVH 解析失败：第 ${f} 帧只有 ${tokens.length} 个值，期望 ${channelCount}`)
    }
    const base = f * channelCount
    for (let c = 0; c < channelCount; c++) {
      const v = Number(tokens[c])
      if (!Number.isFinite(v)) throw new Error(`BVH 解析失败：第 ${f} 帧第 ${c} 个值 "${tokens[c]}" 不是有限数`)
      data[base + c] = v
    }
  }
  return { root, joints, parentIndex, channelStart, channelCount, frameCount, frameTime, data }
}

// ── 四元数与向量 ───────────────────────────────────────────────────

interface Quat { x: number; y: number; z: number; w: number }

const IDENTITY: Quat = { x: 0, y: 0, z: 0, w: 1 }

function quatMul(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  }
}

function quatInv(q: Quat): Quat {
  const l = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w
  if (l < 1e-20) return IDENTITY
  return { x: -q.x / l, y: -q.y / l, z: -q.z / l, w: q.w / l }
}

function quatAxisAngle(axis: 'X' | 'Y' | 'Z', deg: number): Quat {
  const half = (deg * DEG) / 2
  const s = Math.sin(half)
  const c = Math.cos(half)
  return axis === 'X' ? { x: s, y: 0, z: 0, w: c } : axis === 'Y' ? { x: 0, y: s, z: 0, w: c } : { x: 0, y: 0, z: s, w: c }
}

function quatRotate(q: Quat, v: Vec3): Vec3 {
  const tx = q.y * v.z - q.z * v.y + q.w * v.x
  const ty = q.z * v.x - q.x * v.z + q.w * v.y
  const tz = q.x * v.y - q.y * v.x + q.w * v.z
  return {
    x: v.x + 2 * (q.y * tz - q.z * ty),
    y: v.y + 2 * (q.z * tx - q.x * tz),
    z: v.z + 2 * (q.x * ty - q.y * tx),
  }
}

function quatYaw(q: Quat): number {
  const f = quatRotate(q, { x: 0, y: 0, z: 1 })
  return Math.atan2(f.x, f.z)
}

function norm(v: Vec3): Vec3 {
  const l = Math.hypot(v.x, v.y, v.z)
  return l > 1e-12 ? { x: v.x / l, y: v.y / l, z: v.z / l } : { x: 0, y: 0, z: 0 }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function scale(v: Vec3, k: number): Vec3 {
  return { x: v.x * k, y: v.y * k, z: v.z * k }
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

/** 绕竖直轴旋转（右手法则，+y 向上）。 */
function rotateY(v: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c }
}

/** 两个正交基之间的旋转：Q = Bcur · Brestᵀ（基按列排：前两个轴，第三轴 = 叉乘）。 */
function basisRotation(restA: Vec3, restB: Vec3, curA: Vec3, curB: Vec3): Quat {
  const restC = cross(restA, restB)
  const curC = cross(curA, curB)
  const r00 = curA.x * restA.x + curB.x * restB.x + curC.x * restC.x
  const r01 = curA.x * restA.y + curB.x * restB.y + curC.x * restC.y
  const r02 = curA.x * restA.z + curB.x * restB.z + curC.x * restC.z
  const r10 = curA.y * restA.x + curB.y * restB.x + curC.y * restC.x
  const r11 = curA.y * restA.y + curB.y * restB.y + curC.y * restC.y
  const r12 = curA.y * restA.z + curB.y * restB.z + curC.y * restC.z
  const r20 = curA.z * restA.x + curB.z * restB.x + curC.z * restC.x
  const r21 = curA.z * restA.y + curB.z * restB.y + curC.z * restC.y
  const r22 = curA.z * restA.z + curB.z * restB.z + curC.z * restC.z
  const trace = r00 + r11 + r22
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2
    return { w: s / 4, x: (r21 - r12) / s, y: (r02 - r20) / s, z: (r10 - r01) / s }
  }
  if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2
    return { w: (r21 - r12) / s, x: s / 4, y: (r01 + r10) / s, z: (r02 + r20) / s }
  }
  if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2
    return { w: (r02 - r20) / s, x: (r01 + r10) / s, y: s / 4, z: (r12 + r21) / s }
  }
  const s = Math.sqrt(1 + r22 - r00 - r11) * 2
  return { w: (r10 - r01) / s, x: (r02 + r20) / s, y: (r12 + r21) / s, z: s / 4 }
}

// ── 骨架映射 ────────────────────────────────────────────────────────

/** 重定向用到的语义部位。 */
export const BVH_SEMANTIC_JOINTS = [
  'hips', 'chest', 'neck', 'head',
  'shoulderL', 'elbowL', 'wristL', 'handTipL', 'thumbL',
  'shoulderR', 'elbowR', 'wristR', 'handTipR', 'thumbR',
  'hipL', 'kneeL', 'ankleL', 'toeL',
  'hipR', 'kneeR', 'ankleR', 'toeR',
] as const

export type BvhSemantic = (typeof BVH_SEMANTIC_JOINTS)[number]

/** 别名表（归一化骨名：小写、去 mixamorig 前缀、去标点）。 */
const ALIASES: Record<BvhSemantic, readonly string[]> = {
  hips: ['hips', 'hip', 'pelvis', 'root'],
  chest: ['spine2', 'spine3', 'chest', 'upperchest', 'spine1'],
  neck: ['neck', 'neck1', 'neck2'],
  head: ['head', 'headtop'],
  shoulderL: ['leftarm', 'leftupperarm', 'leftshoulderjoint'],
  elbowL: ['leftforearm', 'leftlowerarm'],
  wristL: ['lefthand'],
  handTipL: ['lefthandindex1', 'lefthandmiddle1', 'leftfingertip', 'lefthandend'],
  thumbL: ['lthumb', 'lefthandthumb1', 'leftthumb1', 'leftthumb'],
  shoulderR: ['rightarm', 'rightupperarm', 'rightshoulderjoint'],
  elbowR: ['rightforearm', 'rightlowerarm'],
  wristR: ['righthand'],
  handTipR: ['righthandindex1', 'righthandmiddle1', 'rightfingertip', 'righthandend'],
  thumbR: ['rthumb', 'righthandthumb1', 'rightthumb1', 'rightthumb'],
  hipL: ['leftupleg', 'leftupperleg', 'leftthigh', 'lefthip'],
  kneeL: ['leftleg', 'leftlowerleg', 'leftshin', 'leftknee'],
  ankleL: ['leftfoot', 'leftankle'],
  toeL: ['lefttoebase', 'lefttoe', 'lefttoetip'],
  hipR: ['rightupleg', 'rightupperleg', 'rightthigh', 'righthip'],
  kneeR: ['rightleg', 'rightlowerleg', 'rightshin', 'rightknee'],
  ankleR: ['rightfoot', 'rightankle'],
  toeR: ['righttoebase', 'righttoe', 'righttoetip'],
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/^mixamorig/, '').replace(/[^a-z0-9]/g, '')
}

function byAlias(joints: BvhJoint[], aliases: readonly string[]): BvhJoint[] {
  const out: BvhJoint[] = []
  for (const j of joints) {
    if (j.kind === 'end') continue
    if (aliases.includes(normalizeName(j.name))) out.push(j)
  }
  return out
}

function chainDepth(node: BvhJoint): number {
  let d = 0
  let cur: BvhJoint | null = node.parent
  while (cur !== null) {
    d++
    cur = cur.parent
  }
  return d
}

/** 一帧的世界位姿（位置 + 朝向），按节点下标索引。 */
export interface BvhPose {
  position: Vec3[]
  rotation: Quat[]
}

/**
 * 计算第 f 帧全部节点的世界位姿。
 *
 * 局部变换：localPos = OFFSET + 位置通道；localRot = 旋转通道按文件顺序右乘。
 * 世界：pos = 父.pos + rotate(父.rot, localPos)；rot = 父.rot · localRot。
 */
export function bvhPoseAt(parsed: ParsedBvh, f: number): BvhPose {
  if (!Number.isInteger(f) || f < 0 || f >= parsed.frameCount) throw new Error(`BVH 帧下标越界：${f}`)
  const n = parsed.joints.length
  const position: Vec3[] = new Array(n)
  const rotation: Quat[] = new Array(n)
  const base = f * parsed.channelCount
  for (let j = 0; j < n; j++) {
    const joint = parsed.joints[j]
    const start = parsed.channelStart[j]
    let lx = joint.offset.x
    let ly = joint.offset.y
    let lz = joint.offset.z
    let rot: Quat = IDENTITY
    for (let c = 0; c < joint.channels.length; c++) {
      const ch = joint.channels[c]
      const v = parsed.data[base + start + c]
      if (ch === 'Xposition') lx += v
      else if (ch === 'Yposition') ly += v
      else if (ch === 'Zposition') lz += v
      else if (ch === 'Xrotation') rot = quatMul(rot, quatAxisAngle('X', v))
      else if (ch === 'Yrotation') rot = quatMul(rot, quatAxisAngle('Y', v))
      else if (ch === 'Zrotation') rot = quatMul(rot, quatAxisAngle('Z', v))
      else throw new Error(`BVH 解析失败：不支持的通道 "${ch}"（骨 ${joint.name}）`)
    }
    const local = { x: lx, y: ly, z: lz }
    const pj = parsed.parentIndex[j]
    if (pj < 0) {
      position[j] = local
      rotation[j] = rot
    } else {
      position[j] = add(position[pj], quatRotate(rotation[pj], local))
      rotation[j] = quatMul(rotation[pj], rot)
    }
  }
  return { position, rotation }
}

/** 骨名映射结果。 */
export interface BvhMapping {
  /** 语义部位 → BVH 骨名。 */
  bySemantic: Partial<Record<BvhSemantic, string>>
  /** 语义部位 → 节点下标（重定向内部用）。 */
  index: Partial<Record<BvhSemantic, number>>
  /** 缺的语义部位（重定向直接报错的依据）。 */
  missing: BvhSemantic[]
}

/** 重定向必须有的语义部位（少了就没法给出完整意图）。 */
const REQUIRED_SEMANTICS: readonly BvhSemantic[] = [
  'hips', 'head',
  'shoulderL', 'elbowL', 'wristL',
  'shoulderR', 'elbowR', 'wristR',
  'hipL', 'kneeL', 'ankleL',
  'hipR', 'kneeR', 'ankleR',
]

/**
 * BVH 骨名 → 本骨架语义部位。
 *
 * 先按别名表精确匹配（多个候选取离根最近的，避免把指骨当腕）；缺的项按结构补：
 * 腕的父亲是肘、肘的父亲是肩；膝的父亲是髋；踝的父亲是膝；趾的父亲是踝。
 */
export function mapBvhSkeleton(parsed: ParsedBvh): BvhMapping {
  const joints = parsed.joints
  const indexOf = new Map<BvhJoint, number>()
  joints.forEach((j, i) => indexOf.set(j, i))
  const bySemantic: Partial<Record<BvhSemantic, string>> = {}
  const index: Partial<Record<BvhSemantic, number>> = {}
  const set = (s: BvhSemantic, j: BvhJoint | null | undefined): void => {
    if (j === undefined || j === null || j.kind === 'end') return
    bySemantic[s] = j.name
    index[s] = indexOf.get(j)
  }
  const pickDeepest = (list: BvhJoint[]): BvhJoint | undefined => {
    if (list.length === 0) return undefined
    let best = list[0]
    let bestDepth = chainDepth(best)
    for (const j of list) {
      const d = chainDepth(j)
      if (d > bestDepth) { best = j; bestDepth = d }
    }
    return best
  }
  const pickShallowest = (list: BvhJoint[]): BvhJoint | undefined => {
    if (list.length === 0) return undefined
    let best = list[0]
    let bestDepth = chainDepth(best)
    for (const j of list) {
      const d = chainDepth(j)
      if (d < bestDepth) { best = j; bestDepth = d }
    }
    return best
  }
  const childMatching = (node: BvhJoint, pred: (nm: string) => boolean): BvhJoint | undefined => {
    for (const c of node.children) {
      if (c.kind !== 'end' && pred(normalizeName(c.name))) return c
    }
    return undefined
  }
  const descend = (node: BvhJoint, pred: (nm: string) => boolean): BvhJoint | undefined => {
    for (const c of node.children) {
      if (c.kind === 'end') continue
      if (pred(normalizeName(c.name))) return c
      const r = descend(c, pred)
      if (r !== undefined) return r
    }
    return undefined
  }

  set('hips', pickShallowest(byAlias(joints, ALIASES.hips)) ?? parsed.root)
  const head = pickDeepest(byAlias(joints, ALIASES.head))
  set('head', head)
  if (head !== undefined) {
    let anc: BvhJoint | null = head.parent
    while (anc !== null) {
      if (ALIASES.neck.includes(normalizeName(anc.name))) { set('neck', anc); break }
      anc = anc.parent
    }
    if (index.neck === undefined && head.parent !== null) set('neck', head.parent)
    const spines: BvhJoint[] = []
    anc = head.parent
    const hipsNode = index.hips === undefined ? null : joints[index.hips]
    while (anc !== null && anc !== hipsNode) {
      const n = normalizeName(anc.name)
      if (n.includes('spine') || n.includes('chest') || n.includes('torso')) spines.push(anc)
      anc = anc.parent
    }
    set('chest', pickDeepest(spines) ?? (index.neck === undefined ? undefined : joints[index.neck]?.parent))
  }

  // 腿：先找膝（名字），髋 = 膝的父亲，踝 = 膝子树里的 Foot，趾 = 踝子树里的 Toe
  for (const side of ['L', 'R'] as const) {
    const kneeAliases = side === 'L' ? ALIASES.kneeL : ALIASES.kneeR
    const ankleAliases = side === 'L' ? ALIASES.ankleL : ALIASES.ankleR
    const toeAliases = side === 'L' ? ALIASES.toeL : ALIASES.toeR
    const hipKey: BvhSemantic = side === 'L' ? 'hipL' : 'hipR'
    const kneeKey: BvhSemantic = side === 'L' ? 'kneeL' : 'kneeR'
    const ankleKey: BvhSemantic = side === 'L' ? 'ankleL' : 'ankleR'
    const toeKey: BvhSemantic = side === 'L' ? 'toeL' : 'toeR'
    let knee = pickShallowest(byAlias(joints, kneeAliases))
    if (knee === undefined) {
      const ankle0 = pickShallowest(byAlias(joints, ankleAliases))
      knee = ankle0?.parent ?? undefined
    }
    set(kneeKey, knee)
    if (knee !== undefined) {
      set(hipKey, knee.parent)
      let ankle = childMatching(knee, (nm) => ankleAliases.includes(nm))
      if (ankle === undefined) ankle = descend(knee, (nm) => nm.includes('foot') || nm.includes('ankle'))
      set(ankleKey, ankle)
      if (ankle !== undefined) {
        const toe = childMatching(ankle, (nm) => toeAliases.includes(nm)) ??
          childMatching(ankle, (nm) => nm.includes('toe'))
        set(toeKey, toe)
      }
    }
  }

  // 臂：先找肘（名字），腕 = 肘子树里的 Hand，肩 = 肘的父亲
  for (const side of ['L', 'R'] as const) {
    const wristAliases = side === 'L' ? ALIASES.wristL : ALIASES.wristR
    const elbowAliases = side === 'L' ? ALIASES.elbowL : ALIASES.elbowR
    const tipAliases = side === 'L' ? ALIASES.handTipL : ALIASES.handTipR
    const thumbAliases = side === 'L' ? ALIASES.thumbL : ALIASES.thumbR
    const shoulderKey: BvhSemantic = side === 'L' ? 'shoulderL' : 'shoulderR'
    const elbowKey: BvhSemantic = side === 'L' ? 'elbowL' : 'elbowR'
    const wristKey: BvhSemantic = side === 'L' ? 'wristL' : 'wristR'
    const tipKey: BvhSemantic = side === 'L' ? 'handTipL' : 'handTipR'
    const thumbKey: BvhSemantic = side === 'L' ? 'thumbL' : 'thumbR'
    let elbow = pickShallowest(byAlias(joints, elbowAliases))
    let wrist: BvhJoint | undefined
    if (elbow !== undefined) {
      wrist = childMatching(elbow, (nm) => wristAliases.includes(nm))
      // 有的 BVH 在肘与腕之间插一节（ForeTwist），第一层没有就直接下探一层
      if (wrist === undefined) wrist = descend(elbow, (nm) => wristAliases.includes(nm))
    } else {
      wrist = pickShallowest(byAlias(joints, wristAliases))
      elbow = wrist?.parent ?? undefined
    }
    set(elbowKey, elbow)
    set(wristKey, wrist)
    if (elbow !== undefined) set(shoulderKey, elbow.parent)
    if (wrist !== undefined) {
      set(tipKey, descend(wrist, (nm) => tipAliases.includes(nm)) ?? descend(wrist, (nm) => nm.includes('index') || nm.includes('middle')))
      set(thumbKey, descend(wrist, (nm) => thumbAliases.includes(nm)) ?? descend(wrist, (nm) => nm.includes('thumb')))
    }
  }

  const missing = REQUIRED_SEMANTICS.filter((s) => index[s] === undefined)
  return { bySemantic, index, missing }
}

// ── 身体尺寸与缩放 ──────────────────────────────────────────────────

/** 重定向需要从本模型拿的静止骨位（缺省由 BodyMetrics 近似）。 */
export interface RetargetRest {
  hips: Vec3
  hipL: Vec3
  hipR: Vec3
  shoulderL: Vec3
  shoulderR: Vec3
}

/** 由身体尺寸近似静止骨位（调用方可传精确绑定骨位覆盖）。 */
export function restFromMetrics(m: BodyMetrics): RetargetRest {
  const hipDrop = 0.024
  return {
    hips: { x: 0, y: m.hipsY, z: 0 },
    hipL: { x: m.hipHalf, y: m.hipsY - hipDrop, z: 0 },
    hipR: { x: -m.hipHalf, y: m.hipsY - hipDrop, z: 0 },
    shoulderL: { x: m.shoulderHalf, y: m.groundY + m.shoulderHeight, z: 0 },
    shoulderR: { x: -m.shoulderHalf, y: m.groundY + m.shoulderHeight, z: 0 },
  }
}

/** 一段骨链（含端点之间的全部局部 OFFSET）的总长。 */
function chainLength(a: BvhJoint, b: BvhJoint): number {
  const path: BvhJoint[] = []
  let cur: BvhJoint | null = b
  while (cur !== null && cur !== a) {
    path.push(cur)
    cur = cur.parent
  }
  path.push(a)
  path.reverse()
  let len = 0
  for (let i = 1; i < path.length; i++) {
    const o = path[i].offset
    len += Math.hypot(o.x, o.y, o.z)
  }
  return len
}

/** BVH 侧的测量（全部来自 OFFSET 与首帧，姿势无关）。 */
export interface BvhMeasurements {
  thighLen: number
  shinLen: number
  upperArmLen: number
  foreArmLen: number
  legLen: number
  armLen: number
  /** 首帧（T-pose）髋到胸的世界距离。 */
  torsoLen: number
  /** 首帧左右髋关节的横向半距。 */
  hipHalf: number
  /** 首帧左右肩关节的横向半距。 */
  shoulderHalf: number
  /** T-pose 下踝骨到脚底（趾骨）的高度。 */
  ankleHeight: number
  /** 动作帧的脚底地面高度（BVH 坐标）。 */
  floorY: number
  /** 首帧是否识别为插入的 T-pose。 */
  tPoseFirstFrame: boolean
  /** 动作起始帧（跳过 T-pose 后为 1）。 */
  actionStart: number
  /** 单侧动作帧的最低脚点（BVH 坐标）；用来判「这一侧是否真的落过地」。 */
  sideMinY: Record<'L' | 'R', number>
}

function looksLikeTPose(pose: BvhPose, idx: Partial<Record<BvhSemantic, number>>): boolean {
  const get = (s: BvhSemantic): Vec3 | null => {
    const i = idx[s]
    return i === undefined ? null : pose.position[i]
  }
  const shL = get('shoulderL')
  const wrL = get('wristL')
  const shR = get('shoulderR')
  const wrR = get('wristR')
  if (shL === null || wrL === null || shR === null || wrR === null) return false
  const dL = sub(wrL, shL)
  const dR = sub(wrR, shR)
  const lenL = Math.hypot(dL.x, dL.y, dL.z)
  const lenR = Math.hypot(dR.x, dR.y, dR.z)
  if (lenL < 1e-6 || lenR < 1e-6) return false
  const horizontal = Math.abs(dL.x) > lenL * 0.75 && Math.abs(dR.x) > lenR * 0.75
  const level = Math.abs(dL.y) < lenL * 0.2 && Math.abs(dR.y) < lenR * 0.2
  return horizontal && level
}

/**
 * 量 BVH 侧尺寸、找地面、识别插入的 T-pose。
 *
 * 地面口径：动作帧里两侧「趾骨」与「踝骨 − T-pose 踝高」的最低点。CMU 转换版
 * 每个文件最前面插了一帧 T-pose（双臂水平、脚尖触地），它不是动作的一部分，
 * 这里按几何特征识别后跳过（不靠文件名 / 帧数假设）。
 */
export function analyzeBvh(parsed: ParsedBvh, mapping: BvhMapping): BvhMeasurements {
  if (mapping.missing.length > 0) {
    throw new Error(`BVH 缺语义关节：${mapping.missing.join(', ')}（骨名映射不全，无法重定向）`)
  }
  const idx = mapping.index
  const first = bvhPoseAt(parsed, 0)
  const tPoseFirstFrame = parsed.frameCount > 1 && looksLikeTPose(first, idx)
  const actionStart = tPoseFirstFrame ? 1 : 0
  const jointOf = (s: BvhSemantic): BvhJoint => {
    const i = idx[s]
    if (i === undefined) throw new Error(`BVH 缺语义关节：${s}`)
    return parsed.joints[i]
  }
  const thighLen = chainLength(jointOf('hipL'), jointOf('kneeL'))
  const shinLen = chainLength(jointOf('kneeL'), jointOf('ankleL'))
  const upperArmLen = chainLength(jointOf('shoulderL'), jointOf('elbowL'))
  const foreArmLen = chainLength(jointOf('elbowL'), jointOf('wristL'))
  const restHipL = first.position[idx.hipL!]
  const restHipR = first.position[idx.hipR!]
  const restShL = first.position[idx.shoulderL!]
  const restShR = first.position[idx.shoulderR!]
  const restHips = first.position[idx.hips!]
  const restChest = first.position[idx.chest!]
  const restAnkle = first.position[idx.ankleL!]
  const restToe = first.position[idx.toeL ?? idx.ankleL!]
  const ankleHeight = Math.max(0, restAnkle.y - restToe.y)
  const torsoLen = Math.hypot(restChest.x - restHips.x, restChest.y - restHips.y, restChest.z - restHips.z)

  let floorY = Infinity
  const sideMinY: Record<'L' | 'R', number> = { L: Infinity, R: Infinity }
  for (let f = actionStart; f < parsed.frameCount; f++) {
    const pose = bvhPoseAt(parsed, f)
    for (const side of ['L', 'R'] as const) {
      const toe = pose.position[idx[side === 'L' ? 'toeL' : 'toeR'] ?? idx[side === 'L' ? 'ankleL' : 'ankleR']!]
      const ankle = pose.position[idx[side === 'L' ? 'ankleL' : 'ankleR']!]
      const low = Math.min(toe.y, ankle.y - ankleHeight)
      sideMinY[side] = Math.min(sideMinY[side], low)
      floorY = Math.min(floorY, low)
    }
  }
  if (!Number.isFinite(floorY)) floorY = restToe.y
  if (!Number.isFinite(sideMinY.L)) sideMinY.L = floorY
  if (!Number.isFinite(sideMinY.R)) sideMinY.R = floorY

  return {
    thighLen,
    shinLen,
    upperArmLen,
    foreArmLen,
    legLen: thighLen + shinLen,
    armLen: upperArmLen + foreArmLen,
    torsoLen: Math.max(torsoLen, 1e-6),
    hipHalf: Math.abs(restHipL.x - restHipR.x) / 2,
    shoulderHalf: Math.abs(restShL.x - restShR.x) / 2,
    ankleHeight,
    floorY,
    tPoseFirstFrame,
    actionStart,
    sideMinY,
  }
}

// ── 重定向 ──────────────────────────────────────────────────────────

/** 接触段（动作帧下标，含两端）。 */
export interface BvhContactSegment {
  side: 'Left' | 'Right'
  /** 起始帧（动作帧下标，0 = 首个动作帧）。 */
  start: number
  /** 结束帧。 */
  end: number
  /** 平足核心帧区间（钉在这一段；空段不会出现在接触表里）。 */
  coreStart: number
  coreEnd: number
  /** 段内最大的脚底离地（米）。 */
  maxClearanceM: number
  /** 核心区踝位（模型空间，米）。 */
  pin: Vec3
}

/** 片段来源与诊断（写进 IntentClip，门禁与调试可读）。 */
export interface BvhClipSource {
  /** 源帧率。 */
  fps: number
  /** 源动作帧数（不含 T-pose）。 */
  frameCount: number
  /** 每帧时长（秒）。 */
  frameTime: number
  /** 首帧是否是跳过的 T-pose。 */
  skippedTPose: boolean
  /** 地面高度（BVH 坐标）。 */
  floorY: number
  /** 骨长缩放（腿 / 臂 / 躯干）。 */
  scales: { leg: number; arm: number; torso: number }
  /** 语义部位 → BVH 骨名（汇报与调试用）。 */
  mapping: Partial<Record<BvhSemantic, string>>
  /** 各侧接触段。 */
  contacts: Record<'Left' | 'Right', BvhContactSegment[]>
  /** 质心轨迹（逐源帧，模型空间，米）：`comAccel` 就是它的稳健差分；诊断与门禁用。 */
  com: TrackPoint[]
  /**
   * 质心口径：`kinematic` = 重定向几何按人体测量学占比加权的运动学质心（重定向的缺省）；
   * `solver` = 求解器逐帧落定后量出来的质心（`applySolvedCom` 换的）。
   */
  comSource?: 'kinematic' | 'solver'
  /** 换口径前的那条运动学质心轨迹（`applySolvedCom` 首次调用时存下；`clearSolvedCom` 还原用）。 */
  comKinematic?: TrackPoint[]
  /** 质心加速度里被中值滤波判成跳变的帧（钉地锚切换等；诊断用）。 */
  comAccelJumpFrames: number[]
  /** 骨盆轨迹的动态一致性修正（ZMP 落进支撑多边形）的诊断；没跑修正时为 undefined。 */
  zmp?: {
    /** 外层迭代轮数。 */
    passes: number
    /** 修正**前**（原始片段）ZMP 落出支撑多边形的帧数（片段层运动学口径）。 */
    negativeInitial: number
    /** 修正**后**（实际落地的质心轨迹）ZMP 落出的帧数。 */
    negativeActual: number
    /** 修正前 / 后的最小裕度（米，负 = 落出）。 */
    minMarginInitialM: number
    minMarginActualM: number
    /** 根位水平修正量的最大值（米；最后一次修正）。 */
    maxDeltaM: number
    /** 逐帧根位水平修正量（米；最后一次修正）。 */
    delta: PlanarPoint[]
  }
}

/** 意图片段（clips.ts 的 Clip + 动捕来源诊断）。 */
export interface IntentClip extends Clip {
  /** 源帧率。 */
  fps: number
  /** 源动作帧数（keyframes 可能是抽样后的子集）。 */
  frameCount: number
  /** 每源帧的时刻（秒，从 0 起）。 */
  frameTimes: number[]
  source: BvhClipSource
}

export interface BvhContactOptions {
  /** 进入接触的脚底离地阈值（米）。 */
  enterM?: number
  /** 退出接触的阈值（米，必须大于 enterM）。 */
  exitM?: number
  /** 接触帧的脚底水平速度上限（米/秒），高于它不判接触（防止低空掠过）。 */
  maxSpeedMps?: number
  /**
   * 平足核心的足倾阈值（度，默认 20）：足的世界仰角偏离静息不超过它。
   *
   * ⚠ 是**世界系**的足仰角，不是踝的解剖角：踝角随膝屈曲变，支撑期膝一弯就会把
   * 「脚掌一直平放」的帧误判成不平（walk 实测把右脚核心从 118 帧砍到 77 帧）。
   */
  flatPitchDeg?: number
  /** 最短接触段（帧）；短于它的段丢弃。 */
  minFrames?: number
  /** 允许合并的段间空隙（帧）。 */
  mergeGapFrames?: number
  /** 单侧「认为落过地」的最大抬高（米）：该侧最低点比全局地面高超过它，就只保留
   *  滚动帧、不做钉地（另一条腿悬着的姿势不会被强行拉下地）。 */
  plantLiftM?: number
  /**
   * 核心帧（钉地）的最大离地（米，默认 0.02）：核心帧必须「又平又贴地」。
   *
   * 钉地会把脚踝目标钉到「地面 + 踝高」，所以离地 h 的帧一旦进了核心，摆动腿就被
   * 硬拽下 h。接触段本身是滞回的（进入 4cm / 退出 5.5cm），阈值必须比进入阈值更紧。
   */
  coreClearanceM?: number
  /**
   * 钉点过渡帧数（默认 8）：核心前后各这么多帧把踝目标在自由轨迹与钉点之间过渡。
   * 太小（≤2）会让可达域修正量在核心边界跳变（根位单帧跳 5~7cm）。
   */
  pinBlendFrames?: number
  /**
   * 可达域基线改用「绕钉点的圆弧」逐帧下沉量（默认 false = 常数基线）。量过之前只在实验里开。
   */
  reachArc?: boolean
  /**
   * 悬停判据：脚几乎不动（水平速度 ≤ hoverSpeedMps，默认 0.2 m/s）连续 hoverMinFrames
   * 帧（默认 12 = 100ms）、高度不变（离散 ≤ 1.5cm）且离标定地面不超过 hoverMaxM
   * （默认 8cm），就判成**站在局部地面上**（地面标定误差 / 小台阶），按该高度重算离地。
   *
   * 实测（walk 右脚 f206..f266）：整只脚悬在标定地面上方 4.5cm 一动不动 0.5 秒，
   * 接触检测因为 4cm 的进入阈值全程没认出来 ⇒ 这 0.5 秒既不钉地也没有可达域约束，
   * 根位在 f209 / f256 两次跳变。故意抬着不动的脚通常高于 8cm，不会被误判。
   */
  hoverSpeedMps?: number
  hoverMaxM?: number
  hoverMinFrames?: number
}

export interface RetargetOptions {
  /** 本模型身体尺寸（从绑定姿态量出来的 BodyMetrics）。 */
  metrics: BodyMetrics
  /** 片段 id。 */
  id: string
  /** 片段显示名。 */
  name: string
  /** 是否循环（默认 false）。 */
  loop?: boolean
  /** 每 N 个源帧抽一个关键帧（默认 1 = 逐帧）。 */
  keyframeStride?: number
  /** 根轨迹策略：keep（默认，保留水平位移）/ inPlace（去掉水平位移，脚会像跑步机滑动）。 */
  rootMotion?: 'keep' | 'inPlace'
  /** 低通半宽（帧，默认 2 = 5 抽头二项式；0 = 不过滤）。 */
  smoothRadius?: number
  /** 接触检测参数。 */
  contact?: BvhContactOptions
  /** 本模型精确静止骨位（缺省用 restFromMetrics 近似）。 */
  rest?: RetargetRest
  /** 是否跳过首帧 T-pose（默认 true；关掉只用于对照）。 */
  skipLeadingTPose?: boolean
  /**
   * 骨盆轨迹的动态一致性修正（issue 010 Phase 5 余项；默认开）。
   *
   * 只对**位移型**动作（根位平均速度 ≥ 0.3 m/s：走 / 跑）生效 —— 原地动作的质心本来就
   * 站在支撑多边形里，判据走静态平衡。
   */
  zmp?: {
    /**
     * 骨盆轨迹的动态一致性修正（ZMP 落进支撑多边形）。**默认关**：实测只在小幅改善片段层
     * 落出帧的同时把 walk 的根位单帧步长顶到连续性门限边上（30.4 / 30.7mm），多轮还会让
     * run 变差（见 issue 010「量过又撤回」一节）。要试就显式开。
     */
    enabled?: boolean
    /** 支撑多边形内缩（米，默认 0.02）。 */
    insetM?: number
    /** 外层轮数（默认 2）。 */
    passes?: number
    /** 约束提前量（帧，默认 0）。 */
    lookahead?: number
    /** 修正量逐帧步长上限（米，默认 0.004）。 */
    maxStepM?: number
  }
  /**
   * 单脚支撑多边形相对踝目标的尺寸（米；默认取本模型求解器实测多边形的最小包络）：
   * 脚跟向后 / 脚尖向前 / 半宽。脚掌翘起超过 10° 的滚动帧另用 pitched*。
   */
  footprint?: {
    backM?: number; forwardM?: number; halfWidthM?: number
    pitchedBackM?: number; pitchedForwardM?: number
    /** 提踵时前掌多边形从跖趾球到趾尖的长度（米）。 */
    toeLenM?: number
    /** 跖趾球离地不超过这么多就算「趾还在面上」（米）。 */
    toeContactM?: number
  }
}

const SIDE_OF: Record<'L' | 'R', 'Left' | 'Right'> = { L: 'Left', R: 'Right' }

/** 5 抽头二项式低通（[1,4,6,4,1]/16），只平滑自由段内部。 */
function smoothVectors(points: Vec3[], pinned: boolean[], radius: number): Vec3[] {
  if (radius <= 0) return points.map((p) => ({ ...p }))
  const out: Vec3[] = points.map((p) => ({ ...p }))
  const n = points.length
  const kernel = radius >= 2 ? [1, 4, 6, 4, 1] : [1, 2, 1]
  const half = (kernel.length - 1) / 2
  const weight = kernel.reduce((a, b) => a + b, 0)
  for (let i = 0; i < n; i++) {
    if (pinned[i]) continue
    let ok = true
    for (let k = -half; k <= half; k++) {
      const j = i + k
      if (j < 0 || j >= n || pinned[j]) { ok = false; break }
    }
    if (!ok) continue
    const acc = { x: 0, y: 0, z: 0 }
    for (let k = -half; k <= half; k++) {
      const p = points[i + k]
      const w = kernel[k + half]
      acc.x += p.x * w
      acc.y += p.y * w
      acc.z += p.z * w
    }
    out[i] = { x: acc.x / weight, y: acc.y / weight, z: acc.z / weight }
  }
  return out
}

function smoothScalars(values: number[], pinned: boolean[], radius: number): number[] {
  if (radius <= 0) return [...values]
  const out = [...values]
  const n = values.length
  const kernel = radius >= 2 ? [1, 4, 6, 4, 1] : [1, 2, 1]
  const half = (kernel.length - 1) / 2
  const weight = kernel.reduce((a, b) => a + b, 0)
  for (let i = 0; i < n; i++) {
    if (pinned[i]) continue
    let ok = true
    for (let k = -half; k <= half; k++) {
      const j = i + k
      if (j < 0 || j >= n || pinned[j]) { ok = false; break }
    }
    if (!ok) continue
    let acc = 0
    for (let k = -half; k <= half; k++) acc += values[i + k] * kernel[k + half]
    out[i] = acc / weight
  }
  return out
}

function smoothstep(u: number): number {
  const x = Math.min(1, Math.max(0, u))
  return x * x * (3 - 2 * x)
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

/** 绕单位轴旋转（罗德里格斯公式）。 */
function rotateAround(v: Vec3, axis: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const k = dot(axis, v) * (1 - c)
  return {
    x: v.x * c + (axis.y * v.z - axis.z * v.y) * s + axis.x * k,
    y: v.y * c + (axis.z * v.x - axis.x * v.z) * s + axis.y * k,
    z: v.z * c + (axis.x * v.y - axis.y * v.x) * s + axis.z * k,
  }
}

/** 中位数（确定性：排序后取中）。 */
function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** 单帧的原始量（BVH 世界系）。 */
interface RawFrame {
  hips: Vec3
  chest: Vec3
  head: Vec3
  pelvisYaw: number
  hip: Record<'L' | 'R', Vec3>
  knee: Record<'L' | 'R', Vec3>
  ankle: Record<'L' | 'R', Vec3>
  toe: Record<'L' | 'R', Vec3>
  shoulder: Record<'L' | 'R', Vec3>
  elbow: Record<'L' | 'R', Vec3>
  wrist: Record<'L' | 'R', Vec3>
  tip: Record<'L' | 'R', Vec3>
  thumb: Record<'L' | 'R', Vec3>
  /** 手骨（腕）的世界朝向。 */
  handQuat: Record<'L' | 'R', Quat>
  /** 脚型角（度，正 = 跖屈 / 脚尖朝下），已减掉首帧静息角。踝的解剖角，喂 pitchDeg。 */
  pitch: Record<'L' | 'R', number>
  /** 足的世界仰角相对静息的偏差（度，正 = 脚尖比静息更朝上）：判「脚掌放平」用。 */
  tilt: Record<'L' | 'R', number>
  /** 脚底最低点离地（米，已按腿长缩放；相对全局地面）= min(趾, 跟)。 */
  clearance: Record<'L' | 'R', number>
  /** 脚**尖**离地（米，已缩放）。 */
  toeClearance: Record<'L' | 'R', number>
  /** 脚**跟**离地（米，已缩放；跟 = 踝 − T-pose 踝高，即脚掌放平时踝离地面的高度）。 */
  heelClearance: Record<'L' | 'R', number>
  /** 脚踝水平速度（米/秒，已缩放）。 */
  speed: Record<'L' | 'R', number>
}

/**
 * 足的世界仰角（度，正 = 脚尖朝上）：足向量（踝 → 趾）与水平面的夹角。
 *
 * 「脚掌放平」的判据用它，**不用**踝的解剖角（signedPitch）：踝角是相对小腿的，
 * 支撑期膝一屈、小腿前倾，踝角就跟着变（walk 实测小腿中位前倾 22°），哪怕脚掌一直
 * 平放在地上。仰角是**世界系**量，与膝无关；绕竖直轴的朝向（toModel 的 yaw）也不影响它。
 */
function footElevationDeg(ankle: Vec3, toe: Vec3): number {
  const f = sub(toe, ankle)
  const len = Math.hypot(f.x, f.y, f.z)
  return len < 1e-9 ? 0 : (Math.asin(clamp(f.y / len, -1, 1)) * 180) / Math.PI
}

/**
 * 小腿与脚之间的带符号夹角（绕给定的**侧向轴**，单位弧度；正 = 跖屈 / 脚尖朝下）。
 *
 * ⚠ 必须显式给侧向轴，不能写死 +x：绕哪根轴量，决定了这个角是「踝的屈伸」还是
 *   「踝屈伸 + 足内外翻的混合」。早先两个调用点都隐含用 BVH 世界的 +x，于是当演员
 *   起手朝向与 T-pose 差很多时（141 号挥手实测差 136°），量到的是绕一根几乎垂直于
 *   足侧向的轴的角，598 个脚关键帧全部被夹到 +50° 跖屈上限（脚趾一路朝下）。
 *   现在：静息角用 T-pose 自己的侧向轴（由髋间距定，不假设 T-pose 面向 +z），
 *   动作帧用**模型系**的 +x（模型约定 x+ = 角色左手侧，与 PoseTargets.pitchDeg 同口径）。
 */
function signedPitch(knee: Vec3, ankle: Vec3, toe: Vec3, lateral: Vec3): number {
  const shin = norm(sub(ankle, knee))
  const foot = norm(sub(toe, ankle))
  return Math.atan2(dot(cross(shin, foot), lateral), dot(shin, foot))
}

/**
 * BVH → 意图片段。
 *
 * 产出 `IntentClip`：`keyframes` 是 `ClipKeyframe`（t + PoseTargets），时长等于
 * （动作帧数 − 1）× 帧时长；`frameTimes` / `frameCount` 保留源帧网格，`source`
 * 保留映射表、缩放、地面与接触段（门禁与调试用）。
 */
export function retargetBvh(parsed: ParsedBvh, opts: RetargetOptions): IntentClip {
  const m = opts.metrics
  const mapping = mapBvhSkeleton(parsed)
  const meas = analyzeBvh(parsed, mapping)
  const idx = mapping.index
  const actionStart = opts.skipLeadingTPose === false ? 0 : meas.actionStart
  const n = parsed.frameCount - actionStart
  if (n < 1) throw new Error('BVH 重定向失败：动作帧为空')
  const fps = 1 / parsed.frameTime
  const rest = opts.rest ?? restFromMetrics(m)
  const scaleLeg = (m.thighLen + m.shinLen) / Math.max(meas.legLen, 1e-9)
  const scaleArm = m.armLen / Math.max(meas.armLen, 1e-9)
  const scaleTorso = m.torsoLen / Math.max(meas.torsoLen, 1e-9)
  const cfg = {
    enterM: opts.contact?.enterM ?? 0.04,
    exitM: opts.contact?.exitM ?? 0.055,
    maxSpeedMps: opts.contact?.maxSpeedMps ?? 1.2,
    minFrames: opts.contact?.minFrames ?? 3,
    flatPitchDeg: opts.contact?.flatPitchDeg ?? 20,
    mergeGapFrames: opts.contact?.mergeGapFrames ?? 3,
    plantLiftM: opts.contact?.plantLiftM ?? 0.12,
    coreClearanceM: opts.contact?.coreClearanceM ?? 0.04,
    hoverSpeedMps: opts.contact?.hoverSpeedMps ?? 0.2,
    hoverMaxM: opts.contact?.hoverMaxM ?? 0.08,
    hoverMinFrames: opts.contact?.hoverMinFrames ?? 12,
  }
  if (!(cfg.exitM > cfg.enterM)) throw new Error('BVH 重定向：接触退出阈值必须大于进入阈值')

  const restPose = bvhPoseAt(parsed, 0)
  const restHips = restPose.position[idx.hips!]
  const restChest = restPose.position[idx.chest!]

  // 模型系朝向：取**首个动作帧**（跳过 T-pose 之后那一帧）的左髋方向转到 +x。
  // 不能用 T-pose 定朝向：CMU 转换版插的 T-pose 面向 +z，而演员起手时的真实朝向
  // 可能差 130° 以上（141 号挥手起手时背对 T-pose，实测 −136°），拿 T-pose 定朝向
  // 会让整个人在模型里转向（挥手的手跑到身后）。T-pose 只用来量骨长与踝高。
  const firstAction = bvhPoseAt(parsed, actionStart)
  const actionHipL = firstAction.position[idx.hipL!]
  const actionHipR = firstAction.position[idx.hipR!]
  const restYaw = quatYaw(firstAction.rotation[idx.hips!])
  const leftBvh = norm({ x: actionHipL.x - actionHipR.x, y: 0, z: actionHipL.z - actionHipR.z })
  const yawToModel = Math.PI / 2 - Math.atan2(leftBvh.x, leftBvh.z)
  // rotateY(v, θ) 是绕 +y 的右手正转（x' = x·cosθ + z·sinθ）：要把 left 从 φ 转到
  // π/2，θ = π/2 − φ 直接加。符号写反时若 φ 恰好 π/2 看不出差别，而 141 号起手
  // 朝向斜 45°，会把整个人镜像 271°（挥手的手跑到身后、躯干穿深 111mm）。
  const toModel = (v: Vec3): Vec3 => rotateY(v, yawToModel)

  const restTorsoLeft = toModel(leftBvh)
  const restTorsoUp = norm(toModel(sub(restChest, restHips)))
  const restHipOffset: Record<'L' | 'R', Vec3> = {
    L: sub(rest.hipL, rest.hips),
    R: sub(rest.hipR, rest.hips),
  }
  const restShoulderOffset: Record<'L' | 'R', Vec3> = {
    L: sub(rest.shoulderL, rest.hips),
    R: sub(rest.shoulderR, rest.hips),
  }
  // T-pose 的侧向轴：角色左手方向（髋间距），不假设 T-pose 一定面向 +z。
  const restLeft = norm({
    x: restPose.position[idx.hipL!].x - restPose.position[idx.hipR!].x,
    y: 0,
    z: restPose.position[idx.hipL!].z - restPose.position[idx.hipR!].z,
  })
  const restPitch: Record<'L' | 'R', number> = {
    L: signedPitch(restPose.position[idx.kneeL!], restPose.position[idx.ankleL!], restPose.position[idx.toeL ?? idx.ankleL!], restLeft),
    R: signedPitch(restPose.position[idx.kneeR!], restPose.position[idx.ankleR!], restPose.position[idx.toeR ?? idx.ankleR!], restLeft),
  }
  /** 模型系的侧向轴（x+ = 角色左手侧），与 PoseTargets.pitchDeg 同口径。 */
  const MODEL_LEFT: Vec3 = { x: 1, y: 0, z: 0 }
  /** T-pose 的足仰角（度）：脚掌放平时的基准（骨架的静息足朝向）。 */
  const restElevation: Record<'L' | 'R', number> = {
    L: footElevationDeg(restPose.position[idx.ankleL!], restPose.position[idx.toeL ?? idx.ankleL!]),
    R: footElevationDeg(restPose.position[idx.ankleR!], restPose.position[idx.toeR ?? idx.ankleR!]),
  }

  // 手部朝向的**增量重定向**：在 T-pose 里把手骨的朝向记下来，把「指尖朝前、掌面
  // 法向」存成**手骨局部**向量；每帧用当前手骨的世界旋转还原，再整体转到本模型
  // 的 A-pose 静息手系。为什么不用「食指 × 拇指」叉乘：CMU 的 LThumb 只有一根短
  // 骨（offset 落在掌宽方向），摆臂时它会与食指方向接近平行，叉乘退化成 0（实测
  // run 的胸前摆臂有 3 帧退化，掌面法向回落到常量、腕被拧进胸侧 22mm）。
  const modelHandRest: Record<'L' | 'R', { forward: Vec3; side: Vec3 }> = {
    L: { forward: norm({ x: 0.28341158947387984, y: -0.6309405015326374, z: 0.7222132333858423 }), side: norm({ x: 0.6647710090933667, y: -0.41353844905778475, z: -0.6221458483505848 }) },
    R: { forward: norm({ x: -0.28341158947387984, y: -0.6309405015326374, z: 0.7222132333858423 }), side: norm({ x: 0.6647710090933667, y: 0.41353844905778475, z: 0.6221458483505848 }) },
  }
  const handLocal: Record<'L' | 'R', { forward: Vec3; side: Vec3; normal: Vec3 } | null> = { L: null, R: null }
  for (const side of ['L', 'R'] as const) {
    const handIdx = idx[side === 'L' ? 'wristL' : 'wristR']
    const tipIdx = idx[side === 'L' ? 'handTipL' : 'handTipR']
    const thumbIdx = idx[side === 'L' ? 'thumbL' : 'thumbR']
    if (handIdx === undefined || tipIdx === undefined) continue
    const w = restPose.position[handIdx]
    const f = norm(sub(restPose.position[tipIdx], w))
    let n: Vec3 | null = null
    if (thumbIdx !== undefined) {
      const t = norm(sub(restPose.position[thumbIdx], w))
      const c = cross(f, t)
      if (Math.hypot(c.x, c.y, c.z) > 0.05) n = norm(scale(c, side === 'L' ? 1 : -1))
    }
    // 叉乘退化时退回「竖直线 × 指尖」：T-pose 的掌心朝下，竖直叉积就是掌面法向
    if (n === null) n = norm(cross({ x: 0, y: 1, z: 0 }, f))
    const sideVec = norm(cross(n, f))
    const inv = quatInv(restPose.rotation[handIdx])
    handLocal[side] = {
      forward: quatRotate(inv, f),
      side: quatRotate(inv, sideVec),
      normal: quatRotate(inv, n),
    }
  }

  // 原始帧
  const raw: RawFrame[] = []
  for (let f = actionStart; f < parsed.frameCount; f++) {
    const pose = bvhPoseAt(parsed, f)
    const p = (s: BvhSemantic): Vec3 => {
      const i = idx[s]
      if (i === undefined) throw new Error(`BVH 缺语义关节：${s}`)
      return pose.position[i]
    }
    const optional = (s: BvhSemantic, fallback: BvhSemantic): Vec3 => {
      const i = idx[s]
      return i === undefined ? p(fallback) : pose.position[i]
    }
    const hip: Record<'L' | 'R', Vec3> = { L: p('hipL'), R: p('hipR') }
    const knee = { L: p('kneeL'), R: p('kneeR') }
    const ankle = { L: p('ankleL'), R: p('ankleR') }
    const toe = { L: optional('toeL', 'ankleL'), R: optional('toeR', 'ankleR') }
    const curYaw = quatYaw(pose.rotation[idx.hips!])
    let dYaw = curYaw - restYaw
    while (dYaw > Math.PI) dYaw -= Math.PI * 2
    while (dYaw < -Math.PI) dYaw += Math.PI * 2
    // 动作帧的脚型角在**模型系**里量（toModel 之后绕模型 +x），静息角在 T-pose 自己的
    // 系里量（绕 restLeft）：两边都是「绕角色自己的侧向轴」，与演员起手朝向无关。
    const pitch: Record<'L' | 'R', number> = {
      L: (signedPitch(toModel(knee.L), toModel(ankle.L), toModel(toe.L), MODEL_LEFT) - restPitch.L) / DEG,
      R: (signedPitch(toModel(knee.R), toModel(ankle.R), toModel(toe.R), MODEL_LEFT) - restPitch.R) / DEG,
    }
    const toeClearance: Record<'L' | 'R', number> = {
      L: (toe.L.y - meas.floorY) * scaleLeg,
      R: (toe.R.y - meas.floorY) * scaleLeg,
    }
    const heelClearance: Record<'L' | 'R', number> = {
      L: (ankle.L.y - meas.ankleHeight - meas.floorY) * scaleLeg,
      R: (ankle.R.y - meas.ankleHeight - meas.floorY) * scaleLeg,
    }
    const clearance: Record<'L' | 'R', number> = {
      L: Math.min(toeClearance.L, heelClearance.L),
      R: Math.min(toeClearance.R, heelClearance.R),
    }
    const tilt: Record<'L' | 'R', number> = {
      L: footElevationDeg(ankle.L, toe.L) - restElevation.L,
      R: footElevationDeg(ankle.R, toe.R) - restElevation.R,
    }
    raw.push({
      hips: p('hips'),
      chest: p('chest'),
      head: p('head'),
      pelvisYaw: dYaw,
      hip,
      knee,
      ankle,
      toe,
      shoulder: { L: p('shoulderL'), R: p('shoulderR') },
      elbow: { L: p('elbowL'), R: p('elbowR') },
      wrist: { L: p('wristL'), R: p('wristR') },
      tip: { L: optional('handTipL', 'wristL'), R: optional('handTipR', 'wristR') },
      thumb: { L: optional('thumbL', 'wristL'), R: optional('thumbR', 'wristR') },
      handQuat: { L: pose.rotation[idx.wristL!], R: pose.rotation[idx.wristR!] },
      pitch,
      tilt,
      clearance,
      toeClearance,
      heelClearance,
      speed: { L: 0, R: 0 },
    })
  }
  for (const side of ['L', 'R'] as const) {
    const ankles = raw.map((r) => r.ankle[side])
    for (let i = 0; i < n; i++) {
      const a = ankles[Math.max(0, i - 1)]
      const b = ankles[Math.min(n - 1, i + 1)]
      const span = Math.min(n - 1, i + 1) - Math.max(0, i - 1)
      const dt = parsed.frameTime * span
      raw[i].speed[side] = span > 0 ? Math.hypot(b.x - a.x, b.z - a.z) * scaleLeg / Math.max(dt, 1e-9) : 0
    }
  }

  // 单侧是否真的落过地：该侧最低点距全局地面不超过 plantLiftM；否则不做钉地
  const plantable: Record<'L' | 'R', boolean> = {
    L: Math.abs(meas.sideMinY.L - meas.floorY) * scaleLeg <= cfg.plantLiftM,
    R: Math.abs(meas.sideMinY.R - meas.floorY) * scaleLeg <= cfg.plantLiftM,
  }

  // 悬停 → 局部地面偏移（见 BvhContactOptions.hoverSpeedMps 的说明）
  const HOVER_PAD = 20
  const localFloor: Record<'L' | 'R', number[]> = { L: new Array(n).fill(0), R: new Array(n).fill(0) }
  for (const side of ['L', 'R'] as const) {
    let runStart = -1
    for (let i = 0; i <= n; i++) {
      const still = i < n && raw[i]!.speed[side] <= cfg.hoverSpeedMps
      if (still && runStart < 0) runStart = i
      if (!still && runStart >= 0) {
        const end = i - 1
        const from = runStart
        runStart = -1
        if (end - from + 1 < cfg.hoverMinFrames) continue
        const sorted = raw.slice(from, end + 1).map((r) => r.clearance[side]).sort((a, b) => a - b)
        const med = sorted[sorted.length >> 1]!
        const spread = sorted[sorted.length - 1]! - sorted[0]!
        if (med < 0.005 || med > cfg.hoverMaxM || spread > 0.015) continue
        for (let k = Math.max(0, from - HOVER_PAD); k <= Math.min(n - 1, end + HOVER_PAD); k++) {
          localFloor[side][k] = med
        }
      }
    }
  }
  /** 离地（按局部地面修正后的值）：接触检测全部走这个口径。 */
  const clearanceAt = (side: 'L' | 'R', i: number): number => raw[i]!.clearance[side] - localFloor[side][i]!
  // 接触检测（滞回 + 合并 + 短段丢弃 + 平足核心）
  const contacts: Record<'Left' | 'Right', BvhContactSegment[]> = { Left: [], Right: [] }
  /** 钉地段（核心帧，脚位固定）。 */
  const pinned: Record<'L' | 'R', boolean[]> = { L: new Array(n).fill(false), R: new Array(n).fill(false) }
  /** 接触段（含滚动帧，用来声明平衡模式）。 */
  const contactFrames: Record<'L' | 'R', boolean[]> = { L: new Array(n).fill(false), R: new Array(n).fill(false) }
  for (const side of ['L', 'R'] as const) {
    if (!plantable[side]) continue
    const mask: boolean[] = new Array(n).fill(false)
    let inContact = false
    for (let i = 0; i < n; i++) {
      if (!inContact) {
        if (clearanceAt(side, i) <= cfg.enterM && raw[i]!.speed[side] <= cfg.maxSpeedMps) inContact = true
      } else if (clearanceAt(side, i) > cfg.exitM) {
        inContact = false
      }
      mask[i] = inContact
    }
    const segments: Array<{ start: number; end: number }> = []
    let start = -1
    for (let i = 0; i < n; i++) {
      if (mask[i] && start < 0) start = i
      if (!mask[i] && start >= 0) {
        segments.push({ start, end: i - 1 })
        start = -1
      }
    }
    if (start >= 0) segments.push({ start, end: n - 1 })
    const merged: Array<{ start: number; end: number }> = []
    for (const seg of segments) {
      const last = merged[merged.length - 1]
      if (last !== undefined && seg.start - last.end - 1 <= cfg.mergeGapFrames) last.end = seg.end
      else merged.push({ ...seg })
    }
    for (const seg of merged) {
      if (seg.end - seg.start + 1 < cfg.minFrames) continue
      let maxClear = 0
      for (let i = seg.start; i <= seg.end; i++) maxClear = Math.max(maxClear, clearanceAt(side, i))
      // 核心帧（钉地）= 接触段里「离地 ≤ coreClearanceM」**且**「脚掌放平（|tilt| ≤
      // flatPitchDeg，tilt = 足的世界仰角相对静息的偏差）」的**最长连续**区间。
      //
      // ⚠ 离地这条是 2026-12-10 补的：接触段是滞回的（进入 4cm / 退出 5.5cm），只看
      //   pitch 会把段尾那些脚还悬在 4~5.5cm 的帧也钉到地面，摆动腿被硬拽下来
      //   （实测 walk 修前 33 帧核心帧离地 > 4cm，最大 54.9mm）。
      // ⚠ 连续这条也是补的：早先取「首个到最后一个平足帧」之间的**整段**，中间夹着
      //   的悬空帧一并被钉（141 号左脚实测夹着 54 帧离地 > 4cm，最大 45.7mm）。
      //   coreClearanceM 默认取进入阈值 4cm（必须 ≤ enterM，否则等于没约束）。
      const coreIdx: number[] = []
      for (let i = seg.start; i <= seg.end; i++) {
        if (clearanceAt(side, i) <= cfg.coreClearanceM) coreIdx.push(i)
      }
      const flatIdx = coreIdx.filter((i) => Math.abs(raw[i].tilt[side]) <= cfg.flatPitchDeg)
      let coreStart: number
      let coreEnd: number
      if (flatIdx.length > 0) {
        coreStart = flatIdx[0]
        coreEnd = flatIdx[0]
        let bestLen = 1
        let runStart = flatIdx[0]
        for (let k = 0; k < flatIdx.length; k++) {
          const isLast = k === flatIdx.length - 1
          if (isLast || flatIdx[k + 1] !== flatIdx[k] + 1) {
            const len = flatIdx[k] - runStart + 1
            if (len > bestLen) { bestLen = len; coreStart = runStart; coreEnd = flatIdx[k] }
            if (!isLast) runStart = flatIdx[k + 1]
          }
        }
      } else {
        // 没有「又平又贴地」的帧：钉**最贴地**的那一帧。核心帧的 pitch 会被置空
        // （求解器按世界水平摆脚），所以 pitch 大小无所谓，离地高度才有所谓。
        let bestI = seg.start
        for (let i = seg.start; i <= seg.end; i++) {
          if (clearanceAt(side, i) < clearanceAt(side, bestI)) bestI = i
        }
        coreStart = bestI
        coreEnd = bestI
      }
      // 锚：核心区**相对髋骨偏移**的中位数（BVH 骨架整体平移不参与），按腿长缩放到
      // 本模型后挂到本模型根位锚上。为什么取中位数而不取起始帧：钉在段首时，髋在
      // 整段里向前走的距离全部变成腿的额外伸展（walk 实测段内髋走 0.83m，模型腿
      // 只有 0.80m）⇒ 段尾目标超出可达域、求解器只能把脚拉回来（实测脚滑 172mm）。
      // 取中位数 = 钉子落在段中部，两侧各承担一半步幅（walk 半段 ~0.4m，可达 ✓）。
      const relX = raw.slice(coreStart, coreEnd + 1).map((r) => r.ankle[side].x - r.hips.x)
      const relZ = raw.slice(coreStart, coreEnd + 1).map((r) => r.ankle[side].z - r.hips.z)
      const pinLocal = toModel({ x: median(relX), y: 0, z: median(relZ) })
      // 锚的**参照系**是轨迹本身，不是绑定位：取核心中点的自由根位作锚，
      // 脚就钉在「它真正落地的那一段轨迹」上。锚到绑定位（z≈0）会让整段动作
      // 的脚都堆在原点，身体走出去时腿被拉直（实测段尾超可达 37cm）。
      const mid = Math.floor((coreStart + coreEnd) / 2)
      const anchorRoot = add(rest.hips, scale(toModel(sub(raw[mid].hips, restHips)), scaleLeg))
      const anchorX = anchorRoot.x
      const anchorZ = anchorRoot.z
      const pin = {
        x: anchorX + pinLocal.x * scaleLeg,
        y: m.groundY + m.ankleHeight,
        z: anchorZ + pinLocal.z * scaleLeg,
      }
      for (let i = coreStart; i <= coreEnd; i++) pinned[side][i] = true
      for (let i = seg.start; i <= seg.end; i++) contactFrames[side][i] = true
      contacts[SIDE_OF[side]].push({
        side: SIDE_OF[side],
        start: seg.start,
        end: seg.end,
        coreStart,
        coreEnd,
        maxClearanceM: maxClear,
        pin,
      })
    }
  }

  // 自由轨迹（未钉地）：根位取 BVH 髋位相对首帧的位移（按腿长缩放），脚踝取
  // 根位 + 缩放后的「踝 − 髋」相对偏移。为什么不用逐段骨长重建：BVH 的髋位与
  // 踝位是同一棵树上的两段，直接搬相对偏移 = 保留动捕的关节几何，又自动落在模型
  // 可达域内（BVH 腿长与模型腿长按比例缩放）。
  const freeRoot: Vec3[] = []
  const freeAnkle: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  /** BVH 趾关节（跖趾球）的模型空间轨迹（未钉地、未平滑；脚掌前掌支撑多边形按它定位）。 */
  const freeToe: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const wristPos: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const upperDir: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const handForward: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const handNormal: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const headPos: Vec3[] = []
  const yaws: number[] = []
  /** 肩位（模型空间）与 BVH 膝位（模型空间；只当膝的 pole 用，钉地后要重解膝）。 */
  const shoulderTrack: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const kneePoleTrack: Record<'L' | 'R', Vec3[]> = { L: [], R: [] }
  const fallbackNormal: Record<'L' | 'R', Vec3> = {
    L: norm({ x: -0.55, y: -0.65, z: -0.52 }),
    R: norm({ x: 0.55, y: -0.65, z: -0.52 }),
  }
  for (const r of raw) {
    const rootDelta = scale(toModel(sub(r.hips, restHips)), scaleLeg)
    const root = add(rest.hips, rootDelta)
    freeRoot.push(root)
    yaws.push(r.pelvisYaw)
    const torsoLeft = norm(toModel(sub(r.hip.L, r.hip.R)))
    const torsoUp = norm(toModel(sub(r.chest, r.hips)))
    const qTorso = basisRotation(restTorsoLeft, restTorsoUp, torsoLeft, torsoUp)
    const shoulder: Record<'L' | 'R', Vec3> = {
      L: add(root, quatRotate(qTorso, restShoulderOffset.L)),
      R: add(root, quatRotate(qTorso, restShoulderOffset.R)),
    }
    shoulderTrack.L.push(shoulder.L)
    shoulderTrack.R.push(shoulder.R)
    kneePoleTrack.L.push(add(root, scale(toModel(sub(r.knee.L, r.hips)), scaleLeg)))
    kneePoleTrack.R.push(add(root, scale(toModel(sub(r.knee.R, r.hips)), scaleLeg)))
    for (const side of ['L', 'R'] as const) {
      const ankleRel = scale(toModel(sub(r.ankle[side], r.hips)), scaleLeg)
      freeAnkle[side].push(add(root, ankleRel))
      freeToe[side].push(add(root, scale(toModel(sub(r.toe[side], r.hips)), scaleLeg)))
      let upperRaw = norm(toModel(sub(r.elbow[side], r.shoulder[side])))
      const foreRaw = norm(toModel(sub(r.wrist[side], r.elbow[side])))
      // 腕目标锚在**本模型自己的肩**上（下面 wristW = shoulder + wristRel），手臂向量
      // 按臂长比缩放。
      //
      // ⚠ 早先写的是 root + scaleArm·(BVH 髋→肩) + scaleArm·(BVH 肩→腕)：髋到肩是
      //   **躯干**尺寸却按**臂长比**缩放，肩位被带偏（实测 walk 的 686 个手目标里 98%
      //   超出模型臂长，平均超 117mm，求解器把肘锁到 178° 伸直）。`shoulder` 这个
      //   变量当时算出来了却没用上（迁移没做完）。按臂长比缩放后 |wristRel| ≤ 模型臂长，
      //   腕目标必然落在可达域内 ✓。
      let wristRel = scale(toModel(sub(r.wrist[side], r.shoulder[side])), scaleArm)
      // 肘位外偏：CMU 的摆臂肘贴肋，本模型胸廓更厚，照搬会让上臂扭转段插进胸侧
      // （run 的胸前摆臂实测 22mm）。把**上臂方向提示**（求解器的 pole）绕躯干
      // 前向轴外旋，肘甩到外侧、手仍落在动捕位置。
      //   · 只对手在**躯干高度带**里时生效（髋下 8cm 到肩上 40cm）：举过头顶的
      //     手臂超出带外，外旋反而把肘扭到背后；
      //   · 摆动方向对称：前摆 16°、后摆 12°（前摆时胸骨在腕的正前方，净空更大）；
      //   · 乘 torsoBandK 渐变，带边帧间连续。
      //
      // ⚠ 判据必须量**重定向后**的手高。早先量的是**源数据**的手高
      //   （r.wrist.y − r.hips.y）：CMU 被试的臂相对本模型更长，源里手在髋下 19.6cm，
      //   映射到模型后手其实在髋上 3.8cm。判据与实际摆位完全脱节 —— walk 整条后摆臂
      //   （实测插进躯干 16.5mm 的帧 92 / 340）band 全是 0，外偏规则一次都没生效。
      const hRelArm = shoulder[side].y + wristRel.y - root.y
      const torsoBandK = smoothstep((hRelArm + 0.08) / 0.12) * (1 - smoothstep((hRelArm - 0.40) / 0.15))
      if (torsoBandK > 0) {
        // 躯干的**前向轴** = 左 × 上。
        //
        // ⚠ 早先这里写的是 `norm(toModel(sub(r.chest, r.hips)))`，那是髋→胸的**竖直**
        //   轴，不是前向轴。于是「绕前向轴外展 12°/16°」实际是**绕竖直轴转了 12°/16°**：
        //   手臂垂着时水平分量很小，转出来的横向分量只有 sin12° × 0.2 ≈ 0.04（实测
        //   帧 92 右臂：转满 30°，横向分量才从 −0.057 爬到 +0.050），肘根本甩不出去；
        //   同一处用 fwd 判「前摆 / 后摆」的 `swing` 也恒等于上臂的竖直分量（≈ −0.9），
        //   永远落在「后摆 12°」那一档。整条规则等于没生效。
        const fwd = norm(cross(torsoLeft, torsoUp))
        // 外旋方向不靠「左 + 右 −」的符号约定，直接取**让横向分量变大**的那一侧。
        const outward = (v: Vec3): number => (side === 'L' ? 1 : -1) * dot(v, torsoLeft)
        const sgn = outward(rotateAround(upperRaw, fwd, DEG)) > outward(upperRaw) ? 1 : -1
        const swing = upperRaw.x * fwd.x + upperRaw.z * fwd.z
        const abduct = (swing < 0 ? 12 : 16) * torsoBandK
        upperRaw = norm(rotateAround(upperRaw, fwd, abduct * DEG * sgn))
        // ── 肘的横向净空（整条手臂外展，按需算角度）──────────────────────────
        // 上面那档固定角度只转 pole。手臂**近乎伸直**时（走路后摆），求解器的 swivel
        // 几乎不起作用：肘被肩与腕两头钉在连线上，pole 转了肘也不动。实测 walk 帧 92
        // 右臂：pole 已外展 12°，解出来的上臂横向分量仍只有 0.01，上臂扭转段插进
        // 躯干 16.5mm（门禁 12mm）。
        //
        // 所以再按「肘横 ≥ 肩半宽 + 上臂半径 + 余量」算一个**最小外展角**，并且把
        // **上臂与前臂一起**绕躯干前向轴转过去（只转上臂、腕不动的话，伸直的手臂
        // 还是那条线）。二分求最小角（确定性），上限 ELBOW_ABDUCT_MAX_DEG。
        // 只在**上臂朝下**时生效（hangK）：抬起来的手臂（挥手）本来就不贴胸侧。
        const hangK = smoothstep((-upperRaw.y - 0.10) / 0.30)
        const need = ELBOW_CLEAR_M / m.upperArmLen
        if (hangK > 0 && outward(upperRaw) < need) {
          const reach = (deg: number): number => outward(rotateAround(upperRaw, fwd, deg * DEG * sgn))
          let lo = 0
          let hi = ELBOW_ABDUCT_MAX_DEG
          if (reach(hi) > outward(upperRaw)) {
            for (let k = 0; k < 20; k++) {
              const mid = (lo + hi) / 2
              if (reach(mid) >= need) hi = mid
              else lo = mid
            }
          }
          // 权重只跟**上臂是否朝下**（hangK）走，不乘手高的 torsoBandK：净空这件事
          // 只看上臂贴不贴躯干，垂着的手臂手本来就在带外（实测帧 92 右臂 band 0.71，
          // 乘上去等于把 29% 的净空让掉）。hangK 本身是 smoothstep，帧间连续 ✓。
          const extra = hi * hangK
          if (extra > 0) {
            upperRaw = norm(rotateAround(upperRaw, fwd, extra * DEG * sgn))
            wristRel = rotateAround(wristRel, fwd, extra * DEG * sgn)
          }
        }
      }
      // 手部朝向（主要用食指-拇指的**实时**方向，T-pose 手系只做兜底）：
      // 指尖方向取「腕 → 食指根」，掌心法向取「食指方向 × 拇指方向」（左右旋向
      // 不同取反）。两者叉乘接近平行时（摆臂时拇指骨与食指几乎同向，实测 3 帧
      // 退化）回落到 T-pose 手系的旋转增量。
      const handIdx = idx[side === 'L' ? 'wristL' : 'wristR']!
      const tipDir = norm(toModel(sub(r.tip[side], r.wrist[side])))
      const thumbDir = norm(toModel(sub(r.thumb[side], r.wrist[side])))
      let forward = Math.hypot(tipDir.x, tipDir.y, tipDir.z) > 1e-9 ? tipDir : foreRaw
      const sign = side === 'L' ? 1 : -1
      const crossNT = cross(forward, thumbDir)
      // 退化时用 T-pose 手系的旋转增量（确定性、无状态）；上一版是「保持上一帧」，
      // 那个方案在恢复帧仍会跳（前值落后一帧的旋转），实测抖动 51~77°/帧。
      // ⚠ 别把这个变量叫 raw：外层的 `raw`（逐帧原始数据）会被它遮蔽。
      const crossLen = Math.hypot(crossNT.x, crossNT.y, crossNT.z)
      const crossDir = crossLen > 0.25 ? norm(scale(crossNT, sign)) : null
      let normal: Vec3
      if (crossDir !== null) {
        normal = crossDir
      } else {
        const local = handLocal[side]
        if (local === null) {
          normal = fallbackNormal[side]
        } else {
          const nWorld = norm(quatRotate(r.handQuat[side], local.normal))
          const fRest = norm(quatRotate(restPose.rotation[handIdx], local.forward))
          const sRest = norm(quatRotate(restPose.rotation[handIdx], local.side))
          const qAlign = basisRotation(fRest, sRest, modelHandRest[side].forward, modelHandRest[side].side)
          normal = norm(quatRotate(qAlign, nWorld))
        }
      }
      upperDir[side].push(upperRaw)
      handForward[side].push(forward)
      handNormal[side].push(normal)
      // 垂手外移（targets.ts 的垂手规则同源，按手腕高度 smoothstep 渐变）：
      //   · 手垂在髋附近（跑步摆臂的中段）：外移 5cm，掌/拇指不戳大腿；
      //   · 手在胸高/前方（快跑的高摆臂）：外移 1.5cm，肘自然贴身。
      // 两段合用一个连续函数：以「手腕高过髋」为自变量，−0.05m 以下满额 5cm，
      // +0.25m 以上 1.5cm，中间 smoothstep。硬切换会让帧间目标跳变（实测 69°/帧）。
      // 垂臂外移（targets.ts 的垂手规则同源）：判据是**上臂是否朝下**（upper.y
      // 小于 −0.5），不是手腕高度。走路摆臂（手在髋边）与跑步摆臂（上臂垂直、
      // 前臂水平前伸、手在髋上 7cm）都算垂臂，整条手臂外移 9cm，掌 / 拇指 / 上臂
      // 扭转段才不会戳进大腿与胸侧；举臂（挥手）时 upper.y 转正，外移自然归零。
      // 用 smoothstep 渐变而不是布尔切换（硬切换实测帧间抖动 69°/帧）。
      const armDownK = smoothstep((-upperRaw.y - 0.05) / 0.35)
      const outward = 0.090 * armDownK
      const latSign = side === 'L' ? 1 : -1
      const wristW = add(shoulder[side], wristRel)
      wristW.x += latSign * outward * Math.cos(r.pelvisYaw)
      wristW.z -= latSign * outward * Math.sin(r.pelvisYaw)
      // 胸前摆臂的横向净空：跑者手摆在胸线（离中线 1~2cm）时本模型更宽的胸廓
      // 会挡住前臂（链穿深 18~24mm）。真人跑者手不跨中线（「手摆到胸线」）：
      // 垂臂的横向净空（targets.ts 的垂手规则同源）：上臂朝下时，腕轴沿径向离
      // 身体中线的距离不得小于「肩半宽 + 5cm」（16.8cm ⇒ 21.8cm）。为什么是 5cm：
      // 上臂自己的半径 ~4cm，手臂轴压到胸廓半径以内就等于把上臂整段塞进胸侧
      //（run 的胸前摆臂实测 19mm）。力度随 armDownK 渐变（举臂时归零，帧间连续）。
      // 只在「手在身前或体侧」时加（dz = 手 − 髋）；手臂向后甩的段落不加，
      // 否则腕会被推到身后（与「摆臂不左右横甩」的语义冲突）。
      if (armDownK > 0) {
        const latMin = m.shoulderHalf + 0.050
        // 腕的横向量以**身体中线**（root）为基准：上臂轴的横向位置决定它压不压胸廓，
        // 而胸廓的对称轴就是身体中线（以肩为圆心会把「手在肩正下方」也算成横向 0，
        // 于是每次都外推 21.8cm，walk 反而变差）。
        const dx = wristW.x - root.x
        const dz = wristW.z - root.z
        const r = Math.hypot(dx, dz)
        if (r < latMin) {
          const k = r < 1e-6 ? 0 : latMin / r
          wristW.x = root.x + dx * (1 + (k - 1) * armDownK)
          wristW.z = root.z + dz * (1 + (k - 1) * armDownK)
        }
      }
      wristPos[side].push(wristW)
    }
    const headDir = norm(toModel(sub(r.head, r.hips)))
    headPos.push(add(root, scale(headDir, m.torsoLen * 1.15)))
  }

  // 抖动清理（接触核心帧不参与；其它帧用 5 抽头低通）
  const radius = opts.smoothRadius ?? 2
  const anyPin = raw.map((_, i) => pinned.L[i] || pinned.R[i])
  const headS = smoothVectors(headPos, anyPin, radius)
  for (const side of ['L', 'R'] as const) {
    freeAnkle[side] = smoothVectors(freeAnkle[side], pinned[side], radius)
    wristPos[side] = smoothVectors(wristPos[side], anyPin, radius)
    upperDir[side] = smoothVectors(upperDir[side], anyPin, radius).map(norm)
    handForward[side] = smoothVectors(handForward[side], anyPin, radius).map(norm)
    handNormal[side] = smoothVectors(handNormal[side], anyPin, radius).map((v) => {
      const nv = norm(v)
      return Math.hypot(nv.x, nv.y, nv.z) > 1e-9 ? nv : fallbackNormal[side]
    })
  }
  const pitchS: Record<'L' | 'R', number[]> = {
    L: smoothScalars(raw.map((r) => r.pitch.L), pinned.L, radius),
    R: smoothScalars(raw.map((r) => r.pitch.R), pinned.R, radius),
  }

  // 脚接触：核心帧把踝位钉在 pin（y = 地面 + 踝高），pitch 置空（求解器按世界水平
  // 摆脚）；核心前后各 alpha 帧 smoothstep 过渡回自由轨迹。
  //
  // 根位：始终跟随自由轨迹（BVH 的髋位本来就在钉点上方），钉地只改踝目标。这样
  // 钉地段内脚的目标固定、髋的目标照 BVH 走，腿的弯直由求解器解（CMU 的髋位与
  // 钉点本来就是一对可达的几何），再由下面的可达域投影兜住超伸。
  const pinOut: Record<'L' | 'R', Array<Vec3 | null>> = {
    L: new Array(n).fill(null),
    R: new Array(n).fill(null),
  }
  const pitchOut: Record<'L' | 'R', Array<number | undefined>> = {
    L: pitchS.L.map((v) => clamp(v, -40, 50)),
    R: pitchS.R.map((v) => clamp(v, -40, 50)),
  }
  // 过渡帧数：核心前后各 alpha 帧把踝目标在「自由轨迹」与「钉点」之间 smoothstep 过渡。
  //
  // ⚠ 早先是 2 帧。2 帧的过渡让**可达域修正量**在核心边界上跳变：修正量是钉地脚位置
  // 的连续函数，踝目标 2 帧内从自由位置跳到钉点，修正量就跟着 2 帧内从 0 跳到 7~10cm
  // （实测根位 54.6 / 69.7mm 的单帧跳变）。过渡拉长到 8 帧后，踝目标连续穿过可达球面，
  // 修正量跟着连续起来。
  const alpha = Math.max(1, Math.floor(opts.contact?.pinBlendFrames ?? 8))
  /**
   * 可达域投影用的钉点与权重（与踝目标的过渡同一条 smoothstep）：
   * 核心帧 w = 1；核心前后 alpha 帧 w 从 1 平滑降到 ≈0。
   *
   * ⚠ 投影必须按**钉点**算、再乘 w，不能按「过渡中的踝目标」算：过渡中的踝目标在
   * 摆动期会相对髋快速移动，一旦穿过可达球面，修正量就在一帧内从 0 跳到几厘米
   * （walk 实测 f130 根位单帧 61.4mm）。
   */
  const pinProj: Record<'L' | 'R', Array<{ pin: Vec3; w: number } | null>> = {
    L: new Array(n).fill(null),
    R: new Array(n).fill(null),
  }
  /** 钉点权重（核心帧 1、过渡帧 smoothstep、自由帧 0）：动态一致性修正按「1 − w」平移踝目标。 */
  const pinW: Record<'L' | 'R', number[]> = { L: new Array(n).fill(0), R: new Array(n).fill(0) }
  for (const side of ['L', 'R'] as const) {
    for (const seg of contacts[SIDE_OF[side]]) {
      const pin = seg.pin
      for (let i = seg.coreStart; i <= seg.coreEnd; i++) {
        pinOut[side][i] = pin
        pitchOut[side][i] = undefined
        pinProj[side][i] = { pin, w: 1 }
        pinW[side][i] = 1
      }
      // 提踵（核心帧按真实踝抬升量抬高钉点 + 带 BVH 的踝俯仰角）**试过一轮，没采纳**
      // （2026-12-13）：run 的 ZMP 负帧 70/86 → 16/86，但 walk 的 p10 从 −176mm 退到
      // −324mm —— 投影不再钳住骨盆之后，支撑末期质心跑到脚尖前方 9cm 以外（真人在
      // 这一刻质心只领先踝 15~20cm，靠骨盆旋转与趾关节蹬地补上）。两头不能兼顾就先
      // 回到平脚钉地，根因与数据记在 issue 010 的 Phase 5 余项一节。
      const fromPin = (i: number, k: number, edge: number): void => {
        const u = smoothstep((alpha - k + 1) / (alpha + 1))
        const free = freeAnkle[side][i]
        // 过渡的端点是**核心边界那一帧实际的钉点**（核心帧可能带提踵抬升），不是平脚钉点：
        // 用平脚钉点过渡会在核心边界上凭空多出一次「提踵高度」的竖直跳变。
        const edgePin = pinOut[side][edge] ?? pin
        pinOut[side][i] = add(scale(free, 1 - u), scale(edgePin, u))
        pitchOut[side][i] = undefined
        pinProj[side][i] = { pin: edgePin, w: u }
        pinW[side][i] = u
      }
      for (let k = 1; k <= alpha; k++) {
        const i = seg.coreStart - k
        if (i < 0) break
        fromPin(i, k, seg.coreStart)
      }
      for (let k = 1; k <= alpha; k++) {
        const i = seg.coreEnd + k
        if (i >= n) break
        fromPin(i, k, seg.coreEnd)
      }
    }
  }

  // 根位：自由轨迹 + **可达域投影**。钉地段的脚在世界坐标里钉死，而 BVH 的髋位
  // 在整个支撑期里向前走了整整一个步幅（walk 实测 0.83m），本模型腿长只有 0.80m
  // ⇒ 段尾的「髋 → 钉点」超出可达域，求解器只能把脚从钉点拉回来（实测 172mm）。
  // 修法：逐帧把根位沿「钉点 → 根」方向拉回到 0.97 倍腿长以内（两脚交替各投影
  // 一遍，固定 3 轮迭代、固定顺序 ⇒ 确定性）。代价是骨盆的前进被压到「步幅的一半
  // 左右」，这正是真人的骨盆轨迹（脚落地时身体还没过脚，脚把身体拉过去的是步幅
  // 的一半，另一半由下一步接上）。未钉地时不动。
  const yawS = smoothScalars(yaws, anyPin, radius)
  const rootFree = smoothVectors(freeRoot, anyPin, radius)
  /** 逐帧可达域投影：把根位沿「髋 → 钉点」方向拉回 0.97 倍腿长以内（修正量按钉点权重 w 缩放）。 */
  const projectReach = (from: Vec3[]): Vec3[] => {
    const out = from.map((p) => ({ ...p }))
    const reach = 0.97 * (m.thighLen + m.shinLen)
    for (let i = 0; i < n; i++) {
      for (let round = 0; round < 3; round++) {
        for (const side of ['L', 'R'] as const) {
          const pp = pinProj[side][i]
          if (pp === null) continue
          const yaw = yawS[i]
          const hipOffset = rotateY(restHipOffset[side], yaw)
          const hip = add(out[i]!, hipOffset)
          const d = sub(hip, pp.pin)
          const dist = Math.hypot(d.x, d.y, d.z)
          if (dist <= reach || dist < 1e-9) continue
          // 把髋沿 髋→脚 方向落到球面上：root -= w·(d - d̂·reach)
          // w 是这一帧该脚的钉点权重（核心帧 1，过渡帧 smoothstep 降到 ≈0），所以
          // 修正量随踝目标一起连续地长出来 / 收回去。
          const target = add(pp.pin, scale(d, reach / dist))
          out[i] = sub(out[i]!, scale(sub(hip, target), pp.w))
        }
      }
    }
    return out
  }
  // 硬修正量在钉地段的边界上是**开关式**的：自由根位（BVH 髋位按腿长缩放）比「钉地脚
  // 可达」的高度高 10cm 量级（walk 实测 0.944 vs 0.847），钉地一结束修正量瞬间归零，
  // 根位一帧跳 9.7cm（实测 13 帧跳变，最大 80.9mm/帧，正常步长 8.7mm/帧）。
  //
  // 修法两步：
  //   ① **基线下沉**：先投影一遍量出修正量的中位竖直分量，并进自由轨迹当基线
  //      （修正量几乎恒为负；并进基线后段外的斜坡只需覆盖半幅，否则每次支撑结束骨盆
  //      都要在 8 帧内弹起 10cm，实测 3.6cm/帧 = 4.3 m/s 的竖直速度）；
  //   ② 从下沉后的基线**重新投影**（修正量按钉点权重 w 缩放）：核心帧 w = 1（可达域
  //      严格成立 ⇒ 脚不滑），过渡帧 w 平滑降到 ≈0，无钉帧 = 基线。
  const reachFirst = projectReach(rootFree)
  const corrYs = reachFirst
    .map((p, i) => sub(p, rootFree[i]!).y)
    .filter((_, i) => (pinProj.L[i] !== null || pinProj.R[i] !== null) && Math.abs(sub(reachFirst[i]!, rootFree[i]!).y) > 1e-4)
  const baseDrop = corrYs.length > 0 ? median(corrYs) : 0
  /**
   * 逐帧基线（`contact.reachArc`）：让髋落到「绕钉点的圆弧」上所需的下沉量。
   *
   * 常数基线只吃掉中位那部分，支撑两端仍要靠钳制把骨盆往下拉 5~7cm，再在 8 帧里弹回去。
   * 圆弧基线按**每一帧**的需求算（髋高 − √(可达半径² − 水平距离²)），支撑两端的骨盆自然
   * 压低、支撑中点自然抬高，整段是一条光滑曲线，钳制几乎不再动作。
   */
  const arcBaseline = (): number[] => {
    const reach = 0.97 * (m.thighLen + m.shinLen)
    const need: Array<number | null> = new Array(n).fill(null)
    for (let i = 0; i < n; i++) {
      let best = -Infinity
      for (const side of ['L', 'R'] as const) {
        const pp = pinProj[side][i]
        if (pp === null) continue
        const hip = add(rootFree[i]!, rotateY(restHipOffset[side], yawS[i]!))
        const x = Math.hypot(hip.x - pp.pin.x, hip.z - pp.pin.z)
        if (x >= reach) continue
        // 按钉点权重缩放：脚还没钉实（过渡帧）时「假如钉在这儿要沉多少」没有意义，
        // 而且离得越远需求越大（实测过渡首帧需求冲到 30cm，根位单帧 43mm）。
        const drop = (hip.y - pp.pin.y - Math.sqrt(reach * reach - x * x)) * pp.w
        if (drop > best) best = drop
      }
      need[i] = best > -Infinity ? Math.max(0, best) : null
    }
    const out = new Array<number>(n).fill(0)
    const first = need.findIndex((v) => v !== null)
    if (first < 0) return out
    // 没有钉点的帧（腾空 / 片段首尾）：两侧最近的「需求」之间线性过渡，首尾保持端值。
    for (let j = 0; j <= first; j++) out[j] = need[first]!
    let prev = first
    for (let i = first + 1; i < n; i++) {
      if (need[i] === null) continue
      const a = need[prev]!
      const b = need[i]!
      for (let j = prev + 1; j < i; j++) out[j] = a + ((b - a) * (j - prev)) / (i - prev)
      out[i] = b
      prev = i
    }
    for (let j = prev + 1; j < n; j++) out[j] = need[prev]!
    // 轻度低通（两遍 [1,2,1]）：钉点出现 / 消失那一帧的需求是台阶，圆一下角。
    let cur = out
    for (let pass = 0; pass < 2; pass++) {
      const next = [...cur]
      for (let i = 0; i < n; i++) {
        const a = cur[Math.max(0, i - 1)]!
        const b = cur[i]!
        const c = cur[Math.min(n - 1, i + 1)]!
        next[i] = (a + 2 * b + c) / 4
      }
      cur = next
    }
    return cur
  }
  const arcDrop = opts.contact?.reachArc ? arcBaseline() : null
  let rootS = projectReach(
    arcDrop !== null
      ? rootFree.map((p, i) => ({ x: p.x, y: p.y - arcDrop[i]!, z: p.z }))
      : rootFree.map((p) => ({ x: p.x, y: p.y + baseDrop, z: p.z })),
  )

  // 地面钳制：脚踝目标永远不低于「地面 + 踝高」（脚底不穿地）。自由帧里 BVH 的
  // 踝可能略低于该高度（转换数据的标定误差），钳一下只影响几毫米的摆动腿。
  const ankleFloor = m.groundY + m.ankleHeight
  const buildAnkleOut = (): Record<'L' | 'R', Vec3[]> => {
    const out: Record<'L' | 'R', Vec3[]> = {
      L: freeAnkle.L.map((p, i) => ({ ...(pinOut.L[i] ?? p) })),
      R: freeAnkle.R.map((p, i) => ({ ...(pinOut.R[i] ?? p) })),
    }
    for (const side of ['L', 'R'] as const) {
      for (let i = 0; i < n; i++) {
        if (out[side][i].y < ankleFloor) out[side][i] = { ...out[side][i], y: ankleFloor }
      }
    }
    return out
  }
  let ankleOut = buildAnkleOut()

  // inPlace：**整帧平移**（根 / 脚 / 手 / 头一起减去该帧根位的水平分量）。
  //
  // ⚠ 早先只把根位归零（`rootS[i] = { x: 0, y, z: 0 }`），末端目标仍是 BVH 的绝对
  //   坐标：walk 的脚与根水平距 3.44m（模型腿长 0.78m），整条腿被拉成一条直线，
  //   手臂同理。整帧平移保持全部相对几何（髋 → 钉点可达性、钉地段不滑），于是
  //   脚像在跑步机上：支撑期脚相对身体向后滑，摆动期向前摆回来 ✓。
  //   注意 `source.contacts[].pin` 仍是**平移前**的世界坐标（诊断用），目标里才是
  //   平移后的值。
  if (opts.rootMotion === 'inPlace') {
    for (let i = 0; i < n; i++) {
      const sx = rootS[i].x
      const sz = rootS[i].z
      rootS[i] = { x: 0, y: rootS[i].y, z: 0 }
      for (const side of ['L', 'R'] as const) {
        ankleOut[side][i] = { x: ankleOut[side][i].x - sx, y: ankleOut[side][i].y, z: ankleOut[side][i].z - sz }
        wristPos[side][i] = { x: wristPos[side][i].x - sx, y: wristPos[side][i].y, z: wristPos[side][i].z - sz }
        shoulderTrack[side][i] = { x: shoulderTrack[side][i].x - sx, y: shoulderTrack[side][i].y, z: shoulderTrack[side][i].z - sz }
        kneePoleTrack[side][i] = { x: kneePoleTrack[side][i].x - sx, y: kneePoleTrack[side][i].y, z: kneePoleTrack[side][i].z - sz }
      }
      headS[i] = { x: headS[i].x - sx, y: headS[i].y, z: headS[i].z - sz }
    }
  }

  // 运动学质心轨迹（片段层的估计，不依赖求解器）。
  //
  // 上一批的加速度取**骨盆根位**的二阶差分：根 ≠ 质心（摆臂摆腿让质心相对骨盆以步频
  // 来回摆），而且可达域投影在钉地核心的首尾帧开关，根位一帧跳几毫米到一两厘米
  // （120fps 下 1mm = 14 m/s²）。这里按人体测量学占比（Winter）把**重定向后的几何**
  // 加权成质心：躯干（骨盆 → 两肩中点）、头（肩中点 → 头）、上臂 / 前臂 / 手
  // （肩 → 肘 → 腕，肘由声明式上臂方向给出）、大腿 / 小腿 / 足（髋 → 膝 → 踝，
  // 膝按两骨 IK 解，pole 取 BVH 的膝位 —— 钉地后踝位变了，膝必须重解）。
  //
  // 与求解器的质心口径（`MASS_SEGMENTS` 的段质心 = 骨对中点 × 体积质量）不完全相同，
  // 但加速度只取决于**变化量**，占比口径的差别只是各段权重的微调。
  const kneeFrom = (hip: Vec3, ankle: Vec3, pole: Vec3): Vec3 => {
    const d = sub(ankle, hip)
    const raw = Math.hypot(d.x, d.y, d.z)
    const dist = Math.min(Math.max(raw, 1e-6), (m.thighLen + m.shinLen) * 0.999)
    const dir = scale(d, 1 / Math.max(raw, 1e-9))
    const along = (m.thighLen * m.thighLen - m.shinLen * m.shinLen + dist * dist) / (2 * dist)
    const h = Math.sqrt(Math.max(0, m.thighLen * m.thighLen - along * along))
    const proj = dot(pole, dir)
    let perp = sub(pole, scale(dir, proj))
    if (Math.hypot(perp.x, perp.y, perp.z) < 1e-6) perp = { x: 0, y: 0, z: 1 }
    perp = norm(perp)
    return add(add(hip, scale(dir, along)), scale(perp, h))
  }
  const midOf = (a: Vec3, b: Vec3): Vec3 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 })
  const comOf = (): TrackPoint[] => rootS.map((root, i) => {
    const chest = midOf(shoulderTrack.L[i]!, shoulderTrack.R[i]!)
    const segs: Array<{ p: Vec3; m: number }> = [
      { p: midOf(root, chest), m: 0.467 },
      { p: midOf(chest, headS[i]!), m: 0.081 },
    ]
    for (const side of ['L', 'R'] as const) {
      const sh = shoulderTrack[side][i]!
      const el = add(sh, scale(upperDir[side][i]!, m.upperArmLen))
      const wr = wristPos[side][i]!
      const hip = add(root, rotateY(restHipOffset[side], yawS[i]!))
      const an = ankleOut[side][i]!
      const kn = kneeFrom(hip, an, kneePoleTrack[side][i]!)
      segs.push(
        { p: midOf(sh, el), m: 0.028 }, { p: midOf(el, wr), m: 0.022 }, { p: wr, m: 0.006 },
        { p: midOf(hip, kn), m: 0.1 }, { p: midOf(kn, an), m: 0.0465 }, { p: an, m: 0.0145 },
      )
    }
    let total = 0
    const com = { x: 0, y: 0, z: 0 }
    for (const seg of segs) {
      com.x += seg.p.x * seg.m
      com.y += seg.p.y * seg.m
      com.z += seg.p.z * seg.m
      total += seg.m
    }
    return { x: com.x / total, y: com.y / total, z: com.z / total }
  })

  let comTrack = comOf()

  // 组装意图
  // 质心加速度：取**运动学质心轨迹**的稳健差分（gait.ts：中值滤波抹掉钉地锚切换处的
  // 跳变，再低通、再差分、最后按 8 m/s² 封顶）。
  // 上一批量的是骨盆根位（低通 + ±6 帧窗口二阶差分），实测 walk 的 ZMP 裕度长尾
  // p10 −335mm —— 根 ≠ 质心，且根位在钉地锚切换处有跳变。
  // 根位平均速度（m/s）：判「位移型动作」用（时长按动作帧计）。
  const rootPath = rootS.slice(1).reduce((acc, p, k) => acc + Math.hypot(p.x - rootS[k].x, p.z - rootS[k].z), 0)
  const meanRootSpeed = rootPath / Math.max(1e-6, (n - 1) * parsed.frameTime)

  /** 组装逐帧意图（n 帧，顺序同帧号）；`accel` 是各帧的质心水平加速度（动态平衡帧才写）。 */
  const assembleTargets = (accel: TrackPoint[]): PoseTargets[] => {
    const targets: PoseTargets[] = []
    for (let i = 0; i < n; i++) {
      const eff: PoseTargets['effectors'] = {
        handL: { pos: wristPos.L[i], forward: handForward.L[i], normal: handNormal.L[i], upperDir: upperDir.L[i] },
        handR: { pos: wristPos.R[i], forward: handForward.R[i], normal: handNormal.R[i], upperDir: upperDir.R[i] },
        footL: pitchOut.L[i] === undefined ? { pos: ankleOut.L[i] } : { pos: ankleOut.L[i], pitchDeg: pitchOut.L[i]! },
        footR: pitchOut.R[i] === undefined ? { pos: ankleOut.R[i] } : { pos: ankleOut.R[i], pitchDeg: pitchOut.R[i]! },
      }
      const t: PoseTargets = { root: rootS[i], effectors: eff, head: headS[i] }
      if (Math.abs(yawS[i]) > 1e-4) t.pelvis = { yawDeg: yawS[i] / DEG }
      // 平衡模式：只要有一只脚在接触段（含滚动帧），就声明静态平衡，让求解器把
      // 质心拉回支撑多边形（动捕是真人动作，物理上本来就平衡；重定向后骨长变了，
      // 质心可能跑到支撑区外，这是重定向的几何偏差，不是动作本身失衡）。腾空帧
      // 不声明（双脚离地的帧没有支撑多边形可言）。
      // 平衡模式：有脚在地上就声明**动态**平衡（判据量 ZMP）—— 步态的质心本来就跑到
      // 支撑多边形外（实测 walk 静态裕度 −201mm、run −145mm），该落进多边形的是 ZMP。
      // 质心水平加速度取**重定向后的根位**二阶差分（帧时长来自 BVH；两端取单侧差分）。
      if (contactFrames.L[i] || contactFrames.R[i]) {
        // **位移型**动作（根位平均速度 > 0.3 m/s：走 / 跑）才用动态判据（ZMP）；
        // 原地动作（站立 / 挥手 / 转身）用静态判据 —— 原地动作的抖动经二阶差分
        // 放大后是噪声，不是物理（实测 wave 按加速度判会进 dynamic，ZMP 裕度读成 −524mm）。
        if (meanRootSpeed < 0.3) {
          t.balance = 'static'
        } else {
          t.balance = 'dynamic'
          const a = accel[i]!
          t.comAccel = { x: a.x, y: 0, z: a.z }
        }
      }
      // 支撑声明（Phase 3）：只有接触核心帧的脚在承重。腾空帧没有支撑（空数组）——
      // 旧口径一律把双脚都算进支撑多边形，摆动腿也被当成支撑，质心裕度被高估。
      // 支撑 = 这一帧**重定向后的踝目标贴着地**（离「地面 + 踝高」不超过 2cm）。
      //
      // ⚠ 试过按原始 BVH 的 clearance 判（≤ coreClearanceM）：wave（站立挥手）实测
      //   右脚 299 帧里 245 帧被判离地，可它的踝目标全程钉在 planted 高度（0.100 =
      //   地面 + 踝高）—— 原始 clearance 与最终踝目标对不上（原始量的是 BVH 骨架，
      //   重定向后脚已经被钉到地面了）。**判据要量求解器真正拿到的目标**。
      const sup: Array<'footL' | 'footR'> = []
      if (supportsFoot('L', i)) sup.push('footL')
      if (supportsFoot('R', i)) sup.push('footR')
      t.support = sup
      targets.push(t)
    }
    return targets
  }

  // ── 骨盆轨迹的动态一致性修正（issue 010 Phase 5 余项；**默认关**，`opts.zmp.enabled` 才跑）──
  //
  // 以「ZMP 落进支撑多边形」为目标，沿时间轴整体平移根位（不是逐子步挪骨盆，那会把
  // 钉死的脚拖走）。修正量只有几厘米：线性倒立摆下 ZMP 对质心加速度极敏感
  // （h/g ≈ 0.09 s²，1 m/s² 的加速度 = 9cm 的 ZMP 位移），所以补上支撑末期的蹬地加速
  // 与支撑初期的减速，根位只需要挪一点点。脚的钉点不动；髋不被推出可达域（逐帧的
  // 半平面约束，见下面第 ③ 步）。
  //
  // 为什么不默认开：量过。片段层落出帧确实少了（walk 137 → 75），可剩下的落出全是接触
  // 切换那几帧的加速度尖峰（12Hz），平滑的质心位移消不掉；求解器口径只从 p10 −127mm
  // 改善到 −45mm，而 walk 的根位单帧步长被顶到 30.4mm（门限 30.7mm），没有余量；轮数加
  // 到 4 以上 run 反而变差（p10 −316 → −493mm）。详见 issue 010 的「量过又撤回」一节。
  //
  // 支撑多边形用**求解器实测多边形的最小包络**（相对踝目标：跟向后 50 / 尖向前 95 /
  // 半宽 63mm；脚掌翘起超过 10° 的滚动帧 52 / 81 / 63mm），脚尖方向按模型 +z
  // （钉地脚在求解器里按世界水平摆，朝向就是 +z）。
  // 支撑 = 脚掌贴地（踝目标离「地面 + 踝高」不超过 2cm），**或趾还在面上**（提踵：踝已
  // 离地，跖趾球离地不超过 toeContactM，且该帧在接触段内）。
  //
  // 为什么要补「趾在面上」：原口径在踝一离地 2cm 就把脚从支撑里拿掉，可那一刻另一只脚
  // 刚落地、质心还在它脚跟后方 19cm（walk 实测），判据把这一帧算成单支撑，ZMP 必然落在
  // 脚跟外。真人在这一刻靠后脚的**脚趾**蹬地，支撑多边形一直延伸到后脚前掌。
  const toeContactM = opts.footprint?.toeContactM ?? 0.04
  const supportsFoot = (side: 'L' | 'R', i: number): boolean => {
    if (ankleOut[side][i].y <= ankleFloor + 0.02) return true
    if (!contactFrames[side][i]) return false
    return raw[i].toeClearance[side] - localFloor[side][i]! <= toeContactM
  }
  const rootPath0 = rootS.slice(1).reduce((acc, p, k) => acc + Math.hypot(p.x - rootS[k].x, p.z - rootS[k].z), 0)
  const meanRootSpeed0 = rootPath0 / Math.max(1e-6, (n - 1) * parsed.frameTime)
  let zmpDiag: BvhClipSource['zmp']
  if ((opts.zmp?.enabled ?? false) && meanRootSpeed0 >= 0.3) {
    const fpm = opts.footprint
    const fp = {
      back: fpm?.backM ?? 0.05,
      forward: fpm?.forwardM ?? 0.095,
      half: fpm?.halfWidthM ?? 0.063,
      pitchedBack: fpm?.pitchedBackM ?? 0.052,
      pitchedForward: fpm?.pitchedForwardM ?? 0.081,
      toeLen: fpm?.toeLenM ?? 0.036,
    }
    const supportHulls: PlanarPoint[][] = []
    for (let i = 0; i < n; i++) {
      const pts: PlanarPoint[] = []
      for (const side of ['L', 'R'] as const) {
        if (!supportsFoot(side, i)) continue
        const a = ankleOut[side][i]
        if (a.y <= ankleFloor + 0.02) {
          // 脚掌贴地：整只脚
          const pitched = !pinned[side][i] && Math.abs(raw[i].tilt[side]) > 10
          const back = pitched ? fp.pitchedBack : fp.back
          const forward = pitched ? fp.pitchedForward : fp.forward
          for (const [ox, oz] of [[-fp.half, -back], [fp.half, -back], [fp.half, forward], [-fp.half, forward]] as const) {
            pts.push({ x: a.x + ox, z: a.z + oz })
          }
        } else {
          // 提踵（踝已离地、趾还在面上）：只有前掌 —— 跖趾球到趾尖
          const ball = freeToe[side][i]
          for (const [ox, oz] of [[-fp.half, -0.005], [fp.half, -0.005], [fp.half, fp.toeLen], [-fp.half, fp.toeLen]] as const) {
            pts.push({ x: ball.x + ox, z: ball.z + oz })
          }
        }
      }
      supportHulls.push(planarHull(pts))
    }
    const hMean = comTrack.reduce((acc, p) => acc + (p.y - m.groundY), 0) / n
    const passes = Math.max(1, Math.floor(opts.zmp?.passes ?? 2))
    /** 根位连同「跟着根位走的一切」平移 d（脚：自由帧全量、过渡帧按 1 − 钉点权重、钉地帧不动）。 */
    const shiftAll = (dOf: (i: number) => Vec3): void => {
      for (let i = 0; i < n; i++) {
        const d = dOf(i)
        rootS[i] = add(rootS[i], d)
        headS[i] = add(headS[i], d)
        for (const side of ['L', 'R'] as const) {
          wristPos[side][i] = add(wristPos[side][i], d)
          shoulderTrack[side][i] = add(shoulderTrack[side][i], d)
          kneePoleTrack[side][i] = add(kneePoleTrack[side][i], d)
          freeAnkle[side][i] = add(freeAnkle[side][i], d)
          const po = pinOut[side][i]
          const w = pinW[side][i]
          if (po !== null && w < 1) pinOut[side][i] = add(po, scale(d, 1 - w))
        }
      }
      ankleOut = buildAnkleOut()
    }
    const reach = 0.97 * (m.thighLen + m.shinLen)
    const a0 = robustAcceleration(comTrack, parsed.frameTime).accel
    const m0 = comTrack.map((p, i) => planarMargin({ x: p.x - a0[i]!.x / (9.81 / hMean), z: p.z - a0[i]!.z / (9.81 / hMean) }, supportHulls[i] ?? []))
      .filter((x) => Number.isFinite(x))
    const initial = { negative: m0.filter((x) => x < 0).length, min: Math.min(Infinity, ...m0) }
    for (let pass = 0; pass < passes; pass++) {
      // ① 根位 → 质心的**响应系数** k（有限差分，1m 的根位平移换来多少质心平移）。
      //    根位一动，躯干 / 头 / 手臂 / 摆动腿跟着动，支撑腿只动髋那一半：单支撑 k ≈ 0.8、
      //    双支撑 k ≈ 0.7。修正器解的是**质心**的位移 e，根位要挪的是 e / k。
      //    （早先按「质心平移 = 根位平移」算，实测修正量爆到 19cm、ZMP 反而更差：k 随
      //    支撑切换变化，质心位移里混进 k 的导数项。）
      const EPS = 0.01
      const base = comOf()
      shiftAll(() => ({ x: EPS, y: 0, z: 0 }))
      const cx = comOf()
      shiftAll(() => ({ x: -EPS, y: 0, z: 0 }))
      shiftAll(() => ({ x: 0, y: 0, z: EPS }))
      const cz = comOf()
      shiftAll(() => ({ x: 0, y: 0, z: -EPS }))
      const kx = base.map((p, i) => clamp((cx[i]!.x - p.x) / EPS, 0.3, 1))
      const kz = base.map((p, i) => clamp((cz[i]!.z - p.z) / EPS, 0.3, 1))
      // ② 质心轨迹的动态一致性修正（解质心位移 e）
      const res = zmpConsistentCom(comTrack, supportHulls, parsed.frameTime, {
        heightM: hMean,
        insetM: opts.zmp?.insetM ?? 0.02,
        lookahead: opts.zmp?.lookahead ?? 0,
      })
      // ③ e / k 换成根位位移，并**不得把髋推出可达域**：每只钉着的脚给一个半平面
      //    δ·n ≤ 余量（n = 髋 − 钉点的水平单位向量，余量 = 腿长 × 0.97 − 当前距离，已超出
      //    时取 0），δ 投影到这些半平面的交上。一阶近似（δ ≤ 几厘米、距离 ~78cm ⇒ 二阶
      //    误差远小于 1mm）。
      //
      //    不重跑可达域投影：两只脚同时够不着时投影是来回拉扯的（3 轮不收敛，修正后根位
      //    单帧跳 43mm），而且它会把修正量抹掉。
      const rawApplied: PlanarPoint[] = []
      for (let i = 0; i < n; i++) {
        const planes: HalfPlane[] = []
        for (const side of ['L', 'R'] as const) {
          const pp = pinProj[side][i]
          if (pp === null || pp.w <= 0) continue
          const hip = add(rootS[i], rotateY(restHipOffset[side], yawS[i]))
          const d3 = sub(hip, pp.pin)
          const dist = Math.hypot(d3.x, d3.y, d3.z)
          const h = Math.hypot(d3.x, d3.z)
          if (dist < 1e-9 || h < 1e-9) continue
          // projectOntoPlanes 的半平面是「n·x ≥ c 为内」：δ·n ≤ 余量 ⇔ (−n)·δ ≥ −余量
          planes.push({ nx: -d3.x / h, nz: -d3.z / h, c: -Math.max(0, reach - dist) * (dist / h) })
        }
        const want = { x: res.delta[i]!.x / kx[i]!, z: res.delta[i]!.z / kz[i]! }
        const q = projectOntoPlanes(want, planes)
        rawApplied.push(q)
      }
      // ④ 修正量本身要**光滑**：先二项式低通（两遍 [1,4,6,4,1]/16，端外补零），再限帧间
      //    步长（前后向各夹几轮）。为什么必须限：可达域半平面是逐帧开关的（钉点权重一过零
      //    平面就出现或消失），截断会在开关帧留下单帧阶跃；实测不限时 walk 根位单帧跳到
      //    48.8mm（门限 30.7mm）。限速只让修正**滞后**几十毫秒，下一轮会把落下的补回来。
      const maxStep = opts.zmp?.maxStepM ?? 0.004
      const applied: PlanarPoint[] = rawApplied.map((d) => ({ ...d }))
      for (let pass2 = 0; pass2 < 2; pass2++) {
        const src = applied.map((d) => ({ ...d }))
        for (let i = 0; i < n; i++) {
          let x = 0
          let z = 0
          for (let k = -2; k <= 2; k++) {
            const j = i + k
            const wgt = k === 0 ? 6 : Math.abs(k) === 1 ? 4 : 1
            if (j < 0 || j >= n) continue
            x += wgt * src[j]!.x
            z += wgt * src[j]!.z
          }
          applied[i] = { x: x / 16, z: z / 16 }
        }
      }
      for (let pass2 = 0; pass2 < 4; pass2++) {
        for (let i = 1; i < n; i++) {
          const dx = applied[i]!.x - applied[i - 1]!.x
          const dz = applied[i]!.z - applied[i - 1]!.z
          const len = Math.hypot(dx, dz)
          if (len > maxStep) {
            const f = maxStep / len
            applied[i] = { x: applied[i - 1]!.x + dx * f, z: applied[i - 1]!.z + dz * f }
          }
        }
        for (let i = n - 2; i >= 0; i--) {
          const dx = applied[i]!.x - applied[i + 1]!.x
          const dz = applied[i]!.z - applied[i + 1]!.z
          const len = Math.hypot(dx, dz)
          if (len > maxStep) {
            const f = maxStep / len
            applied[i] = { x: applied[i + 1]!.x + dx * f, z: applied[i + 1]!.z + dz * f }
          }
        }
      }
      shiftAll((i) => ({ x: applied[i]!.x, y: 0, z: applied[i]!.z }))
      comTrack = comOf()
      zmpDiag = {
        passes: pass + 1,
        negativeInitial: initial.negative,
        negativeActual: 0,
        minMarginInitialM: initial.min,
        minMarginActualM: 0,
        maxDeltaM: Math.max(0, ...applied.map((d) => Math.hypot(d.x, d.z))),
        delta: applied,
      }
    }
    // 修正后按**实际落地的**质心轨迹量一遍（与修正前同一把尺子）
    const aFin = robustAcceleration(comTrack, parsed.frameTime).accel
    const w2 = 9.81 / hMean
    const mFin = comTrack.map((p, i) => planarMargin({ x: p.x - aFin[i]!.x / w2, z: p.z - aFin[i]!.z / w2 }, supportHulls[i] ?? []))
    const finM = mFin.filter((x) => Number.isFinite(x))
    if (zmpDiag !== undefined) {
      zmpDiag.negativeActual = finM.filter((x) => x < 0).length
      zmpDiag.minMarginActualM = Math.min(Infinity, ...finM)
    }
  }

  // 质心加速度：取质心轨迹的稳健差分（gait.ts：中值滤波抹掉钉地锚切换处的跳变，再低通、
  // 再差分、最后按 8 m/s² 封顶）。上一批量的是骨盆根位（低通 + ±6 帧窗口二阶差分），实测
  // walk 的 ZMP 裕度长尾 p10 −335mm —— 根 ≠ 质心，且根位在钉地锚切换处有跳变。
  const comAccelTrack = robustAcceleration(comTrack, parsed.frameTime)
  const targets = assembleTargets(comAccelTrack.accel)

  // 关键帧：默认逐帧；抽样时强制保留接触段首尾、核心首尾与总首尾
  const stride = Math.max(1, Math.floor(opts.keyframeStride ?? 1))
  const keep = new Set<number>([0, n - 1])
  for (let i = 0; i < n; i += stride) keep.add(i)
  for (const side of ['Left', 'Right'] as const) {
    for (const seg of contacts[side]) {
      keep.add(Math.max(0, seg.start - 1))
      keep.add(seg.start)
      keep.add(seg.coreStart)
      keep.add(seg.coreEnd)
      keep.add(seg.end)
      keep.add(Math.min(n - 1, seg.end + 1))
    }
  }
  const keyIndices = [...keep].sort((a, b) => a - b)
  const keyframes: ClipKeyframe[] = keyIndices.map((i) => ({ t: i * parsed.frameTime, targets: targets[i] }))
  const duration = (n - 1) * parsed.frameTime

  return {
    id: opts.id,
    name: opts.name,
    duration,
    loop: opts.loop ?? false,
    keyframes,
    fps,
    frameCount: n,
    frameTimes: raw.map((_, i) => i * parsed.frameTime),
    source: {
      fps,
      frameCount: n,
      frameTime: parsed.frameTime,
      skippedTPose: actionStart !== 0,
      floorY: meas.floorY,
      scales: { leg: scaleLeg, arm: scaleArm, torso: scaleTorso },
      mapping: mapping.bySemantic,
      contacts,
      com: comTrack,
      comAccelJumpFrames: comAccelTrack.jumpFrames,
      zmp: zmpDiag,
    },
  }
}

/** 把质心轨迹的稳健差分写进关键帧的 `comAccel`（只动动态平衡帧；姿势不变）。 */
function writeComAccel(clip: IntentClip, track: readonly TrackPoint[]): void {
  if (track.length !== clip.frameCount) {
    throw new Error(`质心轨迹长度 ${track.length} ≠ 片段帧数 ${clip.frameCount}`)
  }
  const acc = robustAcceleration(track.map((p) => ({ ...p })), clip.source.frameTime)
  const dt = clip.source.frameTime
  const byFrame = new Map<number, ClipKeyframe>()
  for (const k of clip.keyframes) byFrame.set(Math.round(k.t / dt), k)
  for (let i = 0; i < track.length; i++) {
    const k = byFrame.get(i)
    if (k === undefined) continue
    const t = k.targets
    if (t.balance !== 'dynamic') continue
    const a = acc.accel[i]!
    t.comAccel = { x: a.x, y: 0, z: a.z }
  }
  clip.source.com = track.map((p) => ({ ...p }))
  clip.source.comAccelJumpFrames = acc.jumpFrames
}

/**
 * 统一质心口径（issue 010 Phase 5 余项）：用**求解器落定后的质心轨迹**换掉片段层的运动学
 * 质心，重算 `comAccel` 写回关键帧。只改判据量（加速度），不改姿势。
 *
 * 为什么：片段层运动学质心与求解器质心水平差 σ 5~11mm（姿势假设与体段质量两套口径各贡献
 * σ 12~18mm、大部分抵消），两者不是同一个量。`debugZmp()` 拿求解器质心的位置配片段层的
 * 加速度，读数自相矛盾：walk 落出 161/340（混合口径）vs 217/340（一致口径）。
 *
 * 调用方负责量：`solved[i]` 是第 i 帧意图（规范复位）落定后的质心，顺序与帧号一致。
 */
export function applySolvedCom(clip: IntentClip, solved: readonly TrackPoint[]): void {
  if (clip.source.comKinematic === undefined) clip.source.comKinematic = clip.source.com.map((p) => ({ ...p }))
  writeComAccel(clip, solved)
  clip.source.comSource = 'solver'
}

/** 还原成运动学质心口径（体型变了、量过的质心失效时用）。没换过口径就是空操作。 */
export function clearSolvedCom(clip: IntentClip): void {
  const kin = clip.source.comKinematic
  if (kin === undefined) return
  writeComAccel(clip, kin)
  clip.source.comSource = 'kinematic'
}
