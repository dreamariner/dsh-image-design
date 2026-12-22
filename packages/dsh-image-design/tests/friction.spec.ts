// 支撑面摩擦读数（issue 010 Phase 3 余项「摩擦」；只报告，不改姿势）。
//
// 静力学里只有重力的姿势，支撑面要提供的合力恒为竖直向上：落在倾角 θ 的面上，需要的
// 摩擦系数就是 tan θ，与姿势无关。所以：
//   · 平地 8 预设：0；
//   · 15° 坡：0.268（站得住）；30° 坡：0.577（鞋底 0.6，站得住）；35° 坡：0.700（站不住）；
//   · 一只脚在坡上、一只脚在平地上：静不定，标 `mixed`，给保守上界；
//   · 坐姿（髋在椅子上）：0。
// 改 `friction` 配置只改「撑不撑得住」的判据，不改姿势（逐位一致）。
import { describe, expect, it } from 'vitest'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { poseTargets, chairBoxes, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { PoseSolver, type FrictionReading } from '../src/client/mannequin/solver.ts'
import type { ExternalPlane } from '../src/client/mannequin/external.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const DEG = Math.PI / 180

/** 过脚下那一点、朝 ±z 倾斜 `tiltDeg` 的坡（与 external-shapes.spec.ts 同款）。 */
function slopeOf(tiltDeg: number): ExternalPlane {
  return {
    kind: 'plane',
    point: { x: 0, y: metrics.groundY - 0.005, z: 0 },
    normal: { x: 0, y: Math.cos(tiltDeg * DEG), z: -Math.sin(tiltDeg * DEG) },
  }
}

function read(id: string, colliders: ExternalPlane[] = [], friction?: number): { r: FrictionReading; joints: string; settled: boolean } {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY, ...(friction === undefined ? {} : { friction }) })
  solver.externalColliders = colliders
  solver.setTargets(poseTargets(id, metrics)!)
  const res = solver.settle()
  return { r: solver.debugFriction(), joints: JSON.stringify(res.joints), settled: res.settled }
}

describe('支撑面摩擦', () => {
  it('平地 8 预设：需要的摩擦系数为 0，撑得住', () => {
    for (const id of TARGET_PRESET_IDS) {
      const { r } = read(id)
      expect(r.mu, `${id} 平地不该需要摩擦`).toBeCloseTo(0, 9)
      expect(r.mixed, `${id}`).toBe(false)
      expect(r.feasible, `${id}`).toBe(true)
      expect(r.surfaces.length, `${id} 支撑点数（双脚）`).toBe(2)
    }
  }, 900_000)

  it('斜坡：需要的摩擦系数 = tan(倾角)；15° / 30° 站得住，35° 站不住（鞋底 0.6）', () => {
    const rows: string[] = []
    for (const tilt of [15, 30, 35]) {
      const { r } = read('stand', [slopeOf(tilt)])
      rows.push(`[摩擦] ${tilt}° 坡：需要 μ = ${r.mu.toFixed(3)}（tan = ${Math.tan(tilt * DEG).toFixed(3)}），上限 ${r.muLimit}，${r.feasible ? '撑得住' : '撑不住'}`)
      expect(r.mu).toBeCloseTo(Math.tan(tilt * DEG), 6)
      expect(r.mixed).toBe(false)
      expect(r.surfaces.every((sf) => Math.abs(sf.tiltDeg - tilt) < 0.01)).toBe(true)
      expect(r.feasible).toBe(r.mu <= r.muLimit)
    }
    console.log(rows.join('\n'))
    expect(read('stand', [slopeOf(15)]).r.feasible).toBe(true)
    expect(read('stand', [slopeOf(30)]).r.feasible).toBe(true)
    expect(read('stand', [slopeOf(35)]).r.feasible).toBe(false)
  }, 900_000)

  it('混合支撑（一只脚在坡上、一只脚在平地上）：标 mixed，给保守上界', () => {
    // 侧向 60° 的坡只够得着左脚（两脚相距约 18cm × sin 60° = 15.6cm > 读数窗口 15cm），
    // 右脚按平地算。静不定：真值在 0 与 tan 60° 之间。
    const side: ExternalPlane = {
      kind: 'plane',
      point: { x: metrics.hipHalf, y: metrics.groundY + metrics.ankleHeight, z: 0 },
      normal: { x: Math.sin(60 * DEG), y: Math.cos(60 * DEG), z: 0 },
    }
    const { r } = read('stand', [side])
    console.log(`[摩擦] 混合支撑：${r.surfaces.map((sf) => sf.tiltDeg.toFixed(1)).join('° / ')}°，上界 μ = ${r.mu.toFixed(3)}，mixed = ${r.mixed}`)
    expect(r.mixed).toBe(true)
    expect(r.mu).toBeCloseTo(Math.tan(60 * DEG), 6)
    expect(r.feasible).toBe(false)
  }, 900_000)

  it('坐姿（髋在椅子上）：椅子是水平盒面，需要的摩擦系数为 0', () => {
    const { host } = createSolverHostFixture(fx)
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    solver.externalColliders = chairBoxes(metrics, -0.09)
    solver.setTargets(poseTargets('sit', metrics)!)
    solver.settle()
    const r = solver.debugFriction()
    expect(r.surfaces.length, '双脚 + 髋').toBe(3)
    expect(r.mu).toBeCloseTo(0, 9)
    expect(r.feasible).toBe(true)
  }, 900_000)

  it('只报告：改摩擦上限不改姿势；同一组目标两次读数逐位一致', () => {
    const a = read('stand', [slopeOf(20)], 0.3)
    const b = read('stand', [slopeOf(20)], 0.9)
    expect(a.joints).toBe(b.joints)
    expect(a.r.mu).toBe(b.r.mu)
    expect(a.r.feasible).toBe(false)
    expect(b.r.feasible).toBe(true)
    const again = read('stand', [slopeOf(20)], 0.9)
    expect(JSON.stringify(again.r)).toBe(JSON.stringify(b.r))
  }, 900_000)
})
