// 骨架装配层：把 poses.ts 的「关节欧拉表」应用到自建骨架（MakeHuman 人偶）。
//
// 骨架特性（scripts/build-mannequin-body.mjs 建的）：
//   · 28 根骨，**局部旋转全是单位阵**（只有平移），所以每根骨在绑定姿态下的世界
//     朝向就是世界朝向 → 姿势欧拉直接按世界轴书写，语义清晰、零轴向猜测。
//   · 绑定姿态就是 **A-pose**（手臂自然下垂约 40°），所以**不需要落臂补偿**
//     （上一版对 Mixamo T-pose 骨架做的 Q_down 补偿在新骨架上是多余的）。
//
// 姿势合成：父先于子，骨的局部四元数 = 姿势欧拉；子骨随父骨的新朝向一起动
// （局部旋转天然级联），因此弯肘时前臂跟着走。
//
// 旋转约定（世界轴欧拉，XYZ 顺序；正负号已用 GLB 骨架 FK 逐项标定）：
//   · 髋 x > 0 = 大腿后伸，x < 0 = 前屈
//   · 膝 x > 0 = 小腿向后折（生理唯一方向），x < 0 = 反关节
//   · 踝 x > 0 = 跖屈（脚尖下压），x < 0 = 背屈（脚尖上抬）——与 poses.ts 标定一致
//     （2026-11-17 审计修正：此处曾写反；跪坐 ankle=+0.9 脚背放平证明 x>0 是跖屈）
//   · 肩 x > 0 = 手臂后摆，x < 0 = 前摆；z > 0 = 外展抬起（左臂）
//   · 肘 x < 0 = 屈肘（前臂向前），x > 0 = 过伸
//   · 脊柱 x > 0 = 前倾
//   详细说明与姿势表见 poses.ts 顶部。

import * as THREE from 'three'
import { BONE, JOINT_NAMES, type JointName } from './body.ts'
import { applyFingerShapes, stashFingerAxes, type FingerAmounts, type HandShapes } from './fingers.ts'
import type { JointRotations } from './poses.ts'

/** 关节 → 骨骼名。 */
export const JOINT_BONES: Record<JointName, string> = {
  pelvis: BONE.hips,
  spine: BONE.spine1,
  chest: BONE.spine3,
  neck: BONE.neck,
  head: BONE.head,
  clavicleL: BONE.clavicleL,
  shoulderL: BONE.armL,
  elbowL: BONE.foreArmL,
  wristL: BONE.handL,
  clavicleR: BONE.clavicleR,
  shoulderR: BONE.armR,
  elbowR: BONE.foreArmR,
  wristR: BONE.handR,
  hipL: BONE.upLegL,
  kneeL: BONE.legL,
  ankleL: BONE.footL,
  // 趾关节（MTP，issue 010 Phase 2）：五根趾骨的近节都挂在足骨下、各自绕自己的跖趾
  // 关节转，关节表里只放一个 `toesL` / `toesR`（主骨 = 大脚趾近节，其余见
  // `JOINT_EXTRA_BONES`）。⚠ 与 `BONE.toeL`（ToeBase，足骨的尾端标记）不是一回事。
  toesL: 'mixamorigLeftToeBig1',
  hipR: BONE.upLegR,
  kneeR: BONE.legR,
  ankleR: BONE.footR,
  toesR: 'mixamorigRightToeBig1',
}

/** 一个关节驱动**多根骨**时的其余骨（issue 010 Phase 2 趾关节）。 */
export const JOINT_EXTRA_BONES: Partial<Record<JointName, readonly string[]>> = {
  toesL: ['mixamorigLeftToeIndex1', 'mixamorigLeftToeMiddle1', 'mixamorigLeftToeRing1', 'mixamorigLeftToePinky1'],
  toesR: ['mixamorigRightToeIndex1', 'mixamorigRightToeMiddle1', 'mixamorigRightToeRing1', 'mixamorigRightToePinky1'],
}

/** 关节 → 子关节（用于算骨轴与骨长）。 */
export const JOINT_CHILD: Partial<Record<JointName, JointName>> = {
  shoulderL: 'elbowL',
  elbowL: 'wristL',
  shoulderR: 'elbowR',
  elbowR: 'wristR',
  hipL: 'kneeL',
  kneeL: 'ankleL',
  hipR: 'kneeR',
  kneeR: 'ankleR',
}

/** 应用顺序：父先于子。 */
export const APPLY_ORDER: readonly JointName[] = [
  'pelvis', 'spine', 'chest', 'neck', 'head',
  'clavicleL', 'shoulderL', 'elbowL', 'wristL',
  'clavicleR', 'shoulderR', 'elbowR', 'wristR',
  'hipL', 'kneeL', 'ankleL', 'toesL',
  'hipR', 'kneeR', 'ankleR', 'toesR',
]

/** 姿势应用所需的一次性骨架上下文。 */
export interface RigBinding {  bones: Map<JointName, THREE.Object3D>
  /** 绑定姿态下各骨的**世界位置**（形变枢轴）。 */
  restWorld: Map<JointName, THREE.Vector3>
  /** 绑定姿态下各骨的**局部位置**（骨链长度调整的基准）。 */
  restLocal: Map<JointName, THREE.Vector3>
  /** 骨名 → 场景里的对象（形变 / 长度调整按骨名找）。 */
  byName: Map<string, THREE.Object3D>
  /** 关节 → 同转的其余骨（`JOINT_EXTRA_BONES`；最小 binding 可以没有）。 */
  extraBones?: Map<JointName, THREE.Object3D[]>
  /** 角色左手在世界系的方向符号（面朝 +z 时角色左 = +x → 1）。 */
  zSign: number
  /** 骨名 → 绑定姿态世界位置（形变枢轴；按骨名查，不是按关节名）。 */
  boneRest: Map<string, THREE.Vector3>
  /** 骨名 → 骨轴单位向量（head → tail；无 tail 的骨没有）。 */
  boneAxis: Map<string, THREE.Vector3>
  /** 骨名 → 绑定姿态局部位置（骨链长度调整的基准）。 */
  boneRestLocal: Map<string, THREE.Vector3>
  /**
   * 骨名 → **绑定姿态的世界朝向**（2026-11-23 新增）。
   *
   * 腕的局部旋转要乘它：手的世界朝向 = 前臂当前朝向 × 腕局部旋转，而「手」的
   * 解剖系（指尖向/掌心法向）与**手骨自身朝向**之间有一个绑定姿态的固定偏移
   * —— 漏掉这个偏移，手臂一旦离开绑定姿态（跑姿摆臂 = 前臂转 139°），腕的
   * 世界朝向就整体错一个绑定角 ⇒ 掌心翻到体外、手指反折（实机用户反馈）。
   * 在 bindRig 里捕获（此刻骨架正处于绑定姿态 ✓，常量，不随姿势变）。
   */
  boneRestQuat: Map<string, THREE.Quaternion>
  /**
   * 蒙皮骨架（rebindRig 要改 boneInverses）。夹具里对应 `boneList` / `boneInverses`。
   */
  skeleton: { bones: THREE.Object3D[]; boneInverses: THREE.Matrix4[] } | null
  /**
   * 骨名 → 关节顶点组（官方 mhskel 的定义：关节中心 = 该顶点组的均值）。
   *
   * 体型 morph 会位移这些顶点（MakeHuman 的 morph 目标自带关节立方体的位移），
   * 所以关节中心必须按**形变后**的顶点重算 —— 这就是「骨架跟随体型」的实现。
   */
  jointGroups: Map<string, { head: number[]; tail: number[] }>
  /**
   * 参与渲染的顶点数（body 组）。之后的 helper / joint 立方体没有面、不渲染，
   * 但**要留在顶点数组里**（关节中心靠它们）。凡是「按顶点取集合」的地方
   * （探针 / 碰撞云 / 落地 / 紧身衣）都只能取 [0, bodyVertexCount)。
   */
  bodyVertexCount: number
}

/** 顶点组的均值（模型空间）。 */
function groupCenter(positions: Float32Array, ids: readonly number[]): THREE.Vector3 {
  const c = new THREE.Vector3()
  for (const i of ids) c.x += positions[i * 3], c.y += positions[i * 3 + 1], c.z += positions[i * 3 + 2]
  return c.multiplyScalar(1 / Math.max(1, ids.length))
}

/** 全部关节中心（head / tail），模型空间。 */
function jointCenters(
  groups: Map<string, { head: number[]; tail: number[] }>,
  positions: Float32Array,
): Map<string, { head: THREE.Vector3; tail: THREE.Vector3 }> {
  const out = new Map<string, { head: THREE.Vector3; tail: THREE.Vector3 }>()
  for (const [name, g] of groups) {
    out.set(name, { head: groupCenter(positions, g.head), tail: groupCenter(positions, g.tail) })
  }
  return out
}

/** 把绑定态快照（restWorld / boneRest / boneAxis / …）按关节中心刷新一遍。 */
function refreshSnapshots(
  binding: RigBinding,
  centers: Map<string, { head: THREE.Vector3; tail: THREE.Vector3 }>,
): void {
  binding.restWorld.clear()
  binding.restLocal.clear()
  for (const [j, bone] of binding.bones) {
    const c = centers.get(bone.name)
    binding.restWorld.set(j, c !== undefined ? c.head.clone() : bone.getWorldPosition(new THREE.Vector3()))
    binding.restLocal.set(j, bone.position.clone())
  }
  binding.boneRest.clear()
  binding.boneRestLocal.clear()
  binding.boneAxis.clear()
  binding.boneRestQuat.clear()
  for (const [name, node] of binding.byName) {
    const c = centers.get(name)
    binding.boneRest.set(name, c !== undefined ? c.head.clone() : node.getWorldPosition(new THREE.Vector3()))
    binding.boneRestLocal.set(name, node.position.clone())
    if (c !== undefined) {
      const axis = c.tail.clone().sub(c.head)
      if (axis.lengthSq() > 1e-10) binding.boneAxis.set(name, axis.normalize())
      // 绑定姿态下所有骨的局部旋转都是单位阵 ⇒ 世界朝向也是单位阵（常量）。
      binding.boneRestQuat.set(name, new THREE.Quaternion())
    } else {
      binding.boneRestQuat.set(name, node.getWorldQuaternion(new THREE.Quaternion()))
    }
  }
}

/** 从加载好的 glTF 场景抓骨架。 */
export function bindRig(scene: THREE.Object3D): RigBinding {
  const byName = new Map<string, THREE.Object3D>()
  let skinned: THREE.SkinnedMesh | null = null
  scene.traverse((obj) => {
    if (obj.name !== '') byName.set(obj.name.replace(/:/g, ''), obj)
    if (skinned === null && (obj as THREE.SkinnedMesh).isSkinnedMesh === true) skinned = obj as THREE.SkinnedMesh
    // ⚠ three 的 GLTFLoader 对 glTF 节点设 matrixAutoUpdate = false（性能优化）：
    //   不改回来的话，改 quaternion / scale / position 都不会重算 matrixWorld，蒙皮
    //   纹丝不动（2026-11-17 实测事故：姿势应用成功但画面始终是绑定姿态）。
    //   rebindRig 要挪**全部**骨（不只是 16 个关节骨），所以这里一律打开。
    obj.matrixAutoUpdate = true
  })
  const mesh = skinned as THREE.SkinnedMesh | null
  const posAttr = mesh === null ? null : (mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined)
  const positions = posAttr === undefined || posAttr === null ? null : (posAttr.array as Float32Array)
  const jointGroups = new Map<string, { head: number[]; tail: number[] }>()
  for (const [name, node] of byName) {
    const ud = node.userData as { head?: unknown; tail?: unknown }
    if (Array.isArray(ud.head) && ud.head.length > 0) {
      jointGroups.set(name, {
        head: ud.head as number[],
        tail: Array.isArray(ud.tail) && ud.tail.length > 0 ? (ud.tail as number[]) : (ud.head as number[]),
      })
    }
  }
  const bodyVertexCount = (() => {
    const ud = (mesh?.userData ?? {}) as { bodyVertexCount?: unknown }
    if (typeof ud.bodyVertexCount === 'number' && ud.bodyVertexCount > 0) return ud.bodyVertexCount
    return positions === null ? 0 : positions.length / 3
  })()
  const centers = positions === null ? new Map() : jointCenters(jointGroups, positions)

  const bones = new Map<JointName, THREE.Object3D>()
  const missing: string[] = []
  for (const j of JOINT_NAMES) {
    const bone = byName.get(JOINT_BONES[j])
    if (bone === undefined) { missing.push(JOINT_BONES[j]); continue }
    bone.updateWorldMatrix(true, false)
    bones.set(j, bone)
  }
  if (missing.length > 0) throw new Error(`骨架缺骨：${missing.join(', ')}`)
  // 角色左手在世界系的位置符号：面朝 +z 时角色左 = +x
  const leftShoulder = bones.get('shoulderL')
  const zSign = leftShoulder !== undefined && leftShoulder.getWorldPosition(new THREE.Vector3()).x >= 0 ? 1 : -1

  const extraBones = new Map<JointName, THREE.Object3D[]>()
  for (const [j, names] of Object.entries(JOINT_EXTRA_BONES) as [JointName, readonly string[]][]) {
    const list: THREE.Object3D[] = []
    for (const n of names) {
      const b = byName.get(n)
      if (b !== undefined) list.push(b)
    }
    if (list.length > 0) extraBones.set(j, list)
  }

  const binding: RigBinding = {
    bones,
    extraBones,
    restWorld: new Map(),
    restLocal: new Map(),
    byName,
    zSign,
    boneRest: new Map(),
    boneAxis: new Map(),
    boneRestLocal: new Map(),
    boneRestQuat: new Map(),
    skeleton: mesh === null ? null : { bones: mesh.skeleton.bones, boneInverses: mesh.skeleton.boneInverses },
    jointGroups,
    bodyVertexCount,
  }
  refreshSnapshots(binding, centers)
  stashTwistAxes(binding.bones, binding.boneRest)
  stashFingerAxes(binding.byName, binding.boneRest)
  return binding
}

/**
 * 用（可能形变后的）绑定顶点位置重算全部关节中心，并刷新骨架与快照。
 *
 * 关节中心 = 关节顶点组的均值（官方 mhskel 的定义）⇒ MakeHuman 的 morph 目标会位移
 * 这些顶点，体型一变关节就跟着走（issue 010 根因 1）。
 *
 * 本函数会把**全部**骨的局部旋转归零（绑定姿态），调用方负责之后重新应用姿势。
 * 骨位与逆绑定矩阵都按模型空间算（顶点数组就是模型空间），与外层 holder 的缩放 /
 * 位移无关 ✓。
 */
export function rebindRig(binding: RigBinding, positions: Float32Array): void {
  const centers = jointCenters(binding.jointGroups, positions)
  for (const [name, bone] of binding.byName) {
    const c = centers.get(name)
    if (c === undefined) continue
    bone.quaternion.identity()
    const parent = bone.parent
    const pc = parent === null ? undefined : centers.get(parent.name)
    if (pc === undefined) bone.position.copy(c.head)
    else bone.position.set(c.head.x - pc.head.x, c.head.y - pc.head.y, c.head.z - pc.head.z)
    bone.updateMatrix()
  }
  const sk = binding.skeleton
  if (sk !== null) {
    for (let i = 0; i < sk.bones.length; i++) {
      const c = centers.get(sk.bones[i].name)
      if (c === undefined) continue
      // 绑定姿态下骨的世界矩阵是纯平移 → 逆矩阵是纯平移取负。
      sk.boneInverses[i].makeTranslation(-c.head.x, -c.head.y, -c.head.z)
    }
  }
  for (const node of binding.byName.values()) node.updateWorldMatrix(true, false)
  refreshSnapshots(binding, centers)
  stashTwistAxes(binding.bones, binding.boneRest)
  stashFingerAxes(binding.byName, binding.boneRest)
}

/**
 * 应用姿势表（世界轴欧拉；父先于子）。
 *
 * 骨架局部旋转在绑定姿态是单位阵，所以局部四元数直接取姿势欧拉即可：骨的最终
 * 世界朝向 = 父骨新朝向 ∘ 自身欧拉，天然级联（弯肘时前臂跟着走）。
 */
/**
 * 姿势表之外的应用期附加量（issue 010 Phase 2 增量 4）。
 *
 * 手型不进 21 关节表：手指有 38 根骨，塞进表里会让归档与 UI 的关节表膨胀一倍，
 * 而手型是**意图**（几种枚举），不是连续求解量。
 */
export interface PoseExtras {
  /** 两侧手型（缺省 = 摊平，指骨回单位阵）。 */
  fingers?: HandShapes
  /** 两侧手型的插值系数（缺省 1；求解器按手离身体的间隙缩放）。 */
  fingerAmounts?: FingerAmounts
}

export function applyRigPose(binding: RigBinding, table: JointRotations, extras?: PoseExtras): void {
  for (const j of APPLY_ORDER) {
    const bone = binding.bones.get(j)
    if (bone === undefined) continue
    const r = table[j] ?? { x: 0, y: 0, z: 0 }
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z * binding.zSign, 'XYZ'))
    bone.quaternion.copy(q)
    bone.updateMatrix()
    bone.updateWorldMatrix(true, false)
    // 多骨关节（趾）：同一个局部旋转套到每根骨上（它们同父、绑定朝向相同 ⇒ 各自绕
    // 自己的关节头转）
    for (const extra of binding.extraBones?.get(j) ?? []) {
      extra.quaternion.copy(q)
      extra.updateMatrix()
      extra.updateWorldMatrix(true, false)
    }
  }
  distributeTrunk(binding)
  distributeTwist(binding)
  // 手型：按骨名取指骨（byName 缺了就跳过 —— 最小 binding 的调用方不关心手指）
  if (binding.byName !== undefined) {
    applyFingerShapes(binding.byName, extras?.fingers, extras?.fingerAmounts ?? 1)
    for (const side of ['Left', 'Right'] as const) {
      for (const name of fingerBoneNamesOf(side)) {
        const b = binding.byName.get(name)
        if (b === undefined) continue
        b.updateMatrix()
        b.updateWorldMatrix(true, false)
      }
    }
  }
}

/** 一侧手指骨名（rig 内部用；避免与 fingers.ts 循环依赖）。 */
function fingerBoneNamesOf(side: 'Left' | 'Right'): string[] {
  const out: string[] = []
  for (const f of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
    for (const k of [1, 2, 3]) out.push(`mixamorig${side}Hand${f}${k}`)
  }
  return out
}

/**
 * 躯干分摊（issue 010 Phase 2 增量 3）。
 *
 * 姿势表只有三个躯干关节：`spine`（→ Spine1）、`chest`（→ Spine3）、`neck`（→ Neck），
 * 而官方骨架的脊柱有 5 段（Spine / Spine1 / Spine2 / Spine3）、颈椎有 3 段
 * （Neck / Neck1 / Neck2）。表里给一段总旋转、其余骨恒等 ⇒ 整段弯腰全压在两节骨上
 * （审计器的 `spine-static`：弯曲集中在 spine1 而 spine2 未动）。
 *
 * 做法：把每段的总旋转按解剖份额摊到该段的各节骨上（同一轴的分数次幂 ⇒ 复合朝向
 * **逐位不变**）：
 *   腰椎 Spine + Spine1 各 0.5；胸椎 Spine2 + Spine3 各 0.5；颈椎 Neck 0.4 / Neck1 0.3 / Neck2 0.3。
 * 份额是工程近似（腰椎与胸椎各承担约一半的前屈，颈椎三节均分），Phase 3 接入实测
 * 活动度时只改这张表。
 *
 * ⚠ 与 twist 分布不同，躯干分摊**会改中间骨的位置**（下节骨转了，上节骨的头部跟着
 * 沿弧线走）—— 这正是解剖上「脊柱逐节弯」的几何，不是误差。求解器每子步从实时骨位
 * 重解 IK，所以手 / 脚仍然精确到位；头的朝向也不变（复合）。
 */
interface TrunkGroup {
  /** 表里的关节（总旋转的来源）。 */
  source: JointName
  /** 该段的骨名（父 → 子）与份额。 */
  names: readonly string[]
  fracs: readonly number[]
  /**
   * 从关节骨往哪边找：腰椎 / 胸椎的关节骨是段的**末节**（Spine1 / Spine3）⇒ 往父走；
   * 颈椎的关节骨是段的**首节**（Neck）⇒ 往子走。
   */
  dir: 'up' | 'down'
}

const TRUNK_GROUPS: readonly TrunkGroup[] = [
  { source: 'spine', dir: 'up', names: [BONE.spine, BONE.spine1], fracs: [0.5, 0.5] },
  { source: 'chest', dir: 'up', names: [BONE.spine2, BONE.spine3], fracs: [0.5, 0.5] },
  { source: 'neck', dir: 'down', names: [BONE.neck, BONE.neck1, BONE.neck2], fracs: [0.4, 0.3, 0.3] },
]

/**
 * 关节骨 → 它那一段的骨链（按骨名在层级里找）。
 *
 * 不用 `binding.byName`：有的调用方（测试夹具的蒙皮采样）只带 `{ bones, zSign }`，
 * 拿不到 byName —— 走层级则谁调用都拿到同一份，分布不会「有的地方生效有的地方不生效」。
 * 缺骨（骨架被裁过）就整段返回 null：保持表里的原样，绝不半摊。
 */
function resolveTrunkChain(
  source: THREE.Object3D,
  dir: 'up' | 'down',
  names: readonly string[],
): THREE.Object3D[] | null {
  const out: THREE.Object3D[] = []
  if (dir === 'up') {
    let cur: THREE.Object3D | null = source
    for (let i = names.length - 1; i >= 0; i--) {
      if (cur === null || cur.name !== names[i]) return null
      out.unshift(cur)
      cur = cur.parent
    }
    return out
  }
  let cur: THREE.Object3D | null = source
  for (let i = 0; i < names.length; i++) {
    if (cur === null || cur.name !== names[i]) return null
    out.push(cur)
    const next = names[i + 1]
    cur = next === undefined ? null : (cur.children.find((c) => c.name === next) ?? null)
  }
  return out
}

function distributeTrunk(binding: RigBinding): void {
  const touched: THREE.Object3D[] = []
  for (const group of TRUNK_GROUPS) {
    const source = binding.bones.get(group.source)
    if (source === undefined) continue
    const bones = resolveTrunkChain(source, group.dir, group.names)
    if (bones === null) continue
    const q = source.quaternion.clone()
    if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w)
    const sinHalf = Math.hypot(q.x, q.y, q.z)
    const angle = 2 * Math.atan2(sinHalf, q.w)
    if (Math.abs(angle) < 1e-9 || sinHalf < 1e-12) {
      for (const b of bones) b.quaternion.identity()
    } else {
      const axis = new THREE.Vector3(q.x, q.y, q.z).divideScalar(sinHalf)
      for (let i = 0; i < bones.length; i++) {
        bones[i].quaternion.setFromAxisAngle(axis, angle * group.fracs[i])
      }
    }
    touched.push(...bones)
  }
  for (const b of touched) {
    b.updateMatrix()
    b.updateWorldMatrix(true, false)
  }
}

/**
 * 四肢的扭转骨（issue 010 Phase 2 增量 2）。
 *
 * 官方骨架在关节之间插了扭转骨：上臂 Arm → ArmTwist → 前臂 ForeArm → ForeArmTwist → 手，
 * 腿同理。姿势表只有 16 个关节，扭转骨一直空着，于是：
 *   · 肩的轴向旋转全压在肱骨近端（腋下皮肤被拧）；
 *   · 前臂旋前旋后全压在**腕关节**上（人腕没有这个自由度，审计器报 wrist-twist，
 *     皮肤在腕部拧成糖纸）。
 * 这里把 twist 按解剖意义挪到扭转骨上，**复合朝向逐位不变**（只改分布）：
 *   近端：Arm' = Q·T⁻¹，ArmTwist = T（T = 绕肱骨轴转 frac·τ）
 *   远端：ForeArm' = Q_e·T_e⁻¹，ForeArmTwist = T_e·T_w，Hand' = T_w⁻¹·W
 *         （T_e = 肘自带的轴向扭转，T_w = 腕的轴向扭转；Hand' 绕前臂轴的 twist 恒为 0）
 */
interface LimbTwistSpec {
  /** 近端关节（肩 / 髋）。 */
  upper: JointName
  /** 中间关节（肘 / 膝）。 */
  lower: JointName
  /** 末端关节（腕 / 踝）。 */
  end: JointName
  /** 近端关节的 twist 挪多少比例到上扭转骨（0..1）。 */
  upperFrac: number
}

const LIMB_TWISTS: readonly LimbTwistSpec[] = [
  { upper: 'shoulderL', lower: 'elbowL', end: 'wristL', upperFrac: 0.5 },
  { upper: 'shoulderR', lower: 'elbowR', end: 'wristR', upperFrac: 0.5 },
  { upper: 'hipL', lower: 'kneeL', end: 'ankleL', upperFrac: 0.5 },
  { upper: 'hipR', lower: 'kneeR', end: 'ankleR', upperFrac: 0.5 },
]

/** 绕 axis 的 twist 角（弧度，带符号）。 */
function twistAbout(q: THREE.Quaternion, axis: THREE.Vector3): number {
  const qq = q.w < 0 ? new THREE.Quaternion(-q.x, -q.y, -q.z, -q.w) : q.clone()
  const dot = qq.x * axis.x + qq.y * axis.y + qq.z * axis.z
  return 2 * Math.atan2(dot, qq.w)
}

/**
 * 把四肢的骨轴与扭转骨的绑定偏移钉在关节骨的 userData 上。
 *
 * 为什么需要：`applyRigPose` 的调用方有的只带 16 个关节骨（测试夹具的蒙皮采样就是
 * `{ bones, zSign }`），拿不到 boneRest；而骨轴必须是**绑定姿态**的，实时骨位会随
 * 姿势漂（用它会让分布结果依赖姿势，确定性就破了）。所以绑定 / rebind 时把常量钉在
 * 骨上，谁来调用都能拿到同一份。
 *
 * 钉两样东西：
 *   · `twistAxis`（上骨：名义骨轴 = 近端关节 → 远端关节；下骨：扭转骨 → 末端的偏移方向）；
 *   · `twistOffset`（上骨：扭转骨头部的绑定偏移 p(上扭转骨) − p(上关节骨)）。
 *     官方骨架的扭转骨头部**不落在骨轴上**（实测上臂偏 2.0°、大腿偏 9.4°，大腿扭转骨
 *     头部离股骨轴约 13mm），所以光转扭转骨会把膝 / 肘甩出去；`distributeTwist` 用这个
 *     偏移做位置补偿，让下游关节的位置逐位不变（见那里的推导）。
 */
export function stashTwistAxes(
  bones: Map<JointName, THREE.Object3D>,
  boneRest: Map<string, THREE.Vector3>,
): void {
  for (const spec of LIMB_TWISTS) {
    const upper = bones.get(spec.upper)
    const lower = bones.get(spec.lower)
    const end = bones.get(spec.end)
    if (upper === undefined || lower === undefined || end === undefined) continue
    const upperTwist = twistChildOf(upper)
    const lowerTwist = twistChildOf(lower)
    if (upperTwist === undefined || lowerTwist === undefined) continue
    const pU = boneRest.get(upper.name)
    const pL = boneRest.get(lower.name)
    const pUT = boneRest.get(upperTwist.name)
    const pLT = boneRest.get(lowerTwist.name)
    const pE = boneRest.get(end.name)
    if (pU === undefined || pL === undefined || pUT === undefined || pLT === undefined || pE === undefined) continue
    upper.userData.twistAxis = pL.clone().sub(pU).normalize()
    upper.userData.twistOffset = pUT.clone().sub(pU)
    // 下段：前臂 / 小腿的扭转骨头部正好落在骨轴中点（实测偏差 0.00°），轴取
    // 「下扭转骨 → 末端」的偏移方向，绕它转末端位置严格不变。
    lower.userData.twistAxis = pE.clone().sub(pLT).normalize()
  }
}

/** 关节骨的「扭转骨」子骨（官方骨架：Arm → ArmTwist、ForeArm → ForeArmTwist…）。 */
function twistChildOf(bone: THREE.Object3D): THREE.Object3D | undefined {
  return bone.children.find((c) => c.name.endsWith('Twist'))
}

function axisOf(bone: THREE.Object3D): THREE.Vector3 | null {
  const a = (bone.userData as { twistAxis?: unknown }).twistAxis
  return a instanceof THREE.Vector3 ? a : null
}

function offsetOf(bone: THREE.Object3D): THREE.Vector3 | null {
  const o = (bone.userData as { twistOffset?: unknown }).twistOffset
  return o instanceof THREE.Vector3 ? o : null
}

function distributeTwist(binding: RigBinding): void {
  const touched: THREE.Object3D[] = []
  for (const spec of LIMB_TWISTS) {
    const upper = binding.bones.get(spec.upper)
    const lower = binding.bones.get(spec.lower)
    const end = binding.bones.get(spec.end)
    if (upper === undefined || lower === undefined || end === undefined) continue
    const upperTwist = twistChildOf(upper)
    const lowerTwist = twistChildOf(lower)
    const aU = axisOf(upper)
    const aL = axisOf(lower)
    if (upperTwist === undefined || lowerTwist === undefined || aU === null || aL === null) continue

    // 近端：肱骨 / 股骨的轴向旋转分一半给上扭转骨。
    //
    // 记 T = 绕名义骨轴转 frac·τ。设上关节骨原朝向 Q、扭转骨绑定偏移 off1，则
    //   上关节骨' = Q·T⁻¹（绕自己头部转，头部不动）
    //   扭转骨   = T，且**位置改成 T·off1**
    // ⇒ 扭转骨头部世界位置 = 肩 + Q·T⁻¹·(T·off1) = 肩 + Q·off1（与不分布时逐位相同）
    // ⇒ 下游关节（肘 / 膝）的位置也逐位不变，而扭转骨带着的皮肉绕**真实骨轴**转。
    // 位置补偿是必需的：官方扭转骨头部不在骨轴上（大腿偏 9.4°），不补偿时膝会被
    // 甩出 ~4cm（τ = 90°）。
    const qU = upper.quaternion.clone()
    const tauU = twistAbout(qU, aU)
    const off1 = offsetOf(upper)
    if (Math.abs(tauU) > 1e-6 && spec.upperFrac > 0 && off1 !== null) {
      const tU = new THREE.Quaternion().setFromAxisAngle(aU, spec.upperFrac * tauU)
      upperTwist.quaternion.copy(tU)
      upperTwist.position.copy(off1).applyQuaternion(tU)
      upper.quaternion.copy(qU.multiply(tU.clone().invert()))
      touched.push(upper, upperTwist)
    } else {
      upperTwist.quaternion.identity()
      if (off1 !== null) upperTwist.position.copy(off1)
      touched.push(upperTwist)
    }

    // 远端：腕 / 踝的轴向旋转落到下扭转骨（人腕没有这个自由度，旋前旋后属于前臂）。
    // 轴 = 「下扭转骨 → 末端」的偏移方向 ⇒ 末端位置**严格**不变；下关节骨自己不动
    // （肘 / 膝自带的轴向扭转等腿也上了解剖 IK、膝变成纯铰链之后再挪）。
    const qE = end.quaternion.clone()
    const tauE = twistAbout(qE, aL)
    const tE = new THREE.Quaternion().setFromAxisAngle(aL, tauE)
    lowerTwist.quaternion.copy(tE)
    end.quaternion.copy(tE.clone().invert().multiply(qE))
    touched.push(lowerTwist, end)
  }
  for (const b of touched) {
    b.updateMatrix()
    b.updateWorldMatrix(true, false)
  }
}

/** 蒙皮采样所需的数据（与 three 的 SkinnedMesh 属性一一对应）。 */
export interface SkinSample {
  position: THREE.BufferAttribute
  skinIndex: THREE.BufferAttribute
  skinWeight: THREE.BufferAttribute
  bones: THREE.Object3D[]
  boneInverses: THREE.Matrix4[]
}

/**
 * 蒙皮后的世界最低点（m）——素体「落地」的唯一判据。
 *
 * 为什么不能沿用「绑定姿态脚趾骨 y − 脚掌厚度」：那只对 A-pose 成立。姿势一变
 * （跑/坐/跪），贴地的部位整体改变，固定偏移会让整个人浮空——实测修复前
 * run 悬空 17.1cm、walk 6.7cm、sit 36.2cm、kneel 27.3cm。
 *
 * `probe` 只传低位顶点（脚、小腿下段、垂下的手）就够：任何姿势真正贴地的部位
 * 都来自这批顶点，遍历量从 1.9 万降到 3 千，换姿势时 <5ms。
 */
export function lowestSkinnedY(sample: SkinSample, probe: readonly number[]): number {
  const { position, skinIndex, skinWeight, bones, boneInverses } = sample
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  let minY = Infinity
  for (const i of probe) {
    let y = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w === 0) continue
      const b = skinIndex.getComponent(i, k)
      const bone = bones[b]
      if (bone === undefined) continue
      m.multiplyMatrices(bone.matrixWorld, boneInverses[b])
      v.fromBufferAttribute(position, i).applyMatrix4(m)
      y += w * v.y
    }
    if (y < minY) minY = y
  }
  return minY === Infinity ? 0 : minY
}
