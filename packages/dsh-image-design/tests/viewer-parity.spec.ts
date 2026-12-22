// viewer 链路 vs 夹具链路对拍（issue 010 Phase 1c）。
//
// 为什么要有这一层：applyBody 是一个**事务**（morph → 写几何 → rebindRig → 尺寸 →
// 宿主 rebind → 矫正场 → 紧身衣 → 落地集合 → 求解器 → 摆回姿势 → 落地），任何一步
// 漏刷新，症状都是「看起来差不多、量起来全错」（骨架不跟随、碰撞云还是裸网格、
// 落地集合没换）。此前 viewer.ts 完全没有测试覆盖 —— 夹具绿不代表实机绿。
//
// 做法：给 createViewer 加无头模式（不建 WebGLRenderer、不挂 DOM、不起 rAF），
// 在 node 里把**真实 viewer** 跑起来，与夹具参考路径逐项对拍：
//   形变后的 bind 顶点、骨位、身体尺寸、落地候选集、以及同一意图下解出的关节表。
//
// 两者必须同源：viewer 用 model 局部空间（holder 缩放被 modelInv 消掉），夹具用
// 模型空间直接算；只要几何口径一致，两条路必须给出同一组数。

import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { createViewer, type Viewer } from '../src/client/mannequin/viewer.ts'
import { DEFAULT_ORBIT } from '../src/client/mannequin/camera.ts'
import { parseMorphAssets, type MorphAssets } from '../src/client/mannequin/morph.ts'
import { applyPreciseShape, DEFAULT_BREAST, DEFAULT_MACRO, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'
import { poseTargets, type BodyMetrics } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { EnginePoseSolver } from '../src/client/mannequin/engine/index.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { computeBodyMass } from '../src/client/mannequin/mass.ts'
import { computeCapability, STANDARD_CAPABILITY } from '../src/client/mannequin/capability.ts'
import { normalizeMacro } from '../src/client/mannequin/shape3.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { dominantBone } from './helpers/pose-contact.ts'
import { cloneFixture, fixtureMetrics, loadRigFixture, rebindFixture, type RigFixture } from './helpers/rig-fixture.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')

const params = (over: Partial<PreciseBodyParams> = {}): PreciseBodyParams => ({
  measurementsCm: {},
  sculpt: {},
  macro: { ...DEFAULT_MACRO },
  breast: { ...DEFAULT_BREAST },
  height: 170,
  ...over,
})

/** 无头容器：viewer 只读 clientWidth / clientHeight。 */
function headlessContainer(): HTMLDivElement {
  return { clientWidth: 800, clientHeight: 600, appendChild: () => {} } as unknown as HTMLDivElement
}

/** 夹具侧：按 viewer 的同一公式算身高缩放（base 网格实测上下界，body 组）。 */
function heightScale(fx: RigFixture, heightCm: number): number {
  const src = fx.position.array as Float32Array
  let lo = Infinity
  let hi = -Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    const y = src[i * 3 + 1]
    if (y < lo) lo = y
    if (y > hi) hi = y
  }
  return (heightCm / 100) / Math.max(0.5, hi - lo)
}

/** 数值字段逐个比（BodyMetrics 是纯数值结构）。 */
function expectMetricsClose(a: BodyMetrics | null, b: BodyMetrics, tol: number, label: string): void {
  expect(a, `${label}：viewer 没有 metrics`).not.toBeNull()
  const ra = a as unknown as Record<string, unknown>
  const rb = b as unknown as Record<string, unknown>
  for (const key of Object.keys(rb)) {
    const va = ra[key]
    const vb = rb[key]
    if (typeof vb === 'number') {
      expect(typeof va, `${label}.${key} 类型`).toBe('number')
      expect(Math.abs((va as number) - vb), `${label}.${key}`).toBeLessThanOrEqual(tol)
    } else if (vb !== null && typeof vb === 'object') {
      const oa = va as Record<string, unknown>
      for (const k2 of Object.keys(vb as Record<string, unknown>)) {
        const x = oa?.[k2]
        const y = (vb as Record<string, unknown>)[k2]
        if (typeof y === 'number') {
          expect(typeof x, `${label}.${key}.${k2} 类型`).toBe('number')
          expect(Math.abs((x as number) - y), `${label}.${key}.${k2}`).toBeLessThanOrEqual(tol)
        }
      }
    }
  }
}

describe('viewer 链路 vs 夹具链路对拍', () => {
  let fx: RigFixture
  let assets: MorphAssets
  let viewer: Viewer

  beforeAll(async () => {
    fx = loadRigFixture()
    assets = parseMorphAssets(
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.json')).toString('base64'),
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin')).toString('base64'),
    )
    viewer = createViewer(
      headlessContainer(),
      params(),
      DEFAULT_ORBIT,
      'full',
      {
        glb: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-body.glb'))),
        morphJson: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-morphs.json'))),
        morphBin: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin'))),
      },
      {},
      { headless: true },
    )
    await viewer.ready
  })

  it('无头 viewer 起得来：骨架 / 宿主 / 求解器 / 尺寸都在', () => {
    const d = viewer.debug()
    expect(d.binding).not.toBeNull()
    expect(d.skinMesh).not.toBeNull()
    expect(d.host).not.toBeNull()
    expect(d.solver).not.toBeNull()
    expect(d.metrics).not.toBeNull()
  })

  const cases: Array<{ id: string; params: PreciseBodyParams }> = [
    { id: '默认体型', params: params() },
    {
      id: '腿长 + 臂长 + 肌肉（骨架必须跟随）',
      params: params({
        sculpt: {
          'measure/measure-lowerleg-height-incr': 0.8,
          'measure/measure-upperleg-height-incr': 0.5,
          'measure/measure-upperarm-length-incr': 0.6,
          'armslegs/l-upperleg-muscle-incr': 1,
        },
        macro: { ...DEFAULT_MACRO, gender: 0, muscle: 0.9, fat: 0.3 },
        height: 186,
      }),
    },
    {
      id: '女性 + 测量目标（围度求解也走一遍）',
      params: params({
        macro: { ...DEFAULT_MACRO, gender: 1, fat: 0.7 },
        breast: { ...DEFAULT_BREAST, cup: 0.6, firmness: 0.4 },
        measurementsCm: { 'bust-circ': 96, 'waist-circ': 78, 'hips-circ': 102 },
        height: 162,
      }),
    },
  ]

  for (const c of cases) {
    it(`${c.id}：形变顶点 / 骨位 / 尺寸 / 落地集合 与夹具一致`, () => {
      viewer.setPreciseBody(c.params)
      const d = viewer.debug()

      // 夹具参考路径：同一公式、同一 scale
      const scale = heightScale(fx, c.params.height)
      const src = fx.position.array as Float32Array
      const baseDm = new Float32Array(src.length)
      for (let i = 0; i < src.length; i++) baseDm[i] = src[i] * 10
      const result = applyPreciseShape(baseDm, assets, c.params, scale)
      const morphedM = new Float32Array(result.position.length)
      for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
      const next = cloneFixture(fx)
      next.position.array.set(morphedM)
      const out = rebindFixture(next, morphedM)

      // 1) 形变后的 bind 顶点（矫正层与蒙皮的基准）
      const corr = d.corrBaseM
      expect(corr, 'viewer 没有 corrBaseM').not.toBeNull()
      expect(corr!.length).toBe(morphedM.length)
      let worstV = 0
      for (let i = 0; i < morphedM.length; i++) worstV = Math.max(worstV, Math.abs(corr![i] - morphedM[i]))
      expect(worstV, '形变后的 bind 顶点不一致').toBeLessThan(1e-6)

      // 2) 骨位（关节中心随 morph 走）
      let worstB = 0
      let worstName = ''
      for (const name of fx.jointGroups.keys()) {
        const a = d.binding!.boneRest.get(name)
        const b = out.bindWorld.get(name)
        if (a === undefined || b === undefined) continue
        const dist = a.distanceTo(b)
        if (dist > worstB) { worstB = dist; worstName = name }
      }
      expect(worstB * 1000, `骨位偏差最大的骨：${worstName}`).toBeLessThan(0.05)

      // 3) 身体尺寸
      expectMetricsClose(d.metrics, fixtureMetrics(out), 1e-4, 'metrics')

      // 4) 落地候选集
      expect([...d.groundProbe].sort((x, y) => x - y)).toEqual([...out.probe].sort((x, y) => x - y))
    })
  }

  it('宿主拿得到体型决定的质量 / 能力（接线守卫）', () => {
    // 2026-12-10 审查发现的缺陷：createMeshGeometry 没实现 bodyMass / capability，
    // 宿主恒返回 null，求解器静默退回 STANDARD_CAPABILITY 与 Winter 占比，
    // 「胖了弯不下腰、肌肉少力量小」在实机全线失效，而面板读数（走 Viewer.bodyMass）
    // 看着又是对的 —— 只有从宿主这一侧查才看得见。
    const p = params({ macro: { ...DEFAULT_MACRO, gender: 0.2, muscle: 0.8, weight: 0.6 }, height: 178 })
    viewer.setPreciseBody(p)
    const d = viewer.debug()
    const host = d.host!
    const hostMass = host.bodyMass()
    const hostCap = host.capability()
    expect(hostMass, '宿主拿不到质量').not.toBeNull()
    expect(hostCap, '宿主拿不到能力').not.toBeNull()
    // 与 Viewer 的公开读数是同一份（同一个 computeMassNow 缓存）
    expect(hostMass).toBe(viewer.bodyMass())
    expect(hostCap).toBe(viewer.capability())
    // 非默认体型必须真的偏离标准能力（否则等于没接）
    expect(hostCap!.torque.shoulder).not.toBeCloseTo(STANDARD_CAPABILITY.torque.shoulder, 3)
  })

  it('质量 / 能力：viewer 按需算出的结果与夹具参考一致', () => {
    const p = params({ macro: { ...DEFAULT_MACRO, gender: 0.2, muscle: 0.8, weight: 0.6 }, height: 178 })
    viewer.setPreciseBody(p)
    const mass = viewer.bodyMass()
    const cap = viewer.capability()
    expect(mass, 'viewer 没算出质量').not.toBeNull()
    expect(cap, 'viewer 没算出能力').not.toBeNull()

    // 夹具参考：同一形变 → 同一质量
    const scale = heightScale(fx, p.height)
    const src = fx.position.array as Float32Array
    const baseDm = new Float32Array(src.length)
    for (let i = 0; i < src.length; i++) baseDm[i] = src[i] * 10
    const result = applyPreciseShape(baseDm, assets, p, scale)
    const morphedM = new Float32Array(result.position.length)
    for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
    const next = cloneFixture(fx)
    next.position.array.set(morphedM)
    const out = rebindFixture(next, morphedM)
    const macro = normalizeMacro(p.macro)
    const refMass = computeBodyMass({
      positions: morphedM,
      index: fx.index,
      bodyVertexCount: fx.bodyVertexCount,
      dominantBone: (i) => dominantBone(fx, i),
      bonePos: (name) => out.bindWorld.get(name)?.clone() ?? new THREE.Vector3(),
      muscle: macro.muscle,
      weight: macro.weight,
      heightM: p.height / 100,
    })
    expect(Math.abs(mass!.total - refMass.total), '总质量').toBeLessThan(1e-6)
    expect(mass!.segments.length).toBe(refMass.segments.length)
    for (let i = 0; i < refMass.segments.length; i++) {
      expect(Math.abs(mass!.segments[i].volume - refMass.segments[i].volume), `${refMass.segments[i].name} 体积`).toBeLessThan(1e-9)
    }
    // 能力：viewer 用测量预览的腰围，夹具用同一个数
    const waist = viewer.previewMeasurements()['waist-circ'] ?? 78
    const refCap = computeCapability({
      mass: refMass, metrics: fixtureMetrics(out), waistCircCm: waist,
      muscle: macro.muscle, weight: macro.weight, age: macro.age,
    })
    expect(cap!.torque.knee).toBeCloseTo(refCap.torque.knee, 6)
    expect(cap!.rom.hipFlexion).toBeCloseTo(refCap.rom.hipFlexion, 6)
    expect(cap!.balanceMargin).toBeCloseTo(refCap.balanceMargin, 6)
    // 缓存：体型没变再问一次是同一份对象
    expect(viewer.bodyMass()).toBe(mass)
  })

  it('同一意图下解出的关节表与夹具一致（sit 预设，跑到落定）', () => {
    const p = params({
      sculpt: { 'measure/measure-lowerleg-height-incr': 0.5 },
      height: 175,
    })
    viewer.setPreciseBody(p)
    expect(viewer.applyPreset('sit')).toBe(true)
    for (let i = 0; i < 400 && !viewer.settled(); i++) viewer.step(8)
    expect(viewer.settled(), 'viewer 侧没落定').toBe(true)
    const viewerJoints = viewer.currentJoints()

    // 夹具侧：同一形变 → 同一尺寸 → 同一意图 → 同一求解器
    const scale = heightScale(fx, p.height)
    const src = fx.position.array as Float32Array
    const baseDm = new Float32Array(src.length)
    for (let i = 0; i < src.length; i++) baseDm[i] = src[i] * 10
    const result = applyPreciseShape(baseDm, assets, p, scale)
    const morphedM = new Float32Array(result.position.length)
    for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
    const next = cloneFixture(fx)
    next.position.array.set(morphedM)
    const out = rebindFixture(next, morphedM)
    const metrics = fixtureMetrics(out)
    // 夹具侧给同一套体型参数（macro / 身高 / 腰围），否则能力不是同一个人的
    const { host } = createSolverHostFixture(out, {
      macro: p.macro,
      heightM: p.height / 100,
      waistCircCm: viewer.previewMeasurements()['waist-circ'] ?? 78,
    })
    const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
    const targets = poseTargets('sit', metrics)
    expect(targets).not.toBeNull()
    solver.setTargets(targets!, { reset: true })
    let joints = solver.step(8)
    for (let i = 0; i < 400 && !solver.settled(); i++) joints = solver.step(8)
    expect(solver.settled(), '夹具侧没落定').toBe(true)

    const keys = new Set([...Object.keys(viewerJoints), ...Object.keys(joints)])
    let worst = 0
    let worstKey = ''
    for (const k of keys) {
      const a = (viewerJoints as Record<string, { x: number; y: number; z: number }>)[k]
      const b = (joints as Record<string, { x: number; y: number; z: number }>)[k]
      if (a === undefined || b === undefined) continue
      const d = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z))
      if (d > worst) { worst = d; worstKey = k }
    }
    expect(worst, `关节表偏差最大的关节：${worstKey}（rad）`).toBeLessThan(1e-4)
  })

  /**
   * 渲染根位守卫（2026-12-11）：画面必须按**求解器实际生效的根**摆髋骨。
   *
   * 早先渲染用 `currentTargets.root`（意图根），而求解器内部（探针 / 粒子 / 接触 /
   * 穿深）全按 `rootForPose()` = 意图根 + 平衡投影 + 接触抬升 + 外部碰撞体托底算。
   * 两边不一致时画面与求解器量到的姿势差 7~10cm（实测脚滑），差多少取决于当帧的
   * 修正量 —— 症状就是「脚在地面上随机滑」。这里把意图根压进地面 6cm，逼出接触抬升，
   * 断言渲染跟的是生效根而不是意图根。
   */
  it('渲染根位 = 求解器生效根（接触抬升把骨盆顶回来时画面跟着走）', () => {
    viewer.setPreciseBody(params())
    const metrics = viewer.debug().metrics!
    // 跪姿的膝盖 / 臀是**非足部**体段：把意图根压低 15cm，全身接触（updateBodyContact）
    // 必须把根顶回来（实测 +14.5cm）。站立姿势压低根位没用 —— 脚被钉在地上，腿自己
    // 弯下去，身体最低点还是脚底，接触抬升不触发。
    const base = poseTargets('kneel', metrics)!
    const lowered = { ...base, root: { x: base.root.x, y: base.root.y - 0.15, z: base.root.z } }
    viewer.setTargets(lowered, { reset: true })
    for (let i = 0; i < 400 && !viewer.settled(); i++) viewer.step(8)
    const solver = viewer.debug().solver!
    const off = solver.debugRootOffset()
    console.info(`[viewer] 意图根 y=${lowered.root.y.toFixed(4)} 生效根 y=${solver.effectiveRoot().y.toFixed(4)} 根位修正 ${JSON.stringify(off)}`)
    // 前提：物理约束真的挪了根（否则这条断言是空的）
    expect(Math.hypot(off.x, off.y, off.z), '这条用例要求根位被物理约束挪动').toBeGreaterThan(0.01)
    const hips = viewer.debug().binding!.byName.get(BONE.hips)!
    const eff = solver.effectiveRoot()
    expect(hips.position.x).toBeCloseTo(eff.x, 6)
    expect(hips.position.y).toBeCloseTo(eff.y, 6)
    expect(hips.position.z).toBeCloseTo(eff.z, 6)
    // 且不是停在意图根上
    expect(Math.abs(hips.position.y - lowered.root.y), '渲染仍停在意图根').toBeGreaterThan(0.005)
  })
})
