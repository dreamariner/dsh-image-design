// 趾关节（MTP，issue 010 Phase 2 余项）：脚跟抬起而前脚掌还在支撑面上时，趾留在面上。
//
// 为什么要做：抬脚跟（踮脚、蹬地、穿高跟鞋、踮脚够东西）时，足骨绕踝转下去，趾若跟着
// 足骨走就会整片扎进地面；要真人的样子，趾得绕跖趾关节背屈、留在支撑面上。
//
// 这组门禁钉五件事：
//   1) 关节表从 19 扩到 21 关节（`toesL` / `toesR`），一个关节驱动五根趾近节骨；
//   2) 8 个预设开 / 关逐位一致（预设里的脚本来就按「脚掌贴地」解，趾不动）；
//   3) 抬脚跟：趾背屈到与足底倾角相抵（趾尖骨与跖趾关节等高），夹在背屈 60° / 跖屈 20°；
//   4) 脚离地（摆动腿）趾跟着脚走（0°）；
//   5) 判据不读当前姿势的趾顶点（否则趾角每子步翻一次、永不落定）：walk 片段逐帧落定。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as THREE from 'three'
import { fixtureMetrics, loadRigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture } from './helpers/solver-host.ts'
import { PoseSolver, type PoseTargets } from '../src/client/mannequin/solver.ts'
import { poseTargets, TARGET_PRESET_IDS } from '../src/client/mannequin/targets.ts'
import { JOINT_NAMES } from '../src/client/mannequin/body.ts'
import { JOINT_BONES, JOINT_EXTRA_BONES } from '../src/client/mannequin/rig.ts'
import { REF_SCHEMA_VERSION } from '../src/contract.ts'
import { parseBvh, retargetBvh } from '../src/client/mannequin/bvh.ts'

const fx = loadRigFixture()
const metrics = fixtureMetrics(fx)
const DEG = 180 / Math.PI
const ASSETS = join(import.meta.dirname, '..', 'assets', 'mocap')

interface Solved {
  joints: ReturnType<PoseSolver['joints']>
  settled: boolean
  /** 右脚趾关节角（度，负 = 背屈）。 */
  toeDeg: number
  /** 右脚足前向相对水平的俯角（度，正 = 脚尖朝下）。 */
  footPitchDeg: number
  /** 右脚跖趾关节 / 趾尖骨离地高度（米）。 */
  mtpM: number
  tipM: number
  /** 右脚趾顶点（蒙皮后）的最低点离地高度（米，负 = 扎地）。 */
  toeMinM: number
}

/** 解一组目标并**当场**量右脚的读数（夹具是共享的，下一次求解会把骨位改掉）。 */
function solve(targets: PoseTargets, toeJoint = true): Solved {
  const { host } = createSolverHostFixture(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY, toeJoint })
  solver.setTargets(targets)
  const res = solver.settle()
  const toe = host.toeProbes?.('footR') ?? []
  const p = host.applyPose(res.joints, solver.effectiveRoot(), toe)
  let toeMin = Infinity
  for (let k = 0; k < toe.length; k++) toeMin = Math.min(toeMin, p[k * 3 + 1]!)
  const foot = fx.byName.get('mixamorigRightFoot')!
  const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(foot.getWorldQuaternion(new THREE.Quaternion()))
  const boneY = (n: string): number => fx.byName.get(n)!.getWorldPosition(new THREE.Vector3()).y - metrics.groundY
  return {
    joints: res.joints,
    settled: res.settled,
    toeDeg: res.joints.toesR!.x * DEG,
    footPitchDeg: Math.asin(-fwd.y) * DEG,
    mtpM: boneY('mixamorigRightToeBig1'),
    tipM: boneY('mixamorigRightToeBig2'),
    toeMinM: toeMin - metrics.groundY,
  }
}

/** 站姿 + 右脚抬高 `raiseM`、踝给解剖角 `pitchDeg`（正 = 跖屈 / 脚尖朝下）。 */
function heelRaise(raiseM: number, pitchDeg: number): PoseTargets {
  const t = JSON.parse(JSON.stringify(poseTargets('stand', metrics)!)) as PoseTargets
  const f = t.effectors.footR!
  const pos = f.pos!
  t.effectors.footR = { ...f, pos: { x: pos.x, y: pos.y + raiseM, z: pos.z }, pitchDeg }
  return t
}

const mm = (v: number): string => (v * 1000).toFixed(1)

describe('趾关节（MTP）', () => {
  it('关节表 21 关节；toesL / toesR 各驱动五根趾近节骨', () => {
    expect(JOINT_NAMES.length).toBe(21)
    expect(JOINT_NAMES).toContain('toesL')
    expect(JOINT_NAMES).toContain('toesR')
    expect(REF_SCHEMA_VERSION).toBe(6)
    expect(JOINT_EXTRA_BONES.toesL).toEqual(['mixamorigLeftToeIndex1', 'mixamorigLeftToeMiddle1', 'mixamorigLeftToeRing1', 'mixamorigLeftToePinky1'])
    expect(JOINT_EXTRA_BONES.toesR).toEqual(['mixamorigRightToeIndex1', 'mixamorigRightToeMiddle1', 'mixamorigRightToeRing1', 'mixamorigRightToePinky1'])
    // 抬脚跟解一遍：五根趾近节骨的局部朝向必须与关节主骨（大脚趾近节）逐位相同
    const { joints, settled, toeDeg } = solve(heelRaise(0.03, 20))
    expect(settled).toBe(true)
    expect(Math.abs(toeDeg)).toBeGreaterThan(20)
    for (const side of ['Left', 'Right'] as const) {
      const key = side === 'Left' ? 'toesL' : 'toesR'
      const main = fx.byName.get(JOINT_BONES[key])!
      for (const n of [JOINT_BONES[key], ...(JOINT_EXTRA_BONES[key] ?? [])]) {
        const b = fx.byName.get(n)!
        expect(b.parent, `${n} 的父骨是足骨`).toBe(fx.byName.get(`mixamorig${side}Foot`))
        expect(b.quaternion.toArray().map((v) => v.toFixed(9)), `${n} 的局部朝向`).toEqual(main.quaternion.toArray().map((v) => v.toFixed(9)))
      }
    }
    expect(joints.toesL).toEqual({ x: 0, y: 0, z: 0 })
  }, 900_000)

  it('8 个预设：开 / 关逐位一致且都落定', () => {
    for (const id of TARGET_PRESET_IDS) {
      const t = poseTargets(id, metrics)!
      const on = solve(t, true)
      const off = solve(t, false)
      expect(on.settled, `${id} 开着不落定`).toBe(true)
      expect(off.settled, `${id} 关着不落定`).toBe(true)
      expect(JSON.stringify(on.joints), `${id} 开着与关着不一致`).toBe(JSON.stringify(off.joints))
      expect(on.joints.toesL, `${id} 左趾应为零`).toEqual({ x: 0, y: 0, z: 0 })
      expect(on.joints.toesR, `${id} 右趾应为零`).toEqual({ x: 0, y: 0, z: 0 })
    }
  }, 900_000)

  it('抬脚跟 30mm / 踝跖屈 20°：趾背屈到与足底倾角相抵，留在面上', () => {
    const on = solve(heelRaise(0.03, 20), true)
    const off = solve(heelRaise(0.03, 20), false)
    expect(on.settled).toBe(true)
    console.log(
      `[趾关节] 抬 30mm / 20°：足俯角 ${on.footPitchDeg.toFixed(1)}°，趾 ${on.toeDeg.toFixed(1)}°；` +
      `跖趾关节高 ${mm(on.mtpM)}mm，趾尖骨高 开 ${mm(on.tipM)}mm / 关 ${mm(off.tipM)}mm；` +
      `趾顶点最低 开 ${mm(on.toeMinM)}mm / 关 ${mm(off.toeMinM)}mm`,
    )
    expect(on.toeDeg, '趾应背屈（负角）').toBeLessThan(-20)
    expect(on.toeDeg, '背屈不超过 60°').toBeGreaterThanOrEqual(-60 - 1e-9)
    expect(Math.abs(on.toeDeg + on.footPitchDeg), '趾角应与足底俯角相抵').toBeLessThan(3)
    expect(Math.abs(on.tipM - on.mtpM), `趾尖骨 ${mm(on.tipM)}mm vs 跖趾关节 ${mm(on.mtpM)}mm`).toBeLessThan(0.005)
    expect(on.toeMinM, '趾留在面上（不扎地）').toBeGreaterThan(-0.008)
    expect(on.toeMinM, '开着比关着浅').toBeGreaterThan(off.toeMinM)
    // 关掉：趾跟着足骨走，趾尖骨明显低于跖趾关节（脚尖朝下）
    expect(off.joints.toesR).toEqual({ x: 0, y: 0, z: 0 })
    expect(off.mtpM - off.tipM, '关掉时趾尖骨应低于跖趾关节').toBeGreaterThan(0.005)
  }, 900_000)

  it('量程：抬 50mm / 踝跖屈 35° 时背屈顶到 60° 上限；脚离地（抬 150mm）趾跟着脚走', () => {
    const big = solve(heelRaise(0.05, 35), true)
    expect(big.settled).toBe(true)
    expect(big.toeDeg).toBeGreaterThanOrEqual(-60 - 1e-9)
    expect(big.toeDeg).toBeLessThan(-55)
    const air = solve(heelRaise(0.15, 35), true)
    expect(air.settled).toBe(true)
    expect(air.joints.toesR).toEqual({ x: 0, y: 0, z: 0 })
    const flat = solve(heelRaise(0, 0), true)
    expect(flat.settled).toBe(true)
    expect(Math.abs(flat.toeDeg + flat.footPitchDeg), '踝角 0° 时足只朝下十几个度，趾照样放平').toBeLessThan(3)
  }, 900_000)

  it('确定性：同一组目标两次求解逐位一致', () => {
    const a = solve(heelRaise(0.03, 20), true)
    const b = solve(heelRaise(0.03, 20), true)
    expect(JSON.stringify(a.joints)).toBe(JSON.stringify(b.joints))
  }, 900_000)

  it('回归：walk 片段逐帧落定（第 161 帧曾因判据读当前趾顶点而每子步翻 60°）', () => {
    const clip = retargetBvh(parseBvh(readFileSync(join(ASSETS, '02_01.bvh'), 'utf8')), { metrics, id: 'cmu-walk', name: 'cmu-walk' })
    const { host } = createSolverHostFixture(fx)
    const solver = new PoseSolver(host, { groundY: metrics.groundY })
    let maxToe = 0
    let minToe = 0
    for (const [i, kf] of clip.keyframes.entries()) {
      solver.setTargets(kf.targets, { reset: true })
      const res = solver.settle()
      expect(res.settled, `第 ${i} 帧不落定`).toBe(true)
      maxToe = Math.max(maxToe, res.joints.toesL!.x, res.joints.toesR!.x)
      minToe = Math.min(minToe, res.joints.toesL!.x, res.joints.toesR!.x)
    }
    console.log(`[趾关节] walk ${clip.keyframes.length} 帧：趾角范围 ${(minToe * DEG).toFixed(1)}° ~ ${(maxToe * DEG).toFixed(1)}°`)
    expect(minToe * DEG).toBeGreaterThanOrEqual(-60 - 1e-9)
    expect(maxToe * DEG).toBeLessThanOrEqual(20 + 1e-9)
  }, 900_000)
})
