// 手指权重审计：手指尖顶点的蒙皮权重到底给了谁？
//
// 疑点（2026-11-23 用户「哪个人的手能这样扭曲」）：跑姿里手指张成扇形，
// 但刚性腕旋转**不可能**张开手指 ⇒ 手指顶点可能**同时被前臂骨牵着**，
// 肘一屈 118°，前臂的旋转就把手指扯开 ⇒ 视觉上「手拧成耙子」。
//
// 用法：node --experimental-strip-types scripts/check-hand-weights.mjs [Left|Right]

import * as THREE from 'three'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'

const side = process.argv[2] ?? 'Left'
const rig = loadRigFixture()
const hand = `mixamorig${side}Hand`
const handEnd = `mixamorig${side}HandEnd`
const fore = `mixamorig${side}ForeArm`
const wrist = rig.bindWorld.get(hand)

const { position, skinIndex, skinWeight, boneList } = rig
const boneName = (i) => boneList[i]?.name ?? '?'

// 手的轴向（指尖方向）
const tips = []
for (let i = 0; i < position.count; i++) {
  const dom = (() => {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = skinIndex.getComponent(i, k) }
    }
    return boneName(bj)
  })()
  if (dom !== hand && dom !== handEnd) continue
  const p = new THREE.Vector3(position.getX(i), position.getY(i), position.getZ(i))
  tips.push({ i, p, dist: p.distanceTo(wrist) })
}
const handLen = Math.max(...tips.map((t) => t.dist))
const axis = tips.reduce((acc, t) => acc.add(t.p), new THREE.Vector3()).sub(wrist.clone().multiplyScalar(tips.length)).normalize()

console.log(`手长 ${(handLen*1000).toFixed(0)}mm · 轴 (${axis.x.toFixed(2)},${axis.y.toFixed(2)},${axis.z.toFixed(2)})`)

const bins = [
  { name: '掌根 0-30%', lo: 0, hi: 0.30 },
  { name: '掌中 30-60%', lo: 0.30, hi: 0.60 },
  { name: '指根 60-85%', lo: 0.60, hi: 0.85 },
  { name: '指尖 85-100%', lo: 0.85, hi: 1.01 },
]
for (const b of bins) {
  const sel = tips.filter((t) => {
    const along = t.p.clone().sub(wrist).dot(axis) / handLen
    return along >= b.lo && along < b.hi
  })
  if (sel.length === 0) { console.log(`${b.name}: 无样本`); continue }
  const agg = new Map()
  for (const t of sel) {
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(t.i, k)
      if (w <= 0) continue
      const n = boneName(skinIndex.getComponent(t.i, k))
      agg.set(n, (agg.get(n) ?? 0) + w)
    }
  }
  const total = [...agg.values()].reduce((a, b) => a + b, 0)
  const parts = [...agg.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([n, v]) => `${n} ${((v / total) * 100).toFixed(1)}%`)
    .join(' / ')
  console.log(`${b.name}: n=${sel.length} · ${parts}`)
}
