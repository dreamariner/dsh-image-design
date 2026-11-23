// 腕部解剖诊断：把「手相对前臂的旋转」按 **swing-twist** 拆开：
//   · swing = 手轴偏离前臂轴的那部分（屈伸 + 偏折）—— 人腕有
//   · twist = 绕前臂轴的滚转 —— **人腕没有**（那是前臂的旋前/旋后，本 rig 无此自由度）
//
// 症状（用户 2026-11-23：「哪个人的手能这样扭曲」）：后摆手轴与前臂夹角不变、
// 只有掌心朝向转了 ⇒ 整只腕做了一次纯滚转 = 手拧成耙子。
//
// 用法：node --experimental-strip-types scripts/diagnose-wrist.mjs [poseId...]

import * as THREE from 'three'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'
import { computeBodyMetrics, poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { applyRigPose } from '../src/client/mannequin/rig.ts'

const DEG = 180 / Math.PI

/** swing-twist 分解：绕 axis 的 twist + 其余 swing。 */
function swingTwist(q, axis) {
  const d = axis.dot(new THREE.Vector3(q.x, q.y, q.z))
  let twist = new THREE.Quaternion(axis.x * d, axis.y * d, axis.z * d, q.w)
  if (twist.length() < 1e-9) twist = new THREE.Quaternion(0, 0, 0, 1)
  else twist.normalize()
  const swing = q.clone().multiply(twist.clone().invert())
  const twistDeg = 2 * Math.atan2(d, q.w) * DEG
  return { swing, twist, twistDeg }
}

const ids = process.argv.slice(2).length > 0 ? process.argv.slice(2) : TARGET_PRESET_IDS

for (const poseId of ids) {
  const rig = loadRigFixture()
  const host = createSolverHostFixture(rig).host
  const metrics = computeBodyMetrics((n) => rig.byName.get(n)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3())
  const targets = poseTargets(poseId, metrics)
  if (targets === null) continue
  const solver = new PoseSolver(host)
  solver.setTargets(targets)
  const result = solver.settle()
  const table = {}
  for (const [k, v] of Object.entries(result.joints)) table[k] = { x: v.x, y: v.y, z: v.z }
  applyRigPose({ bones: rig.bones, zSign: rig.zSign }, table)
  rig.root.updateMatrixWorld(true)

  const boneOf = (n) => {
    const b = rig.byName.get(n)
    if (b === undefined) throw new Error('no bone ' + n)
    return b
  }
  const wq = (n) => boneOf(n).getWorldQuaternion(new THREE.Quaternion())
  const wp = (n) => boneOf(n).getWorldPosition(new THREE.Vector3())

  console.log(`=== ${poseId} ===`)
  for (const side of ['Left', 'Right']) {
    const foreQ = wq(`mixamorig${side}ForeArm`)
    const handQ = wq(`mixamorig${side}Hand`)
    const foreDir = wp(`mixamorig${side}Hand`).clone().sub(wp(`mixamorig${side}ForeArm`)).normalize()
    // 手相对前臂的世界旋转
    const R = handQ.clone().multiply(foreQ.clone().invert())
    const { swing, twistDeg } = swingTwist(R, foreDir)
    const swingDeg = 2 * Math.acos(Math.min(1, Math.abs(swing.w))) * DEG
    // 手轴（指尖方向）与前臂轴的夹角
    const tipDir = wp(`mixamorig${side}HandEnd`).clone().sub(wp(`mixamorig${side}Hand`)).normalize()
    const tipFold = foreDir.angleTo(tipDir) * DEG
    // 掌心法向达成 vs 期望（O 偏移法：静息掌心法向先换到手的**绑定**朝向，再跟当前朝向）
    const rest = host.restHandFrame(side)
    const qBind = rig.bindQuat.get(`mixamorig${side}Hand`)
    const oN = rest.normal.clone().applyQuaternion(qBind.clone().invert())
    const achieved = oN.clone().applyQuaternion(handQ)
    const dn = targets.effectors[side === 'Left' ? 'handL' : 'handR']?.normal
    const dev = dn ? achieved.angleTo(new THREE.Vector3(dn.x, dn.y, dn.z)) * DEG : null
    console.log(
      `  ${side}: 总转 ${(2 * Math.acos(Math.min(1, Math.abs(R.w))) * DEG).toFixed(1)}° = ` +
      `滚转 ${twistDeg.toFixed(1)}° + 屈伸 ${swingDeg.toFixed(1)}° · 手轴对前臂 ${tipFold.toFixed(1)}°` +
      (dev === null ? '' : ` · 掌向偏差 ${dev.toFixed(1)}°`),
    )
  }
}
