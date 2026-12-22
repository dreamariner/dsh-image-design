// 旧骨架档（换骨前拍的 ref.json）：识别，以及为什么不能钉关节表（issue 004 的「旧档可读」）。
//
// 版本号与换官方骨架是同一次提交（1552186），所以「没有 schemaVersion」正好等于「换骨前」。
// 这类档的关节表钉进当前骨架是另一个姿势：下面两份表取自本机真实旧档
// （zero/.image-design/refs），量出与当前库同名姿势差多少，钉住这个事实，
// 免得以后有人把旧关节表直接钉回来。回放走 legacyReplayPlan：有意图重解，
// 无意图映射当前同名预设。
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { isLegacyRefRecord, legacyReplayPlan, migrateRefRecord } from '../src/client/mannequin/archive.ts'
import { poseJoints, type JointRotations } from '../src/client/mannequin/poses.ts'
import { applyRigPose, lowestSkinnedY, type RigBinding, type SkinSample } from '../src/client/mannequin/rig.ts'
import { REF_SCHEMA_VERSION, type RefShotRecord } from '../src/contract.ts'
import { loadRigFixture, resetFixturePose } from './helpers/rig-fixture.ts'

const fx = loadRigFixture()
const sample: SkinSample = {
  position: fx.position,
  skinIndex: fx.skinIndex,
  skinWeight: fx.skinWeight,
  bones: fx.boneList,
  boneInverses: fx.boneInverses,
}
const binding = { bones: fx.bones, zSign: fx.zSign } as unknown as RigBinding

/** 旧档 shot-20261117-083010-a046（poseId = a-pose）的非零关节。 */
const LEGACY_A_POSE: JointRotations = {
  shoulderL: { x: 0, y: 0.06, z: 0.55 },
  elbowL: { x: -0.1, y: 0, z: 0.08 },
  shoulderR: { x: 0, y: -0.06, z: -0.55 },
  elbowR: { x: -0.1, y: 0, z: -0.08 },
}

/** 旧档 shot-20261118-205254-1758（poseId = sit）的非零关节。 */
const LEGACY_SIT: JointRotations = {
  shoulderL: { x: 0.011190111855312044, y: -0.10436216423431738, z: 1.7878729133311682 },
  elbowL: { x: -0.3336125689550309, y: -0.10091093534342292, z: -2.2459697205745353 },
  shoulderR: { x: -0.18262246343446967, y: 0.2306128320141247, z: -0.4021956702933952 },
  elbowR: { x: 0.6050561258764124, y: 0.12696529557386907, z: 0.7748843668988371 },
  hipL: { x: -0.0005895917507620857, y: -0.005359108473344321, z: -0.11346384184981903 },
  kneeL: { x: -0.04067076929936888, y: 0.011613167738431626, z: -0.04790908538206504 },
  hipR: { x: -0.0005895917507546479, y: 0.0053591084733438975, z: 0.11346384184981904 },
  kneeR: { x: -0.04067076929938434, y: -0.011613167738428784, z: 0.047909085382065245 },
}

/** 钉关节表并落地（与 pose-geometry 门禁同一套），返回骨的落地后高度（cm）。 */
function groundedY(table: JointRotations, bone: string): number {
  resetFixturePose(fx)
  applyRigPose(binding, table)
  fx.root.updateMatrixWorld(true)
  const minY = lowestSkinnedY(sample, fx.probe)
  const obj = fx.byName.get(bone)
  if (obj === undefined) throw new Error(`夹具缺骨：${bone}`)
  return (obj.getWorldPosition(new THREE.Vector3()).y - minY) * 100
}

const record = (schemaVersion?: number): RefShotRecord => ({
  ...(schemaVersion === undefined ? {} : { schemaVersion }),
  id: 'ref-x',
  createdAt: '2026-11-17T00:30:10.379Z',
  body: { height: 170, headRatio: 7.5, shoulderWidth: 1, bust: 1, waist: 1, hip: 1, limbThickness: 1, armLength: 1, legLength: 1 },
  poseId: 'a-pose',
  joints: { ...LEGACY_A_POSE },
  camera: { shot: 'full' },
  images: [{ file: 'ref-x_001.png' }],
})

describe('旧骨架档：识别', () => {
  it('没有 schemaVersion = 换骨前的旧档；有版本号（含迁移后）不是', () => {
    expect(isLegacyRefRecord(record())).toBe(true)
    expect(isLegacyRefRecord(record(REF_SCHEMA_VERSION))).toBe(false)
    expect(isLegacyRefRecord(migrateRefRecord(record()))).toBe(false)
  })

  it('旧档照样能读能迁移（图片与清单不受影响，只是姿势不回放）', () => {
    const out = migrateRefRecord(record())
    expect(out.schemaVersion).toBe(REF_SCHEMA_VERSION)
    expect(out.joints.shoulderL).toEqual(LEGACY_A_POSE.shoulderL)
    expect(out.images).toEqual([{ file: 'ref-x_001.png' }])
  })
})

describe('旧骨架档：回放计划（不回放旧关节表）', () => {
  it('无意图的库内姿势：映射当前同名预设', () => {
    expect(legacyReplayPlan(record())).toEqual({ kind: 'preset', poseId: 'a-pose' })
  })

  it('带意图的旧档：按意图重解，不读旧关节表', () => {
    const legacyWithTargets: RefShotRecord = {
      ...record(),
      poseId: 'sit',
      joints: { ...LEGACY_SIT },
      targets: {
        root: { x: 0, y: 0.4818272959303419, z: 0 },
        effectors: {
          handL: { anchor: { part: 'leftThigh', t: 0.48, radialDeg: 5, gapM: 0.002 } },
        },
      } as RefShotRecord['targets'],
    }
    const plan = legacyReplayPlan(legacyWithTargets)
    expect(plan?.kind).toBe('targets')
    if (plan?.kind === 'targets') {
      expect(plan.targets.effectors.handL?.anchor).toEqual({
        part: 'leftThigh', t: 0.48, radialDeg: 5, gapM: 0.002,
      })
      expect(plan.targets.root.y).toBeCloseTo(0.4818272959303419, 9)
    }
  })

  it('无意图且 poseId 不在当前姿势库：拒绝（plan 为 null）', () => {
    expect(legacyReplayPlan({ ...record(), poseId: 'custom-old-pose' })).toBeNull()
  })
})

describe('旧骨架档：为什么不能钉关节表（实测钉住）', () => {
  it('旧 a-pose 表钉进当前骨架：双手比当前库的 a-pose 高 15cm 以上', () => {
    const legacy = groundedY(LEGACY_A_POSE, 'mixamorigLeftHand')
    const cur = groundedY(poseJoints('a-pose'), 'mixamorigLeftHand')
    console.log(`[旧档] a-pose 左手高度：旧档表 ${legacy.toFixed(1)}cm，当前库 ${cur.toFixed(1)}cm`)
    expect(legacy - cur).toBeGreaterThan(15)
  })

  it('旧 sit 表钉进当前骨架：双脚落地、骨盆在站立高度（人站着，不是在坐）', () => {
    const foot = groundedY(LEGACY_SIT, 'mixamorigLeftFoot')
    const hips = groundedY(LEGACY_SIT, 'mixamorigHips')
    console.log(`[旧档] sit 钉进当前骨架：左脚 ${foot.toFixed(1)}cm，骨盆 ${hips.toFixed(1)}cm（站姿骨盆约 90cm）`)
    expect(foot).toBeLessThan(15)
    expect(hips).toBeGreaterThan(80)
  })
})
