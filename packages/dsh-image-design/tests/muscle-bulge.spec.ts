// 肌肉隆起门禁（issue 010 Phase 4 余项）：按关节角与体型肌肉量驱动的渲染侧位移场。
//
// 守的是四件事：
//   1) **绑定姿态零位移**：全零关节表下累计结果为空（morph 出的位置不被动）；
//   2) **单调与有界**：激活量随几何关节角单调增，位移幅度跟着单调增；任意姿势下
//      每顶点位移不超过 muscle.ts 声明的上限（MUSCLE_TOTAL_CAP_M）；
//   3) **渲染侧隔离**：位移只写在渲染顶点上，host.applyPose（碰撞云 / 审计 / 求解器
//      看到的几何）逐位不变；
//   4) **随体型走**：换体型（morphedFixture + randomBodyParams）后顶点集合与权重
//      跟着新几何走，不是写死的下标。
//
// 激活量口径见 muscle.ts 头注：几何夹角（三骨链 / 骨向与躯干系），不用欧拉分量。
// 所有用例走确定性种子，同输入逐位一致。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { loadRigFixture, resetFixturePose, type RigFixture } from './helpers/rig-fixture.ts'
import { morphedFixture, mulberry32, randomBodyParams } from './helpers/pose-fuzz.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { poseJoints, type JointRotations } from '../src/client/mannequin/poses.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import {
  accumulateMuscle,
  bakeMuscleFields,
  measureMusclePose,
  muscleActivationOf,
  MUSCLE_GROUPS,
  MUSCLE_TOTAL_CAP_M,
  MUSCLE_BULGE_STRENGTH,
  type MuscleData,
  type MuscleGroupId,
} from '../src/client/mannequin/muscle.ts'

const fixture = loadRigFixture()
const binding = { bones: fixture.bones, zSign: fixture.zSign, byName: fixture.byName } as unknown as RigBinding
const bindHipsLocal = fixture.byName.get(BONE.hips)!.position.clone()

/** 夹具的烘焙输入（与 viewer 的 bakeMuscleFields 同口径）。 */
function fixtureBakeInput(fx: RigFixture): Parameters<typeof bakeMuscleFields>[0] {
  return {
    position: fx.position.array as Float32Array,
    normal: fx.normal.array as Float32Array,
    vertexCount: fx.bodyVertexCount,
    skinIndex: fx.skinIndex,
    skinWeight: fx.skinWeight,
    boneIndex: (name) => fx.boneList.findIndex((b) => b.name === name),
    bindBonePos: (idx) => fx.bindWorld.get(fx.boneList[idx].name)?.clone() ?? new THREE.Vector3(),
  }
}

function bakeOf(fx: RigFixture = fixture): MuscleData {
  return bakeMuscleFields(fixtureBakeInput(fx))
}

const bonePosOf = (fx: RigFixture) => (name: string) =>
  fx.byName.get(name)!.getWorldPosition(new THREE.Vector3())

/** 摆姿势（先复位髋位置，避免上一个用例的根位渗进来）。 */
function setPose(fx: RigFixture, poseId: string, over: Record<string, { x: number; y: number; z: number }> = {}): void {
  fx.byName.get(BONE.hips)!.position.copy(bindHipsLocal)
  const joints: JointRotations = poseJoints(poseId)
  for (const [k, v] of Object.entries(over)) joints[k] = v
  applyRigPose({ bones: fx.bones, zSign: fx.zSign, byName: fx.byName } as unknown as RigBinding, joints)
  fx.root.updateMatrixWorld(true)
}

function maxDisp(out: Map<number, THREE.Vector3>): number {
  let mx = 0
  for (const d of out.values()) mx = Math.max(mx, d.length())
  return mx
}

function zeroTable(): JointRotations {
  const t: JointRotations = {}
  for (const j of Object.keys(poseJoints('a-pose'))) t[j] = { x: 0, y: 0, z: 0 }
  return t
}

describe('肌肉隆起：烘焙口径', () => {
  it('肌群表至少覆盖任务要求的八类（每侧一份），字段完整', () => {
    const ids = new Set(MUSCLE_GROUPS.map((g) => g.id))
    const required: MuscleGroupId[] = [
      'bicepsL', 'bicepsR', 'tricepsL', 'tricepsR',
      'quadricepsL', 'quadricepsR', 'hamstringsL', 'hamstringsR',
      'gastrocnemiusL', 'gastrocnemiusR',
      'gluteusL', 'gluteusR',
      'pectoralisL', 'pectoralisR',
      'deltoidL', 'deltoidR',
    ]
    for (const id of required) expect(ids.has(id), `缺肌群 ${id}`).toBe(true)
    for (const g of MUSCLE_GROUPS) {
      expect(g.weightBones.length, `${g.id} 权重骨集为空`).toBeGreaterThan(0)
      expect(g.maxBulgeM, `${g.id} 上限非正`).toBeGreaterThan(0)
      expect(g.maxBulgeM, `${g.id} 上限超过总上限`).toBeLessThanOrEqual(MUSCLE_TOTAL_CAP_M)
    }
  })

  it('绑定姿态零位移：全零关节表下累计结果为空', () => {
    const data = bakeOf()
    resetFixturePose(fixture)
    const out = new Map<number, THREE.Vector3>()
    accumulateMuscle(data, out, {
      bonePos: bonePosOf(fixture),
      muscleAmount: 1,
      strength: MUSCLE_BULGE_STRENGTH,
    })
    expect(out.size, '绑定姿态不应产生任何位移').toBe(0)
    // 绑定基线读数与姿态自身一致（增量口径的自洽检查）
    const m = measureMusclePose(bonePosOf(fixture))
    for (const [joint, field] of Object.entries(m)) {
      const b = (data.bind as unknown as Record<string, Record<string, number>>)[joint]
      for (const k of Object.keys(field as unknown as Record<string, number>)) {
        expect(Math.abs((field as unknown as Record<string, number>)[k] - b[k]), `${joint}.${k} 绑定基线`).toBeLessThan(1e-9)
      }
    }
  })

  it('每个肌群在绑定姿态下的激活量都是 0', () => {
    const data = bakeOf()
    resetFixturePose(fixture)
    const m = measureMusclePose(bonePosOf(fixture))
    for (const g of MUSCLE_GROUPS) {
      expect(muscleActivationOf(g.id, m, data.bind), `${g.id} 绑定姿态激活量`).toBeLessThan(1e-6)
    }
  })
})

describe('肌肉隆起：激活量与幅度', () => {
  it('激活量单调 ⇒ 位移幅度单调（肘屈、膝屈两条链）', () => {
    const data = bakeOf()
    const out = new Map<number, THREE.Vector3>()
    const ctx = { bonePos: bonePosOf(fixture), muscleAmount: 1, strength: MUSCLE_BULGE_STRENGTH }

    // 肘屈：a-pose 上逐级加屈曲（负 x = 屈肘，见 poses.ts 标定）
    const elbowSteps = [0, -0.2, -0.4, -0.6, -0.8, -1.0, -1.2]
    let prevElbow = -1
    for (const x of elbowSteps) {
      setPose(fixture, 'a-pose', { elbowL: { x, y: 0, z: 0 } })
      accumulateMuscle(data, out, ctx)
      const mx = maxDisp(out)
      expect(mx, `肘 x=${x} 位移非单调（${mx}）`).toBeGreaterThan(prevElbow)
      prevElbow = mx
    }

    // 膝屈：a-pose 上逐级加屈曲（正 x = 屈膝）
    const kneeSteps = [0, 0.3, 0.6, 0.9, 1.2, 1.5]
    let prevKnee = -1
    for (const x of kneeSteps) {
      setPose(fixture, 'a-pose', { kneeL: { x, y: 0, z: 0 } })
      accumulateMuscle(data, out, ctx)
      const mx = maxDisp(out)
      expect(mx, `膝 x=${x} 位移非单调（${mx}）`).toBeGreaterThan(prevKnee)
      prevKnee = mx
    }
  })

  it('激活量本身随关节角单调（口径直接检查，不经过位移）', () => {
    const data = bakeOf()
    let prev = -1
    for (const x of [0, -0.3, -0.6, -0.9, -1.2]) {
      setPose(fixture, 'a-pose', { elbowL: { x, y: 0, z: 0 } })
      const m = measureMusclePose(bonePosOf(fixture))
      const act = muscleActivationOf('bicepsL', m, data.bind)
      expect(act, `肘 x=${x} 的肱二头激活量非单调`).toBeGreaterThanOrEqual(prev)
      prev = act
    }
    expect(prev, '最大屈曲下肱二头应满激活').toBeGreaterThan(0.6)
  })

  it('幅度有界：任意姿势下每顶点位移 ≤ 声明的总上限，且单群 ≤ 单群上限', () => {
    const data = bakeOf()
    const out = new Map<number, THREE.Vector3>()
    const ctx = { bonePos: bonePosOf(fixture), muscleAmount: 1, strength: MUSCLE_BULGE_STRENGTH }
    let worst = 0
    let worstPose = ''
    for (const pose of ['t-pose', 'stand', 'hands-on-hips', 'walk', 'run', 'sit', 'kneel']) {
      setPose(fixture, pose)
      accumulateMuscle(data, out, ctx)
      const mx = maxDisp(out)
      if (mx > worst) { worst = mx; worstPose = pose }
      for (const [i, d] of out) {
        expect(d.length(), `${pose} 顶点 ${i} 超总上限`).toBeLessThanOrEqual(MUSCLE_TOTAL_CAP_M + 1e-12)
      }
    }
    // 单群上限：逐个肌群在**能激活它**的姿势上单独累计。
    // 为什么不能统一用 kneel：每个肌群只在自己收缩方向的关节位移上激活
    // （肱三头肌要肘伸、臀大肌要髋伸，预设姿势里都不出现），统一姿势会让
    // 这两组永远读 0，单群上限就成了空断言。
    const activationPose = (id: MuscleGroupId): { pose: string; over: Record<string, { x: number; y: number; z: number }> } => {
      const side = id.endsWith('L') ? 'L' : 'R'
      const knee = `knee${side}`
      const elbow = `elbow${side}`
      const hip = `hip${side}`
      if (id.startsWith('biceps')) return { pose: 'a-pose', over: { [elbow]: { x: -1.2, y: 0, z: 0 } } }
      if (id.startsWith('triceps')) return { pose: 'a-pose', over: { [elbow]: { x: 0.9, y: 0, z: 0 } } }
      if (id.startsWith('quadriceps')) return { pose: 'sit', over: {} }
      if (id.startsWith('hamstrings')) return { pose: 'kneel', over: {} }
      if (id.startsWith('gastrocnemius')) return { pose: 'kneel', over: {} }
      if (id.startsWith('gluteus')) return { pose: 'a-pose', over: { [hip]: { x: 0.45, y: 0, z: 0 } } }
      if (id.startsWith('pectoralis')) return { pose: 'sit', over: {} }
      return { pose: 't-pose', over: { [knee]: { x: 0, y: 0, z: 0 } } }
    }
    for (const g of MUSCLE_GROUPS) {
      const field = data.perGroup.get(g.id)
      expect(field, `${g.id} 没有烘焙出顶点`).toBeDefined()
      const sub: MuscleData = { perGroup: new Map([[g.id, field!]]), bind: data.bind }
      const act = activationPose(g.id)
      setPose(fixture, act.pose, act.over)
      accumulateMuscle(sub, out, ctx)
      let mx = 0
      for (const d of out.values()) mx = Math.max(mx, d.length())
      expect(mx, `${g.id} 在 ${act.pose} 下没有激活`).toBeGreaterThan(0)
      expect(mx, `${g.id} 超单群上限`).toBeLessThanOrEqual(g.maxBulgeM + 1e-12)
    }
    // 记录实测值（门禁报告用）
    expect(worst, `最坏姿势 ${worstPose} 位移 ${(worst * 1000).toFixed(2)}mm`).toBeLessThan(MUSCLE_TOTAL_CAP_M)
    expect(worst, '肌肉隆起应当可见（至少 3mm）').toBeGreaterThan(0.003)
  })

  it('体型肌肉量线性缩放幅度', () => {
    const data = bakeOf()
    setPose(fixture, 'kneel')
    const out = new Map<number, THREE.Vector3>()
    const base = { bonePos: bonePosOf(fixture), strength: MUSCLE_BULGE_STRENGTH }
    accumulateMuscle(data, out, { ...base, muscleAmount: 1 })
    const full = maxDisp(out)
    accumulateMuscle(data, out, { ...base, muscleAmount: 0.5 })
    const half = maxDisp(out)
    accumulateMuscle(data, out, { ...base, muscleAmount: 0 })
    expect(half, '肌肉量减半时幅度应减半').toBeCloseTo(full / 2, 6)
    expect(out.size, '肌肉量为 0 时不应有位移').toBe(0)
  })

  it('总开关为 0 时位移为零', () => {
    const data = bakeOf()
    setPose(fixture, 'kneel')
    const out = new Map<number, THREE.Vector3>()
    accumulateMuscle(data, out, { bonePos: bonePosOf(fixture), muscleAmount: 1, strength: 0 })
    expect(out.size).toBe(0)
  })
})

describe('肌肉隆起：渲染侧隔离（host.applyPose 对拍）', () => {
  it('位移只作用于渲染顶点：无头 viewer 的 host.applyPose 与「未叠加的 bind」独立重算一致', async () => {
    const { createViewer } = await import('../src/client/mannequin/viewer.ts')
    const { DEFAULT_ORBIT } = await import('../src/client/mannequin/camera.ts')
    const { DEFAULT_BREAST, DEFAULT_MACRO } = await import('../src/client/mannequin/shape3.ts')
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const assetDir = join(import.meta.dirname, '..', 'assets')
    const box = (): HTMLDivElement =>
      ({ clientWidth: 800, clientHeight: 600, appendChild: () => {} } as unknown as HTMLDivElement)
    const viewer = createViewer(box(), {
      measurementsCm: {}, sculpt: {},
      macro: { ...DEFAULT_MACRO, muscle: 1 },
      breast: { ...DEFAULT_BREAST }, height: 170,
    }, DEFAULT_ORBIT, 'full', {
      glb: new Uint8Array(readFileSync(join(assetDir, 'mannequin-body.glb'))),
      morphJson: new Uint8Array(readFileSync(join(assetDir, 'mannequin-morphs.json'))),
      morphBin: new Uint8Array(readFileSync(join(assetDir, 'mannequin-morphs.bin'))),
    }, {}, { headless: true })
    try {
      await viewer.ready
      const d = viewer.debug()
      expect(d.muscleData, 'viewer 没有烘焙肌肉场').not.toBeNull()
      expect(d.muscleData!.perGroup.size).toBe(MUSCLE_GROUPS.length)
      const sm = d.skinMesh!
      const model = d.model!
      const host = d.host!
      const bindingNow = d.binding!
      // 烘焙基准快照：之后的姿势 / 渲染位移都不许改它
      const baseSnapshot = new Float32Array(d.corrBaseM!)

      viewer.applyPreset('kneel')
      viewer.step(200)
      const joints = viewer.currentJoints()
      const root = viewer.getTargets()!.root

      // 当前骨骼下的蒙皮矩阵（模型局部：沿父链乘到 model 为止，与 viewer 同口径）
      const mats = sm.skeleton.bones.map((bone, i) => {
        const out = new THREE.Matrix4().identity()
        const chain: THREE.Object3D[] = []
        for (let o: THREE.Object3D | null = bone; o !== null && o !== model; o = o.parent) chain.push(o)
        for (let k = chain.length - 1; k >= 0; k--) {
          chain[k].updateMatrix()
          out.multiply(chain[k].matrix)
        }
        return out.multiply(sm.skeleton.boneInverses[i])
      })
      const skinOf = (bindForSkin: Float32Array, i: number): THREE.Vector3 => {
        const out = new THREE.Vector3()
        const v = new THREE.Vector3()
        for (let k = 0; k < 4; k++) {
          const w = sm.geometry.getAttribute('skinWeight').getComponent(i, k)
          if (w === 0) continue
          const bi = sm.geometry.getAttribute('skinIndex').getComponent(i, k)
          v.set(bindForSkin[i * 3], bindForSkin[i * 3 + 1], bindForSkin[i * 3 + 2]).applyMatrix4(mats[bi])
          out.addScaledVector(v, w)
        }
        return out
      }

      // 渲染侧当前叠加了哪些位移（与 applyCorrectiveOverlay 同一累计函数）
      const overlay = new Map<number, THREE.Vector3>()
      accumulateMuscle(d.muscleData!, overlay, {
        bonePos: (name) => bindingNow.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3(),
        muscleAmount: d.muscleAmount,
        strength: MUSCLE_BULGE_STRENGTH,
      })
      expect(overlay.size, 'kneel 下应有肌肉位移（否则对拍没有意义）').toBeGreaterThan(50)
      // 取位移最大的 6 个顶点做探针
      const probes = [...overlay.entries()]
        .sort((a, b) => b[1].length() - a[1].length())
        .slice(0, 6)
        .map(([i]) => i)

      // 宿主看到的几何（碰撞云 / 审计 / 求解器的唯一事实源）
      const hostOut = host.applyPose(joints, root, probes)
      // 1) 必须等于「未叠加的 bind」的独立蒙皮（不是含位移的渲染顶点）
      let worstBase = 0
      for (let k = 0; k < probes.length; k++) {
        const ref = skinOf(d.corrBaseM!, probes[k])
        worstBase = Math.max(worstBase, ref.distanceTo(new THREE.Vector3(
          hostOut[k * 3], hostOut[k * 3 + 1], hostOut[k * 3 + 2],
        )))
      }
      expect(worstBase, 'host.applyPose 与未叠加 bind 的独立蒙皮不一致').toBeLessThan(1e-6)

      // 2) 如果宿主错读了含位移的渲染顶点，这 6 个探针必然偏移（最小的也 > 1mm）
      let minDivergence = Infinity
      for (let k = 0; k < probes.length; k++) {
        const shifted = new Float32Array(d.corrBaseM!)
        const dd = overlay.get(probes[k])!
        shifted[probes[k] * 3] += dd.x
        shifted[probes[k] * 3 + 1] += dd.y
        shifted[probes[k] * 3 + 2] += dd.z
        const withMuscle = skinOf(shifted, probes[k])
        minDivergence = Math.min(minDivergence, withMuscle.distanceTo(new THREE.Vector3(
          hostOut[k * 3], hostOut[k * 3 + 1], hostOut[k * 3 + 2],
        )))
      }
      expect(minDivergence, '渲染位移若进了宿主，探针必然移动').toBeGreaterThan(0.001)

      // 3) 烘焙基准本身没被渲染侧写过（姿势怎么变都保持 ready 时的快照）
      let worstSnap = 0
      for (let i = 0; i < baseSnapshot.length; i++) {
        worstSnap = Math.max(worstSnap, Math.abs(d.corrBaseM![i] - baseSnapshot[i]))
      }
      expect(worstSnap, 'corrBaseM（host 的 bind 基准）被渲染位移污染').toBe(0)
    } finally {
      viewer.dispose()
    }
  }, 120_000)

  it('累计函数是纯函数：不改输入数组、不改输入场', () => {
    const data = bakeOf()
    const bindCopy = new Float32Array(fixture.position.array as Float32Array)
    const normalCopy = new Float32Array(fixture.normal.array as Float32Array)
    const weightsBefore = [...data.perGroup.values()].map((f) => Array.from(f.weights))
    setPose(fixture, 'run')
    const out = new Map<number, THREE.Vector3>()
    accumulateMuscle(data, out, { bonePos: bonePosOf(fixture), muscleAmount: 1, strength: MUSCLE_BULGE_STRENGTH })
    expect(out.size).toBeGreaterThan(0)
    const bindNow = fixture.position.array as Float32Array
    const normalNow = fixture.normal.array as Float32Array
    for (let i = 0; i < bindCopy.length; i++) expect(bindNow[i]).toBe(bindCopy[i])
    for (let i = 0; i < normalCopy.length; i++) expect(normalNow[i]).toBe(normalCopy[i])
    const weightsAfter = [...data.perGroup.values()].map((f) => Array.from(f.weights))
    expect(weightsAfter).toEqual(weightsBefore)
  })
})

describe('肌肉隆起：确定性与体型跟随', () => {
  it('确定性：同输入两次烘焙逐位一致，两次累计逐位一致', () => {
    const a = bakeOf()
    const b = bakeOf()
    expect([...a.perGroup.keys()]).toEqual([...b.perGroup.keys()])
    for (const [id, fa] of a.perGroup) {
      const fb = b.perGroup.get(id)!
      expect(Array.from(fb.indices), `${id} 索引集`).toEqual(Array.from(fa.indices))
      expect(Array.from(fb.weights), `${id} 权重`).toEqual(Array.from(fa.weights))
      expect(Array.from(fb.normals), `${id} 法线`).toEqual(Array.from(fa.normals))
      expect(fb.maxBulgeM).toBe(fa.maxBulgeM)
    }
    expect(a.bind).toEqual(b.bind)

    setPose(fixture, 'run')
    const oa = new Map<number, THREE.Vector3>()
    const ob = new Map<number, THREE.Vector3>()
    const ctx = { bonePos: bonePosOf(fixture), muscleAmount: 0.7, strength: MUSCLE_BULGE_STRENGTH }
    accumulateMuscle(a, oa, ctx)
    accumulateMuscle(b, ob, ctx)
    expect([...ob.keys()]).toEqual([...oa.keys()])
    for (const [i, d] of oa) {
      const e = ob.get(i)!
      expect(e.x).toBe(d.x)
      expect(e.y).toBe(d.y)
      expect(e.z).toBe(d.z)
    }
  })

  it('换体型后顶点集合与权重跟着新几何走（morphedFixture + randomBodyParams）', () => {
    const baseData = bakeOf()
    const rng = mulberry32(20261209)
    const bodyA = randomBodyParams(rng, mulberry32(771))
    const bodyB = randomBodyParams(rng, mulberry32(883))
    const fxA = morphedFixture(fixture, bodyA)
    const fxB = morphedFixture(fixture, bodyB)
    const dataA = bakeOf(fxA)
    const dataB = bakeOf(fxB)

    // 同一骨集，不同顶点：体型变了，区域掩码必须重算而不是沿用旧下标
    let differingGroups = 0
    for (const g of MUSCLE_GROUPS) {
      const fa = dataA.perGroup.get(g.id)
      const fb = dataB.perGroup.get(g.id)
      expect(fa, `${g.id} 在体型 A 下没烘出来`).toBeDefined()
      expect(fb, `${g.id} 在体型 B 下没烘出来`).toBeDefined()
      if (fa!.indices.length !== fb!.indices.length) { differingGroups++; continue }
      let same = true
      for (let k = 0; k < fa!.indices.length; k++) {
        if (fa!.indices[k] !== fb!.indices[k]) { same = false; break }
      }
      if (!same) differingGroups++
    }
    expect(differingGroups, '至少一半肌群的顶点集合应随体型变化').toBeGreaterThanOrEqual(8)

    // 顶点本身仍是合法渲染顶点，且权重仍落在 0..1
    for (const data of [dataA, dataB]) {
      for (const [id, f] of data.perGroup) {
        for (let k = 0; k < f.indices.length; k++) {
          expect(f.indices[k], `${id} 顶点下标越界`).toBeLessThan(fixture.bodyVertexCount)
          expect(f.weights[k], `${id} 权重越界`).toBeGreaterThan(0)
          expect(f.weights[k], `${id} 权重越界`).toBeLessThanOrEqual(1 + 1e-6)
        }
      }
    }

    // 加权质心落在所属肢体的骨段附近 ⇒ 掩码跟着新骨位走（不是写死的坐标）
    const checkCentroid = (fx: RigFixture, data: MuscleData): void => {
      const segs: Array<[MuscleGroupId, string, string]> = [
        ['bicepsL', BONE.armL, BONE.foreArmL],
        ['quadricepsL', BONE.upLegL, BONE.legL],
        ['gastrocnemiusL', BONE.legL, BONE.footL],
      ]
      for (const [id, a, b] of segs) {
        const f = data.perGroup.get(id)!
        let wsum = 0
        const c = new THREE.Vector3()
        for (let k = 0; k < f.indices.length; k++) {
          const i = f.indices[k]
          const w = f.weights[k]
          c.x += fx.position.getX(i) * w
          c.y += fx.position.getY(i) * w
          c.z += fx.position.getZ(i) * w
          wsum += w
        }
        c.divideScalar(wsum)
        const pa = fx.bindWorld.get(a)!
        const pb = fx.bindWorld.get(b)!
        const ab = pb.clone().sub(pa)
        const t = THREE.MathUtils.clamp(c.clone().sub(pa).dot(ab) / ab.lengthSq(), 0, 1)
        const closest = pa.clone().addScaledVector(ab, t)
        expect(c.distanceTo(closest), `${id} 加权质心离 ${a}→${b} 骨段过远`).toBeLessThan(0.09)
      }
    }
    checkCentroid(fxA, dataA)
    checkCentroid(fxB, dataB)

    // 体型 A / B 的同一肌群质心不同（骨位与顶点都变了，位移场自然不同）
    const centroidOf = (fx: RigFixture, data: MuscleData, id: MuscleGroupId): THREE.Vector3 => {
      const f = data.perGroup.get(id)!
      let wsum = 0
      const c = new THREE.Vector3()
      for (let k = 0; k < f.indices.length; k++) {
        const i = f.indices[k]
        const w = f.weights[k]
        c.x += fx.position.getX(i) * w
        c.y += fx.position.getY(i) * w
        c.z += fx.position.getZ(i) * w
        wsum += w
      }
      return c.divideScalar(wsum)
    }
    expect(centroidOf(fxA, dataA, 'quadricepsL').distanceTo(centroidOf(fxB, dataB, 'quadricepsL')))
      .toBeGreaterThan(0.001)

    // 换体型后激活链路仍然通：kneel 有位移
    fxB.byName.get(BONE.hips)!.position.copy(bindHipsLocal)
    applyRigPose({ bones: fxB.bones, zSign: fxB.zSign, byName: fxB.byName } as unknown as RigBinding, poseJoints('kneel'))
    fxB.root.updateMatrixWorld(true)
    const out = new Map<number, THREE.Vector3>()
    accumulateMuscle(dataB, out, { bonePos: bonePosOf(fxB), muscleAmount: 1, strength: MUSCLE_BULGE_STRENGTH })
    expect(out.size, '换体型后 kneel 应仍有肌肉位移').toBeGreaterThan(50)

    // 静态基线（基体）也仍然可用
    expect(baseData.perGroup.size).toBe(MUSCLE_GROUPS.length)
  })

  it('零关节表在任意体型下都是零位移', () => {
    const rng = mulberry32(4242)
    for (let k = 0; k < 2; k++) {
      const fx = morphedFixture(fixture, randomBodyParams(rng, mulberry32(1000 + k)))
      const data = bakeOf(fx)
      fx.byName.get(BONE.hips)!.position.copy(bindHipsLocal)
      const zero = zeroTable()
      applyRigPose({ bones: fx.bones, zSign: fx.zSign, byName: fx.byName } as unknown as RigBinding, zero)
      fx.root.updateMatrixWorld(true)
      const out = new Map<number, THREE.Vector3>()
      accumulateMuscle(data, out, { bonePos: bonePosOf(fx), muscleAmount: 1, strength: MUSCLE_BULGE_STRENGTH })
      expect(out.size, `随机体型 ${k} 的绑定姿态位移`).toBe(0)
    }
  })
})

describe('肌肉隆起：实测数字（门禁报告）', () => {
  it('记录各预设的位移幅度与顶点数', () => {
    const data = bakeOf()
    const out = new Map<number, THREE.Vector3>()
    const ctx = { bonePos: bonePosOf(fixture), muscleAmount: 1, strength: MUSCLE_BULGE_STRENGTH }
    const rows: string[] = []
    for (const pose of ['a-pose', 't-pose', 'stand', 'hands-on-hips', 'walk', 'run', 'sit', 'kneel']) {
      setPose(fixture, pose)
      accumulateMuscle(data, out, ctx)
      rows.push(`${pose}:${out.size}顶点/${(maxDisp(out) * 1000).toFixed(2)}mm`)
      // 每顶点位移必须是非负有限值
      for (const d of out.values()) {
        expect(Number.isFinite(d.x + d.y + d.z)).toBe(true)
        expect(d.length()).toBeGreaterThan(0)
      }
    }
    // 打印到测试输出（报告用，不作断言）
    console.log(`[muscle] 总上限 ${(MUSCLE_TOTAL_CAP_M * 1000).toFixed(1)}mm | ${rows.join(' | ')}`)
    expect(rows.length).toBe(8)
  })
})
