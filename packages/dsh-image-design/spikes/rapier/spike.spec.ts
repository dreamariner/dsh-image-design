// issue 011 M0：rapier 对照 spike 的用例（模型与量测在 model.ts）。
import RAPIER from '@dimforge/rapier3d-compat'
import { beforeAll, describe, it } from 'vitest'
import type { PoseTargets } from '../../src/client/mannequin/solver.ts'
import { chairBoxes, poseTargets } from '../../src/client/mannequin/targets.ts'
import {
  bodyMass, buildWorld, DT, measure, metrics, row, run, seatDrop, solveReference, SECONDS,
} from './model.ts'

describe('rapier 对照 spike', () => {
  beforeAll(async () => { await RAPIER.init() })

  it('基准用例', () => {
    const mass = bodyMass(0.5, 0.5)
    const lines: string[] = []
    lines.push(`[spike] rapier ${RAPIER.version()}；体段 ${mass.segments.length} 个，总质量 ${mass.total.toFixed(1)}kg；dt 1/${Math.round(1 / DT)}s × ${Math.round(SECONDS / DT)} 步`)
    const stand = poseTargets('stand', metrics)!
    const sit = poseTargets('sit', metrics)!
    const cases: Array<{ id: string; targets: PoseTargets; chair: boolean }> = [
      ...['a-pose', 't-pose', 'stand', 'hands-on-hips', 'walk', 'run', 'sit', 'kneel'].map((id) => ({
        id, targets: poseTargets(id, metrics)!, chair: false,
      })),
      { id: '椅子坐', targets: sit, chair: true },
      { id: '单脚站立', targets: { ...stand, effectors: { ...stand.effectors, footR: { pos: { x: -0.1, y: 0.4, z: 0.05 } } } }, chair: false },
      { id: '伸手够物', targets: { ...stand, effectors: { ...stand.effectors, handR: { pos: { x: -0.25, y: 1.5, z: 0.35 } } } }, chair: false },
    ]
    const chair = chairBoxes(metrics, seatDrop())
    for (const c of cases) {
      const ref = solveReference(c.targets)
      const sim = buildWorld(ref, mass, c.chair ? chair : [])
      const r = run(sim, SECONDS)
      lines.push(row(c.id, ref.settled, r, measure(sim, ref)))
      sim.world.free()
    }
    console.log(lines.join('\n'))
  })

  it('引擎本底：无控制布娃娃从站姿跌落，看落定与入地', () => {
    process.env.SPIKE_NO_PD = '1'
    process.env.SPIKE_NO_BALANCE = '1'
    const lines: string[] = []
    for (const id of ['stand', 'a-pose', 'sit']) {
      const mass = bodyMass(0.5, 0.5)
      const ref = solveReference(poseTargets(id, metrics)!)
      const sim = buildWorld(ref, mass, [])
      const r = run(sim, 8)
      const m = measure(sim, ref)
      lines.push(row(`布娃娃 ${id}`, ref.settled, r, m))
      sim.world.free()
    }
    delete process.env.SPIKE_NO_PD
    delete process.env.SPIKE_NO_BALANCE
    console.log(lines.join('\n'))
  })

  it('确定性：同一用例两次求解逐位一致', () => {
    const mass = bodyMass(0.5, 0.5)
    const targets = poseTargets('stand', metrics)!
    const state = (): number[] => {
      const ref = solveReference(targets)
      const sim = buildWorld(ref, mass, [])
      run(sim, 2)
      const out: number[] = []
      for (const b of sim.bodies) {
        const t = b.body.translation()
        const r = b.body.rotation()
        out.push(t.x, t.y, t.z, r.x, r.y, r.z, r.w)
      }
      sim.world.free()
      return out
    }
    const a = state()
    const b = state()
    let diff = 0
    for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i]! - b[i]!))
    console.log(`[spike] 确定性：两次各 2 秒（${a.length / 7} 个刚体 × 7 个数）最大差 ${diff.toExponential(2)}`)
  })

  it('fuzz：12 组体脂 / 肌肉 × 站立', () => {
    const lines: string[] = []
    const targets = poseTargets('stand', metrics)!
    for (let k = 0; k < 12; k++) {
      const muscle = ((k * 7) % 12) / 11
      const weight = ((k * 5 + 3) % 12) / 11
      const mass = bodyMass(muscle, weight)
      const ref = solveReference(targets)
      const sim = buildWorld(ref, mass, [])
      const r = run(sim, SECONDS)
      lines.push(row(`肌肉${muscle.toFixed(2)} 体脂${weight.toFixed(2)} ${mass.total.toFixed(0)}kg`, ref.settled, r, measure(sim, ref)))
      sim.world.free()
    }
    console.log(lines.join('\n'))
  })
})
