// 归档回放：意图目标 ↔ wire 形状的转换（issue 005）。
//
// 为什么要有这一层测试：ref.json 存的是「作者意图」，回放时要还原成能解算的
// 意图对象；中间这一跳（客户端域类型 → JSON 形状 → 客户端域类型）最容易悄悄
// 丢字段（锚点、掌心法向、肘朝向提示），丢一个字段回放出来的姿势就不一样。
//
// 2026-12-11 审查发现这条线**真的丢了三个字段**：末端的 `upperDir`（声明式上臂方向）、
// 整份目标的 `balance`（平衡模式）与 `contact`（接触范围）。三个都是**求解器入参**
// （solver.ts 里 `this.targets.balance === 'static'` / `(this.targets.contact ?? 'body')`
// 直接读），丢了回放解出来的就不是同一个姿势；而当时的门禁只逐字段点检了「锚点 / 法向 /
// 肘朝向 / 踝角」，没点到的字段就一路绿。所以这次加了一条**整体往返相等**的门禁：
// 字段全填满的目标转一圈必须逐位相等，再加字段时忘了搬，这条就会红。

import { describe, expect, it } from 'vitest'
import { fromRefTargets, migrateRefRecord, toRefTargets } from '../src/client/mannequin/archive.ts'
import { REF_SCHEMA_VERSION } from '../src/contract.ts'
import { JOINT_NAMES } from '../src/client/mannequin/body.ts'
import type { PoseTargets } from '../src/client/mannequin/solver.ts'
import type { RefShotRecord } from '../src/contract.ts'

const targets: PoseTargets = {
  root: { x: 0, y: 0.48, z: 0 },
  effectors: {
    handL: { anchor: { part: 'leftThigh', t: 0.48, radialDeg: 5, gapM: 0.002 }, poleHint: 'out' },
    handR: { pos: { x: 0.2, y: 0.5, z: 0.1 }, forward: { x: 0, y: 0, z: 1 }, normal: { x: 1, y: 0, z: 0 } },
    footL: { pos: { x: -0.1, y: 0.07, z: 0.3 }, pitchDeg: 52 },
  },
  head: { x: 0, y: 1.25, z: 0.05 },
  pelvis: { yawDeg: 12, rollDeg: -3 },
  handShape: { handL: 'fist', handR: 'relaxed' },
  balance: 'static',
  contact: 'effector',
}

/** 字段全填满的目标（整体往返门禁用）：四个末端各自把能填的都填上。 */
const fullTargets: PoseTargets = {
  root: { x: 0.01, y: 0.48, z: -0.02 },
  effectors: {
    handL: {
      anchor: { part: 'leftThigh', t: 0.48, radialDeg: 5, gapM: 0.002 },
      forward: { x: 0, y: -0.2, z: 1 },
      normal: { x: 0, y: 1, z: 0 },
      poleHint: 'out',
      upperDir: { x: 0.1, y: -0.95, z: -0.3 },
    },
    handR: {
      pos: { x: 0.2, y: 0.5, z: 0.1 },
      forward: { x: 0, y: 0, z: 1 },
      normal: { x: 1, y: 0, z: 0 },
      poleHint: 'up',
      upperDir: { x: -0.1, y: 0.6, z: 0.8 },
    },
    footL: {
      pos: { x: -0.1, y: 0.07, z: 0.3 },
      forward: { x: 0, y: 0, z: 1 },
      normal: { x: 0, y: 1, z: 0 },
      pitchDeg: 52,
      upperDir: { x: 0, y: -1, z: 0.1 },
    },
    footR: {
      anchor: { part: 'rightShin', t: 0.9, radialDeg: 0, gapM: 0 },
      pitchDeg: 60,
    },
  },
  head: { x: 0, y: 1.25, z: 0.05 },
  pelvis: { yawDeg: 12, rollDeg: -3, pitchDeg: 4 },
  handShape: { handL: 'fist', handR: 'relaxed' },
  balance: 'static',
  contact: 'body',
  support: ['footL', 'hip'],
  comAccel: { x: 1.5, y: 0, z: -0.4 },
}

describe('归档：意图目标往返', () => {
  it('往返不丢字段（锚点 / 法向 / 肘朝向 / 踝角）', () => {
    const wire = toRefTargets(targets)!
    const back = fromRefTargets(wire)!
    expect(back.root).toEqual(targets.root)
    expect(back.head).toEqual(targets.head)
    expect(back.effectors.handL).toEqual(targets.effectors.handL)
    expect(back.effectors.handR).toEqual(targets.effectors.handR)
    expect(back.effectors.footL).toEqual(targets.effectors.footL)
    expect(back.effectors.footR).toBeUndefined()
    // 手型与骨盆意图也要往返（丢了回放出来的手就变样）
    expect(back.pelvis).toEqual(targets.pelvis)
    expect(back.handShape).toEqual(targets.handShape)
  })

  it('整体往返逐位相等（字段全填满的目标转一圈不丢东西）', () => {
    // 这条是防「以后往 PoseTargets 加了求解器入参、忘了搬进 wire」的结构性门禁：
    // 2026-12-11 之前 upperDir / balance / contact 三个字段就是被逐字段点检漏掉的。
    const back = fromRefTargets(toRefTargets(fullTargets))!
    expect(back).toEqual(fullTargets)
  })

  it('v3 新增的三个求解器入参往返：upperDir / balance / contact', () => {
    const wire = toRefTargets(fullTargets)!
    expect(wire.effectors.handL.upperDir).toEqual(fullTargets.effectors.handL!.upperDir)
    expect(wire.effectors.handR.upperDir).toEqual(fullTargets.effectors.handR!.upperDir)
    expect(wire.balance).toBe('static')
    expect(wire.contact).toBe('body')
    const back = fromRefTargets(wire)!
    expect(back.effectors.handL!.upperDir).toEqual(fullTargets.effectors.handL!.upperDir)
    expect(back.balance).toBe('static')
    expect(back.contact).toBe('body')
  })

  it('没声明的求解器入参不落档（缺键 = 求解器缺省，不是写死 null）', () => {
    const { balance: _b, contact: _c, ...rest } = targets
    const wire = toRefTargets(rest)!
    expect('balance' in wire).toBe(false)
    expect('contact' in wire).toBe(false)
    expect('upperDir' in wire.effectors.handL).toBe(false)
    const back = fromRefTargets(wire)!
    expect(back.balance).toBeUndefined()
    expect(back.contact).toBeUndefined()
    expect(back.effectors.handL!.upperDir).toBeUndefined()
  })

  it('没目标返回 undefined（旧档不落 targets 字段）', () => {
    expect(toRefTargets(null)).toBeUndefined()
    expect(fromRefTargets(undefined)).toBeNull()
  })

  it('只带实际有的字段（不留一堆 null）', () => {
    const wire = toRefTargets(targets)!
    expect(Object.keys(wire.effectors).sort()).toEqual(['footL', 'handL', 'handR'])
    expect(wire.effectors.handL.pos).toBeUndefined()
    expect(wire.effectors.footL.anchor).toBeUndefined()
  })

  it('wire 形状是纯 JSON（没有 undefined 值，能过 typert 的边界闸）', () => {
    const wire = toRefTargets(targets)!
    expect(JSON.parse(JSON.stringify(wire))).toEqual(wire)
  })
})

describe('归档：旧档迁移（schemaVersion）', () => {
  /** v1 档：没有版本号，关节表只带一部分键（当年姿势库演进留下的形状）。 */
  const v1 = (): RefShotRecord => ({
    id: 'ref-old',
    createdAt: '2026-11-01T00:00:00.000Z',
    body: {} as RefShotRecord['body'],
    poseId: 'unknown',
    joints: { shoulderL: { x: 0.4, y: -0.2, z: 0.6 }, kneeL: { x: 1.1, y: 0, z: 0 } },
    camera: {} as RefShotRecord['camera'],
    images: [{ file: 'ref-old_001.png' }],
  })

  it('v1 档补上当前版本号，关节表按当前关节键集规范化（缺的键补零，含 v6 新增的趾关节）', () => {
    const out = migrateRefRecord(v1())
    expect(out.schemaVersion).toBe(REF_SCHEMA_VERSION)
    expect(Object.keys(out.joints).sort()).toEqual([...JOINT_NAMES].sort())
    // 原有的值逐位保留
    expect(out.joints.shoulderL).toEqual({ x: 0.4, y: -0.2, z: 0.6 })
    expect(out.joints.kneeL).toEqual({ x: 1.1, y: 0, z: 0 })
    // 缺的键补零
    expect(out.joints.elbowR).toEqual({ x: 0, y: 0, z: 0 })
  })

  it('迁移是幂等的，且不改动其它字段（意图目标 / 精确参数原样带过）', () => {
    const withTargets = { ...v1(), targets: toRefTargets(targets), note: '旧档备注' }
    const once = migrateRefRecord(withTargets)
    const twice = migrateRefRecord(once)
    expect(twice).toEqual(once)
    expect(once.targets).toEqual(withTargets.targets)
    expect(once.note).toBe('旧档备注')
    expect(once.id).toBe('ref-old')
  })

  it('v2 档（没有 upperDir / balance / contact）照读不误，缺键即求解器缺省', () => {
    const v2 = {
      ...v1(),
      schemaVersion: 2,
      targets: {
        root: { x: 0, y: 0.9, z: 0 },
        effectors: {
          handL: { pos: { x: 0.2, y: 0.8, z: 0.1 }, poleHint: 'out' },
        },
      },
    } as unknown as RefShotRecord
    const out = migrateRefRecord(v2)
    expect(out.schemaVersion).toBe(REF_SCHEMA_VERSION)
    const back = fromRefTargets(out.targets)!
    expect(back.effectors.handL!.poleHint).toBe('out')
    expect(back.effectors.handL!.upperDir).toBeUndefined()
    expect(back.balance).toBeUndefined()
    expect(back.contact).toBeUndefined()
  })

  it('当前归档格式版本是 v6（v3 补 upperDir / balance / contact，v4 补 support，v5 补 dynamic + comAccel，v6 关节表从 19 扩到 21 关节）', () => {
    expect(REF_SCHEMA_VERSION).toBe(6)
  })

  it('未知关节键被丢弃（回放不吃进野键）', () => {
    const wild = { ...v1(), joints: { ...v1().joints, tailBone: { x: 1, y: 2, z: 3 } } }
    const out = migrateRefRecord(wild)
    expect(Object.keys(out.joints)).not.toContain('tailBone')
  })
})
