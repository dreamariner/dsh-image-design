// 奔跑姿势的手臂实测（侧视解剖量）：肩→肘→腕→手 的世界位置 + 肘角 + 掌向。
// 用途：改动 declareArm 声明后，用数字核对剪影，而不是只靠肉眼看图。
//
// 用法：node --experimental-strip-types scripts/measure-run-arms.mjs [poseId]

import * as THREE from 'three'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'
import { computeBodyMetrics, poseTargets } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'

const poseId = process.argv[2] ?? 'run'
const rig = loadRigFixture()
const host = createSolverHostFixture(rig).host
const metrics = computeBodyMetrics((n) => rig.byName.get(n)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3())
const targets = poseTargets(poseId, metrics)
const solver = new PoseSolver(host)
solver.setTargets(targets)
const result = solver.settle()
void result

const at = (n) => rig.byName.get(n)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3()
const deg = (r) => (r * 180) / Math.PI
const ang = (a, b) => deg(Math.acos(Math.max(-1, Math.min(1, a.dot(b) / (a.length() * b.length())))))

for (const side of ['Left', 'Right']) {
  const sh = at(`mixamorig${side}Arm`)
  const el = at(`mixamorig${side}ForeArm`)
  const wr = at(`mixamorig${side}Hand`)
  const upper = el.clone().sub(sh).normalize()
  const fore = wr.clone().sub(el).normalize()
  // 上臂相对竖直的前后倾 + 外展
  const tilt = deg(Math.asin(upper.z))
  const abduct = deg(Math.asin(upper.x))
  console.log(
    `${side}: 肩(${sh.x.toFixed(3)},${sh.y.toFixed(3)},${sh.z.toFixed(3)}) ` +
    `肘(${el.x.toFixed(3)},${el.y.toFixed(3)},${el.z.toFixed(3)}) ` +
    `腕(${wr.x.toFixed(3)},${wr.y.toFixed(3)},${wr.z.toFixed(3)})`,
  )
  console.log(
    `   上臂前后倾 ${tilt.toFixed(1)}° 外展 ${abduct.toFixed(1)}° · ` +
    `前臂俯仰 ${deg(Math.asin(fore.y)).toFixed(1)}°（+ = 向上） · ` +
    `肘角 ${ang(upper, fore).toFixed(1)}°（= 180 − 屈曲）`,
  )
  const palm = host.restHandFrame(side)
  const q = rig.byName.get(`mixamorig${side}Hand`)?.quaternion
  if (q) {
    const n = palm.normal.clone().applyQuaternion(q.clone().invert())
    const f = palm.forward.clone().applyQuaternion(q.clone().invert())
    console.log(
      `   掌向(骨局部系) (${n.x.toFixed(2)},${n.y.toFixed(2)},${n.z.toFixed(2)}) · ` +
      `指尖向 (${f.x.toFixed(2)},${f.y.toFixed(2)},${f.z.toFixed(2)})`,
    )
  }
}
console.log(`肩高 ${metrics.shoulderHeight.toFixed(3)} · 髋高 ${metrics.hipsY.toFixed(3)} · 上臂长 ${metrics.upperArmLen.toFixed(3)} · 前臂长 ${metrics.foreArmLen.toFixed(3)}`)
