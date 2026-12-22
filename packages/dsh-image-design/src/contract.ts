// wire 契约类型（唯一事实源：host 的 remote.ts 签名、生成的 client 契约、
// Agent tool 参数面都从这里取）。
//
// ⚠ 只放类型，不放任何运行时代码：本模块经 src/types.ts 以公开类型子路径发布，
// typert 生成器要求 Remote 边界类型（方法参数/返回值引用的一切类型）从包的
// 公开非根类型子路径导出（"." 与 ./typert、./remote 均不计入），生成的
// lib/typert.remote-client.* 从这里 import 类型。
//
// 参数面与 mmx 1.0.29 的 image generate 旗标一一对齐；字段语义注释跟着旗标走。

/** 模型。image-01 = 老接口（seed / 主体参考 / 像素宽高）；MiniMax-H3-Image = 开源 SOTA（参考图编辑 / 面积档 / 精确尺寸）。 */
export type ImageModel = 'image-01' | 'MiniMax-H3-Image'

/** H3 面积档（面积由服务端按比例换算宽高，实际值看回告 sizes）。 */
export type ImageArea = '1K' | '2K' | '4K'

/** 单张产物（落盘文件 + 接口回告）。 */
export interface RunImage {
  /** 运行目录内的文件名（不是路径：readImage 走 allowlist 防越界；空串 = 该张失败）。 */
  file: string
  /** 接口回告的实际宽高（如 2720x1536）。 */
  size?: string
  /** 模型实际使用的提示词（最有价值的调试信息）。 */
  revisedPrompt?: string
  /** 部分失败时该张的报错。 */
  error?: string
}

/** 用量回告（token 计费口径）。 */
export interface RunUsage {
  generatedImages?: number
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
}

export type RunStatus = 'running' | 'success' | 'partial' | 'failed' | 'timeout'

/** 一轮生成的完整清单（run.json 的内容，也是 generate 的 wire 返回形状）。 */
export interface RunRecord {
  id: string
  createdAt: string
  model: ImageModel
  prompt: string
  /** 原样存档的其余参数（无 prompt / model）。 */
  params: Omit<GenerateParams, 'model' | 'prompt'>
  status: RunStatus
  images: RunImage[]
  usage?: RunUsage
  successCount: number
  failedCount: number
  /** 失败 / 超时 / 部分失败时的补充说明。 */
  message?: string
  /** 端到端耗时（毫秒；running 清单没有）。 */
  elapsedMs?: number
}

/** 历史列表项（清单的瘦身版）。 */
export interface RunSummary {
  id: string
  createdAt: string
  model: ImageModel
  prompt: string
  status: RunStatus
  successCount: number
  failedCount: number
}

/**
 * 生成参数（对齐 mmx image generate 的旗标面）。非法组合在 argv 构造期抛错
 * （不发请求，不计费）。
 */
export interface GenerateParams {
  model: ImageModel
  prompt: string
  /** 比例档（W:H 形式，如 16:9）。 */
  aspectRatio?: string
  /** H3 面积档，与 aspectRatio 搭配使用。 */
  area?: ImageArea
  /** H3 精确尺寸 WxH（与 aspectRatio / area 互斥）。 */
  size?: string
  /** image-01 像素宽（512..2048，8 的倍数，与 height 成对）。 */
  width?: number
  /** image-01 像素高。 */
  height?: number
  /** 张数（1..10）。 */
  n?: number
  /** image-01 随机种子。 */
  seed?: number
  /** image-01：提示词优化开关。 */
  promptOptimizer?: boolean
  /** H3：提示词增强（默认开；false 时传 --no-prompt-enhance，必须带显式尺寸）。 */
  promptEnhance?: boolean
  /** image-01：AIGC 水印开关。 */
  aigcWatermark?: boolean
  /** image-01：主体参考（type=character 的单张参考图路径）。 */
  subjectRefImage?: string
  /** H3 参考图（1..16 张，带参考图自动走编辑接口）。 */
  refImages?: string[]
}

/** wire 参数的宽松形状（client 与 Agent tool 的入参都在这个面上）。 */
export interface GenerateWireArgs {
  model?: string
  prompt?: string
  aspectRatio?: string
  area?: string
  size?: string
  width?: number
  height?: number
  n?: number
  seed?: number
  promptOptimizer?: boolean
  promptEnhance?: boolean
  aigcWatermark?: boolean
  subjectRefImage?: string
  refImages?: string[]
}

// ── 素体参考图（refs/<refId>/ 存档的 wire 面）────────────────────────────

/** 素体体型参数快照（无单位约束，值域由 client 滑杆保证，存档原样保存）。 */
export interface BodyParamsSnapshot {
  [key: string]: number
}

/** 精确素体的宏观体型快照（macrodetails 全族；旧档字段保留只读兼容）。 */
export interface PreciseMacroSnapshot {
  /** 性别 0=男性 1=女性。004 追加：HM08 中性网格上男女靠位移插值。 */
  gender?: number
  /** 年龄 0=青年 1=老年。 */
  age: number
  /** 体重（体脂）0=瘦 0.5=平均 1=胖（010 Phase 1d；旧档的 fat 等价）。 */
  weight?: number
  /** @deprecated 旧档字段：等价于 weight。 */
  fat?: number
  /** 肌肉 0=少 0.5=平均 1=多。 */
  muscle: number
  /** 种族混合（归一后使用；缺省高加索）。 */
  race?: { caucasian: number; asian: number; african: number }
  /** 比例 0=不常见 0.5=中性 1=理想（缺省 0.5）。 */
  proportions?: number
  /**
   * @deprecated 004 早期字段（只有轮廓近似，无真性别维度）。
   * 仅为读旧档保留：gender = femaleShape>0 ? 1 : maleShape>0 ? 0 : 0.5。
   */
  femaleShape?: number
  /** @deprecated 同上。 */
  maleShape?: number
}

/**
 * 乳房形态快照（004 追加）。
 * 与 cm 围度解耦：cup/firmness 决定胸型，bust-circ 只校准尺寸。
 */
export interface PreciseBreastSnapshot {
  /** 罩杯 -1..1（mincup / averagecup / maxcup 三档插值）。 */
  cup: number
  /** 紧致度 -1..1（软塌下垂 ↔ 紧实上挺）。 */
  firmness: number
  /** 尖挺度 0..1。 */
  point: number
  /** 间距 0..1。 */
  gap: number
  /** 上提/下垂 -1..1。 */
  droop: number
  /** 乳头大小 0..1。 */
  nipple: number
}

/** 精确素体参数快照（cm 级测量 + 雕刻 + 宏观）。 */
export interface PreciseBodySnapshot {
  height: number
  /** 测量名 → 目标 cm（如 bust-circ: 92）。 */
  measurementsCm: Record<string, number>
  /** morph 名 → 雕刻权重。 */
  sculpt: Record<string, number>
  macro: PreciseMacroSnapshot
  /** 乳房形态（004 追加；旧档无此字段走默认中性）。 */
  breast?: PreciseBreastSnapshot
}

/** 测量回显快照（目标 vs 实测，拍参考图时钉死以证可复现）。 */
export interface MeasureEchoSnapshot {
  name: string
  targetCm: number
  measuredCm: number
}

/** 拍摄时钉死的相机参数快照。 */
export interface CameraSnapshot {
  [key: string]: string | number
}

/** 意图目标里的单个末端目标（issue 005 的 wire 形状；与客户端 PoseTargets 同构）。 */
export interface RefPoseTarget {
  /** 固定位置（模型空间，米）。 */
  pos?: { x: number; y: number; z: number }
  /** 语义锚点：贴在某体段上（求解时按当前几何解析）。 */
  anchor?: { part: string; t: number; radialDeg: number; gapM: number }
  forward?: { x: number; y: number; z: number }
  normal?: { x: number; y: number; z: number }
  pitchDeg?: number
  poleHint?: string
  /**
   * **声明式上臂方向**（模型空间，肩→肘；v3 补进 wire）。
   *
   * ⚠ v2 及更早的档里**没有**这个字段：`toRefTargets` 当年直接把它丢了。也就是说
   * 「声明了上臂方向的姿势」归档再回放，肘位会退回由求解器按 pole 提示猜 ——
   * 跑者摆臂那种「肘像鸡翅膀张开」的姿势就复现不出来。v3 起原样落档。
   */
  upperDir?: { x: number; y: number; z: number }
}

/**
 * 意图目标（issue 005）：高层姿势意图（末端该在哪），进 ref.json。
 *
 * 为什么存意图而不只存关节表：关节表是**解算结果**，换个体型就复现不出；
 * 意图是**作者意图**，回放时按当前体型重解，得到的仍是同一个姿势 ✓。
 */
export interface RefPoseTargets {
  /** 根（骨盆）在模型空间的位置。 */
  root: { x: number; y: number; z: number }
  /**
   * 各末端目标（缺省者不参与求解）。
   *
   * 值类型不带 undefined：wire 面必须全是 JSON 类型（typert 的边界闸会拒
   * `T | undefined` 的索引签名）；「这个末端没目标」用**缺这个键**表达 ✓。
   */
  effectors: Record<string, RefPoseTarget>
  /** 头部目标（模型空间，米）。 */
  head?: { x: number; y: number; z: number }
  /** 手型意图（issue 010 Phase 2 增量 4；缺省按末端类型给默认）。 */
  handShape?: { handL?: string; handR?: string }
  /** 骨盆旋转意图（度）。 */
  pelvis?: { yawDeg?: number; rollDeg?: number; pitchDeg?: number }
  /**
   * 平衡模式（v3 补进 wire；缺省 = `'off'`）：
   * `'static'` = 质心必须落在支撑多边形内，否则平移根位把它拉回来。
   *
   * ⚠ 这是**求解器入参**，不是注释：v2 及更早的档丢了它，回放时不管当年是不是
   * `'static'`，都按 `'off'` 解 ⇒ 根位不同、整个姿势不同。
   */
  balance?: 'static' | 'dynamic' | 'off'
  /**
   * 接触范围（v3 补进 wire；缺省 = `'body'`）：
   * `'body'` = 全身接触（膝 / 臀 / 手 / 躯干陷进地面或外部盒都把根位顶出来），
   * `'effector'` = 只管四个末端。
   */
  contact?: 'effector' | 'body'
  /**
   * 支撑声明（v4 补进 wire；缺省 = 双脚都算）：这一帧哪些部位在承重
   *（`footL` / `footR` / `hip` / `handL` / `handR`）。质心裕度按它取支撑多边形 ——
   * 旧口径一律把双脚都算进去，摆动腿 / 抬起的脚也被当成支撑，裕度被高估。
   */
  support?: string[]
  /**
   * 质心水平加速度（m/s²；v5 补进 wire）。`balance: 'dynamic'` 时判据量 ZMP
   * （质心 − 质心高/g · 该加速度），步态用；静态姿势没有这个字段。
   */
  comAccel?: { x: number; y: number; z: number }
}

/**
 * 归档格式版本（ref.json 的 `schemaVersion`）。
 *
 * v1：没有版本号的历史档（issue 005 时代）：16 关节欧拉表 + 可选意图目标。
 * v2：关节表语义不变（扭转沿扭转骨的分布是**应用时派生**的，不进档），
 *     新增 `schemaVersion`，关节表按当前 16 关节键集规范化（缺键补零、未知键丢弃）。
 * v3：意图目标补上三个**会改变解**的字段：末端的 `upperDir`（声明式上臂方向）、
 *     整份目标的 `balance`（平衡模式）与 `contact`（接触范围）。v2 的 `toRefTargets`
 *     直接丢了这三个字段，于是「声明了上臂方向 / 开了静态平衡」的姿势归档再回放，
 *     解出来的不是同一个姿势。三个字段都是可选的，v1 / v2 的旧档**不需要补值**
 *     （缺 = 求解器缺省：upperDir 无、balance `'off'`、contact `'body'`），
 *     但那意味着旧档回放与当年不完全一致 —— 已经落盘的 v2 档救不回来，只能从这里
 *     往后不再丢。
 * v4：意图目标再补 `support`（支撑声明）：质心裕度的支撑多边形按它取。
 *     同样是可选字段，v1~v3 的旧档缺省 = 双脚都算（与当年口径一致）。
 * v5：`balance` 增加 `'dynamic'`（判据量 ZMP），配套 `comAccel`（质心水平加速度）。
 *     步态是动态平衡：质心本来就跑到支撑多边形外，该落进多边形的是 ZMP。
 * v6：当前。关节表从 19 关节扩到 21 关节（新增 `toesL` / `toesR` 趾关节，issue 010
 *     Phase 2）。旧档没有这两个键，迁移时补零 —— 骨架级姿势**不变**（当年的脚趾本来就
 *     是跟着脚整体转的）。
 * 以后改关节表形状（例如内部改四元数、新增骨）或再往意图里加求解器入参时，在这里
 * 升版，并在 `migrateRefRecord` 里补一段「旧版 → 新版」的映射。
 */
export const REF_SCHEMA_VERSION = 6

/** 参考图清单（ref.json 内容，也是 readRefRecord 的 wire 返回形状）。 */
export interface RefShotRecord {
  /** 归档格式版本（见 REF_SCHEMA_VERSION；旧档没有这个字段 = v1）。 */
  schemaVersion?: number
  id: string
  createdAt: string
  body: BodyParamsSnapshot
  /** 姿势库条目 id（unknown = 手调关节非库内姿势）。 */
  poseId: string
  /** 拍摄时的完整关节旋转表（弧度），姿势库演进也不影响旧档复现。 */
  joints: Record<string, { x: number; y: number; z: number }>
  camera: CameraSnapshot
  images: Array<{ file: string }>
  /** 精确素体参数（004 新增；旧档无此字段，回放走 003 解析场）。 */
  precise?: PreciseBodySnapshot
  /** 精确测量的目标 vs 实测回显（004 新增）。 */
  measured?: MeasureEchoSnapshot[]
  /** 意图目标（issue 005 新增；旧档无此字段，回放走关节表）。 */
  targets?: RefPoseTargets
  /** 拍摄时正在播放的片段 id 与时刻（issue 010 Phase 5；缺省 = 静态姿势）。 */
  clipId?: string
  clipTime?: number
  note?: string
}

/** 参考图历史列表项（瘦身版；absPath 供客户端直接填进生成的参考图清单）。 */
export interface RefSummary {
  id: string
  createdAt: string
  poseId: string
  file: string
  /** 落盘绝对路径（客户端「用作生成参考图」直接用，不必依赖当次会话缓存）。 */
  absPath: string
}

/** 拍摄入参（wire 面；dataUrl 严格校验在宿主侧）。 */
export interface RefShotInput {
  /** 归档格式版本（缺省由宿主按当前版本写入）。 */
  schemaVersion?: number
  dataUrl: string
  body: BodyParamsSnapshot
  poseId: string
  joints: Record<string, { x: number; y: number; z: number }>
  camera: CameraSnapshot
  precise?: PreciseBodySnapshot
  measured?: MeasureEchoSnapshot[]
  /** 意图目标（issue 005 新增；存了就能按当前体型重解回放）。 */
  targets?: RefPoseTargets
  /** 拍摄时的片段 id 与时刻（issue 010 Phase 5）。 */
  clipId?: string
  clipTime?: number
  note?: string
}
