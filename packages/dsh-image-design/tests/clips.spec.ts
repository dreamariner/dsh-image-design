// 连续动作门禁（issue 010 Phase 5a）：意图关键帧片段。
//
// 守四件事：
//   1) 插值口径：两端取原值、中点取平均（smoothstep(0.5) = 0.5）、越界夹住 / 循环取模；
//   2) 离散字段（锚点 / 手型 / 平衡模式）取更近的关键帧，不插值；
//   3) 求解器回放：同 t 两次 seek 逐位一致（确定性），不同 t 姿势不同；
//   4) 定步长播放：关节变化有界（不跳变），播到结尾自动停。

import { describe, it, expect } from 'vitest'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets } from '../src/client/mannequin/targets.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { clipFromPresets, sampleClip, lerpTargets, type Clip } from '../src/client/mannequin/clips.ts'
import { EnginePoseSolver } from '../src/client/mannequin/engine/index.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = fixtureMetrics(fx)

const A: PoseTargets = {
  root: { x: 0, y: 0.9, z: 0 },
  effectors: { handL: { pos: { x: 0.3, y: 0.9, z: 0 } }, footL: { pos: { x: 0.1, y: 0.1, z: 0 } } },
  head: { x: 0, y: 1.5, z: 0 },
  handShape: { handL: 'relaxed' },
}
const B: PoseTargets = {
  root: { x: 0, y: 0.5, z: 0.2 },
  effectors: { handL: { pos: { x: 0.3, y: 1.4, z: 0.3 } }, footL: { pos: { x: 0.1, y: 0.1, z: 0.4 } } },
  head: { x: 0, y: 1.1, z: 0.2 },
  handShape: { handL: 'fist' },
  balance: 'static',
}

const clip: Clip = { id: 'ab', name: 'A→B', duration: 2, loop: false, keyframes: [{ t: 0, targets: A }, { t: 2, targets: B }] }

describe('片段插值', () => {
  it('两端取原值、中点取平均', () => {
    expect(sampleClip(clip, 0)).toEqual(A)
    expect(sampleClip(clip, 2)).toEqual(B)
    const mid = sampleClip(clip, 1)!
    expect(mid.root.y).toBeCloseTo(0.7, 9)
    expect(mid.root.z).toBeCloseTo(0.1, 9)
    expect(mid.effectors.handL?.pos?.y).toBeCloseTo(1.15, 9)
    expect(mid.head?.y).toBeCloseTo(1.3, 9)
  })

  /**
   * 采样结果必须是**深拷贝**（2026-12-11 补的门禁）。
   *
   * 早先端点只做浅拷贝（`{ ...keys[0].targets }`），root / effectors / head 与关键帧
   * 共享同一个对象；`lerpEffector` 的 `{ ...near }` 与 `out.pos = near.pos` 同样共享。
   * 于是「`expect(sampleClip(clip, 0)).toEqual(A)`」这种断言是在拿浅拷贝和原件比，恒真；
   * 回放时任何一处写入又会改掉片段本身。
   */
  it('采样结果是深拷贝：改采样结果不改片段（端点 / 中点 / 离散分支都要）', () => {
    const before = JSON.stringify(clip)
    const s0 = sampleClip(clip, 0)!
    s0.root.y = 999
    s0.effectors.handL!.pos!.y = 999
    s0.effectors.footL!.pos!.z = 999
    s0.handShape!.handL = 'fist'
    const mid = sampleClip(clip, 1)!
    mid.root.y = 999
    mid.effectors.handL!.pos!.y = 999
    mid.effectors.footL!.pos!.z = 999
    const s2 = sampleClip(clip, 2)!
    s2.root.y = 999
    s2.effectors.handL!.pos!.y = 999
    expect(JSON.stringify(clip), '采样结果改到了片段本身').toBe(before)
    expect(sampleClip(clip, 0)).toEqual(A)
    expect(sampleClip(clip, 2)).toEqual(B)
  })

  it('越界夹住；循环片段取模', () => {
    expect(sampleClip(clip, -5)).toEqual(A)
    expect(sampleClip(clip, 99)).toEqual(B)
    const loop: Clip = { ...clip, loop: true }
    expect(sampleClip(loop, 2.5)!.root.y).toBeCloseTo(sampleClip(clip, 0.5)!.root.y, 9)
  })

  it('离散字段取更近的关键帧（手型 / 平衡模式 / 锚点）', () => {
    const before = sampleClip(clip, 0.8)!
    const after = sampleClip(clip, 1.2)!
    expect(before.handShape?.handL).toBe('relaxed')
    expect(after.handShape?.handL).toBe('fist')
    expect(before.balance).toBeUndefined()
    expect(after.balance).toBe('static')
    // 锚点与位置混用：整帧取更近的那一帧
    const anchor: PoseTargets = { ...B, effectors: { handL: { anchor: { part: 'leftThigh', t: 0.5, radialDeg: 0, gapM: 0.002 } } } }
    const mixed = lerpTargets(A, anchor, 0.8)
    expect(mixed.effectors.handL?.anchor).toBeDefined()
    expect(mixed.effectors.handL?.pos).toBeUndefined()
  })

  it('单关键帧 / 空片段', () => {
    expect(sampleClip({ ...clip, keyframes: [{ t: 0, targets: A }] }, 3)).toEqual(A)
    expect(sampleClip({ ...clip, keyframes: [] }, 1)).toBeNull()
  })
})

describe('片段回放（求解器）', () => {
  const real = clipFromPresets('stand-sit', '站→坐', ['stand', 'sit', 'stand'], (id) => poseTargets(id, metrics), [1, 1, 1])

  it('预设序列能造出片段（时长 = 关键帧数 − 1 段）', () => {
    expect(real.keyframes.length).toBe(3)
    expect(real.duration).toBe(2)
  })

  it('同 t 两次 seek 逐位一致；不同 t 姿势不同', () => {
    const solveAt = (t: number): string => {
      const solver = new PoseSolver(host, { groundY: metrics.groundY })
      solver.setTargets(sampleClip(real, t)!)
      solver.settle()
      return JSON.stringify(solver.joints())
    }
    expect(solveAt(0.5)).toBe(solveAt(0.5))
    expect(solveAt(0.5)).not.toBe(solveAt(1.5))
  })

  it('定步长播放：关节变化有界，播到结尾自动停', () => {
    // 测**生产默认的 EnginePoseSolver**（viewer 缺省走引擎）：参考层遇到手臂接触
    // 切换时会出现 90° 的肘位阶跃，引擎适配层的目标限速负责把它平滑成连续动作。
    // 用连续意图（stand 骨架，左手位置平滑抬 15cm）避免 stand→sit 的 pos / anchor
    // 离散切换本身带来的语义跳变。此前这条门禁因 `joints()` 返回内部引用而恒 0。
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
    const smoothClip: Clip = {
      id: 'smooth', name: '连续片段', duration: 1, loop: false,
      keyframes: [{ t: 0, targets: base }, { t: 1, targets: end }],
    }
    const solver = new EnginePoseSolver(host, { groundY: metrics.groundY })
    solver.setTargets(sampleClip(smoothClip, 0)!, { reset: true })
    solver.settle()
    let prev = solver.joints()
    let maxDelta = 0
    let t = 0
    const dt = 1 / 30
    for (let i = 0; i < 30; i++) {
      t += dt
      const targets = sampleClip(smoothClip, t)
      if (targets === null) break
      solver.setTargets(targets, { reset: false })
      solver.step(8)
      const now = solver.joints()
      for (const k of Object.keys(now) as Array<keyof typeof now>) {
        const a = now[k]!
        const b = prev[k]!
        maxDelta = Math.max(maxDelta, Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z))
      }
      prev = now
    }
    // 每帧（1/30s）关节变化不超过 25°：连续动作不是瞬移
    expect(maxDelta).toBeLessThan((25 * Math.PI) / 180)
  })

  it('joints() 返回深拷贝：改返回值不影响求解器内部姿势', () => {
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.setTargets(poseTargets('stand', metrics)!)
    solver.settle()
    const before = solver.joints()
    const mutated = solver.joints()
    mutated.shoulderL!.x = 9
    expect(solver.joints().shoulderL!.x).toBe(before.shoulderL!.x)
  })

  it('播放路径与 seek 路径在片段两端收敛到同一姿势（接触 / 平衡不吃路径）', () => {
    const play = new PoseSolver(host, { groundY: metrics.groundY })
    play.setTargets(sampleClip(real, 0)!)
    play.settle()
    for (let i = 0; i < 60; i++) {
      play.setTargets(sampleClip(real, 2)!, { reset: false })
      play.step(8)
    }
    play.settle()
    const seek = new PoseSolver(host, { groundY: metrics.groundY })
    seek.setTargets(sampleClip(real, 2)!)
    seek.settle()
    // 允许极小差异（速度残留），但姿势应一致
    for (const k of Object.keys(seek.joints()) as Array<keyof ReturnType<PoseSolver['joints']>>) {
      const a = play.joints()[k]!
      const b = seek.joints()[k]!
      expect(Math.abs(a.x - b.x), `${k}.x`).toBeLessThan(0.02)
      expect(Math.abs(a.y - b.y), `${k}.y`).toBeLessThan(0.02)
      expect(Math.abs(a.z - b.z), `${k}.z`).toBeLessThan(0.02)
    }
  })
})
