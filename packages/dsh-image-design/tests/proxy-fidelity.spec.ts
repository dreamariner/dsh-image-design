// 碰撞云代理保真度门禁（issue 010 Phase 3b 余项①）。
//
// 背景：手部净空判据（以及手臂链 / 目标投影 / 指尖避让）全部建在碰撞云上，判据与真网格
// 审计的差**就是代理的误差**。2026-12-08 实测出两处结构性缺口：
//   · 骨盆整段不在云里（torsoLower 的轴 hips→spine 只有 5.2cm，hips 骨到裆部有 13cm；
//     hips 主导的 104 个顶点里 73 个离云 > 20mm）；
//   · 顶点稀疏的段半径表塌成 5cm（空桶补不上就退到占位值 0.05）。
// 两处都是「判据说没穿、网格里已经穿了」的假阴性来源。这里把代理的表面偏差与躯干
// 覆盖率钉成门禁：以后再动云（加段 / 改收集口径 / 换体型）不许把这两条改坏。
//
// 量法：用**云自己收的顶点集**（`cloud.partVerts`）在摆好姿势的网格上量 `seg.distance`：
//   负 = 顶点在代理内部（代理比网格胖 ⇒ 假阳性）；正 = 顶点在代理外部（代理比网格瘦
//   ⇒ 假阴性，危险方向）。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { loadRigFixture, type RigFixture } from './helpers/rig-fixture.ts'
import { createSolverHostFixture, hostDominant } from './helpers/solver-host.ts'
import { morphedFixture, randomBodyParams, mulberry32 } from './helpers/pose-fuzz.ts'
import { skinPositions } from './helpers/pose-contact.ts'
import { poseJoints } from '../src/client/mannequin/poses.ts'
import { TORSO_BONE_SET, BONE } from '../src/client/mannequin/body.ts'
import type { JointRotations } from '../src/client/mannequin/poses.ts'

const mm = (v: number): string => (v * 1000).toFixed(1)

interface PartStats {
  name: string
  n: number
  mean: number
  p5: number
  p50: number
  p95: number
  min: number
  max: number
}

function partStats(f: RigFixture, joints: JointRotations): PartStats[] {
  const { host } = createSolverHostFixture(f)
  const cloud = host.cloud()
  const posed = skinPositions(f, joints)
  cloud.refresh()
  const p = new THREE.Vector3()
  const out: PartStats[] = []
  for (const seg of cloud.segs) {
    const verts = cloud.partVerts(seg.name)
    const gaps: number[] = []
    for (const i of verts) {
      p.set(posed[i * 3], posed[i * 3 + 1], posed[i * 3 + 2])
      gaps.push(seg.distance(p))
    }
    const s = [...gaps].sort((x, y) => x - y)
    const q = (t: number): number => s[Math.min(s.length - 1, Math.floor(s.length * t))] ?? 0
    out.push({
      name: seg.name,
      n: s.length,
      mean: s.reduce((acc, v) => acc + v, 0) / Math.max(1, s.length),
      p5: q(0.05),
      p50: q(0.5),
      p95: q(0.95),
      min: s[0] ?? 0,
      max: s[s.length - 1] ?? 0,
    })
  }
  return out
}

function logStats(label: string, stats: PartStats[]): void {
  const lines = stats.map((s) =>
    `  ${s.name.padEnd(18)} n=${String(s.n).padStart(5)} mean ${mm(s.mean).padStart(6)} p5 ${mm(s.p5).padStart(6)} p50 ${mm(s.p50).padStart(6)} p95 ${mm(s.p95).padStart(6)} min ${mm(s.min).padStart(6)} max ${mm(s.max).padStart(6)}`,
  )
  console.info(`[proxy-fidelity] ${label}\n${lines.join('\n')}`)
}

const fx = loadRigFixture()
const aPose = poseJoints('a-pose')
const sit = poseJoints('sit')
const kneel = poseJoints('kneel')

/**
 * 单独放宽的段（现在为空）。
 *
 * 头曾经在这里：单段椭圆柱 + 头顶球帽 + 桶里混着口腔内壁，p5 到 −85mm、p95 到 45mm。
 * 2026-12-09 修掉（平切端帽 + 16 × 48 剖面 + `dropInterior` 剔内部顶点）之后，头的偏差
 * 回到常规界内（实测 mean 5.8mm / p5 −10.2mm / p95 16.7mm），不再需要放宽 ✓。
 */
const LOOSE = new Set<string>()

describe('碰撞云代理保真度', () => {
  it('躯干骨集顶点基本都在云里（骨盆 / 下腹不许再消失）', () => {
    const { host } = createSolverHostFixture(fx)
    const cloud = host.cloud()
    const p = new THREE.Vector3()
    let total = 0
    let far = 0
    let pelvisTotal = 0
    let pelvisFar = 0
    // ⚠ 显式标注 Set<string>：BONE.hips 等是字面量类型，推出来的 Set 会把元素类型收窄成
    //   那三个字面量的并集 ⇒ `pelvisBones.has(bone)`（bone 是 string）报类型错。
    const pelvisBones = new Set<string>([BONE.hips, BONE.pelvisL, BONE.pelvisR])
    for (let i = 0; i < fx.bodyVertexCount; i++) {
      const bone = hostDominant(fx, i)
      if (!TORSO_BONE_SET.has(bone)) continue
      p.set(fx.position.getX(i), fx.position.getY(i), fx.position.getZ(i))
      const g = cloud.gap(p)
      total++
      if (g > 0.02) far++
      if (pelvisBones.has(bone)) {
        pelvisTotal++
        if (g > 0.02) pelvisFar++
      }
    }
    console.info(`[proxy-fidelity] 躯干骨集顶点 ${total} 个，离云 > 20mm 的 ${far} 个；骨盆（hips/pelvis.L/R）${pelvisTotal} 个里 ${pelvisFar} 个`)
    // 修复前：躯干 131 个、骨盆 73 个（hips 主导的 104 个里 73 个）。现在 32 / 4。
    expect(pelvisTotal, '骨盆顶点集为空').toBeGreaterThan(100)
    expect(pelvisFar, `骨盆顶点离云 > 20mm 的有 ${pelvisFar} 个`).toBeLessThanOrEqual(12)
    expect(far / total, `躯干顶点离云 > 20mm 的占比 ${(far / total * 100).toFixed(1)}%`).toBeLessThanOrEqual(0.05)
  })

  it('绑定姿态：每段的表面偏差有界（代理不许比网格瘦太多）', () => {
    const stats = partStats(fx, aPose)
    logStats('基体 绑定姿态', stats)
    for (const s of stats) {
      expect(s.n, `${s.name} 没有顶点`).toBeGreaterThan(50)
      const loose = LOOSE.has(s.name)
      // 系统性偏差（0.95 收缩 + 桶均值）：均值在 ±12mm 内
      expect(Math.abs(s.mean), `${s.name} 平均偏差 ${mm(s.mean)}mm`).toBeLessThanOrEqual(0.012)
      // 危险方向（代理比网格瘦）：p95 不超过 30mm（头 45mm）
      expect(s.p95, `${s.name} p95 ${mm(s.p95)}mm（代理偏瘦）`).toBeLessThanOrEqual(loose ? 0.045 : 0.030)
      // 假阳性方向（代理比网格胖）：p5 不低于 −30mm（头 −85mm）
      expect(s.p5, `${s.name} p5 ${mm(s.p5)}mm（代理偏胖）`).toBeGreaterThanOrEqual(loose ? -0.085 : -0.030)
    }
  })

  it('绑定姿态：骨盆段（torsoLower）真的盖住骨盆', () => {
    const { host } = createSolverHostFixture(fx)
    const seg = host.cloud().segs.find((s) => s.name === 'torsoLower')
    expect(seg, 'torsoLower 段不存在').toBeDefined()
    const hipsY = fx.bindWorld.get(BONE.hips)!.y
    const lowest = Math.min(...host.cloud().partVerts('torsoLower').map((i) => fx.position.getY(i)))
    // 轴的下端要落到骨盆顶点集的最低点附近（修复前停在 hips 骨上，差 13cm）
    expect(seg!.a.y, `torsoLower 下端 y=${seg!.a.y.toFixed(3)}`).toBeLessThanOrEqual(lowest + 0.02)
    expect(seg!.a.y, 'torsoLower 下端不该低于髋关节太多').toBeGreaterThanOrEqual(hipsY - 0.20)
  })

  it('坐姿 / 跪坐：形变下的偏差中位数仍在界内（极值只报不拦）', () => {
    for (const [label, joints] of [['坐姿', sit], ['跪坐', kneel]] as const) {
      const stats = partStats(fx, joints)
      logStats(`基体 ${label}`, stats)
      for (const s of stats) {
        if (LOOSE.has(s.name)) continue
        // 姿势形变（LBS 褶皱 / 关节处鼓出）让刚体代理偏离真面，极值到 ±100mm；
        // 这里只钉中位数与均值，避免把「形变误差」和「覆盖缺口」混成一件事。
        expect(Math.abs(s.p50), `${label} ${s.name} 中位偏差 ${mm(s.p50)}mm`).toBeLessThanOrEqual(0.025)
      }
    }
  })

  it('随机体型 3 例：换体型后代理跟着走', () => {
    const rng = mulberry32(11)
    for (let k = 0; k < 3; k++) {
      const f = morphedFixture(fx, randomBodyParams(rng))
      const stats = partStats(f, aPose)
      logStats(`随机体型 ${k} 绑定姿态`, stats)
      for (const s of stats) {
        const loose = LOOSE.has(s.name)
        expect(Math.abs(s.mean), `体型 ${k} ${s.name} 平均偏差 ${mm(s.mean)}mm`).toBeLessThanOrEqual(0.014)
        expect(s.p95, `体型 ${k} ${s.name} p95 ${mm(s.p95)}mm`).toBeLessThanOrEqual(loose ? 0.045 : 0.030)
        expect(s.p5, `体型 ${k} ${s.name} p5 ${mm(s.p5)}mm`).toBeGreaterThanOrEqual(loose ? -0.085 : -0.032)
      }
    }
  }, 120_000)
})
