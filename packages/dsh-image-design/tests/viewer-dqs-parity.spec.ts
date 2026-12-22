// viewer 的 DQS 渲染链路对拍（issue 010 Phase 4）。
//
// 守的是**接线**（数学口径由 dqs-eval / pose-collapse-dqs 把关）：
//   1) DQS 模式下渲染网格的位置 = bindWithCorr 经 `skinDualQuat` 蒙皮的结果（独立重算）；
//   2) 紧身衣壳 = bind 壳几何（身体 + 法线 × 偏移 + 切向平滑）经同一套骨矩阵 DQS 蒙皮；
//   3) 求解不受渲染模式影响：同一预设两种模式解出同一组关节；
//   4) LBS 模式（缺省）不建渲染网格、GPU 蒙皮网格仍可见 —— 切换是显式的。
//
// 无头模式跑真实 viewer 链路（morph → rebindRig → 尺寸 → 宿主 → 矫正场 → 求解器 → 蒙皮）。

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { createViewer, type Viewer } from '../src/client/mannequin/viewer.ts'
import { DEFAULT_ORBIT } from '../src/client/mannequin/camera.ts'
import { DEFAULT_BREAST, DEFAULT_MACRO, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'
import { skinDualQuat } from '../src/client/mannequin/dqs.ts'
import { applySuitDeform } from '../src/client/mannequin/suit.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')
const params = (): PreciseBodyParams => ({
  measurementsCm: {}, sculpt: {}, macro: { ...DEFAULT_MACRO }, breast: { ...DEFAULT_BREAST }, height: 170,
})
const box = (): HTMLDivElement => ({ clientWidth: 800, clientHeight: 600, appendChild: () => {} } as unknown as HTMLDivElement)

function make(skinMode: 'lbs' | 'dqs'): Viewer {
  return createViewer(box(), params(), DEFAULT_ORBIT, 'full', {
    glb: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-body.glb'))),
    morphJson: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-morphs.json'))),
    morphBin: new Uint8Array(readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin'))),
  }, {}, { headless: true, skinMode })
}

describe('viewer DQS 渲染链路', () => {
  let dqs: Viewer
  let lbs: Viewer

  beforeAll(async () => {
    dqs = make('dqs')
    lbs = make('lbs')
    await Promise.all([dqs.ready, lbs.ready])
  })

  afterAll(() => { dqs.dispose(); lbs.dispose() })

  it('两种模式解出同一组关节（渲染模式不影响求解）', () => {
    for (const id of ['stand', 'sit', 'kneel']) {
      expect(dqs.applyPreset(id), `dqs ${id}`).toBe(true)
      expect(lbs.applyPreset(id), `lbs ${id}`).toBe(true)
      dqs.step(240)
      lbs.step(240)
      expect(dqs.currentJoints()).toEqual(lbs.currentJoints())
    }
  }, 120_000)

  it('DQS 模式：渲染网格 = bindWithCorr 经 DQS 蒙皮（独立重算）', () => {
    dqs.applyPreset('sit')
    dqs.step(240)
    const dbg = dqs.debug()
    expect(dbg.skinMode).toBe('dqs')
    expect(dbg.renderBody).not.toBeNull()
    expect(dbg.bindWithCorr).not.toBeNull()
    const sm = dbg.skinMesh!
    const model = dbg.model!
    const mats = sm.skeleton.bones.map((b, i) => {
      const out = new THREE.Matrix4().identity()
      const chain: THREE.Object3D[] = []
      for (let o: THREE.Object3D | null = b; o !== null && o !== model; o = o.parent) chain.push(o)
      for (let k = chain.length - 1; k >= 0; k--) { chain[k].updateMatrix(); out.multiply(chain[k].matrix) }
      return out.multiply(sm.skeleton.boneInverses[i])
    })
    const ref = skinDualQuat(
      mats,
      sm.geometry.getAttribute('skinIndex') as THREE.BufferAttribute,
      sm.geometry.getAttribute('skinWeight') as THREE.BufferAttribute,
      dbg.bindWithCorr!,
      sm.geometry.getAttribute('position').count,
    )
    const got = dbg.renderBody!.geometry.getAttribute('position').array as Float32Array
    let maxd = 0
    for (let i = 0; i < ref.length; i++) maxd = Math.max(maxd, Math.abs(ref[i] - got[i]))
    console.info(`[viewer-dqs] 渲染顶点 vs 独立重算最大差 ${maxd.toExponential(2)}m`)
    expect(maxd).toBeLessThan(1e-6)
  }, 120_000)

  it('DQS 模式：紧身衣壳 = bind 壳几何经 DQS 蒙皮（独立重算，逐位一致）', () => {
    const dbg = dqs.debug()
    expect(dbg.renderSuit).not.toBeNull()
    expect(dbg.suitBuild).not.toBeNull()
    expect(dbg.bindWithCorr).not.toBeNull()
    const suitMesh = dbg.model!.getObjectByName('suit') as THREE.SkinnedMesh | undefined
    expect(suitMesh).toBeDefined()
    const sg = suitMesh!.geometry
    const bindPos = sg.getAttribute('position').array as Float32Array
    const bindNor = sg.getAttribute('normal').array as Float32Array
    const bodyBindNor = dbg.skinMesh!.geometry.getAttribute('normal').array as Float32Array
    const refBindPos = new Float32Array(bindPos.length)
    const refBindNor = new Float32Array(bindNor.length)
    applySuitDeform(dbg.suitBuild!, dbg.bindWithCorr!, bodyBindNor, refBindPos, refBindNor)
    let bindd = 0
    for (let i = 0; i < refBindPos.length; i++) bindd = Math.max(bindd, Math.abs(refBindPos[i] - bindPos[i]))
    expect(bindd).toBeLessThan(1e-6)
    const sm = dbg.skinMesh!
    const model = dbg.model!
    const mats = sm.skeleton.bones.map((b, i) => {
      const out = new THREE.Matrix4().identity()
      const chain: THREE.Object3D[] = []
      for (let o: THREE.Object3D | null = b; o !== null && o !== model; o = o.parent) chain.push(o)
      for (let k = chain.length - 1; k >= 0; k--) { chain[k].updateMatrix(); out.multiply(chain[k].matrix) }
      return out.multiply(sm.skeleton.boneInverses[i])
    })
    const ref = skinDualQuat(
      mats,
      sg.getAttribute('skinIndex') as THREE.BufferAttribute,
      sg.getAttribute('skinWeight') as THREE.BufferAttribute,
      bindPos,
      sg.getAttribute('position').count,
    )
    const got = dbg.renderSuit!.geometry.getAttribute('position').array as Float32Array
    let maxd = 0
    for (let i = 0; i < ref.length; i++) maxd = Math.max(maxd, Math.abs(ref[i] - got[i]))
    console.info(`[viewer-dqs] 壳 bind 几何 vs 独立重算最大差 ${bindd.toExponential(2)}m；壳渲染顶点 vs 独立重算最大差 ${maxd.toExponential(2)}m`)
    expect(maxd).toBeLessThan(1e-6)
  }, 120_000)

  it('LBS 模式（缺省）不建渲染网格，GPU 蒙皮网格仍可见', () => {
    const dbg = lbs.debug()
    expect(dbg.skinMode).toBe('lbs')
    expect(dbg.renderBody).toBeNull()
    expect(dbg.renderSuit).toBeNull()
    expect(dbg.bindWithCorr).toBeNull()
    expect(dbg.skinMesh!.visible).toBe(true)
  })

  it('DQS 模式：GPU 蒙皮网格隐藏（画面只来自 CPU 蒙皮）', () => {
    const dbg = dqs.debug()
    expect(dbg.skinMesh!.visible).toBe(false)
    expect(dbg.renderBody!.visible).toBe(true)
  })
})
