// 姿势 fuzz 夹具（issue 009 Phase 0）：随机「意图目标 × 体型」组合 → 求解 → 真网格审计。
//
// 为什么要有 fuzz：现有的姿势门禁盯的是 8 个预设 + 少量语义动作，而实机事故
// （手拖过中线插进躯干 112mm、跪坐极限环、膝盖压扁）几乎都出在**预设之外的
// 组合空间**里。门禁要拦住的是「类」，不是「实例」→ 用种子化随机把组合空间
// 采样进来：同一种子序列永远复现同一组用例（确定性 → 报告可归档、回归可比对）。
//
// 判据全部走真网格（pose-contact.ts 的 BodyPartCollider 口径）：运行时碰撞体
// 怎么改（Phase 1 换球云），审计的尺子不变 ✓。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { cloneFixture, fixtureMetrics, loadRigFixture, rebindFixture, type RigFixture } from './rig-fixture.ts'
import { createSolverHostFixture } from './solver-host.ts'
import { poseContactJoints, skinPositions, dominantBone, type PoseContact } from './pose-contact.ts'
import { BodyPartCollider, CollisionSurface } from '../../src/client/mannequin/contact.ts'
import { computeBodyMetrics, poseTargets, TARGET_PRESET_IDS, type BodyMetrics } from '../../src/client/mannequin/targets.ts'
import { PoseSolver, type PoseTargets, type EndEffectorId, type EndEffectorTarget } from '../../src/client/mannequin/solver.ts'
import type { JointRotations } from '../../src/client/mannequin/poses.ts'
import { parseMorphAssets } from '../../src/client/mannequin/morph.ts'
import { applyPreciseShape, type PreciseBodyParams } from '../../src/client/mannequin/shape3.ts'
import {
  TORSO_BONE_SET, footBones, shinBones, thighBones, type Side,
} from '../../src/client/mannequin/body.ts'

/** 种子化 RNG（mulberry32）：同种子同序列，fuzz 用例可复现。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ASSET_DIR = join(import.meta.dirname, '..', '..', 'assets')

type EndEffectorKey = EndEffectorId

/** 生成一个随机的解剖学上说得过去的目标集（50% 预设微扰 + 50% 全随机）。 */
export function randomTargetOf(rng: () => number, metrics: BodyMetrics): PoseTargets {
  const groundY = metrics.groundY
  const hipY = groundY + metrics.hipHeight * (0.4 + rng() * 0.65)
  const shY = groundY + metrics.shoulderHeight
  const jitter = (v: number, amp: number): number => v + (rng() * 2 - 1) * amp

  // 预设微扰：覆盖「作者在预设上拖一拖」的邻域
  if (rng() < 0.5) {
    const id = TARGET_PRESET_IDS[Math.floor(rng() * TARGET_PRESET_IDS.length)]
    const base = poseTargets(id, metrics)
    if (base !== null) {
      const effectors: PoseTargets['effectors'] = {}
      for (const [k, t] of Object.entries(base.effectors) as Array<[EndEffectorKey, EndEffectorTarget]>) {
        if (t.pos === undefined) { effectors[k] = t; continue }
        effectors[k] = {
          pos: {
            x: jitter(t.pos.x, 0.12),
            y: k.startsWith('foot')
              ? Math.max(groundY + metrics.ankleHeight * 0.7, jitter(t.pos.y, 0.06))
              : Math.max(groundY + 0.05, jitter(t.pos.y, 0.12)),
            z: jitter(t.pos.z, 0.12),
          },
        }
      }
      return {
        root: {
          x: jitter(base.root.x, 0.04),
          y: Math.max(groundY + metrics.hipHeight * 0.35, jitter(base.root.y, 0.1)),
          z: jitter(base.root.z, 0.1),
        },
        effectors,
        head: base.head === undefined ? undefined : { x: base.head.x, y: jitter(base.head.y, 0.08), z: jitter(base.head.z, 0.08) },
      }
    }
  }

  // 全随机：手在肩周可达域内、脚在地面环带上
  const randDir = (): THREE.Vector3 => {
    const u = rng() * 2 - 1
    const phi = rng() * Math.PI * 2
    const s = Math.sqrt(Math.max(0, 1 - u * u))
    return new THREE.Vector3(s * Math.cos(phi), u * 0.7, s * Math.sin(phi)).normalize()
  }
  const hand = (side: 'L' | 'R') => {
    const sh = new THREE.Vector3(side === 'L' ? metrics.shoulderHalf : -metrics.shoulderHalf, shY, 0)
    const p = sh.clone().addScaledVector(randDir(), metrics.armLen * (0.45 + rng() * 0.5))
    p.y = Math.max(p.y, groundY + 0.05)
    return { pos: { x: p.x, y: p.y, z: p.z } }
  }
  const foot = (side: 'L' | 'R') => {
    const s = side === 'L' ? 1 : -1
    return {
      pos: {
        x: s * (metrics.hipHalf + (rng() - 0.4) * 0.25),
        y: groundY + metrics.ankleHeight * (0.8 + rng() * 0.35),
        z: (rng() - 0.35) * 0.7,
      },
    }
  }
  return {
    root: { x: (rng() - 0.5) * 0.1, y: hipY, z: (rng() - 0.35) * 0.3 },
    effectors: { handL: hand('L'), handR: hand('R'), footL: foot('L'), footR: foot('R') },
    head: { x: 0, y: hipY + metrics.torsoLen * (0.8 + rng() * 0.25), z: (rng() - 0.3) * 0.4 },
  }
}

/**
 * 随机体型（走 shape3 的 morph 管线；骨架由 morphedFixture 的 rebind 跟随）。
 *
 * `extraRng`：macrodetails 新维度（种族 / 比例）单独走一条随机流。为什么要分开：
 * 体型用例与基体用例**共用一条主随机流**，新维度若从主流程抽数，整条用例序列会移位，
 * 基体那一半的用例就换了（曾把一个基体用例的手臂穿深从 0 换成 64.8mm，掩盖了真回归）。
 * 分流后基体用例与旧报告逐位可比，新维度照样被采样 ✓。
 */
export function randomBodyParams(rng: () => number, extraRng: () => number = rng): PreciseBodyParams {
  // 种族：随机三项后由 normalizeMacro 归一（覆盖纯种与混合）
  const race = { caucasian: extraRng(), asian: extraRng(), african: extraRng() }
  const proportions = extraRng()
  return {
    measurementsCm: {},
    sculpt: {},
    macro: {
      gender: rng(), age: rng() * 0.6,
      muscle: rng(), weight: rng(),
      race, proportions,
    },
    breast: {
      cup: rng() * 1.2 - 0.6, firmness: rng() * 1.2 - 0.6,
      point: rng() * 0.5, gap: rng() * 0.5, droop: rng() * 1.2 - 0.6, nipple: rng() * 0.4,
    },
    height: 168,
  }
}

/** 把体型形变应用到夹具：返回换过 bind 位置的夹具视图（骨架/权重/探针逻辑不变）。 */
export function morphedFixture(fx: RigFixture, params: PreciseBodyParams): RigFixture {
  const morphJson = readFileSync(join(ASSET_DIR, 'mannequin-morphs.json'))
  const morphBin = readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin'))
  const assets = parseMorphAssets(morphJson.toString('base64'), morphBin.toString('base64'))
  // GLB 米制 → 分米制（viewer 的 basePositionDm 口径：×10），求解后 ×0.1 回米制。
  // ⚠ 必须扫**原始数组**（扁平 xyz）：getX(i) 的 i 是顶点号，拿扁平下标去问会越界 NaN。
  const src = fx.position.array as Float32Array
  const baseDm = new Float32Array(src.length)
  for (let i = 0; i < baseDm.length; i++) baseDm[i] = src[i] * 10
  const result = applyPreciseShape(baseDm, assets, params, 1)
  const morphedM = new Float32Array(result.position.length)
  for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
  // 克隆（rebindRig 原地改骨位，不能污染共享夹具）→ 写形变顶点 → 骨架跟随体型。
  // 不 rebind 的话，关节枢轴停在裸网格上：腿变长了膝盖还在原处，量出来的穿深/
  // 落定全是假的（issue 010 根因 1）。
  const next = cloneFixture(fx)
  next.position.array.set(morphedM)
  next.position.needsUpdate = true
  // 体型参数随夹具走：宿主按它算质量 / 能力，必须与形变用的 macro 同源
  // （形变用 muscle 0.1 却按 DEFAULT_MACRO 算力量，量出来的是一只不存在的人）。
  // 腰围用测量环实测（与 UI 滑杆同一事实源），形变后腰粗的人髋屈 / 弯腰才真的受限。
  const waist = result.previews.find((p) => p.name === 'waist-circ')?.measuredCm
  next.body = { macro: params.macro, heightM: params.height / 100, waistCircCm: waist }
  return rebindFixture(next, morphedM)
}

/** 一个 fuzz 用例的审计结果。 */
export interface FuzzResult {
  id: string
  /** 用例的目标（调试复现用）。 */
  targets: PoseTargets
  /** 是否落定（false = 撞到子步上限；姿势仍被审计）。 */
  settled: boolean
  /** 解出的关节表（生物力学审计器要拿它量解剖合规，issue 010 Phase 0）。 */
  joints: JointRotations
  /** 手臂 vs 躯干/腿 的最大穿深（真网格口径）。 */
  armPen: PoseContact
  /**
   * 下肢**硬接触**穿深（米）：腿 vs 对侧大腿、小腿 / 足 vs 躯干与对侧大腿。
   *
   * 骨对骨：两条腿不能互相穿过，小腿不能穿过躯干。门禁照实测收紧（见 pose-fuzz.spec.ts）。
   */
  legPen: number
  legPenLabel: string
  /**
   * 大腿 vs 躯干的穿深（米）与占躯干半径的比例（0..1）—— **软组织类**，不是穿模。
   *
   * 髋屈到 90° 以上时，大腿顶面必然压进下腹 / 耻骨区：真人靠腹部软组织压缩与皮肤
   * 折叠吸收（坐姿、抱膝都是这样），刚性体段的网格表达不了这件事，所以这个读数
   * 量的其实是「腹部被压缩了多少」。门禁用**占半径的比例**（与体型大小无关）：
   * 大腿不得越过躯干半径的一半多一点（体干有不能被压扁的核心）。
   */
  bellyPen: number
  bellyFrac: number
  bellyLabel: string
  /** 脚底最低点相对地面（米；负 = 陷进地里）。 */
  footClearance: number
}

const TORSO_BONES = [...TORSO_BONE_SET]

/** 一侧下肢的全部带权重骨（大腿 + 小腿 + 足；含扭转骨与趾骨）。 */
function legBones(side: Side): string[] {
  return [...thighBones(side), ...shinBones(side), ...footBones(side)]
}

/**
 * 通用的「源顶点组 vs 目标部位」穿深审计。
 *
 * 判据与 pose-contact.ts 完全同口径（轴心射线 + 命中面归属校验），
 * 源组/目标组可配置：手臂 vs 躯干腿（既有门禁）之外，还能审下肢 vs 躯干。
 */
export function groupPenetration(
  fx: RigFixture,
  joints: JointRotations,
  sourceTest: (bone: string) => boolean,
  parts: Array<{ name: string; a: string; b: string; bones: string[] }>,
  /**
   * 源顶点的额外过滤（默认全要）。给**关节区**用：大腿近端的皮肤与骨盆的皮肤在解剖
   * 上连续，髋一屈起来，大腿近端顶点必然落在「躯干面」内侧，读数是「髋关节到骨盆外皮
   * 的距离」而不是穿模（与手臂审计的肩关节区同一条，见 pose-contact.ts 的
   * SHOULDER_ZONE_M）。
   */
  sourceFilter?: (bone: string, p: THREE.Vector3) => boolean,
): { maxPen: number; label: string; maxFrac: number } {
  const posed = skinPositions(fx, joints)
  const bindNormals = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    bindNormals[i * 3] = fx.normal.getX(i)
    bindNormals[i * 3 + 1] = fx.normal.getY(i)
    bindNormals[i * 3 + 2] = fx.normal.getZ(i)
  }
  // 面片集：三个顶点里至少两个属于目标部位（开口面片的空洞带判据，同 pose-contact）
  const boneSet = new Set<string>()
  for (const p of parts) for (const b of p.bones) boneSet.add(b)
  const faceIdx: number[] = []
  for (let t = 0; t < fx.index.length; t += 3) {
    const a = fx.index[t], b = fx.index[t + 1], c = fx.index[t + 2]
    const hits = (boneSet.has(dominantBone(fx, a)) ? 1 : 0)
      + (boneSet.has(dominantBone(fx, b)) ? 1 : 0)
      + (boneSet.has(dominantBone(fx, c)) ? 1 : 0)
    if (hits >= 2) faceIdx.push(a, b, c)
  }
  const surface = new CollisionSurface({ positions: posed, indices: Uint32Array.from(faceIdx), bindNormals })
  const boneOfFace = (f: number) => dominantBone(fx, faceIdx[f * 3])
  const at = (bone: string) => fx.byName.get(bone)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3()
  const colliders = parts.map((p) => new BodyPartCollider(
    p.name, at(p.a), at(p.b), surface,
    (f: number) => p.bones.includes(boneOfFace(f)),
  ))
  const srcIdx: number[] = []
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (sourceTest(dominantBone(fx, i))) srcIdx.push(i)
  }
  const pv = new THREE.Vector3()
  let maxPen = 0
  let label = ''
  // 穿深占「该方向上轴心到表面的距离」的比例（0..1）：与体型大小无关，量的是
  //「陷进去多深」而不是「陷进去多少毫米」。软组织类读数用它当门禁（见 FuzzResult.bellyFrac）。
  let maxFrac = 0
  for (const i of srcIdx) {
    pv.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
    if (sourceFilter !== undefined && !sourceFilter(dominantBone(fx, i), pv)) continue
    for (const part of colliders) {
      const d = part.depth(pv)
      if (d > maxPen) { maxPen = d; label = `${part.name}（${dominantBone(fx, i)}）` }
      if (d > 0) {
        const pr = part.profile(pv)
        if (pr !== null && pr.surfaceDist > 1e-6) maxFrac = Math.max(maxFrac, d / pr.surfaceDist)
      }
    }
  }
  return { maxPen, label, maxFrac }
}

/** 跑一个 fuzz 用例：解 + 全身审计。 */
export function runFuzzCase(
  fx: RigFixture,
  host: ReturnType<typeof createSolverHostFixture>['host'],
  metrics: BodyMetrics,
  id: string,
  targets: PoseTargets,
): FuzzResult {
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  const { joints, settled } = solver.settle()
  return auditSolvedPose(fx, metrics, id, targets, joints, settled)
}

/** 对一份已解出的关节表做真网格全身审计（fuzz 门禁用）。 */
export function auditSolvedPose(
  fx: RigFixture,
  metrics: BodyMetrics,
  id: string,
  targets: PoseTargets,
  joints: JointRotations,
  settled: boolean,
): FuzzResult {
  // 手臂 vs 躯干/腿（现有门禁同款）
  const armPen = poseContactJoints(fx, joints)
  // 下肢 vs 躯干与**对侧**大腿（拖脚进身体 / 交叉腿的组合空间）。
  // ⚠ 目标部位不能含**同侧**段：源顶点就在同侧段表面上，而审计面片集按「至少两个
  //   目标骨顶点」收集，同侧段的边界三角会被排除形成洞 → 射线穿过洞打到远侧面，
  //   报出「自体 127mm 穿深」的假阳性（2026-11-22 fuzz 基线实测）。
  // 髋关节区：大腿**近端**（UpLeg 主导）且离髋关节 < HIP_ZONE_M 的顶点不参与审计。
  // 髋关节的关节区与肩关节同理（见 groupPenetration 的 sourceFilter 说明）：不剔掉的话
  // 「下肢穿深」量的其实是「髋关节到骨盆外皮的距离」，基体 24 例实测 41.0mm、随机体型
  // 12 例 74.4mm 全是这一类，真实的小腿 / 足 vs 躯干穿深读不出来。
  const HIP_ZONE_M = 0.12
  const hipAt = (side: 'Left' | 'Right'): THREE.Vector3 =>
    fx.byName.get(`mixamorig${side}UpLeg`)!.getWorldPosition(new THREE.Vector3())
  const hipL = hipAt('Left')
  const hipR = hipAt('Right')
  const hipZone = (side: 'Left' | 'Right') => (bone: string, p: THREE.Vector3): boolean =>
    !(bone === `mixamorig${side}UpLeg` && p.distanceTo(side === 'Left' ? hipL : hipR) < HIP_ZONE_M)
  // 硬接触（骨对骨）分两组：大腿 vs 对侧大腿；小腿 + 足 vs 躯干与对侧大腿。
  // 软组织类单独量：大腿 vs 躯干（髋褶 / 腹部压缩，见 FuzzResult.bellyPen）。
  const torsoPart = { name: '躯干', a: 'mixamorigHips', b: 'mixamorigSpine3', bones: TORSO_BONES }
  const thighPartR = { name: '右大腿', a: 'mixamorigRightUpLeg', b: 'mixamorigRightLeg', bones: thighBones('Right') }
  const thighPartL = { name: '左大腿', a: 'mixamorigLeftUpLeg', b: 'mixamorigLeftLeg', bones: thighBones('Left') }
  const thighSetL = new Set(thighBones('Left'))
  const thighSetR = new Set(thighBones('Right'))
  const lowerSetL = new Set([...shinBones('Left'), ...footBones('Left')])
  const lowerSetR = new Set([...shinBones('Right'), ...footBones('Right')])
  const hard = [
    groupPenetration(fx, joints, (bone) => thighSetL.has(bone), [thighPartR], hipZone('Left')),
    groupPenetration(fx, joints, (bone) => thighSetR.has(bone), [thighPartL], hipZone('Right')),
    groupPenetration(fx, joints, (bone) => lowerSetL.has(bone), [torsoPart, thighPartR]),
    groupPenetration(fx, joints, (bone) => lowerSetR.has(bone), [torsoPart, thighPartL]),
  ].sort((a, b) => b.maxPen - a.maxPen)[0]
  const belly = [
    groupPenetration(fx, joints, (bone) => thighSetL.has(bone), [torsoPart], hipZone('Left')),
    groupPenetration(fx, joints, (bone) => thighSetR.has(bone), [torsoPart], hipZone('Right')),
  ].sort((a, b) => b.maxFrac - a.maxFrac)[0]
  const leg = hard
  // 脚离地（只认渲染顶点里的足部骨组）
  const posed = skinPositions(fx, joints)
  const footSet = new Set([...footBones('Left'), ...footBones('Right')])
  let minY = Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    if (!footSet.has(dominantBone(fx, i))) continue
    minY = Math.min(minY, posed[i * 3 + 1])
  }
  return {
    id,
    targets,
    settled,
    joints,
    armPen,
    legPen: leg.maxPen,
    legPenLabel: leg.label,
    bellyPen: belly.maxPen,
    bellyFrac: belly.maxFrac,
    bellyLabel: belly.label,
    footClearance: (minY === Infinity ? metrics.groundY : minY) - metrics.groundY,
  }
}

/** 跑一轮 fuzz：n 个种子化用例（morphs = 一半用例换随机体型）。 */
export function runFuzz(
  fx: RigFixture,
  seed: number,
  n: number,
  opts: { morphs?: boolean } = {},
): FuzzResult[] {
  const rng = mulberry32(seed)
  // 体型新维度的独立随机流（见 randomBodyParams 的说明）：主流程抽数个数不变 ⇒
  // 基体用例序列与历史报告逐位可比。
  const bodyRng = mulberry32(seed * 31 + 7)
  const out: FuzzResult[] = []
  for (let i = 0; i < n; i++) {
    let fixture = fx
    if (opts.morphs === true && rng() < 0.5) {
      fixture = morphedFixture(fx, randomBodyParams(rng, bodyRng))
    }
    const { host } = createSolverHostFixture(fixture)
    const metrics = fixtureMetrics(fixture)
    const targets = randomTargetOf(rng, metrics)
    out.push(runFuzzCase(fixture, host, metrics, `case-${i}`, targets))
  }
  return out
}

/** 汇总报告（门禁失败时的诊断输出 + 基线归档）。 */
export function summarize(results: FuzzResult[]): string {
  const pens = results.map((r) => Math.max(r.armPen.maxPen, r.legPen)).sort((a, b) => a - b)
  const bellies = results.map((r) => r.bellyPen).sort((a, b) => a - b)
  const fracs = results.map((r) => r.bellyFrac).sort((a, b) => a - b)
  const q = (p: number): number => pens[Math.min(pens.length - 1, Math.floor(pens.length * p))] ?? 0
  const lines = [
    `n=${results.length} settled=${results.filter((r) => r.settled).length}/${results.length}`,
    `穿深（手臂 + 下肢硬接触）max=${(pens[pens.length - 1] * 1000).toFixed(1)}mm p90=${(q(0.9) * 1000).toFixed(1)}mm 中位=${(q(0.5) * 1000).toFixed(1)}mm`,
    `大腿入腹（软组织）max=${((bellies[bellies.length - 1] ?? 0) * 1000).toFixed(1)}mm 占躯干半径 max=${(((fracs[fracs.length - 1] ?? 0)) * 100).toFixed(0)}%`,
  ]
  // 链（上臂 / 前臂）与手分开报（issue 010 Phase 3b）：两者的修法不同，混在一起会互相掩盖
  const worstOf = (pick: (r: FuzzResult) => number): FuzzResult | undefined =>
    [...results].sort((a, b) => pick(b) - pick(a))[0]
  const chainWorst = worstOf((r) => r.armPen.chainPen)
  const handWorst = worstOf((r) => r.armPen.handPen)
  if (chainWorst !== undefined) {
    lines.push(`手臂链 max=${(chainWorst.armPen.chainPen * 1000).toFixed(1)}mm（${chainWorst.id} ${chainWorst.armPen.chainLabel}） / 手 max=${((handWorst?.armPen.handPen ?? 0) * 1000).toFixed(1)}mm（${handWorst?.id ?? '-'} ${handWorst?.armPen.handLabel ?? ''}）`)
  }
  const worst = [...results]
    .sort((a, b) => Math.max(b.armPen.maxPen, b.legPen) - Math.max(a.armPen.maxPen, a.legPen))
    .slice(0, 6)
  for (const w of worst) {
    lines.push(`  ${w.id}: arm=${(w.armPen.maxPen * 1000).toFixed(1)}mm（链 ${(w.armPen.chainPen * 1000).toFixed(1)} / 手 ${(w.armPen.handPen * 1000).toFixed(1)}） 腿硬接触=${(w.legPen * 1000).toFixed(1)}mm（${w.legPenLabel}） 大腿入腹=${(w.bellyPen * 1000).toFixed(1)}mm（${(w.bellyFrac * 100).toFixed(0)}% 半径） foot=${(w.footClearance * 1000).toFixed(1)}mm settled=${w.settled}`)
  }
  return lines.join('\n')
}
