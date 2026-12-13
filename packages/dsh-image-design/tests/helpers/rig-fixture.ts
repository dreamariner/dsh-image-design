// 测试夹具：从 GLB 还原骨架与蒙皮数据，供姿势几何门禁使用。
//
// 为什么要还原而不是 mock：姿势数值错在「几何」上（膝盖朝反、整个人浮空），
// 只有真骨架 + 真蒙皮权重才能量出来。这里解析的 GLB 与实际渲染用的是同一个文件，
// 数学则复用运行时同一套 three 对象（applyRigPose / lowestSkinnedY）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { JOINT_BONES, rebindRig, stashTwistAxes, type RigBinding } from '../../src/client/mannequin/rig.ts'
import { stashFingerAxes } from '../../src/client/mannequin/fingers.ts'
import { computeBodyMetrics, type BodyMetrics } from '../../src/client/mannequin/targets.ts'
import type { JointName } from '../../src/client/mannequin/body.ts'
import type { MacroParams } from '../../src/client/mannequin/shape3.ts'

const ASSET_DIR = join(import.meta.dirname, '..', '..', 'assets')

interface Gltf {
  json: Record<string, any>
  bin: Buffer
}

function readGlb(path: string): Gltf {
  const buf = readFileSync(path)
  const jsonLen = buf.readUInt32LE(12)
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'))
  let off = 20 + jsonLen
  let bin = Buffer.alloc(0)
  while (off < buf.length) {
    const chunkLen = buf.readUInt32LE(off)
    const chunkType = buf.readUInt32LE(off + 4)
    if (chunkType === 0x004e4942) bin = buf.subarray(off + 8, off + 8 + chunkLen)
    off += 8 + chunkLen
  }
  return { json, bin }
}

const COMPONENT: Record<number, { Arr: any; size: number }> = {
  5120: { Arr: Int8Array, size: 1 },
  5121: { Arr: Uint8Array, size: 1 },
  5122: { Arr: Int16Array, size: 2 },
  5123: { Arr: Uint16Array, size: 2 },
  5125: { Arr: Uint32Array, size: 4 },
  5126: { Arr: Float32Array, size: 4 },
}
const TYPE_SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }

function readAccessor(gltf: Gltf, index: number): { data: Float32Array; n: number; count: number } {
  const a = gltf.json.accessors[index]
  const bv = gltf.json.bufferViews[a.bufferView]
  const { Arr, size } = COMPONENT[a.componentType]
  const n = TYPE_SIZE[a.type]
  const start = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0)
  const stride = bv.byteStride ?? size * n
  const out = new Float32Array(a.count * n)
  for (let k = 0; k < a.count; k++) {
    const typed = new Arr(gltf.bin.buffer, gltf.bin.byteOffset + start + k * stride, n)
    for (let c = 0; c < n; c++) out[k * n + c] = typed[c]
  }
  return { data: out, n, count: a.count }
}

/**
 * 矫正层惰性烘焙用的「摆回原姿势」钩子（issue 010 Phase 4 余项，球窝关节 2D 场）。
 * 快照每根骨的局部变换，烘完原样写回。
 */
export function snapshotPoseFor(fixture: RigFixture): () => () => void {
  return () => {
    const snap = fixture.boneList.map((b) => ({
      q: b.quaternion.clone(), p: b.position.clone(), s: b.scale.clone(),
    }))
    return () => {
      fixture.boneList.forEach((b, i) => {
        b.quaternion.copy(snap[i].q)
        b.position.copy(snap[i].p)
        b.scale.copy(snap[i].s)
      })
      fixture.root.updateMatrixWorld(true)
    }
  }
}

export interface RigFixture {
  /** 关节名 → 骨对象（已按 glTF 层级建好，matrixWorld 最新于 A-pose）。 */
  bones: Map<JointName, THREE.Object3D>
  /** 骨名（mixamorigXxx）→ 对象，用于取落地高度。 */
  byName: Map<string, THREE.Object3D>
  /** 场景根，用于 updateMatrixWorld。 */
  root: THREE.Object3D
  position: THREE.BufferAttribute
  normal: THREE.BufferAttribute
  skinIndex: THREE.BufferAttribute
  skinWeight: THREE.BufferAttribute
  /** 三角形索引（贴皮分段/覆盖判定用）。 */
  index: number[]
  boneList: THREE.Object3D[]
  boneInverses: THREE.Matrix4[]
  /** 落地候选顶点（A-pose 下 y < 0.45m）。只含**渲染顶点**（helper 立方体不进）。 */
  probe: number[]
  /** 角色左手世界方向符号（与 bindRig 一致）。 */
  zSign: number
  /** 绑定姿态（A-pose）下各骨的世界位置快照：测试要读「绑定姿态的坐标」时用它，
   *  别读当前骨位（前面的用例会把姿势改掉，坐标就脏了）。 */
  bindWorld: Map<string, THREE.Vector3>
  /** 绑定姿态（A-pose）下各骨的**世界朝向**快照（腕的绑定朝向补偿用，常量）。 */
  bindQuat: Map<string, THREE.Quaternion>
  /** 绑定姿态下各骨的**局部**变换快照：resetFixturePose 用它把骨架摆回绑定姿态。 */
  bindLocal: Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion; scale: THREE.Vector3 }>
  /** 骨名 → 关节顶点组（GLB 节点 extras；rebindRig 按它重算关节中心）。 */
  jointGroups: Map<string, { head: number[]; tail: number[] }>
  /** 参与渲染的顶点数（body 组；之后是 helper / joint 立方体）。 */
  bodyVertexCount: number
  /** 绑定姿态下渲染顶点的最低点（米）：真脚底，computeBodyMetrics 的 groundY 用它。 */
  soleY: number
  /**
   * 这个夹具**代表哪个体型**（形变过 的夹具由 morphedFixture 填）。
   *
   * 求解器宿主（solver-host.ts）按它算质量 / 能力；不填 = 未形变的 base 网格 +
   * DEFAULT_MACRO。放在夹具上而不是调用方传参，是为了让「几何」与「体型参数」同源：
   * 形变用的 macro 与能力用的 macro 不一致时，量出来的是一只不存在的人。
   */
  body?: SolverHostBody
}

/** 夹具宿主的体型描述（缺省 = DEFAULT_MACRO + 身高 1.7m + 参考腰围 78cm）。 */
export interface SolverHostBody {
  /** 宏参数（肌肉 / 体重 / 年龄 / 性别…）；缺省 DEFAULT_MACRO。 */
  macro?: Partial<MacroParams>
  /** 身高（米）；只影响 BMI 读数，缺省 1.7。 */
  heightM?: number
  /**
   * 腰围（cm）：能力模型里腰粗 → 髋屈 / 弯腰受限。
   *
   * 夹具本身没有测量环（腰围环在 morph manifest 里），所以未形变的夹具缺省给参考
   * 腰围 78cm（= 零惩罚）。形变过的夹具由 morphedFixture 用测量环实测填入。
   */
  waistCircCm?: number
}

/** 抓一份局部变换快照（绑定姿态下调用）。 */
function snapshotLocal(
  byName: Map<string, THREE.Object3D>,
): Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion; scale: THREE.Vector3 }> {
  const out = new Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion; scale: THREE.Vector3 }>()
  for (const [name, obj] of byName) {
    out.set(name, { position: obj.position.clone(), quaternion: obj.quaternion.clone(), scale: obj.scale.clone() })
  }
  return out
}

/**
 * 把夹具的骨架摆回**绑定姿态**（局部变换逐个写回）。
 *
 * 为什么需要：applyRigPose 会改骨朝向（扭转骨还会被分布改**位置**），host 的派生量、
 * restLocal 快照、rebindRig 的关节重算都要求「骨架此刻在绑定姿态」。用例之间不复位，
 * 上一个用例的姿势就会渗进下一个用例（实测同一组目标换个顺序解出不同姿势）。
 */
export function resetFixturePose(fx: RigFixture): void {
  for (const [name, obj] of fx.byName) {
    const b = fx.bindLocal.get(name)
    if (b === undefined) continue
    obj.position.copy(b.position)
    obj.quaternion.copy(b.quaternion)
    obj.scale.copy(b.scale)
  }
  fx.root.updateMatrixWorld(true)
}

export function loadRigFixture(): RigFixture {
  const gltf = readGlb(join(ASSET_DIR, 'mannequin-body.glb'))
  const nodes: any[] = gltf.json.nodes
  const byName = new Map<string, THREE.Object3D>()
  const objs: THREE.Object3D[] = nodes.map(() => new THREE.Object3D())
  const jointGroups = new Map<string, { head: number[]; tail: number[] }>()

  nodes.forEach((node, i) => {
    const obj = objs[i]
    obj.name = node.name ?? `node-${i}`
    if (node.matrix !== undefined) {
      obj.matrix.fromArray(node.matrix)
      obj.matrix.decompose(obj.position, obj.quaternion, obj.scale)
    }
    const t = node.translation
    if (t !== undefined) obj.position.set(t[0], t[1], t[2])
    const r = node.rotation
    if (r !== undefined) obj.quaternion.set(r[0], r[1], r[2], r[3])
    const s = node.scale
    if (s !== undefined) obj.scale.set(s[0], s[1], s[2])
    // 节点 extras → userData（与 three 的 GLTFLoader 同口径）
    if (node.extras !== undefined && typeof node.extras === 'object') {
      Object.assign(obj.userData, node.extras)
      const ex = node.extras as { head?: unknown; tail?: unknown }
      if (Array.isArray(ex.head) && ex.head.length > 0) {
        jointGroups.set(obj.name, {
          head: ex.head as number[],
          tail: Array.isArray(ex.tail) && ex.tail.length > 0 ? (ex.tail as number[]) : (ex.head as number[]),
        })
      }
    }
    byName.set(obj.name, obj)
  })

  const root = new THREE.Group()
  root.name = 'fixture-root'
  const parents = new Set<number>()
  nodes.forEach((node, i) => {
    for (const c of node.children ?? []) {
      objs[i].add(objs[c])
      parents.add(c)
    }
  })
  nodes.forEach((_, i) => {
    if (!parents.has(i)) root.add(objs[i])
  })
  root.updateMatrixWorld(true)

  const bones = new Map<JointName, THREE.Object3D>()
  for (const [joint, boneName] of Object.entries(JOINT_BONES)) {
    const bone = byName.get(boneName)
    if (bone === undefined) throw new Error(`夹具缺骨：${boneName}`)
    bones.set(joint as JointName, bone)
  }
  const leftShoulder = bones.get('shoulderL') as THREE.Object3D
  const zSign = leftShoulder.getWorldPosition(new THREE.Vector3()).x >= 0 ? 1 : -1

  const prim = gltf.json.meshes[0].primitives[0]
  const pos = readAccessor(gltf, prim.attributes.POSITION)
  const nrm = readAccessor(gltf, prim.attributes.NORMAL)
  const jnt = readAccessor(gltf, prim.attributes.JOINTS_0)
  const wgt = readAccessor(gltf, prim.attributes.WEIGHTS_0)
  const position = new THREE.BufferAttribute(pos.data, 3)
  const normal = new THREE.BufferAttribute(nrm.data, 3)
  const skinIndex = new THREE.BufferAttribute(jnt.data, 4)
  const skinWeight = new THREE.BufferAttribute(wgt.data, 4)
  // 三角形索引（贴皮分段/覆盖判定用）；顶点索引 < 2^24，readAccessor 的 Float32 承载无损。
  // accessor 读出的可能是 Uint16 风格整数值，统一转成普通数组方便 ArrayLike 消费。
  const index: number[] = prim.indices !== undefined
    ? Array.from(readAccessor(gltf, prim.indices).data)
    : []

  const skin = gltf.json.skins[0]
  const boneList = skin.joints.map((ni: number) => objs[ni])
  const ibm = readAccessor(gltf, skin.inverseBindMatrices)
  const boneInverses = skin.joints.map((_: number, k: number) => {
    const m = new THREE.Matrix4()
    const slice = Array.from(ibm.data.subarray(k * 16, k * 16 + 16))
    m.fromArray(slice)
    return m
  })

  // 参与渲染的顶点数（Body 节点的 extras；缺省按全部顶点算）
  const bodyNode = nodes.find((n) => n.mesh !== undefined)
  const bodyVertexCount = typeof bodyNode?.extras?.bodyVertexCount === 'number'
    ? bodyNode.extras.bodyVertexCount
    : pos.count

  const probe: number[] = []
  let soleY = Infinity
  for (let i = 0; i < bodyVertexCount; i++) {
    const y = position.getY(i)
    if (y < 0.45) probe.push(i)
    if (y < soleY) soleY = y
  }

  // 绑定姿态的骨位快照（加载时抓一份，之后用例改姿势也不影响）
  root.updateMatrixWorld(true)
  const bindWorld = new Map<string, THREE.Vector3>()
  for (const [name, obj] of byName) bindWorld.set(name, obj.getWorldPosition(new THREE.Vector3()))
  // 绑定姿态的世界朝向（加载时刻 = 绑定姿态 ✓，常量）
  const bindQuat = new Map<string, THREE.Quaternion>()
  for (const [name, obj] of byName) bindQuat.set(name, obj.getWorldQuaternion(new THREE.Quaternion()))
  // 扭转骨的骨轴钉在关节骨上（applyRigPose 的分布用；与运行时 bindRig 同口径）
  stashTwistAxes(bones, bindWorld)
  stashFingerAxes(byName, bindWorld)
  const bindLocal = snapshotLocal(byName)
  return {
    bones, byName, root, position, normal, skinIndex, skinWeight, index, boneList, boneInverses,
    probe, zSign, bindWorld, bindQuat, bindLocal, jointGroups, bodyVertexCount, soleY,
  }
}

/** 夹具的绑定态身体尺寸（groundY 用实测脚底）。测试里统一走它，别各自手写 boneAt。 */
export function fixtureMetrics(fx: RigFixture): BodyMetrics {
  return computeBodyMetrics(
    (n) => fx.bindWorld.get(n)?.clone() ?? new THREE.Vector3(),
    { soleY: fx.soleY },
  )
}

/**
 * 夹具的 RigBinding（rebindRig 的入参；字段口径与运行时的 bindRig 一致）。
 *
 * 只给 rebindRig 用：它要 jointGroups + byName + skeleton 三样，其余快照由它自己刷。
 */
export function fixtureBinding(fx: RigFixture): RigBinding {
  return {
    bones: fx.bones,
    restWorld: new Map(),
    restLocal: new Map(),
    byName: fx.byName,
    zSign: fx.zSign,
    boneRest: new Map(),
    boneAxis: new Map(),
    boneRestLocal: new Map(),
    boneRestQuat: new Map(),
    skeleton: { bones: fx.boneList, boneInverses: fx.boneInverses },
    jointGroups: fx.jointGroups,
    bodyVertexCount: fx.bodyVertexCount,
  }
}

/**
 * 深拷贝一份夹具（骨对象 / 逆绑定矩阵 / 顶点数组都换新，权重与索引共享）。
 *
 * rebindRig 会**原地**改骨位与 boneInverses，所以形变用例必须先克隆，
 * 否则一次形变就把共享夹具的骨架污染了（后面的用例量到的都是形变后的骨架）。
 */
export function cloneFixture(fx: RigFixture): RigFixture {
  const root = fx.root.clone(true)
  const byName = new Map<string, THREE.Object3D>()
  root.traverse((o) => { if (o.name !== '') byName.set(o.name, o) })
  const bones = new Map<JointName, THREE.Object3D>()
  for (const [joint, boneName] of Object.entries(JOINT_BONES)) {
    const bone = byName.get(boneName)
    if (bone === undefined) throw new Error(`克隆夹具缺骨：${boneName}`)
    bones.set(joint as JointName, bone)
  }
  const boneList = fx.boneList.map((b) => {
    const c = byName.get(b.name)
    if (c === undefined) throw new Error(`克隆夹具缺蒙皮骨：${b.name}`)
    return c
  })
  // 克隆出来的是**当前**（可能被上一个用例摆过姿势）的骨架：先按绑定局部变换摆回去，
  // 否则克隆夹具的 bindWorld / bindLocal 快照会被姿势污染。
  for (const [name, obj] of byName) {
    const b = fx.bindLocal.get(name)
    if (b === undefined) continue
    obj.position.copy(b.position)
    obj.quaternion.copy(b.quaternion)
    obj.scale.copy(b.scale)
  }
  root.updateMatrixWorld(true)
  const bindWorld = new Map<string, THREE.Vector3>()
  const bindQuat = new Map<string, THREE.Quaternion>()
  for (const [name, obj] of byName) {
    bindWorld.set(name, obj.getWorldPosition(new THREE.Vector3()))
    bindQuat.set(name, obj.getWorldQuaternion(new THREE.Quaternion()))
  }
  stashTwistAxes(bones, bindWorld)
  stashFingerAxes(byName, bindWorld)
  return {
    ...fx,
    bones,
    byName,
    root,
    boneList,
    boneInverses: fx.boneInverses.map((m) => m.clone()),
    position: new THREE.BufferAttribute(new Float32Array(fx.position.array as Float32Array), 3),
    bindWorld,
    bindQuat,
    bindLocal: snapshotLocal(byName),
  }
}

/**
 * 按（可能形变后的）顶点重算关节中心，并刷新夹具的绑定态快照。
 *
 * 与 viewer.applyBody 的「3.05 骨架跟随体型」同构（同一个 rebindRig），
 * 保证测试量到的骨架与实机形变后的骨架是同一套算法。
 * 调用方负责先把 positions 写进 fx.position（或直接用返回值的 position）。
 */
export function rebindFixture(fx: RigFixture, positions: Float32Array): RigFixture {
  // rebindRig 按关节顶点组重算骨位：骨架必须在绑定姿态下做（带着姿势重算会把
  // 关节中心算进姿势里）。先复位，再重绑。
  resetFixturePose(fx)
  rebindRig(fixtureBinding(fx), positions)
  fx.root.updateMatrixWorld(true)
  const bindWorld = new Map<string, THREE.Vector3>()
  const bindQuat = new Map<string, THREE.Quaternion>()
  for (const [name, obj] of fx.byName) {
    bindWorld.set(name, obj.getWorldPosition(new THREE.Vector3()))
    bindQuat.set(name, obj.getWorldQuaternion(new THREE.Quaternion()))
  }
  const probe: number[] = []
  let soleY = Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    const y = positions[i * 3 + 1]
    if (y < 0.45) probe.push(i)
    if (y < soleY) soleY = y
  }
  stashTwistAxes(fx.bones, bindWorld)
  stashFingerAxes(fx.byName, bindWorld)
  return { ...fx, bindWorld, bindQuat, bindLocal: snapshotLocal(fx.byName), probe, soleY }
}
