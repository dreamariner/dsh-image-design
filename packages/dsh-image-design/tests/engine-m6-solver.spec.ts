// issue 011 M5：引擎求解器包装类门禁（EnginePoseSolver）。
// 验：8 预设 settle 后引擎落定 / 穿深 / 零失败、同目标两次求解逐位一致、
// 连续片段（reset:false）定步长播放不跳变且全程不穿地。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { sampleClip, type Clip } from '../src/client/mannequin/clips.ts'
import { parseBvh, retargetBvh } from '../src/client/mannequin/bvh.ts'
import type { PoseTargets } from '../src/client/mannequin/solver.ts'
import { planarHull, planarMargin, type PlanarPoint } from '../src/client/mannequin/gait.ts'
import { EnginePoseSolver, jointLocalQuat } from '../src/client/mannequin/engine/index.ts'
import type { JointRotations } from '../src/client/mannequin/poses.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)

function maxJointDelta(a: JointRotations, b: JointRotations): { max: number; name: string } {
  let max = 0
  let name = ''
  for (const k of Object.keys(a) as Array<keyof JointRotations>) {
    const ja = a[k]!
    const jb = b[k]!
    for (const c of ['x', 'y', 'z'] as const) {
      const d = Math.abs(ja[c] - jb[c])
      if (d > max) { max = d; name = `${k}.${c}` }
    }
  }
  return { max, name }
}

describe('engine M5 求解器适配层', () => {
  it('8 预设：settle 落定、引擎穿深 ≤ 8mm、零失败', () => {
    for (const id of TARGET_PRESET_IDS) {
      const targets = poseTargets(id, metrics)!
      const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
      solver.setTargets(targets, { reset: true })
      const t0 = performance.now()
      const res = solver.settle()
      const ms = performance.now() - t0
      const adapter = solver.engineAdapter()!
      console.log(`ESOLVER ${id} settled=${res.settled} penMm=${(adapter.engine.stats.maxPenetration * 1000).toFixed(2)} fail=${adapter.engine.stats.failures} ms=${ms.toFixed(0)}`)
      expect(res.settled, `${id} 落定`).toBe(true)
      expect(solver.settled(), `${id} settled()`).toBe(true)
      expect(adapter.engine.stats.failures, `${id} 失败次数`).toBe(0)
      expect(adapter.engine.stats.maxPenetration, `${id} 穿地`).toBeLessThan(0.008)
      // 单次 settle 的耗时上限：离线单跑 0.12 到 0.55s；全量并行时被别的重测试抢 CPU 可到几秒，
      // 这里只防失控（15s），单帧性能预算留给专门的性能验收。
      expect(ms, `${id} settle 耗时`).toBeLessThan(15000)
    }
  }, 60000)

  it('引擎口径质心与 ZMP：com 来自 16 体段，支撑凸包来自双脚碰撞球投影', () => {
    const targets = poseTargets('stand', metrics)!
    const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
    solver.setTargets(targets, { reset: true })
    solver.settle()
    const adapter = solver.engineAdapter()!
    const com = solver.debugCenterOfMass()
    const engCom = adapter.centerOfMass()
    expect(com.com.x).toBeCloseTo(engCom.x, 9)
    expect(com.com.y).toBeCloseTo(engCom.y, 9)
    expect(com.com.z).toBeCloseTo(engCom.z, 9)
    expect(com.support.length).toBeGreaterThanOrEqual(3)
    expect(Number.isFinite(com.margin)).toBe(true)
    const zmp = solver.debugZmp()
    expect(zmp.com.x).toBeCloseTo(com.com.x, 9)
    expect(zmp.margin).toBeCloseTo(com.margin, 9)
    expect(Number.isFinite(zmp.shift)).toBe(true)
  }, 30000)

  it('确定性：同目标两次 settle 与两次 30 步推进逐位一致', () => {
    const targets = poseTargets('run', metrics)!
    const runSettle = (): string => {
      const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
      solver.setTargets(targets, { reset: true })
      solver.settle()
      return JSON.stringify({ joints: solver.joints(), root: solver.effectiveRoot() })
    }
    expect(runSettle()).toBe(runSettle())
    const runSteps = (): string => {
      const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
      solver.setTargets(targets, { reset: true })
      for (let i = 0; i < 30; i++) solver.step(8)
      return JSON.stringify({ joints: solver.joints(), root: solver.effectiveRoot() })
    }
    expect(runSteps()).toBe(runSteps())
  }, 30000)


  it('连续动作稳定性：reset:false 连续播放 walk 不塌、不穿地', () => {
    // 2026-12-21 修复：速度级主动集曾固定在 5 轮，单脚支撑帧要依次剔除多于 5 个受拉接触点，
    // 超过轮数上限后整轮约束与驱动都不施加，只剩重力自由落体，骨盆从第 230 帧起一路下沉。
    // 这里守住修复：343 帧全程根位不塌、接触穿地 ≤ 8mm、无求解失败、不漂出参考根位。
    const text = readFileSync(join(import.meta.dirname, '..', 'assets', 'mocap', '02_01.bvh'), 'utf8')
    const clip = retargetBvh(parseBvh(text), { metrics, id: 'cmu-walk', name: 'cmu-walk' })
    const solver = new EnginePoseSolver(host, { groundY: metrics.groundY, dt: clip.source.frameTime, substepsPerStep: 8 })
    solver.setTargets(clip.keyframes[0]!.targets, { reset: true })
    solver.settle()
    let minRootY = Infinity
    let maxHorizDev = 0
    let maxPen = 0
    let failures = 0
    for (let i = 1; i < clip.keyframes.length; i++) {
      solver.setTargets(clip.keyframes[i]!.targets, { reset: false })
      solver.step(8)
      const a = solver.engineAdapter()!
      const out = solver.effectiveRoot()
      const ref = a.getReference().root
      minRootY = Math.min(minRootY, out.y)
      maxHorizDev = Math.max(maxHorizDev, Math.hypot(out.x - ref.x, out.z - ref.z))
      maxPen = Math.max(maxPen, a.engine.stats.maxPenetration)
      failures = Math.max(failures, a.engine.stats.failures)
    }
    const last = clip.keyframes[clip.keyframes.length - 1]!.targets.root
    const end = solver.effectiveRoot()
    console.log(`EWALK minRootY=${minRootY.toFixed(3)} maxHorizDevMm=${(maxHorizDev * 1000).toFixed(1)} maxPenMm=${(maxPen * 1000).toFixed(2)} fail=${failures} endY=${end.y.toFixed(3)} refEndY=${last.y.toFixed(3)}`)
    expect(minRootY).toBeGreaterThan(0.7)
    expect(maxHorizDev).toBeLessThan(0.15)
    expect(maxPen).toBeLessThan(0.008)
    expect(failures).toBe(0)
    expect(end.y).toBeGreaterThan(0.7)
  }, 120000)

  it('连续动作：walk / run 支撑脚不滑（≤ 2cm/步）、地面反力 CoP 在接触支撑内且穿地 ≤ 8mm', () => {
    // 连续动作验收（issue 011）：
    //   · 脚滑：按接触段核心帧量脚骨水平位移，支撑脚水平锚定后 walk ≈ 1.2cm、run ≈ 0.6cm；
    //   · 平衡：用引擎摩擦垫法向载荷加权的地面反力 CoP（完整多体 ZMP，含角动量项）对地面接触
    //     凸包的边距 ≥ 0；旧的 COM-LIPM 简化口径含质心二阶差分噪声与角动量缺项，仅作诊断不设门禁；
    //   · 不塌、零失败、最大穿地 ≤ 8mm。
    for (const [file, id] of [['02_01.bvh', 'walk'], ['02_03.bvh', 'run']] as const) {
      const text = readFileSync(join(import.meta.dirname, '..', 'assets', 'mocap', file), 'utf8')
      const clip = retargetBvh(parseBvh(text), { metrics, id, name: id })
      const solver = new EnginePoseSolver(host, { groundY: metrics.groundY, dt: clip.source.frameTime, substepsPerStep: 8 })
      solver.setTargets(clip.keyframes[0]!.targets, { reset: true })
      solver.settle()
      const n = clip.frameCount
      const feet = { L: [] as typeof clip.keyframes[number]['targets']['root'][], R: [] as typeof clip.keyframes[number]['targets']['root'][] }
      let minRootY = Infinity
      let maxPen = 0
      let failures = 0
      const copMargins: number[] = []
      let copFrames = 0
      for (let i = 0; i < n; i++) {
        if (i > 0) {
          solver.setTargets(clip.keyframes[i]!.targets, { reset: false })
          solver.step(8)
        }
        const adapter = solver.engineAdapter()!
        const out = solver.effectiveRoot()
        minRootY = Math.min(minRootY, out.y)
        maxPen = Math.max(maxPen, adapter.engine.stats.maxPenetration)
        failures = Math.max(failures, adapter.engine.stats.failures)
        const fl = adapter.engine.body('footL').x
        const fr = adapter.engine.body('footR').x
        feet.L.push({ x: fl.x, y: fl.y, z: fl.z })
        feet.R.push({ x: fr.x, y: fr.y, z: fr.z })
        const cop = adapter.engine.groundCenterOfPressure()
        if (cop !== null) {
          const ground = adapter.engine.contacts().filter((c) => c.b === null && c.gap < 0.01)
          const hull = planarHull(ground.map((c): PlanarPoint => ({ x: c.point[0], z: c.point[2] })))
          if (hull.length >= 3) {
            copFrames++
            copMargins.push(planarMargin({ x: cop.x, z: cop.z }, hull))
          }
        }
      }
      let slideL = 0
      let slideR = 0
      for (const side of ['L', 'R'] as const) {
        for (const c of clip.source.contacts[side === 'L' ? 'Left' : 'Right']) {
          if (c.coreEnd <= c.coreStart) continue
          const base = feet[side][c.coreStart]!
          for (let i = c.coreStart; i <= Math.min(n - 1, c.coreEnd); i++) {
            const p = feet[side][i]!
            const d = Math.hypot(p.x - base.x, p.z - base.z)
            if (side === 'L') slideL = Math.max(slideL, d)
            else slideR = Math.max(slideR, d)
          }
        }
      }
      const minCop = copMargins.length > 0 ? Math.min(...copMargins) : 0
      console.log(`ECONT ${id} slideMm=${(slideL * 1000).toFixed(1)}/${(slideR * 1000).toFixed(1)} minRootY=${minRootY.toFixed(3)} penMm=${(maxPen * 1000).toFixed(2)} fail=${failures} copFrames=${copFrames} minCopMm=${(minCop * 1000).toFixed(2)}`)
      expect(slideL, `${id} 左脚滑`).toBeLessThanOrEqual(0.02)
      expect(slideR, `${id} 右脚滑`).toBeLessThanOrEqual(0.02)
      expect(minCop, `${id} CoP 裕度`).toBeGreaterThanOrEqual(-1e-6)
      expect(minRootY).toBeGreaterThan(0.7)
      expect(maxPen).toBeLessThan(0.008)
      expect(failures).toBe(0)
      expect(copFrames).toBeGreaterThan(20)
    }
  }, 180000)

  it('连续片段：reset:false 定步长播放不跳变，全程穿地 ≤ 8mm', () => {
    // 平滑意图：站立到位移 2cm、左手抬起 15cm 的 1 秒片段。
    // （预设 interp 的 stand→sit 中间帧会让参考层肘 pole 翻面；那是参考层的问题，见 011 M5 记录。）
    const base = poseTargets('stand', metrics)!
    const hand = base.effectors.handL?.pos
    if (hand === undefined) throw new Error('站姿缺左手目标')
    const end: PoseTargets = {
      ...base,
      root: { x: base.root.x, y: base.root.y + 0.02, z: base.root.z },
      effectors: {
        ...base.effectors,
        handL: { pos: { x: hand.x + 0.05, y: hand.y + 0.15, z: hand.z + 0.05 } },
      },
    }
    const clip: Clip = {
      id: 'smooth', name: '平滑持续', duration: 1, loop: false,
      keyframes: [{ t: 0, targets: base }, { t: 1, targets: end }],
    }
    const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
    solver.setTargets(sampleClip(clip, 0)!, { reset: true })
    solver.settle()
    let prev = solver.joints()
    let maxDelta = 0
    let maxQuatDelta = 0
    let maxName = ''
    let maxPen = 0
    let failures = 0
    const dt = 1 / 30
    let t = 0
    for (let i = 0; i < 30; i++) {
      t += dt
      const targets = sampleClip(clip, t)
      if (targets === null) break
      solver.setTargets(targets, { reset: false })
      solver.step(8)
      const now = solver.joints()
      const md = maxJointDelta(prev, now)
      if (md.max > maxDelta) { maxDelta = md.max; maxName = md.name }
      for (const j of solver.engineAdapter()!.model.joints) {
        const q0 = jointLocalQuat(j.name, prev, fx.zSign)
        const q1 = jointLocalQuat(j.name, now, fx.zSign)
        maxQuatDelta = Math.max(maxQuatDelta, 2 * Math.acos(Math.min(1, Math.abs(q0.dot(q1)))))
      }
      prev = now
      const adapter = solver.engineAdapter()!
      maxPen = Math.max(maxPen, adapter.engine.stats.maxPenetration)
      failures = Math.max(failures, adapter.engine.stats.failures)
    }
    console.log(`ECLIP eulerMaxDeg=${((maxDelta * 180) / Math.PI).toFixed(1)} ${maxName} quatMaxDeg=${((maxQuatDelta * 180) / Math.PI).toFixed(1)} maxPenMm=${(maxPen * 1000).toFixed(2)} fail=${failures}`)
    expect(maxQuatDelta).toBeLessThan((25 * Math.PI) / 180)
    expect(maxPen).toBeLessThan(0.008)
    expect(failures).toBe(0)
  }, 60000)
})
