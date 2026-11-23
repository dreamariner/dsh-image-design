// 手的刚性审计：手指尖到腕的距离，在绑定姿态与跑姿之间是否变了。
//
// 判据：手是**刚性块**（无指骨，只有 Hand 一块骨 + HandEnd 指骨），腕一转整只
// 手跟着转 ⇒ 「指尖到腕」的距离必须逐点不变。变了 = 手指被权重/层级扯变形
// （用户：哪个人的手能这样扭曲）。
//
// 用法：node --experimental-strip-types scripts/audit-hand-rigidity.mjs [poseId]

import * as THREE from 'three'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'
import { computeBodyMetrics, poseTargets } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { applyRigPose } from '../src/client/mannequin/rig.ts'

const poseId = process.argv[2] ?? 'run'
const rig = loadRigFixture()
const host = createSolverHostFixture(rig).host
const metrics = computeBodyMetrics((n) => rig.byName.get(n)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3())

const { position, skinIndex, skinWeight, boneList, boneInverses } = rig

function skinAll(joints) {
  applyRigPose({ bones: rig.bones, zSign: rig.zSign }, joints)
  rig.root.updateMatrixWorld(true)
  const out = new Float32Array(position.count * 3)
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  for (let i = 0; i < position.count; i++) {
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w === 0) continue
      const bi = skinIndex.getComponent(i, k)
      const bone = boneList[bi]
      if (bone === undefined) continue
      m.multiplyMatrices(bone.matrixWorld, boneInverses[bi])
      v.set(position.getX(i), position.getY(i), position.getZ(i)).applyMatrix4(m)
      x += w * v.x; y += w * v.y; z += w * v.z
    }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z
  }
  return out
}

// 找手部顶点（主导骨 = Hand 或 HandEnd）
function handVerts(side) {
  const set = new Set([`mixamorig${side}Hand`, `mixamorig${side}HandEnd`])
  const out = []
  for (let i = 0; i < position.count; i++) {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = skinIndex.getComponent(i, k) }
    }
    if (!set.has(boneList[bj]?.name ?? '')) continue
    out.push(i)
  }
  return out
}

const bind = skinAll({})
const solver = new PoseSolver(host)
solver.setTargets(poseTargets(poseId, metrics))
const result = solver.settle()
const table = {}
for (const [k, v] of Object.entries(result.joints)) table[k] = { x: v.x, y: v.y, z: v.z }
const posed = skinAll(table)

for (const side of ['Left', 'Right']) {
  const verts = handVerts(side)
  const wristName = `mixamorig${side}Hand`
  // 用 bind 姿态下的腕位 + 指尖轴找「指尖带」
  const wristBind = new THREE.Vector3(rig.bindWorld.get(wristName).x, rig.bindWorld.get(wristName).y, rig.bindWorld.get(wristName).z)
  const tipBand = []
  for (const i of verts) {
    const p = new THREE.Vector3(position.getX(i), position.getY(i), position.getZ(i))
    const d = p.distanceTo(wristBind)
    if (d > 0.12) tipBand.push({ i, d })
  }
  tipBand.sort((a, b) => b.d - a.d)
  const tips = tipBand.slice(0, 60)
  let maxDev = 0, sumDev = 0
  for (const t of tips) {
    const i = t.i
    const wristPose = new THREE.Vector3(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
    const wristNow = rig.byName.get(wristName).getWorldPosition(new THREE.Vector3())
    const dNow = wristPose.distanceTo(wristNow)
    const dBind = t.d
    const dev = Math.abs(dNow - dBind)
    if (dev > maxDev) maxDev = dev
    sumDev += dev
  }
  // 指尖间的横向铺开（手是否被「摊开」）：指尖带在垂直手轴平面上的展宽
  const spread = (arr) => {
    const axis = new THREE.Vector3()
    for (const t of tips) {
      axis.add(new THREE.Vector3(arr[t.i * 3], arr[t.i * 3 + 1], arr[t.i * 3 + 2]))
    }
    axis.normalize()
    let min = Infinity, max = -Infinity
    for (const t of tips) {
      const p = new THREE.Vector3(arr[t.i * 3], arr[t.i * 3 + 1], arr[t.i * 3 + 2])
      const proj = p.clone().sub(axis.clone().multiplyScalar(p.dot(axis)))
      const l = proj.length()
      if (l < min) min = l
      if (l > max) max = l
    }
    return max - min
  }
  console.log(`${side}: 指尖样本 ${tips.length} · 到腕距离偏差 max ${(maxDev * 1000).toFixed(1)}mm / 均 ${(sumDev / tips.length * 1000).toFixed(1)}mm`)
  console.log(`   指尖横向铺宽：绑定 ${(spread(bind) * 1000).toFixed(1)}mm → ${poseId} ${(spread(posed) * 1000).toFixed(1)}mm`)
}
