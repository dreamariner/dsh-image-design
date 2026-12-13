// @dreamariner/dsh-image-design :: 碰撞射线「量具」自检
//
// 为什么单独一个 spec：穿深 / 间隙 / 内外判定全建在 `CollisionSurface.raycast`
// 与 `insideByParity` 上，而这两个都走同一个 Möller–Trumbore 实现。2026-12-10
// 审查发现 `rayFaceT` 的 `s` 向量写反（应为「射线原点 − 顶点 a」，写成了
// 「a − 原点」），u 被整体取负，三角形内部命中全被 `u < 0` 拒掉，于是
// raycast 恒 null → profile() 恒 null → depth() 恒 0、gap() 恒 Infinity。
// 后果是所有穿深门禁都报「无穿模」，尺子坏了而没有任何门禁报警。
//
// 这里用解析几何体（长方体，命中距离有闭式解）把量具钉死：以后谁再动
// rayFaceT / rayCells，这里立刻红。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { CollisionSurface, type SurfaceInput } from '../src/client/mannequin/contact.ts'

const HX = 0.12
const HY = 0.2
const HZ = 0.08

/** 中心在原点、半轴 (HX, HY, HZ) 的闭合长方体（8 顶点 12 面，外翻）。 */
function boxSurface(): SurfaceInput {
  const verts: number[] = []
  const norms: number[] = []
  for (let i = 0; i < 8; i++) {
    const sx = i & 1 ? 1 : -1
    const sy = i & 2 ? 1 : -1
    const sz = i & 4 ? 1 : -1
    verts.push(sx * HX, sy * HY, sz * HZ)
    const n = new THREE.Vector3(sx, sy, sz).normalize()
    norms.push(n.x, n.y, n.z)
  }
  // 顶点序号 = x 位 + y 位·2 + z 位·4；每个面两个三角形，绕序保证法线朝外
  const tris = [
    1, 3, 7, 1, 7, 5, // +x
    0, 4, 6, 0, 6, 2, // -x
    2, 7, 3, 2, 6, 7, // +y
    0, 1, 5, 0, 5, 4, // -y
    4, 5, 7, 4, 7, 6, // +z
    0, 3, 1, 0, 2, 3, // -z
  ]
  return {
    positions: new Float32Array(verts),
    indices: new Uint32Array(tris),
    bindNormals: new Float32Array(norms),
  }
}

const dir = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z).normalize()

describe('CollisionSurface 射线量具', () => {
  const surface = new CollisionSurface(boxSurface())

  it('从体内沿坐标轴向外打，命中距离等于半轴', () => {
    const cases: [THREE.Vector3, number][] = [
      [dir(1, 0, 0), HX],
      [dir(-1, 0, 0), HX],
      [dir(0, 1, 0), HY],
      [dir(0, -1, 0), HY],
      [dir(0, 0, 1), HZ],
      [dir(0, 0, -1), HZ],
    ]
    for (const [d, want] of cases) {
      const hit = surface.raycast(new THREE.Vector3(0, 0, 0), d)
      expect(hit, `方向 ${d.toArray().join(',')}`).not.toBeNull()
      expect(hit!.distance).toBeCloseTo(want, 6)
      expect(hit!.point.length()).toBeCloseTo(want, 6)
    }
  })

  it('斜向射线命中最近的那个面（不是最远的）', () => {
    // 方向 (1,1,1)/√3：出口 t = min(HX, HY, HZ)·√3 = HZ·√3
    const hit = surface.raycast(new THREE.Vector3(0, 0, 0), dir(1, 1, 1))
    expect(hit).not.toBeNull()
    expect(hit!.distance).toBeCloseTo(HZ * Math.sqrt(3), 5)
    expect(Math.abs(hit!.point.z)).toBeCloseTo(HZ, 6)
  })

  it('偏心起点的命中距离按起点位置算', () => {
    const hit = surface.raycast(new THREE.Vector3(0.02, 0.05, -0.01), dir(1, 0, 0))
    expect(hit).not.toBeNull()
    expect(hit!.distance).toBeCloseTo(HX - 0.02, 6)
  })

  it('从体外朝盒子打，命中在近侧面（距离 = 起点到面）', () => {
    const hit = surface.raycast(new THREE.Vector3(0.5, 0, 0), dir(-1, 0, 0))
    expect(hit).not.toBeNull()
    expect(hit!.distance).toBeCloseTo(0.5 - HX, 6)
  })

  it('背离盒子打，命中数为 0（返回 null）', () => {
    expect(surface.raycast(new THREE.Vector3(0.5, 0, 0), dir(1, 0, 0))).toBeNull()
    expect(surface.raycast(new THREE.Vector3(0, 0, 0), dir(1, 0, 0), 0.05)).toBeNull()
  })

  it('maxDist 截断：够不着的命中算没命中', () => {
    expect(surface.raycast(new THREE.Vector3(0, 0, 0), dir(1, 0, 0), HX + 0.01)).not.toBeNull()
    expect(surface.raycast(new THREE.Vector3(0, 0, 0), dir(1, 0, 0), HX - 0.01)).toBeNull()
  })

  it('射线背面的面片不算命中（t 必须为正）', () => {
    // 起点在 +x 面外侧一点点、往 +x 打：唯一的候选面在身后
    expect(surface.raycast(new THREE.Vector3(HX + 0.01, 0, 0), dir(1, 0, 0))).toBeNull()
  })

  it('奇偶穿越：体内奇数、体外偶数', () => {
    expect(surface.insideByParity(new THREE.Vector3(0, 0, 0))).toBe(true)
    expect(surface.insideByParity(new THREE.Vector3(HX - 0.02, 0, 0))).toBe(true)
    expect(surface.insideByParity(new THREE.Vector3(HX + 0.02, 0, 0))).toBe(false)
    expect(surface.insideByParity(new THREE.Vector3(0, HY + 0.02, 0))).toBe(false)
    // 起点在盒子左侧、射线穿过整个盒子：穿越 2 次 → 偶数 → 体外
    expect(surface.insideByParity(new THREE.Vector3(-0.5, 0, 0))).toBe(false)
  })

  it('非坐标轴方向的射线也能打中（不靠轴对齐的运气）', () => {
    const d = dir(0.37, 0.81, -0.45)
    const hit = surface.raycast(new THREE.Vector3(0.01, -0.03, 0.02), d)
    expect(hit).not.toBeNull()
    // 命中点必须落在盒子表面上（某个分量贴到半轴上）
    const p = hit!.point
    const onFace = [Math.abs(p.x) - HX, Math.abs(p.y) - HY, Math.abs(p.z) - HZ]
      .some((gap) => Math.abs(gap) < 1e-5)
    expect(onFace).toBe(true)
    expect(hit!.distance).toBeGreaterThan(0)
  })
})
