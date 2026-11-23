// 坐/跪姿势「手贴腿」诊断：间隙 / 指尖间隙 / 掌心朝向 / 达成掌向 vs 意图掌向。
// 用法：node --experimental-strip-types scripts/diagnose-sit-hand.mjs

import * as THREE from 'three'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'
import { computeBodyMetrics, poseTargets } from '../src/client/mannequin/targets.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'
import { handThighContact } from '../tests/helpers/pose-contact.ts'

const fx = loadRigFixture()
const { host } = createSolverHostFixture(fx)
const metrics = computeBodyMetrics((n) => fx.bindWorld.get(n)?.clone() ?? new THREE.Vector3())

for (const id of ['sit', 'kneel']) {
  console.log(`=== ${id} ===`)
  const targets = poseTargets(id, metrics)
  const solver = new PoseSolver(host)
  solver.setTargets(targets)
  const result = solver.settle()
  for (const side of ['Left', 'Right']) {
    const c = handThighContact(fx, result.joints, side, host.restHandFrame(side))
    console.log(
      `  ${side}: 间隙 ${(c.gap * 1000).toFixed(1)}mm · 指尖 ${(c.tipGap * 1000).toFixed(1)}mm · ` +
      `掌心朝腿 ${c.palmFacing} · 接触斑 掌${c.palmHits ?? '?'}/背${c.backHits ?? '?'}`,
    )
  }
}
