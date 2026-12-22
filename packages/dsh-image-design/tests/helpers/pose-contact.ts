// 姿势碰撞门禁：用**体段碰撞体**（沿肢体轴打射线量内外）断言「不穿模」。
//
// 为什么不用旧的 pose-clip 审计：旧判据靠「面法线多数表决 + 符号门槛 + 缝区剔除」，
// 在关节凹陷与大倾角面上会漏判——实机截图里手明显陷进大腿，审计却报「无穿插」。
// 于是「调到审计说 0 为止」是循环论证：判据错了，调出来的角度必然也错。
//
// 新判据（两法交叉，符号无歧义）：
//   · 轴心在肢体内部 → 从轴心沿「轴心→查询点」打射线，第一个命中就是外表面；
//   · 命中面必须属于该肢体，否则说明射线从别的部位/空洞穿出去了，不能拿来判内外；
//   · 查询点比命中点更近 = 点在体内，差值就是穿深。
// 深度量的是「沿径向到表面的距离」，比真正的最短距离略保守，但符号可靠。

import * as THREE from 'three'
import { poseJoints, type JointRotations } from '../../src/client/mannequin/poses.ts'
import { applyRigPose, type PoseExtras, type RigBinding } from '../../src/client/mannequin/rig.ts'
import { CollisionSurface, BodyPartCollider } from '../../src/client/mannequin/contact.ts'
import {
  BONE, TORSO_BONE_SET, footBones, foreArmBones, handBones, shinBones, thighBones, upperArmBones,
  type Side,
} from '../../src/client/mannequin/body.ts'
import type { RigFixture } from './rig-fixture.ts'

/**
 * 碰撞目标：躯干（含上胸）+ 头 + 双腿（手臂可能撞到的部位）。
 *
 * 官方权重下大腿 / 小腿下段的主导骨是**扭转骨**（UpLegTwist / LegTwist）、髋两侧是
 * pelvis.L/R、肩胛区是 scapula.L/R ⇒ 必须按骨组收，否则目标面片集整段缺失，
 * 穿深判据会漏判（换骨架后的重标，issue 010 Phase 1）。
 *
 * 头与上胸是 2026-12-08 补进来的：此前审计**看不见**这两处（实测基体 case-18 的手
 * 在头里 63mm、随机体型 case-4 的拇指在胸骨后 41mm，审计都报 0）。碰撞云里一直有
 * head 与 torsoChest 两段，判据与审计口径不一致时量出来的「判据误差」没有意义。
 */
/**
 * 肩关节区半径（米）：上臂**近端**（Arm 主导）且离肩关节这么近的顶点不参与
 * 「手臂 vs 躯干」的穿深审计。
 *
 * 为什么：上臂近端的皮肤与肩胛 / 锁骨的皮肤在解剖上就是连续的（三角肌盖在肩关节上）。
 * 手臂一抬起来，上臂近端的顶点必然落在「躯干面」的内侧 —— 审计按主导骨收面片，
 * 肩胛 / 锁骨主导的面正好盖在它外面，径向射线打到的是肩帽外表面，读数就是
 * 「肩关节到肩帽外皮的距离」。实测（fuzz 随机体型 case-10）：离肩关节 5.3cm 的上臂
 * 顶点读数 85.8mm，而关节只动 1e-16 弧度（脊柱限位的四元数往返）读数就在 0 与 85.8mm
 * 之间翻 —— 命中面的归属在肩帽边界上不确定，这种读数既不是穿模也不稳定，不能当门禁。
 * 上臂远端（ArmTwist 主导）、前臂、手照常审计，「上臂压进胸侧」由它们兜住。
 */
const SHOULDER_ZONE_M = 0.10

const TARGET_BONES = new Set<string>([
  ...TORSO_BONE_SET,
  ...thighBones('Left'), ...thighBones('Right'),
  ...shinBones('Left'), ...shinBones('Right'),
  ...footBones('Left'), ...footBones('Right'),
  BONE.head,
])

/** 一侧手臂的全部带权重骨（上臂 + 前臂 + 手；含扭转骨与指骨）。 */
export function armBones(side: Side): string[] {
  return [...upperArmBones(side), ...foreArmBones(side), ...handBones(side)]
}

/** 穿深审计只认**渲染顶点**：helper / joint 立方体没有面，却带着官方权重
 *  （joint-ground 立方体挂在 Hips 上、绑定态在髋下 0.95m，坐姿里被拖到 y≈−0.43），
 *  混进源点集 / 目标面片集会把读数整个带偏 ✗。 */
export function isBodyVertex(fx: RigFixture, i: number): boolean {
  return i < fx.bodyVertexCount
}

export interface PoseContact {
  /** 最大穿深（米）。 */
  maxPen: number
  /** 穿得最深的部位说明。 */
  label: string
  /** 各部位的穿深（米），键为部位名。 */
  byPart: Record<string, number>
  /** 穿得最深的顶点位置（调试用）。 */
  deepestPos?: [number, number, number]
  /**
   * **链**（上臂 + 前臂，不含手）的最大穿深与部位说明（issue 010 Phase 3b）。
   *
   * 为什么要分开：链的穿深由肘位（swivel）决定，手的穿深由目标投影 + 指尖避让决定，
   * 两者的修法不同；混在一个数里，链的改善会被手的恶化掩盖（Phase 3b 实测就是靠
   * 逐例明细才看清「链降了、手反而 96mm」）。
   */
  chainPen: number
  chainLabel: string
  /**
   * 链的**软接触**：上臂 vs 躯干 / 上胸（肋侧 / 腋下）。
   *
   * 解剖上这一类是软组织压缩（真人上臂压在肋侧能压进去一两厘米），与「大腿入腹」
   * 同类；前臂入躯干 / 头、上臂入头 / 腿是骨对骨的硬接触。分开量是为了让门禁知道
   * 「还差的是哪一类」，不是给软接触开口子（它仍受自己的门限约束）。
   */
  chainSoftPen: number
  chainSoftLabel: string
  /** 链的**硬接触**：前臂 vs 任何部位、上臂 vs 头 / 腿。 */
  chainHardPen: number
  chainHardLabel: string
  /** **手**（腕 + 掌 + 指）的最大穿深与部位说明。 */
  handPen: number
  handLabel: string
}

/** 蒙皮后整身顶点世界坐标。 */
/**
 * 蒙皮（bind 位置 → 姿势后的世界位置）。
 *
 * @param offsets 可选的 bind 空间位移（顶点 → 偏移）：手指卷曲层用 ✓
 */
export function skinPositions(
  fx: RigFixture,
  joints: ReturnType<typeof poseJoints>,
  offsets?: Map<number, THREE.Vector3>,
  extras?: PoseExtras,
): Float32Array {
  applyRigPose(
    { bones: fx.bones, zSign: fx.zSign, byName: fx.byName } as unknown as RigBinding,
    joints,
    extras,
  )
  fx.root.updateMatrixWorld(true)
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  const out = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    const off = offsets?.get(i)
    const px = fx.position.getX(i) + (off?.x ?? 0)
    const py = fx.position.getY(i) + (off?.y ?? 0)
    const pz = fx.position.getZ(i) + (off?.z ?? 0)
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(i, k)
      if (w === 0) continue
      const b = fx.skinIndex.getComponent(i, k)
      const bone = fx.boneList[b]
      if (bone === undefined) continue
      m.multiplyMatrices(bone.matrixWorld, fx.boneInverses[b])
      v.set(px, py, pz).applyMatrix4(m)
      x += w * v.x; y += w * v.y; z += w * v.z
    }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z
  }
  return out
}

/** 顶点的主导骨名。 */
export function dominantBone(fx: RigFixture, i: number): string {
  let bw = 0, bj = 0
  for (let k = 0; k < 4; k++) {
    const w = fx.skinWeight.getComponent(i, k)
    if (w > bw) { bw = w; bj = fx.skinIndex.getComponent(i, k) }
  }
  return fx.boneList[bj]?.name ?? ''
}

/** 目标部位的面片索引（三个顶点里至少两个属于目标部位；见 contact.ts 的说明）。 */
export function targetFaceIndices(fx: RigFixture): Uint32Array {
  const set = new Set<number>()
  for (let i = 0; i < fx.bodyVertexCount; i++) if (TARGET_BONES.has(dominantBone(fx, i))) set.add(i)
  const out: number[] = []
  for (let t = 0; t < fx.index.length; t += 3) {
    const a = fx.index[t], b = fx.index[t + 1], c = fx.index[t + 2]
    const hits = (set.has(a) ? 1 : 0) + (set.has(b) ? 1 : 0) + (set.has(c) ? 1 : 0)
    if (hits >= 2) out.push(a, b, c)
  }
  return Uint32Array.from(out)
}

/** 该姿势下手臂相对躯干/腿的穿模情况。 */
export function poseContact(fx: RigFixture, poseId: string): PoseContact {
  return poseContactJoints(fx, poseJoints(poseId))
}

/** 任意关节表下手臂相对躯干/腿的穿模情况（求解器输出的姿势也走这条判据 ✓）。 */
export function poseContactJoints(
  fx: RigFixture,
  joints: JointRotations,
  offsets?: Map<number, THREE.Vector3>,
  extras?: PoseExtras,
): PoseContact {
  const posed = skinPositions(fx, joints, offsets, extras)
  const bindNormals = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    bindNormals[i * 3] = fx.normal.getX(i)
    bindNormals[i * 3 + 1] = fx.normal.getY(i)
    bindNormals[i * 3 + 2] = fx.normal.getZ(i)
  }
  const idx = targetFaceIndices(fx)
  const surface = new CollisionSurface({ positions: posed, indices: idx, bindNormals })
  const boneOfFace = (f: number) => dominantBone(fx, idx[f * 3])
  const at = (bone: string) => fx.byName.get(bone)!.getWorldPosition(new THREE.Vector3())
  const is = (...names: string[]) => {
    const set = new Set(names)
    return (f: number) => set.has(boneOfFace(f))
  }
  const parts: BodyPartCollider[] = [
    new BodyPartCollider('左大腿', at('mixamorigLeftUpLeg'), at('mixamorigLeftLeg'), surface, is(...thighBones('Left'))),
    new BodyPartCollider('右大腿', at('mixamorigRightUpLeg'), at('mixamorigRightLeg'), surface, is(...thighBones('Right'))),
    new BodyPartCollider('左小腿', at('mixamorigLeftLeg'), at('mixamorigLeftFoot'), surface, is(...shinBones('Left'))),
    new BodyPartCollider('右小腿', at('mixamorigRightLeg'), at('mixamorigRightFoot'), surface, is(...shinBones('Right'))),
    new BodyPartCollider('躯干', at('mixamorigHips'), at('mixamorigSpine3'), surface, is(...TORSO_BONE_SET)),
    // 上胸（spine3 以上到颈根）与头：与躯干段共轴相接，各管自己的轴向范围（strictRange）。
    // 躯干段的轴止于 spine3，颈根 / 胸骨后的点会被夹到轴端再打射线，胸腔中线那条射线
    // 直接穿过颈孔 → 报 0（盲区，2026-12-08 实测拇指在胸骨后 41mm 而审计报 0）。
    new BodyPartCollider('上胸', at('mixamorigSpine3'), at('mixamorigNeck'), surface, is(...TORSO_BONE_SET), true),
    new BodyPartCollider('头', at('mixamorigNeck'), at('mixamorigHeadTop'), surface, is(BONE.head), true),
  ]
  const armSet = new Set([...armBones('Left'), ...armBones('Right')])
  const handSet = new Set([...handBones('Left'), ...handBones('Right')])
  const armIdx: number[] = []
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (armSet.has(dominantBone(fx, i))) armIdx.push(i)
  }
  const p = new THREE.Vector3()
  const byPart: Record<string, number> = {}
  let maxPen = 0, label = ''
  let chainPen = 0, chainLabel = ''
  let chainSoftPen = 0, chainSoftLabel = ''
  let chainHardPen = 0, chainHardLabel = ''
  let handPen = 0, handLabel = ''
  const upperSet = new Set([...upperArmBones('Left'), ...upperArmBones('Right')])
  let deepestPos: [number, number, number] | undefined
  // 肩关节位置（两侧）：上臂近端顶点离它 < SHOULDER_ZONE_M 的跳过（见该常量的说明）
  const shoulderAt: Record<'Left' | 'Right', THREE.Vector3> = {
    Left: at('mixamorigLeftArm'),
    Right: at('mixamorigRightArm'),
  }
  for (const i of armIdx) {
    p.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
    const bone = dominantBone(fx, i)
    const sideOfBone: 'Left' | 'Right' = bone.includes('Left') ? 'Left' : 'Right'
    if (
      (bone === `mixamorig${sideOfBone}Arm`)
      && p.distanceTo(shoulderAt[sideOfBone]) < SHOULDER_ZONE_M
    ) continue
    const isHand = handSet.has(bone)
    for (const part of parts) {
      const d = part.depth(p)
      if (d > (byPart[part.name] ?? 0)) byPart[part.name] = d
      if (d > maxPen) {
        maxPen = d
        label = `${part.name}（${bone}）`
        deepestPos = [p.x, p.y, p.z]
      }
      if (isHand) {
        if (d > handPen) { handPen = d; handLabel = `${part.name}（${bone}）` }
      } else {
        if (d > chainPen) { chainPen = d; chainLabel = `${part.name}（${bone}）` }
        const soft = upperSet.has(bone) && (part.name === '躯干' || part.name === '上胸')
        if (soft) {
          if (d > chainSoftPen) { chainSoftPen = d; chainSoftLabel = `${part.name}（${bone}）` }
        } else if (d > chainHardPen) { chainHardPen = d; chainHardLabel = `${part.name}（${bone}）` }
      }
    }
  }
  return {
    maxPen, label, byPart, deepestPos,
    chainPen, chainLabel, chainSoftPen, chainSoftLabel, chainHardPen, chainHardLabel,
    handPen, handLabel,
  }
}

/**
 * 手掌相对大腿面的间隙（米）：正 = 在腿面之上，负 = 陷进腿里。
 * 坐姿/跪坐的「手搭在大腿上」就靠这条断言把关（要接触级，不能悬空也不能陷进去）。
 */
export function handThighGap(fx: RigFixture, poseId: string, side: 'Left' | 'Right'): number {
  return handThighGapJoints(fx, poseJoints(poseId), side)
}

/** 任意关节表下，手掌相对大腿面的间隙（米）。 */
export function handThighGapJoints(
  fx: RigFixture, joints: JointRotations, side: 'Left' | 'Right',
): number {
  const posed = skinPositions(fx, joints)
  const bindNormals = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    bindNormals[i * 3] = fx.normal.getX(i)
    bindNormals[i * 3 + 1] = fx.normal.getY(i)
    bindNormals[i * 3 + 2] = fx.normal.getZ(i)
  }
  const idx = targetFaceIndices(fx)
  const surface = new CollisionSurface({ positions: posed, indices: idx, bindNormals })
  const boneOfFace = (f: number) => dominantBone(fx, idx[f * 3])
  const at = (bone: string) => fx.byName.get(bone)!.getWorldPosition(new THREE.Vector3())
  const thighSet = new Set(thighBones(side))
  const thigh = new BodyPartCollider(
    side === 'Left' ? '左大腿' : '右大腿',
    at(`mixamorig${side}UpLeg`), at(`mixamorig${side}Leg`), surface,
    (f: number) => thighSet.has(boneOfFace(f)),
  )
  const handSet = new Set(handBones(side))
  const palm: number[] = []
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (handSet.has(dominantBone(fx, i))) palm.push(i)
  }
  const p = new THREE.Vector3()
  let gap = Infinity
  // ⚠ 早先每 4 个顶点取 1 个（`k += 4`）：间隙读数会漏掉最贴近腿面的那个顶点，
  //   实测 sit / kneel 的读数因此偏乐观 ~1.6mm（顶点的间距量级）。判据量的是极值，
  //   抽样就是漏判，全部顶点都要量。
  for (let k = 0; k < palm.length; k++) {
    const i = palm[k]
    p.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
    const g = thigh.gap(p)
    if (g < gap) gap = g
  }
  return gap
}

/**
 * 「手搭大腿」的接触判据（米）：掌心贴住腿面 + 掌心朝腿 + 指尖不扎腿。
 *
 * 为什么不用「手离腿面的总距离」：手腕那截肉最厚（掌厚 31mm vs 掌脊 23mm），
 * 手掌搭在腿上时**腕肉压进腿面几毫米是正常的**（真人就是这样），拿它当
 * 「穿模」会误判；而悬空的手（原始 bug：手浮在腿面上方 17~24mm）用同一个
 * 判据又看不出来。分开量才分得清：
 *   · gap      掌/指离腿面的最小间隙（负 = 陷进去）
 *   · tipGap   指尖离腿面的最小间隙（卷指会翘起来，不该扎进腿）
 *   · palmFacing 贴住腿面的那一侧是不是**掌心**（手背贴腿会被判出来 ✓）
 */
export interface HandThighContact {
  /** 掌/指离腿面的最小间隙（米）：负 = 陷进腿里。 */
  gap: number
  /** 指尖离腿面的最小间隙（米）。 */
  tipGap: number
  /** 贴住腿面的那一侧是不是掌心。 */
  palmFacing: boolean
}

/**
 * 量手相对大腿面的接触情况。
 *
 * @param rest 手部静息系（用来分「掌心侧/手背侧」与「指尖」：手的形状是刚体，
 *             绑定姿态分好类，姿势里不变 ✓）。
 */
export function handThighContact(
  fx: RigFixture,
  joints: JointRotations,
  side: 'Left' | 'Right',
  rest: { forward: THREE.Vector3; normal: THREE.Vector3 },
): HandThighContact {
  const posed = skinPositions(fx, joints)
  const bindNormals = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    bindNormals[i * 3] = fx.normal.getX(i)
    bindNormals[i * 3 + 1] = fx.normal.getY(i)
    bindNormals[i * 3 + 2] = fx.normal.getZ(i)
  }
  const idx = targetFaceIndices(fx)
  const surface = new CollisionSurface({ positions: posed, indices: idx, bindNormals })
  const boneOfFace = (f: number) => dominantBone(fx, idx[f * 3])
  const at = (bone: string) => fx.byName.get(bone)!.getWorldPosition(new THREE.Vector3())
  const thighSet = new Set(thighBones(side))
  const thigh = new BodyPartCollider(
    side === 'Left' ? '左大腿' : '右大腿',
    at(`mixamorig${side}UpLeg`), at(`mixamorig${side}Leg`), surface,
    (f: number) => thighSet.has(boneOfFace(f)),
  )
  const wristBind = fx.bindWorld.get(`mixamorig${side}Hand`)!
  const bindPos = (i: number) => new THREE.Vector3(
    fx.position.getX(i), fx.position.getY(i), fx.position.getZ(i),
  )
  // 手部顶点在绑定姿态里的分类（刚体 → 姿势里不变 ✓）
  const handSet = new Set(handBones(side))
  const handIdx: number[] = []
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (handSet.has(dominantBone(fx, i))) handIdx.push(i)
  }
  const depthOf = new Map<number, number>()
  const alongOf = new Map<number, number>()
  let maxAlong = 0
  for (const i of handIdx) {
    const d = bindPos(i).sub(wristBind)
    depthOf.set(i, d.dot(rest.normal))
    alongOf.set(i, d.dot(rest.forward))
    maxAlong = Math.max(maxAlong, alongOf.get(i)!)
  }
  const p = new THREE.Vector3()
  let gap = Infinity
  let tipGap = Infinity
  let palmHits = 0
  let backHits = 0
  for (const i of handIdx) {
    p.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
    const g = thigh.gap(p)
    if (g < gap) gap = g
    if (alongOf.get(i)! > maxAlong * 0.85 && g < tipGap) tipGap = g
    // 接触斑（离腿面 5mm 以内）里，掌心侧 vs 手背侧各占多少
    if (g < 0.005) {
      if (depthOf.get(i)! > 0.005) palmHits++
      else if (depthOf.get(i)! < -0.005) backHits++
    }
  }
  return {
    gap,
    tipGap,
    palmFacing: palmHits + backHits > 0 && palmHits >= backHits,
  }
}
