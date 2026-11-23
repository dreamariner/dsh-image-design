// 指尖方向实测：指尖质心方向 vs 前臂轴（绑定姿态 vs 姿势态）。
//
// 用途：判定「手看起来在腕上折了一下」到底来自
//   ① 求解器没把腕摆平（意图是「指尖沿前臂延伸」却没做到），还是
//   ② 绑定姿态的手本身就带着腕折（A-pose 的手是弯的，任何姿势都继承）。
//
// 用法：node --experimental-strip-types scripts/measure-finger-dir.mjs [poseId]

import * as THREE from 'three'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'
import { computeBodyMetrics, poseTargets } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { applyRigPose } from '../src/client/mannequin/rig.ts'

const poseId = process.argv[2] ?? 'run'
const DEG = 180 / Math.PI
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

const boneOf = (n) => {
  const b = rig.byName.get(n)
  if (b === undefined) throw new Error('no bone ' + n)
  return b
}

/** 手部顶点 + 指尖质心方向（与 host.restHandFrame 同口径）。 */
function handTips(side, arr) {
  const set = new Set([`mixamorig${side}Hand`, `mixamorig${side}HandEnd`])
  const verts = []
  for (let i = 0; i < position.count; i++) {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w > bw) { bw = w; bj = skinIndex.getComponent(i, k) }
    }
    if (!set.has(boneList[bj]?.name ?? '')) continue
    verts.push(i)
  }
  const wrist = boneOf(`mixamorig${side}Hand`).getWorldPosition(new THREE.Vector3())
  const distOf = (i) => new THREE.Vector3(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]).distanceTo(wrist)
  const handLen = Math.max(...verts.map(distOf))
  const tipVerts = verts.filter((i) => distOf(i) > handLen * 0.8)
  const tips = new THREE.Vector3()
  for (const i of tipVerts) tips.add(new THREE.Vector3(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]))
  tips.multiplyScalar(1 / Math.max(1, tipVerts.length))
  return { forward: tips.sub(wrist).normalize(), wrist, handLen }
}

function report(label, arr) {
  for (const side of ['Left', 'Right']) {
    const elbow = boneOf(`mixamorig${side}ForeArm`).getWorldPosition(new THREE.Vector3())
    const wristB = boneOf(`mixamorig${side}Hand`).getWorldPosition(new THREE.Vector3())
    const foreDir = wristB.clone().sub(elbow).normalize()
    const { forward } = handTips(side, arr)
    const ang = Math.acos(Math.max(-1, Math.min(1, foreDir.dot(forward)))) * DEG
    console.log(
      `  ${label} ${side}: 前臂 (${foreDir.x.toFixed(3)},${foreDir.y.toFixed(3)},${foreDir.z.toFixed(3)}) · ` +
      `指尖 (${forward.x.toFixed(3)},${forward.y.toFixed(3)},${forward.z.toFixed(3)}) · 夹角 ${ang.toFixed(1)}°`,
    )
  }
}

console.log(`=== ${poseId} ===`)
report('绑定', skinAll({}))
const solver = new PoseSolver(host)
solver.setTargets(poseTargets(poseId, metrics))
const result = solver.settle()
const table = {}
for (const [k, v] of Object.entries(result.joints)) table[k] = { x: v.x, y: v.y, z: v.z }
report(poseId, skinAll(table))
