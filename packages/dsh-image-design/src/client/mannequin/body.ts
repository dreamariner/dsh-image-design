// 骨架命名与骨组工具。
//
// 人偶是**真实人体网格 + 官方骨架**（MakeHuman base.obj → 官方 mhskel 子集 → 官方
// 权重，见 scripts/build-mannequin-body.mjs / fetch-makehuman-rig.mjs）。
// 体型参数走 morph 管线（shape3.ts：macrodetails 全族 + 局部雕刻 + cm 测量求解），
// 骨架跟随体型（rig.rebindRig 按关节顶点组重算关节中心）；身高走外层整体缩放。
//
// 003 时代的解析形变场（shape.ts 的 1D 剖面 / 胶囊场）与 positionTunes / lengthTunes
// 已随 morph 管线退役（issue 010 Phase 1d）：运行时无人调用，参数面也已被
// macrodetails + 21 项测量 + 局部雕刻覆盖。

export const JOINT_NAMES = [
  'pelvis', 'spine', 'chest', 'neck', 'head',
  'clavicleL', 'shoulderL', 'elbowL', 'wristL',
  'clavicleR', 'shoulderR', 'elbowR', 'wristR',
  'hipL', 'kneeL', 'ankleL', 'toesL',
  'hipR', 'kneeR', 'ankleR', 'toesR',
] as const

export type JointName = (typeof JOINT_NAMES)[number]

/** 骨名（与 build-mannequin-body.mjs 里建的骨架一一对应）。 */
export const BONE = {
  hips: 'mixamorigHips',
  spine: 'mixamorigSpine',
  spine1: 'mixamorigSpine1',
  spine2: 'mixamorigSpine2',
  spine3: 'mixamorigSpine3',
  neck: 'mixamorigNeck',
  neck1: 'mixamorigNeck1',
  neck2: 'mixamorigNeck2',
  head: 'mixamorigHead',
  headTop: 'mixamorigHeadTop',
  clavicleL: 'mixamorigLeftShoulder',
  scapulaL: 'mixamorigLeftScapula',
  armL: 'mixamorigLeftArm',
  armTwistL: 'mixamorigLeftArmTwist',
  foreArmL: 'mixamorigLeftForeArm',
  foreArmTwistL: 'mixamorigLeftForeArmTwist',
  handL: 'mixamorigLeftHand',
  handEndL: 'mixamorigLeftHandEnd',
  pelvisL: 'mixamorigLeftPelvis',
  upLegL: 'mixamorigLeftUpLeg',
  upLegTwistL: 'mixamorigLeftUpLegTwist',
  legL: 'mixamorigLeftLeg',
  legTwistL: 'mixamorigLeftLegTwist',
  footL: 'mixamorigLeftFoot',
  toeL: 'mixamorigLeftToeBase',
  clavicleR: 'mixamorigRightShoulder',
  scapulaR: 'mixamorigRightScapula',
  armR: 'mixamorigRightArm',
  armTwistR: 'mixamorigRightArmTwist',
  foreArmR: 'mixamorigRightForeArm',
  foreArmTwistR: 'mixamorigRightForeArmTwist',
  handR: 'mixamorigRightHand',
  handEndR: 'mixamorigRightHandEnd',
  pelvisR: 'mixamorigRightPelvis',
  upLegR: 'mixamorigRightUpLeg',
  upLegTwistR: 'mixamorigRightUpLegTwist',
  legR: 'mixamorigRightLeg',
  legTwistR: 'mixamorigRightLegTwist',
  footR: 'mixamorigRightFoot',
  toeR: 'mixamorigRightToeBase',
} as const

/** 身体侧别（骨名里的 Left / Right）。 */
export type Side = 'Left' | 'Right'

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'] as const
const METACARPALS = ['Index', 'Middle', 'Ring', 'Pinky'] as const
const TOES = ['Big', 'Index', 'Middle', 'Ring', 'Pinky'] as const

/**
 * 一侧手的全部**带权重**的骨（腕 + 4 掌骨 + 15 指骨）。
 *
 * 官方权重下手的顶点主导骨是这些骨中的某一个（旧自算权重下只有 Hand / HandEnd），
 * 所以凡是「按主导骨取手的顶点」的地方（探针、体积、手部静息系、手指卷曲场）都
 * 必须按这个集合取，否则手指顶点会整体消失。
 */
export function handBones(side: Side): string[] {
  const out = [`mixamorig${side}Hand`]
  for (const f of METACARPALS) out.push(`mixamorig${side}Hand${f}Meta`)
  for (const f of FINGERS) for (const k of [1, 2, 3]) out.push(`mixamorig${side}Hand${f}${k}`)
  return out
}

/** 一侧手指骨（15 根；不含腕与掌骨）。 */
export function fingerBones(side: Side): string[] {
  const out: string[] = []
  for (const f of FINGERS) for (const k of [1, 2, 3]) out.push(`mixamorig${side}Hand${f}${k}`)
  return out
}

/** 一侧足的全部带权重的骨（足 + 14 趾骨；大脚趾只有两节）。 */
export function footBones(side: Side): string[] {
  const out = [`mixamorig${side}Foot`]
  for (const t of TOES) {
    const segs = t === 'Big' ? [1, 2] : [1, 2, 3]
    for (const k of segs) out.push(`mixamorig${side}Toe${t}${k}`)
  }
  return out
}

/** 一侧上臂的骨（近端 + 扭转骨）。 */
export function upperArmBones(side: Side): string[] {
  return side === 'Left' ? [BONE.armL, BONE.armTwistL] : [BONE.armR, BONE.armTwistR]
}

/** 一侧前臂的骨（近端 + 扭转骨）。 */
export function foreArmBones(side: Side): string[] {
  return side === 'Left' ? [BONE.foreArmL, BONE.foreArmTwistL] : [BONE.foreArmR, BONE.foreArmTwistR]
}

/** 一侧大腿的骨（近端 + 扭转骨）。 */
export function thighBones(side: Side): string[] {
  return side === 'Left' ? [BONE.upLegL, BONE.upLegTwistL] : [BONE.upLegR, BONE.upLegTwistR]
}

/** 一侧小腿的骨（近端 + 扭转骨）。 */
export function shinBones(side: Side): string[] {
  return side === 'Left' ? [BONE.legL, BONE.legTwistL] : [BONE.legR, BONE.legTwistR]
}

/**
 * 躯干骨集（躯干碰撞段按它收顶点）。
 *
 * 含骨盆（pelvis.L/R）与肩胛（scapula.L/R）：官方权重下髋两侧与肩胛区的顶点主导骨
 * 是它们，漏掉会让下腹 / 髋侧 / 腋下在碰撞云里消失。颈 3 段也全在。
 */
export const TORSO_BONE_SET: ReadonlySet<string> = new Set([
  BONE.hips, BONE.spine, BONE.spine1, BONE.spine2, BONE.spine3,
  BONE.neck, BONE.neck1, BONE.neck2,
  BONE.clavicleL, BONE.clavicleR, BONE.scapulaL, BONE.scapulaR,
  BONE.pelvisL, BONE.pelvisR,
])
