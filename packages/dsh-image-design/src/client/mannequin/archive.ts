// 意图目标 ↔ 归档 wire 形状的转换（ref.json 存意图，回放时按当前体型重解）。
//
// 为什么要有这一层：contract.ts 是 wire 单源（host 与 client 共用），solver.ts 是
// 客户端域模型；两者形状同构但归属不同 → 显式转换，别让 client 直接依赖 host
// 侧的运行时值（types 子路径只有类型转发）✓。

// 值从 contract.ts 直接取（公开的 ./types 子路径只做类型转发，不带值导出）
import { REF_SCHEMA_VERSION } from '../../contract.ts'
import type { RefPoseTarget, RefPoseTargets, RefShotRecord } from '@dreamariner/dsh-image-design/types'
import { normalizePose, POSES } from './poses.ts'
import type { EndEffectorId, EndEffectorTarget, PoseTargets } from './solver.ts'

/** 四个末端（wire 形状的 key 就是这些）。 */
const END_IDS: EndEffectorId[] = ['handL', 'handR', 'footL', 'footR']

/** 单个末端目标 → 归档形状（只带实际有的字段，省得档里全是 null）。 */
function targetToRef(t: EndEffectorTarget): RefPoseTarget {
  return {
    ...(t.pos !== undefined ? { pos: { ...t.pos } } : {}),
    ...(t.anchor !== undefined ? { anchor: { ...t.anchor } } : {}),
    ...(t.forward !== undefined ? { forward: { ...t.forward } } : {}),
    ...(t.normal !== undefined ? { normal: { ...t.normal } } : {}),
    ...(t.pitchDeg !== undefined ? { pitchDeg: t.pitchDeg } : {}),
    ...(t.poleHint !== undefined ? { poleHint: t.poleHint } : {}),
    // v3：声明式上臂方向（v2 丢了这个字段，回放时肘位退回由 pole 提示猜）
    ...(t.upperDir !== undefined ? { upperDir: { ...t.upperDir } } : {}),
  }
}

/** 客户端意图目标 → 归档 wire 形状（null = 没目标，不落档）。 */
export function toRefTargets(targets: PoseTargets | null | undefined): RefPoseTargets | undefined {
  if (targets === null || targets === undefined) return undefined
  const effectors: Record<string, RefPoseTarget> = {}
  for (const id of END_IDS) {
    const t = targets.effectors[id]
    if (t === undefined) continue
    effectors[id] = targetToRef(t)
  }
  return {
    root: { ...targets.root },
    effectors,
    ...(targets.head !== undefined ? { head: { ...targets.head } } : {}),
    ...(targets.pelvis !== undefined ? { pelvis: { ...targets.pelvis } } : {}),
    ...(targets.handShape !== undefined ? { handShape: { ...targets.handShape } } : {}),
    // v3：平衡模式与接触范围都是求解器入参（不是注释），丢了回放解出来的就不是同一个姿势
    ...(targets.balance !== undefined ? { balance: targets.balance } : {}),
    ...(targets.contact !== undefined ? { contact: targets.contact } : {}),
    ...(targets.support !== undefined ? { support: [...targets.support] } : {}),
    ...(targets.comAccel !== undefined ? { comAccel: { ...targets.comAccel } } : {}),
  }
}

/** 归档 wire 形状 → 客户端意图目标（回放用；undefined = 旧档，没意图）。 */
export function fromRefTargets(ref: RefPoseTargets | undefined): PoseTargets | null {
  if (ref === undefined) return null
  const effectors: Partial<Record<EndEffectorId, EndEffectorTarget>> = {}
  for (const id of END_IDS) {
    // 键可能缺（没这个末端的目标）→ 宽一点接住
    const t = ref.effectors[id] as RefPoseTarget | undefined
    if (t === undefined) continue
    effectors[id] = {
      ...(t.pos !== undefined ? { pos: { ...t.pos } } : {}),
      ...(t.anchor !== undefined ? { anchor: { ...t.anchor } } : {}),
      ...(t.forward !== undefined ? { forward: { ...t.forward } } : {}),
      ...(t.normal !== undefined ? { normal: { ...t.normal } } : {}),
      ...(t.pitchDeg !== undefined ? { pitchDeg: t.pitchDeg } : {}),
      ...(t.poleHint !== undefined ? { poleHint: t.poleHint as EndEffectorTarget['poleHint'] } : {}),
      ...(t.upperDir !== undefined ? { upperDir: { ...t.upperDir } } : {}),
    }
  }
  return {
    root: { ...ref.root },
    effectors,
    ...(ref.head !== undefined ? { head: { ...ref.head } } : {}),
    ...(ref.pelvis !== undefined ? { pelvis: { ...ref.pelvis } } : {}),
    ...(ref.handShape !== undefined ? { handShape: { ...ref.handShape } as PoseTargets['handShape'] } : {}),
    ...(ref.balance !== undefined ? { balance: ref.balance } : {}),
    ...(ref.contact !== undefined ? { contact: ref.contact } : {}),
    ...(ref.support !== undefined ? { support: [...ref.support] as PoseTargets['support'] } : {}),
    ...(ref.comAccel !== undefined ? { comAccel: { ...ref.comAccel } } : {}),
  }
}

/**
 * 旧档迁移：把读回来的 ref.json 补齐成当前版本（v1 → v2）。
 *
 * 现在这一跳做的事很轻，但**必须存在**：它是「档格式变了，旧档还能读」的落点。
 *   · `schemaVersion` 缺失 = v1（issue 005 时代），补成当前版本；
 *   · 关节表按当前 16 关节键集规范化（缺键补零、未知键丢弃），回放不因键集漂移而崩；
 *   · 意图目标原样带过（`fromRefTargets` 自己接住缺键）。
 *
 * v3 → v4 同样没有可补的东西：`support` 也是可选字段，旧档缺省 = 双脚都算。
 * v2 → v3 没有可补的东西：v3 新增的 `upperDir` / `balance` / `contact` 全是可选字段，
 * 旧档里**本来就没有**（当年的 `toRefTargets` 把它们丢了），缺键即求解器缺省。
 * 这意味着旧档回放与当年不完全一致，但那是已经落盘的事实，这里不伪造补值。
 *
 * 骨架级姿势**不变**：扭转沿扭转骨的分布是应用时派生的（不进档），所以 v1 的档
 * 回放出来的骨架与当年逐位一致，只是皮肤在扭转骨附近更自然。
 */
export function migrateRefRecord(record: RefShotRecord): RefShotRecord {
  return {
    ...record,
    schemaVersion: REF_SCHEMA_VERSION,
    joints: normalizePose(record.joints as Record<string, { x: number; y: number; z: number }>),
  }
}

/**
 * 旧骨架档（换骨之前拍的）：**没有 `schemaVersion` 字段**。
 *
 * 版本号、`migrateRefRecord` 与换官方骨架（`assets/mannequin-body.glb`）是同一次提交
 * （1552186）进来的，所以「没有版本号」正好等于「换骨前」。这类档的关节表**不能**钉进
 * 当前骨架：旧自建 28 骨的绑定姿态手臂外展 43° + 前倾 23°，官方骨架的绑定姿态不同，
 * 同一张世界轴欧拉表在新骨架上是另一个姿势。
 *
 * 实测本机 11 份旧档（`tests/legacy-archive.spec.ts` 钉住其中两份）：a-pose 双手比当前库
 * 高 21cm；sit 钉出来是站着的；kneel 腿没折（6 个关节摆角超限、2 处过伸）。
 * 旧档的**图片**照常可读（当生成参考图不受影响）；回放姿势不直接钉旧关节表，而是走
 * `legacyReplayPlan`：有意图按意图重解，无意图按同名姿势映射当前预设。
 */
export function isLegacyRefRecord(record: RefShotRecord): boolean {
  return record.schemaVersion === undefined
}

/** 旧档回放计划：绝不直接使用换骨前的关节表。 */
export type LegacyReplayPlan =
  | { kind: 'targets'; targets: PoseTargets }
  | { kind: 'preset'; poseId: string }

/**
 * 旧骨架档怎么回放（issue 004 旧档可读）：
 *   1) 档里有意图（005 之后拍的）→ 按当前求解器重解（与新旧骨架无关）；
 *   2) 没有意图但 poseId 在当前姿势库 → 用当前同名预设（旧表里含旧约定下已废弃的错姿势，
 *      例如旧 kneel 的反折膝角；同名预设是修正后的等价姿势）；
 *   3) 两者都没有 → 返回 null，调用方明确拒绝，不静默出错误姿势。
 */
export function legacyReplayPlan(record: RefShotRecord): LegacyReplayPlan | null {
  const targets = fromRefTargets(record.targets)
  if (targets !== null) return { kind: 'targets', targets }
  if (POSES.some((p) => p.id === record.poseId)) return { kind: 'preset', poseId: record.poseId }
  return null
}
