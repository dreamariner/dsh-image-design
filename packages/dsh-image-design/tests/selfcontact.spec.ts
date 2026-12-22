// 网格级自碰撞窄相（issue 010 Phase 3 前置）：`src/client/mannequin/selfcontact.ts`。
//
// 三件事：
//   1) **与审计同口径**：窄相读数与 `tests/helpers/pose-contact.ts` 的真网格审计逐项
//      相等（链 / 软 / 硬 / 手），求解器将来读到的数就是门禁读到的数；
//   2) **代理盲区**（只报告）：量出「网格说穿模、代理说离身体还远」的顶点 —— 代理驱动着
//      肘位解析器 / 链节投影 / 躯干让位，它看不见的穿模就是那些修正永远修不掉的穿模；
//   3) **耗时**：拓扑只算一次，换姿势刷新目标面与单侧查询的耗时在预算内。
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { anchorsOf, buildCases, mm, poseSkin } from './helpers/selfcontact-case.ts'
import { poseContactJoints } from './helpers/pose-contact.ts'
import { PoseSolver } from '../src/client/mannequin/solver.ts'

describe('网格级自碰撞窄相', () => {
  // 与 pose-fuzz 门禁同一组种子（24 基体 + 12 随机体型）
  const cases = buildCases(36, 20261122)

  it('与真网格审计逐项相等（链 / 软 / 硬 / 手），包围盒粗筛不改变读数', () => {
    let worst = 0
    for (const c of cases) {
      // 审计**现算**：夹具是共享的，骨位会被别的用例改（根位偏移留在髋骨上），两个量具
      // 必须在同一个夹具状态上量。
      const audit = poseContactJoints(c.fixture, c.joints)
      const skin = poseSkin(c.fixture, c.joints)
      c.sc.refreshTargets(skin, anchorsOf(c.fixture))
      const at = (name: string) => c.fixture.byName.get(name)!.getWorldPosition(new THREE.Vector3())
      const left = c.sc.armDepth('Left', skin, at('mixamorigLeftArm'))
      const right = c.sc.armDepth('Right', skin, at('mixamorigRightArm'))
      const chain = Math.max(left.chain, right.chain)
      const soft = Math.max(left.chainSoft, right.chainSoft)
      const hard = Math.max(left.chainHard, right.chainHard)
      const hand = Math.max(left.hand, right.hand)
      const diff = Math.max(
        Math.abs(chain - audit.chainPen), Math.abs(soft - audit.chainSoftPen),
        Math.abs(hard - audit.chainHardPen), Math.abs(hand - audit.handPen),
      )
      worst = Math.max(worst, diff)
      expect(diff, `${c.id} 链 ${mm(chain)}/${mm(audit.chainPen)} 软 ${mm(soft)}/${mm(audit.chainSoftPen)} 硬 ${mm(hard)}/${mm(audit.chainHardPen)} 手 ${mm(hand)}/${mm(audit.handPen)}`)
        .toBeLessThan(1e-6)
      // 说明只在穿深有意义（> 1µm）时比：贴面顶点的穿深是 1e-17 量级的浮点噪声，
      // 噪声顶点的「最深部位」没有意义。
      if (chain > 1e-6) {
        const label = left.chain >= right.chain ? left.chainLabel : right.chainLabel
        expect(label, `${c.id} 链最深部位说明`).toBe(audit.chainLabel)
      }
      if (hand > 1e-6) {
        const handLabel = left.hand >= right.hand ? left.handLabel : right.handLabel
        expect(handLabel, `${c.id} 手最深部位说明`).toBe(audit.handLabel)
      }
    }
    console.log(`[selfcontact] ${cases.length} 例与审计的最大差 ${(worst * 1e6).toFixed(3)}µm；目标面 ${cases[0]!.sc.targetFaceCount} 片，单侧手臂顶点 ${cases[0]!.sc.armVertexCount('Left')}`)
  }, 900_000)

  it('代理盲区（只报告）：网格说穿模、代理说离身体还远的顶点', () => {
    // 这条不是门禁，是量具报告：代理（椭圆柱云）驱动着肘位解析器 / 链节投影 / 躯干让位，
    // 它看不见的穿模就是那些修正永远修不掉的穿模。数字进 issue 010。
    const MARGIN = 0.02
    let hits = 0
    const misses: { at: string; depth: number; gap: number }[] = []
    for (const c of cases) {
      const skin = poseSkin(c.fixture, c.joints)
      c.sc.refreshTargets(skin, anchorsOf(c.fixture))
      const at = (name: string) => c.fixture.byName.get(name)!.getWorldPosition(new THREE.Vector3())
      for (const side of ['Left', 'Right'] as const) {
        c.sc.armDepth(side, skin, at(`mixamorig${side}Arm`), {
          minDepth: 0.005,
          onHit: (p, _cls, bone, part, depth) => {
            hits++
            const g = c.cloud.gap(p)
            if (g >= MARGIN) misses.push({ at: `${c.id} ${side} ${part}（${bone}）`, depth, gap: g })
          },
        })
      }
    }
    misses.sort((a, b) => b.depth - a.depth)
    console.log(
      `[selfcontact 代理盲区] 穿进去 > 5mm 的顶点共 ${hits} 个，其中代理间隙 ≥ ${mm(MARGIN)}mm 的 ${misses.length} 个；前 8：\n` +
      misses.slice(0, 8).map((m) => `  ${m.at} 穿 ${mm(m.depth)}mm，代理读数 ${mm(m.gap)}mm`).join('\n'),
    )
    expect(hits).toBeGreaterThan(0)
  }, 900_000)

  it('求解器的手接触与链节投影接上窄相：36 组里手 / 链不变差、落定 100%', () => {
    // 关掉窄相重解一遍作对照（`meshContact: false` 走探针 + 代理的旧口径）
    const off: { soft: number; hard: number; hand: number; settled: boolean }[] = []
    for (const c of cases) {
      const solver = new PoseSolver(c.host, { groundY: c.metrics.groundY, meshContact: false })
      solver.setTargets(c.targets)
      const res = solver.settle()
      const a = poseContactJoints(c.fixture, res.joints)
      off.push({ soft: a.chainSoftPen, hard: a.chainHardPen, hand: a.handPen, settled: res.settled })
    }
    const on = cases.map((c) => ({ soft: c.audit.chainSoftPen, hard: c.audit.chainHardPen, hand: c.audit.handPen }))
    const cnt = (v: { hand: number }[], t: number): number => v.filter((x) => x.hand > t).length
    const maxOf = (v: number[]): number => Math.max(...v)
    const mmOf = (v: number): string => (v * 1000).toFixed(1)
    console.log(
      `[selfcontact 求解器接入] 手 > 8mm：关 ${cnt(off, 0.008)} 例 → 开 ${cnt(on, 0.008)} 例；` +
      `硬 > 8mm：关 ${off.filter((x) => x.hard > 0.008).length} 例 → 开 ${on.filter((x) => x.hard > 0.008).length} 例；` +
      `最大：软 ${mmOf(maxOf(off.map((x) => x.soft)))} → ${mmOf(maxOf(on.map((x) => x.soft)))}，` +
      `硬 ${mmOf(maxOf(off.map((x) => x.hard)))} → ${mmOf(maxOf(on.map((x) => x.hard)))}，` +
      `手 ${mmOf(maxOf(off.map((x) => x.hand)))} → ${mmOf(maxOf(on.map((x) => x.hand)))}`,
    )
    for (const [i, o] of off.entries()) expect(o.settled, `${cases[i]!.id} 关掉窄相不落定`).toBe(true)
    expect(cnt(on, 0.008), '手 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 0.008))
    expect(on.filter((x) => x.hard > 0.008).length, '硬 > 8mm 的例数')
      .toBeLessThanOrEqual(off.filter((x) => x.hard > 0.008).length)
    expect(maxOf(on.map((x) => x.hard)), '硬接触最大值').toBeLessThanOrEqual(maxOf(off.map((x) => x.hard)) + 0.005)
    expect(maxOf(on.map((x) => x.soft)), '软接触最大值').toBeLessThanOrEqual(maxOf(off.map((x) => x.soft)) + 0.005)
  }, 900_000)

  it('耗时：拓扑只算一次，换姿势刷新 + 单侧查询在预算内', () => {
    // 取链穿得最深的那一例（手臂贴着身体，包围盒粗筛拦不掉多少，耗时最接近上限）
    const c = [...cases].sort((a, b) => b.audit.chainPen - a.audit.chainPen)[0]!
    const skin = poseSkin(c.fixture, c.joints)
    for (let i = 0; i < 3; i++) c.sc.refreshTargets(skin, anchorsOf(c.fixture))
    const t0 = performance.now()
    const N = 20
    for (let i = 0; i < N; i++) c.sc.refreshTargets(skin, anchorsOf(c.fixture))
    const t1 = performance.now()
    const shoulder = c.fixture.byName.get('mixamorigLeftArm')!.getWorldPosition(new THREE.Vector3())
    for (let i = 0; i < N; i++) c.sc.armDepth('Left', skin, shoulder)
    const t2 = performance.now()
    const refresh = (t1 - t0) / N
    const query = (t2 - t1) / N
    console.log(`[selfcontact 耗时] 刷新目标面 ${refresh.toFixed(2)}ms | 单侧查询 ${query.toFixed(2)}ms`)
    expect(refresh).toBeLessThan(20)
    expect(query).toBeLessThan(30)
  }, 900_000)

  it('锚定手的肘位让位（默认开）：开着不比关着差', () => {
    // 锚定手（手搭大腿 / 手扶髋）此前被整个排除在接触修正之外。`meshAnchored` 按**实际**
    // 网格读数搜索偏角（摆过去 → 下一个子步量真穿深 → 落定到最好的那个），默认开。
    // 这条门禁只要求「开着不许比关着差」，不要求它更好。
    const anchored = cases.filter((c) => {
      const e = c.targets.effectors as Record<string, { anchor?: unknown }>
      return e.handL?.anchor !== undefined || e.handR?.anchor !== undefined
    })
    expect(anchored.length, '36 组里要有锚定手的用例').toBeGreaterThan(0)
    const run = (on: boolean) => anchored.map((c) => {
      const solver = new PoseSolver(c.host, { groundY: c.metrics.groundY, meshAnchored: on })
      solver.setTargets(c.targets)
      const res = solver.settle()
      const a = poseContactJoints(c.fixture, res.joints)
      return { id: c.id, soft: a.chainSoftPen, hard: a.chainHardPen, hand: a.handPen, settled: res.settled }
    })
    const off = run(false)
    const on = run(true)
    const cnt = (v: typeof off, k: 'soft' | 'hard' | 'hand'): number => v.filter((x) => x[k] > 0.008).length
    const max = (v: typeof off, k: 'soft' | 'hard' | 'hand'): number => Math.max(...v.map((x) => x[k]))
    const mmOf = (v: number): string => (v * 1000).toFixed(1)
    console.log(
      `[selfcontact 锚定让位] ${anchored.length} 例：硬 > 8mm ${cnt(off, 'hard')} → ${cnt(on, 'hard')} 例（最大 ${mmOf(max(off, 'hard'))} → ${mmOf(max(on, 'hard'))}），` +
      `软 ${cnt(off, 'soft')} → ${cnt(on, 'soft')} 例，手 ${cnt(off, 'hand')} → ${cnt(on, 'hand')} 例（最大 ${mmOf(max(off, 'hand'))} → ${mmOf(max(on, 'hand'))}）`,
    )
    for (const [i, o] of on.entries()) expect(o.settled, `${o.id} 开着不落定`).toBe(true)
    expect(cnt(on, 'hard'), '硬 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'hard'))
    expect(cnt(on, 'soft'), '软 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'soft'))
    expect(cnt(on, 'hand'), '手 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'hand'))
    expect(max(on, 'hard'), '硬接触最大值').toBeLessThanOrEqual(max(off, 'hard'))
    expect(max(on, 'hand'), '手穿深最大值').toBeLessThanOrEqual(max(off, 'hand') + 0.003)
  }, 900_000)

  it('躯干让位（默认开）：开着不比关着差', () => {
    // 让位量（脊柱 / 胸的 roll / yaw）只在其余修正静下来、求解器本来就要宣布落定的
    // 那一刻评估，候选用真网格试摆打分，实际值每子步由安全阀核验（变差就退回到见过的
    // 最好让位量并上锁）。这条门禁只要求「开着不许比关着差」。
    const run = (on: boolean) => cases.map((c) => {
      const solver = new PoseSolver(c.host, { groundY: c.metrics.groundY, trunkYield: on })
      solver.setTargets(c.targets)
      const res = solver.settle()
      const a = poseContactJoints(c.fixture, res.joints)
      return { id: c.id, soft: a.chainSoftPen, hard: a.chainHardPen, hand: a.handPen, settled: res.settled }
    })
    const off = run(false)
    const on = run(true)
    const cnt = (v: typeof off, k: 'soft' | 'hard' | 'hand'): number => v.filter((x) => x[k] > 0.008).length
    const max = (v: typeof off, k: 'soft' | 'hard' | 'hand'): number => Math.max(...v.map((x) => x[k]))
    const mmOf = (v: number): string => (v * 1000).toFixed(1)
    console.log(
      `[selfcontact 躯干让位] ${cases.length} 例：硬 > 8mm ${cnt(off, 'hard')} → ${cnt(on, 'hard')} 例（最大 ${mmOf(max(off, 'hard'))} → ${mmOf(max(on, 'hard'))}），` +
      `软 ${cnt(off, 'soft')} → ${cnt(on, 'soft')} 例（最大 ${mmOf(max(off, 'soft'))} → ${mmOf(max(on, 'soft'))}），` +
      `手 ${cnt(off, 'hand')} → ${cnt(on, 'hand')} 例（最大 ${mmOf(max(off, 'hand'))} → ${mmOf(max(on, 'hand'))}）`,
    )
    for (const [i, o] of on.entries()) expect(o.settled, `${o.id} 开着不落定`).toBe(true)
    expect(cnt(on, 'hard'), '硬 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'hard'))
    expect(cnt(on, 'soft'), '软 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'soft'))
    expect(cnt(on, 'hand'), '手 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'hand'))
    expect(max(on, 'hard'), '硬接触最大值').toBeLessThanOrEqual(max(off, 'hard'))
    expect(max(on, 'soft'), '软接触最大值').toBeLessThanOrEqual(max(off, 'soft'))
    expect(max(on, 'hand'), '手穿深最大值').toBeLessThanOrEqual(max(off, 'hand'))
  }, 900_000)

  it('锚定手的外推（默认开）：开着不比关着差', () => {
    // 锚点按解析代理定位、审计按真网格量，手「贴在锚点体段上」在网格口径上会读成
    // 5~12mm 的穿深；前臂还会另外穿过躯干。`anchorPush` 按真网格的最小间隙（手 + 前臂）
    // 把锚定目标沿穿模点的外推方向顶出去。这条门禁只要求「开着不许比关着差」。
    const run = (on: boolean) => cases.map((c) => {
      const solver = new PoseSolver(c.host, { groundY: c.metrics.groundY, anchorPush: on })
      solver.setTargets(c.targets)
      const res = solver.settle()
      const a = poseContactJoints(c.fixture, res.joints)
      return { id: c.id, soft: a.chainSoftPen, hard: a.chainHardPen, hand: a.handPen, settled: res.settled }
    })
    const off = run(false)
    const on = run(true)
    const cnt = (v: typeof off, k: 'soft' | 'hard' | 'hand'): number => v.filter((x) => x[k] > 0.008).length
    const max = (v: typeof off, k: 'soft' | 'hard' | 'hand'): number => Math.max(...v.map((x) => x[k]))
    const mmOf = (v: number): string => (v * 1000).toFixed(1)
    console.log(
      `[selfcontact 锚定外推] ${cases.length} 例：硬 > 8mm ${cnt(off, 'hard')} → ${cnt(on, 'hard')} 例（最大 ${mmOf(max(off, 'hard'))} → ${mmOf(max(on, 'hard'))}），` +
      `软 ${cnt(off, 'soft')} → ${cnt(on, 'soft')} 例（最大 ${mmOf(max(off, 'soft'))} → ${mmOf(max(on, 'soft'))}），` +
      `手 ${cnt(off, 'hand')} → ${cnt(on, 'hand')} 例（最大 ${mmOf(max(off, 'hand'))} → ${mmOf(max(on, 'hand'))}）`,
    )
    for (const [i, o] of on.entries()) expect(o.settled, `${o.id} 开着不落定`).toBe(true)
    expect(cnt(on, 'hard'), '硬 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'hard'))
    expect(cnt(on, 'soft'), '软 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'soft'))
    expect(cnt(on, 'hand'), '手 > 8mm 的例数').toBeLessThanOrEqual(cnt(off, 'hand'))
    expect(max(on, 'hard'), '硬接触最大值').toBeLessThanOrEqual(max(off, 'hard'))
    expect(max(on, 'soft'), '软接触最大值').toBeLessThanOrEqual(max(off, 'soft'))
    // 手：前臂被顶出去时手会跟着离开锚点面几个毫米（实测 36 组最大 4.4 → 5.3mm），
    // 留 3mm 余量，仍在 8mm 门禁之内。
    expect(max(on, 'hand'), '手穿深最大值').toBeLessThanOrEqual(Math.min(0.008, max(off, 'hand') + 0.003))
  }, 900_000)

  it('地面抬升积分器：离地放回留 10mm 余量（case-21 不再翻来翻去）', () => {
    // 回归用例：左腿近乎伸直，响应不连续（抬 0.8mm 脚离地 3.4~7.5mm、放掉脚入地 6.5mm，
    // 中间没有落在死区里的抬升量），旧的「离地 4mm 就放」让抬升量每 7 子步翻一轮、永不落定。
    const c = buildCases(22, 20261211)[21]!
    for (const cfg of [{ meshContact: false }, {}]) {
      const solver = new PoseSolver(c.host, { groundY: c.metrics.groundY, ...cfg })
      solver.setTargets(c.targets)
      const res = solver.settle()
      expect(res.settled, `${c.id} ${JSON.stringify(cfg)} 不落定`).toBe(true)
    }
  }, 900_000)

  it('确定性：同一姿势两次查询逐位一致', () => {
    const c = cases[1]!
    const skin = poseSkin(c.fixture, c.joints)
    c.sc.refreshTargets(skin, anchorsOf(c.fixture))
    const shoulder = c.fixture.byName.get('mixamorigRightArm')!.getWorldPosition(new THREE.Vector3())
    const a = c.sc.armDepth('Right', skin, shoulder)
    const b = c.sc.armDepth('Right', skin, shoulder)
    expect(JSON.stringify({ ...b, deepest: b.deepest?.vertex ?? null })).toBe(JSON.stringify({ ...a, deepest: a.deepest?.vertex ?? null }))
  }, 900_000)
})
