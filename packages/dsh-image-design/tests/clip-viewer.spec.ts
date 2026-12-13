// 片段接进 viewer 的门禁（issue 010 Phase 5b）。
//
// Phase 5a 只验了片段模型与求解器；这一层守的是**面板那条路**：
//   1) 意图经过 viewer 不能掉字段 —— 骨盆 / 手型 / 平衡 / 接触是 Phase 2/3 的意图，
//      之前 applyTargets 只拷 root + effectors + head，这些声明被悄悄抹掉
//      （片段关键帧与归档回放都走这条路，丢了等于从没声明过）✗；
//   2) cloneTargets 是深拷贝：改一份不该牵动另一份；
//   3) buildClip 按当前体型换算预设意图，setClip 落到第 0 帧；
//   4) 时间轴语义：seek 规范复位（同 t 必得同关节表）、播放 / 暂停、速度夹取；
//   5) 片段让位：切预设 / 回放归档后片段必须清掉，否则下一帧又把姿势拉回去。

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createViewer, cloneTargets, type Viewer } from '../src/client/mannequin/viewer.ts'
import { DEFAULT_ORBIT } from '../src/client/mannequin/camera.ts'
import { DEFAULT_BREAST, DEFAULT_MACRO, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'
import type { Clip } from '../src/client/mannequin/clips.ts'
import type { PoseTargets } from '../src/client/mannequin/solver.ts'
import { poseJoints } from '../src/client/mannequin/poses.ts'
import { poseTargets } from '../src/client/mannequin/targets.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')

const params = (over: Partial<PreciseBodyParams> = {}): PreciseBodyParams => ({
  measurementsCm: {},
  sculpt: {},
  macro: { ...DEFAULT_MACRO },
  breast: { ...DEFAULT_BREAST },
  height: 170,
  ...over,
})

function headlessContainer(): HTMLDivElement {
  return { clientWidth: 800, clientHeight: 600, appendChild: () => {} } as unknown as HTMLDivElement
}

/** 带齐 Phase 2/3 全部意图字段的一份目标。 */
const FULL: PoseTargets = {
  root: { x: 0, y: 0.9, z: 0 },
  effectors: {
    handL: { pos: { x: 0.3, y: 0.9, z: 0 }, forward: { x: 0, y: 0, z: 1 }, normal: { x: 1, y: 0, z: 0 } },
    footL: { pos: { x: 0.1, y: 0.1, z: 0 } },
  },
  head: { x: 0, y: 1.5, z: 0 },
  pelvis: { yawDeg: 8, rollDeg: -3, pitchDeg: 4 },
  handShape: { handL: 'fist', handR: 'relaxed' },
  balance: 'static',
  contact: 'body',
}

describe('意图过 viewer 不掉字段', () => {
  it('cloneTargets 带齐全部字段，且是深拷贝', () => {
    const c = cloneTargets(FULL)
    expect(c).toEqual(FULL)
    // 逐层不是同一个对象：改副本不动原件
    expect(c.root).not.toBe(FULL.root)
    expect(c.effectors.handL).not.toBe(FULL.effectors.handL)
    expect(c.effectors.handL?.pos).not.toBe(FULL.effectors.handL?.pos)
    expect(c.pelvis).not.toBe(FULL.pelvis)
    expect(c.handShape).not.toBe(FULL.handShape)
    c.root.y = 0.5
    c.effectors.handL!.pos!.y = 1.2
    c.pelvis!.yawDeg = 30
    expect(FULL.root.y).toBe(0.9)
    expect(FULL.effectors.handL?.pos?.y).toBe(0.9)
    expect(FULL.pelvis?.yawDeg).toBe(8)
  })
})

describe('viewer 片段链路', () => {
  let viewer: Viewer

  beforeAll(async () => {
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

  afterAll(() => { viewer.dispose() })

  it('setTargets → getTargets 往返：骨盆 / 手型 / 平衡 / 接触都在', () => {
    viewer.setTargets(FULL, { reset: true })
    expect(viewer.getTargets()).toEqual(FULL)
  })

  it('buildClip：按当前体型换算预设意图，setClip 落到第 0 帧', () => {
    const clip = viewer.buildClip('stand-walk-stand', '站→走→站', ['stand', 'walk', 'stand'], [0.7, 0.7, 0.7], { loop: true })
    expect(clip).not.toBeNull()
    expect(clip!.keyframes.length).toBe(3)
    expect(clip!.duration).toBeCloseTo(1.4, 9)
    expect(clip!.loop).toBe(true)
    // 关键帧意图与直接取预设是同一份（同一事实源）
    const m = viewer.bodyMetrics()!
    expect(clip!.keyframes[0].targets).toEqual(poseTargets('stand', m))
    viewer.setClip(clip)
    expect(viewer.clipState().clipId).toBe('stand-walk-stand')
    expect(viewer.clipState().time).toBe(0)
    expect(viewer.clipState().playing).toBe(false)
    expect(viewer.getTargets()).toEqual(clip!.keyframes[0].targets)
  })

  it('片段关键帧里的 Phase 2/3 意图字段不被 viewer 抹掉', () => {
    const custom: Clip = {
      id: 'full',
      name: '全字段',
      duration: 1,
      loop: false,
      keyframes: [{ t: 0, targets: FULL }, { t: 1, targets: { ...FULL, root: { x: 0, y: 0.8, z: 0 } } }],
    }
    viewer.setClip(custom)
    const got = viewer.getTargets()!
    expect(got.pelvis).toEqual(FULL.pelvis)
    expect(got.handShape).toEqual(FULL.handShape)
    expect(got.balance).toBe('static')
    expect(got.contact).toBe('body')
    viewer.seekClip(1)
    expect(viewer.getTargets()!.root.y).toBeCloseTo(0.8, 9)
    expect(viewer.getTargets()!.pelvis).toEqual(FULL.pelvis)
  })

  it('时间轴：seek 规范复位（同 t 必得同关节表），播放 / 暂停 / 速度夹取', () => {
    const clip = viewer.buildClip('stand-walk-stand', '站→走→站', ['stand', 'walk', 'stand'], [0.7, 0.7, 0.7])!
    viewer.setClip(clip)
    viewer.seekClip(0.7)
    viewer.step(120)
    const a = viewer.currentJoints()
    // 绕一圈再回到同一时刻：与播放历史无关
    viewer.seekClip(0.2)
    viewer.step(30)
    viewer.seekClip(0.7)
    viewer.step(120)
    expect(viewer.currentJoints()).toEqual(a)

    // 不同时刻姿势不同（片段确实在驱动姿势）
    viewer.seekClip(0)
    viewer.step(120)
    expect(viewer.currentJoints()).not.toEqual(a)

    // 播放 / 暂停与速度
    expect(viewer.clipState().playing).toBe(false)
    viewer.playClip()
    expect(viewer.clipState().playing).toBe(true)
    viewer.pauseClip()
    expect(viewer.clipState().playing).toBe(false)
    viewer.setClipSpeed(0.25)
    expect(viewer.clipState().speed).toBe(0.25)
    viewer.setClipSpeed(99)
    expect(viewer.clipState().speed).toBe(4)
    viewer.setClipSpeed(0)
    expect(viewer.clipState().speed).toBe(0.05)
    viewer.setClipSpeed(1)

    // 定步长推进到结尾自动停（非循环片段）
    viewer.seekClip(0)
    viewer.playClip()
    viewer.advanceClip(10)
    expect(viewer.clipState().time).toBeCloseTo(clip.duration, 9)
    expect(viewer.clipState().playing).toBe(false)
  })

  it('片段让位：切预设 / 回放归档后片段清掉', () => {
    viewer.setClip(viewer.buildClip('stand-walk-stand', '站→走→站', ['stand', 'walk', 'stand'], [0.7, 0.7, 0.7]))
    expect(viewer.clipState().clipId).not.toBeNull()
    expect(viewer.applyPreset('sit')).toBe(true)
    expect(viewer.clipState().clipId).toBeNull()

    viewer.setClip(viewer.buildClip('stand-walk-stand', '站→走→站', ['stand', 'walk', 'stand'], [0.7, 0.7, 0.7]))
    viewer.restorePose(poseJoints('a-pose'), null)
    expect(viewer.clipState().clipId).toBeNull()
  })

  it('清空片段：setClip(null) 之后时间轴归零', () => {
    viewer.setClip(viewer.buildClip('stand-walk-stand', '站→走→站', ['stand', 'walk', 'stand'], [0.7, 0.7, 0.7]))
    viewer.seekClip(0.5)
    viewer.setClip(null)
    const st = viewer.clipState()
    expect(st.clipId).toBeNull()
    expect(st.time).toBe(0)
    expect(st.duration).toBe(0)
    expect(st.playing).toBe(false)
  })
})

/**
 * 动捕片段接进 viewer 的门禁（issue 010 Phase 5c）。
 *
 * bvh-retarget.spec.ts 守的是**重定向算法本身**（BVH → 意图关键帧）；
 * 这一层守的是**面板那条路**：真实 BVH 资产 → viewer.buildMocapClip → setClip →
 * 逐帧回放能解出来。门禁盯三件事：
 *   1) 片段能造出来（关键帧数 = 动作帧数，时长按源帧率）；
 *   2) 抽样帧都能解出关节表（不抛错、不出 NaN）；
 *   3) 同 t 两次 seek 必得同一关节表（确定性：面板拖时间轴与播放要一致）。
 */
describe('viewer 动捕片段链路', () => {
  let viewer: Viewer

  beforeAll(async () => {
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

  afterAll(() => { viewer.dispose() })

  it('walk（CMU 02_01）：造得出片段，逐帧能解，同 t 可复现', () => {
    const text = readFileSync(join(ASSET_DIR, 'mocap', '02_01.bvh'), 'utf8')
    const clip = viewer.buildMocapClip(text, 'mocap-walk', '动捕 · 行走', { loop: true })
    expect(clip).not.toBeNull()
    expect(clip!.keyframes.length).toBeGreaterThan(100)
    expect(clip!.duration).toBeGreaterThan(1)
    viewer.setClip(clip)
    expect(viewer.clipState().clipId).toBe('mocap-walk')
    // 抽样 5 个时刻：都能解出有限值
    for (const frac of [0, 0.25, 0.5, 0.75, 0.99]) {
      viewer.seekClip(clip!.duration * frac)
      viewer.step(60)
      const j = viewer.currentJoints()
      for (const [name, r] of Object.entries(j)) {
        expect(Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.z), `${name} @${frac} 非有限值`).toBe(true)
      }
    }
    // 确定性：同一时刻两次 seek 必得同一关节表
    viewer.seekClip(clip!.duration * 0.4)
    viewer.step(60)
    const a = JSON.stringify(viewer.currentJoints())
    viewer.seekClip(0)
    viewer.seekClip(clip!.duration * 0.4)
    viewer.step(60)
    expect(JSON.stringify(viewer.currentJoints())).toBe(a)
  }, 300_000)

  it('BVH 解析失败时如实返回 null（不静默出空片段）', () => {
    expect(viewer.buildMocapClip('这不是 BVH', 'x', 'x')).toBeNull()
  })
})
