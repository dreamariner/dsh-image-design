// 骨架跟随体型门禁（issue 010 Phase 1b）。
//
// 根因：morph 资产曾把 idx ≥ bodyVertexCount 的行整行丢弃，而**关节中心 = 关节
// 立方体顶点组的均值** —— 体型变了，枢轴不动，腿变长时膝盖还钉在原处。
// 这里守三件事：
//   1) 资产里确实带关节立方体的位移（v3 起保留全量 19158 顶点）；
//   2) rebindRig 在未形变网格上是恒等变换（骨位不漂）；
//   3) 形变后骨位 = 形变后关节顶点组的均值（偏差 < 5mm），且真的跟着 morph 走。

import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { cloneFixture, loadRigFixture, rebindFixture, type RigFixture } from './helpers/rig-fixture.ts'
import { parseMorphAssets, type MorphAssets } from '../src/client/mannequin/morph.ts'
import { applyPreciseShape, DEFAULT_BREAST, DEFAULT_MACRO, type PreciseBodyParams } from '../src/client/mannequin/shape3.ts'
import { BONE } from '../src/client/mannequin/body.ts'
import { mulberry32, randomBodyParams } from './helpers/pose-fuzz.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')

/** 关节顶点组在给定顶点数组上的均值（模型空间）。 */
function groupCenter(positions: Float32Array, ids: readonly number[]): THREE.Vector3 {
  const c = new THREE.Vector3()
  for (const i of ids) {
    c.x += positions[i * 3]; c.y += positions[i * 3 + 1]; c.z += positions[i * 3 + 2]
  }
  return c.multiplyScalar(1 / Math.max(1, ids.length))
}

const params = (sculpt: Record<string, number> = {}): PreciseBodyParams => ({
  measurementsCm: {},
  sculpt,
  macro: { ...DEFAULT_MACRO },
  breast: { ...DEFAULT_BREAST },
  height: 170,
})

describe('骨架跟随体型', () => {
  let fx: RigFixture
  let assets: MorphAssets
  let baseDm: Float32Array

  beforeAll(() => {
    fx = loadRigFixture()
    assets = parseMorphAssets(
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.json')).toString('base64'),
      readFileSync(join(ASSET_DIR, 'mannequin-morphs.bin')).toString('base64'),
    )
    const src = fx.position.array as Float32Array
    baseDm = new Float32Array(src.length)
    for (let i = 0; i < src.length; i++) baseDm[i] = src[i] * 10
  })

  it('资产：manifest 记全量顶点数，morph 位移覆盖关节立方体', () => {
    expect(assets.manifest.vertexCount).toBe(fx.position.count)
    expect(assets.manifest.bodyVertexCount).toBe(fx.bodyVertexCount)
    // 至少一个 morph 真的动到关节立方体（否则「骨架跟随」是空话）
    let over = 0
    for (const m of assets.data.values()) {
      for (let i = 0; i < m.count; i++) if (m.indices[i] >= fx.bodyVertexCount) over++
    }
    expect(over, '没有任何 morph 位移落在关节立方体上').toBeGreaterThan(1000)
  })

  it('rebindRig 在未形变网格上是恒等变换（骨位漂移 < 0.1mm）', () => {
    const next = cloneFixture(fx)
    const pos = next.position.array as Float32Array
    const before = new Map<string, THREE.Vector3>()
    for (const [name, obj] of next.byName) before.set(name, obj.getWorldPosition(new THREE.Vector3()))
    const out = rebindFixture(next, pos)
    let worst = 0
    let worstName = ''
    for (const [name, obj] of out.byName) {
      const d = obj.getWorldPosition(new THREE.Vector3()).distanceTo(before.get(name)!)
      if (d > worst) { worst = d; worstName = name }
    }
    expect(worst * 1000, `漂移最大的骨：${worstName}`).toBeLessThan(0.1)
  })

  it('腿长 morph：膝 / 踝关节中心跟着 morph 走（偏差 < 5mm）', () => {
    const next = cloneFixture(fx)
    const result = applyPreciseShape(baseDm, assets, params({
      'measure/measure-lowerleg-height-incr': 1,
      'measure/measure-upperleg-height-incr': 1,
    }))
    const morphedM = new Float32Array(result.position.length)
    for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
    next.position.array.set(morphedM)
    const out = rebindFixture(next, morphedM)
    const bind = fx.position.array as Float32Array
    for (const bone of [BONE.legL, BONE.legR, BONE.footL, BONE.footR]) {
      const g = fx.jointGroups.get(bone)
      expect(g, `缺关节顶点组：${bone}`).toBeDefined()
      const expectCenter = groupCenter(morphedM, g!.head)
      const got = out.bindWorld.get(bone)!
      expect(got.distanceTo(expectCenter) * 1000, `${bone} 骨位未跟上关节顶点组`).toBeLessThan(5)
      // 真的动了：位移量 = morph 对该顶点组的位移（不是 0）
      const moved = expectCenter.distanceTo(groupCenter(bind, g!.head))
      expect(moved * 1000, `${bone} 关节中心没跟着 morph 动`).toBeGreaterThan(5)
    }
  })

  it('臂长 / 肩宽 morph：肩 / 肘 / 腕关节中心跟着 morph 走（偏差 < 5mm）', () => {
    const next = cloneFixture(fx)
    const result = applyPreciseShape(baseDm, assets, params({
      'measure/measure-upperarm-length-incr': 1,
      'measure/measure-lowerarm-length-incr': 1,
      'measure/measure-shoulder-dist': 1,
    }))
    const morphedM = new Float32Array(result.position.length)
    for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
    next.position.array.set(morphedM)
    const out = rebindFixture(next, morphedM)
    const bind = fx.position.array as Float32Array
    for (const bone of [BONE.armL, BONE.foreArmL, BONE.handL, BONE.armR, BONE.foreArmR, BONE.handR]) {
      const g = fx.jointGroups.get(bone)
      expect(g, `缺关节顶点组：${bone}`).toBeDefined()
      const expectCenter = groupCenter(morphedM, g!.head)
      const got = out.bindWorld.get(bone)!
      expect(got.distanceTo(expectCenter) * 1000, `${bone} 骨位未跟上关节顶点组`).toBeLessThan(5)
      const moved = expectCenter.distanceTo(groupCenter(bind, g!.head))
      expect(moved * 1000, `${bone} 关节中心没跟着 morph 动`).toBeGreaterThan(1)
    }
  })

  it('全部带关节顶点组的骨：形变后骨位 = 形变后顶点组均值（最大偏差 < 1mm）', () => {
    const next = cloneFixture(fx)
    const result = applyPreciseShape(baseDm, assets, params({
      'macrodetails/caucasian-male-young': 1,
      'macrodetails/caucasian-female-young': 1,
      'measure/measure-lowerleg-height-incr': 0.6,
      'measure/measure-upperarm-length-incr': 0.6,
      'torso/torso-vshape-incr': 0.8,
      'armslegs/l-upperleg-muscle-incr': 1,
    }))
    const morphedM = new Float32Array(result.position.length)
    for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
    next.position.array.set(morphedM)
    const out = rebindFixture(next, morphedM)
    let worst = 0
    let worstName = ''
    for (const [name, g] of fx.jointGroups) {
      const got = out.bindWorld.get(name)
      if (got === undefined) continue
      const d = got.distanceTo(groupCenter(morphedM, g.head))
      if (d > worst) { worst = d; worstName = name }
    }
    expect(worst * 1000, `偏差最大的骨：${worstName}`).toBeLessThan(1)
  })

  it('随机体型 12 组（宏观全族 + 胸型）：全部关节组的骨位 = 形变后顶点组均值（最大偏差 < 5mm）', () => {
    // 验收写的是「**任意体型组合**下关节中心跟随」，上面几条只摆了固定的几种 morph。
    // 这里用 fuzz 同一套随机体型（种族 / 性别 / 年龄 / 肌肉 / 体重 / 比例 / 胸型全随机）
    // 各走一遍：形变 → rebind，逐个关节组比「骨位」与「形变后顶点组均值」。
    let worst = 0
    let worstName = ''
    let worstCase = -1
    let moved = 0
    const bind = fx.position.array as Float32Array
    for (let k = 0; k < 12; k++) {
      const p = randomBodyParams(mulberry32(20261216 + k * 7919))
      const next = cloneFixture(fx)
      const result = applyPreciseShape(baseDm, assets, p)
      const morphedM = new Float32Array(result.position.length)
      for (let i = 0; i < morphedM.length; i++) morphedM[i] = result.position[i] * 0.1
      next.position.array.set(morphedM)
      const out = rebindFixture(next, morphedM)
      for (const [name, g] of fx.jointGroups) {
        const got = out.bindWorld.get(name)
        if (got === undefined) continue
        const c = groupCenter(morphedM, g.head)
        const d = got.distanceTo(c)
        if (d > worst) { worst = d; worstName = name; worstCase = k }
        moved = Math.max(moved, c.distanceTo(groupCenter(bind, g.head)))
      }
    }
    console.log(`[骨架跟随] 随机体型 12 组：关节中心最大偏差 ${(worst * 1000).toFixed(3)}mm（${worstName}，第 ${worstCase} 组），关节中心最大位移 ${(moved * 1000).toFixed(1)}mm`)
    expect(worst * 1000, `偏差最大的骨：${worstName}（第 ${worstCase} 组）`).toBeLessThan(5)
    // 真的动了：随机体型下关节中心确实被 morph 带走（不是恒等）
    expect(moved * 1000).toBeGreaterThan(5)
  })
})
