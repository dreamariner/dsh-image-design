// 足部朝向意图（issue 010 Phase 2b）：脚尖方向成为意图，膝朝向跟随足。
//
// 为什么要有：此前脚的朝向只有两种语义（`pitchDeg` 相对小腿的解剖角 / 脚掌贴地），
// 膝的 pole 写死向前。真人的膝与足是同一根胫骨的朝向：脚尖外八膝盖跟着朝外，内扣跟着
// 朝内。给了 `forward`（脚尖方向）之后：
//   · 膝的 pole = forward 在「髋→踝」轴垂直面上的分量；
//   · 踝的朝向 = 目标足系（forward / normal，缺省 normal 朝下 = 脚掌贴地）相对静息足系；
//   · 解剖限位照常由 clampAnatomyAll 兜住（踝：背屈 45 / 跖屈 60 / 内外翻 ±20 / 内外旋 ±30）。
// 不给 forward 时行为与旧版逐位一致（8 预设与动捕都不给）—— 这条门禁先钉死这一点。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { poseTargets } from '../src/client/mannequin/targets.ts'
import { ANATOMY_LIMITS } from '../src/client/mannequin/anatomy.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const { host } = createSolverHostFixture(fx)
const DEG = 180 / Math.PI

function solve(targets: PoseTargets): { joints: ReturnType<PoseSolver['joints']>; settled: boolean; comfort: ReturnType<PoseSolver['debugComfort']> } {
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  const { joints, settled } = solver.settle()
  return { joints, settled, comfort: solver.debugComfort() }
}

function bonePos(name: string): THREE.Vector3 {
  return fx.byName.get(name)!.getWorldPosition(new THREE.Vector3())
}

/** 站姿 + 指定左脚脚尖方向。 */
function standWithToe(yawDeg: number | null): PoseTargets {
  const base = poseTargets('stand', metrics)!
  const t: PoseTargets = JSON.parse(JSON.stringify(base)) as PoseTargets
  if (yawDeg !== null) {
    const a = (yawDeg * Math.PI) / 180
    // 左脚在 +x 侧：外八 = 脚尖朝 +x 偏
    t.effectors.footL = { ...t.effectors.footL, forward: { x: Math.sin(a), y: 0, z: Math.cos(a) } }
  }
  return t
}

describe('足部朝向意图', () => {
  it('不给 forward：与旧行为逐位一致（8 预设不依赖新路径）', () => {
    const a = solve(standWithToe(null))
    const b = solve(poseTargets('stand', metrics)!)
    expect(a.settled).toBe(true)
    expect(JSON.stringify(a.joints)).toBe(JSON.stringify(b.joints))
  })

  it('脚尖外八 30°：足的朝向跟上，膝跟着朝外', () => {
    const out = solve(standWithToe(30))
    expect(out.settled).toBe(true)
    const ankle = bonePos('mixamorigLeftFoot')
    const toe = bonePos('mixamorigLeftToeBase')
    const toeDir = toe.clone().sub(ankle)
    toeDir.y = 0
    toeDir.normalize()
    const yaw = Math.atan2(toeDir.x, toeDir.z) * DEG
    expect(Math.abs(yaw - 30), `脚尖偏航 ${yaw.toFixed(1)}°`).toBeLessThan(6)
    // 膝相对「髋→踝」连线中点的水平偏移方向应与脚尖同向（±12°）
    const hip = bonePos('mixamorigLeftUpLeg')
    const knee = bonePos('mixamorigLeftLeg')
    const mid = hip.clone().add(ankle).multiplyScalar(0.5)
    const kneeOff = knee.clone().sub(mid)
    kneeOff.y = 0
    kneeOff.normalize()
    const kneeYaw = Math.atan2(kneeOff.x, kneeOff.z) * DEG
    expect(Math.abs(kneeYaw - 30), `膝朝向偏航 ${kneeYaw.toFixed(1)}°`).toBeLessThan(12)
  })

  it('脚尖内扣 20°：膝跟着朝内（与外八反向）', () => {
    const inn = solve(standWithToe(-20))
    expect(inn.settled).toBe(true)
    const hip = bonePos('mixamorigLeftUpLeg')
    const knee = bonePos('mixamorigLeftLeg')
    const ankle = bonePos('mixamorigLeftFoot')
    const kneeOff = knee.clone().sub(hip.clone().add(ankle).multiplyScalar(0.5))
    kneeOff.y = 0
    kneeOff.normalize()
    expect(Math.atan2(kneeOff.x, kneeOff.z) * DEG).toBeLessThan(0)
  })

  it('踝的解剖限位不被越过（外八 60° 也在踝的内外旋 ±30° + 内外翻 ±20° 之内被夹住）', () => {
    const out = solve(standWithToe(60))
    expect(out.settled).toBe(true)
    const a = out.comfort.ankleL
    expect(a.swing, `踝摆角利用率 ${a.swing.toFixed(2)}`).toBeLessThanOrEqual(1.0001)
    expect(a.twist, `踝扭转利用率 ${a.twist.toFixed(2)}`).toBeLessThanOrEqual(1.0001)
    expect(ANATOMY_LIMITS.ankleL.twist).toEqual([-30, 30])
  })

  it('确定性：同样的朝向意图两次求解逐位一致', () => {
    const a = solve(standWithToe(30))
    const b = solve(standWithToe(30))
    expect(JSON.stringify(a.joints)).toBe(JSON.stringify(b.joints))
  })
})
