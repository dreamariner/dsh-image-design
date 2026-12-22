// 精确素体视图：cm 测量 + 局部雕刻 + 脸/手 + 姿势 + 机位 + 拍摄 + 参考图列表。
//
// 004 重做：体型从 003 的 9 滑杆解析场换成 MakeHuman morph + 人体测量求解。
// 资产走 host 的 readAsset Remote（client 单文件 bundle 无相对资源 URL）。
// 闭环沿用 003：拍摄 → saveRefShot 钉死参数 → 「用作参考图」进 H3 refImages。

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from './ui/button.tsx'
import { Select } from './ui/select.tsx'
import { SegmentedControl } from './ui/segmented-control.tsx'
import { Slider } from './ui/slider.tsx'
import { Spinner } from './ui/spinner.tsx'
import { Tag } from './ui/tag.tsx'
import { Empty, EmptyDescription, EmptyTitle } from './ui/empty.tsx'
import { IconCloseOutlineRegular } from './ui/icons.tsx'
import { getState, patchForm, patchMan, setState, useClientState } from './state.ts'
import { POSES } from './mannequin/poses.ts'
import { type ShotKind } from './mannequin/camera.ts'
import { CAPTURE_LENGTHS, CAPTURE_RATIOS, type CaptureLength, type CaptureRatio } from './mannequin/capture.ts'
import { createViewer, type Viewer, type ViewerAssets, BODY_GLB_FILE, MORPH_BIN_FILE, MORPH_MANIFEST_FILE } from './mannequin/viewer.ts'
import { fromRefTargets, isLegacyRefRecord, legacyReplayPlan, migrateRefRecord, toRefTargets } from './mannequin/archive.ts'
import { applySemanticAction, SEMANTIC_ACTION_LABELS, type SemanticActionId } from './mannequin/targets.ts'
import type { MorphManifest } from './mannequin/morph.ts'
import { normalizeMacro, type PreciseBodyParams, type RaceMix } from './mannequin/shape3.ts'
import type { EndEffectorId, PoseTargets } from './mannequin/solver.ts'
import type { ImageDesignApi, RefSummaryView } from './api.ts'

const REF_KEY = (refId: string, file: string): string => `${refId}/${file}`

/**
 * 渲染蒙皮公式（issue 010 Phase 4）。
 *
 * `'lbs'` = three 的 GPU 线性混合（历史默认）；`'dqs'` = CPU 双四元数蒙皮（扭转处保体积，
 * 膝 / 肘环带实测 100% / ≥96.9%，矫正场按 DQS 重烘）。
 *
 * **2026-12-09 默认切到 `'dqs'`**，依据三条：
 *   ① 肩 / 髋环带塌陷：LBS 下上臂根最差 0.886（run）、大腿根 0.856（sit）；DQS 不改矫正场
 *      就补到 0.933 / 0.965（门禁 `tests/shoulder-hip-collapse.spec.ts`）；
 *   ② 目检替代：`tests/preview-render.spec.ts` 软件光栅化出 LBS | DQS 并排图（sit / run /
 *      hands-on-hips / kneel / t-pose / walk，两种视角），肩 / 髋 / 膝 DQS 明显更饱满，
 *      没有鼓包与尖刺（屈曲处轻微鼓的迹象只有 t-pose 上臂根 1.008）；
 *   ③ 无头对拍与评估门禁全绿（`dqs-eval` / `pose-collapse-dqs` / `viewer-dqs-parity`）。
 * 真机上的最终观感（紧身衣壳边缘、拍摄成像）仍建议实机再看一眼；回退只需改回 `'lbs'`。
 */
const RENDER_SKIN_MODE: 'lbs' | 'dqs' = 'dqs'

/** 舒适度提示的阈值：限位利用率 ≥ 80% 才列出来（issue 009 Phase 4 的 UI 增量）。 */
const COMFORT_WARN = 0.8

/** 关节名 → 面板中文名（舒适度提示用）。 */
const JOINT_LABELS: Record<string, string> = {
  pelvis: '骨盆', spine: '腰', chest: '胸', neck: '颈', head: '头',
  clavicleL: '左锁骨', shoulderL: '左肩', elbowL: '左肘', wristL: '左腕',
  clavicleR: '右锁骨', shoulderR: '右肩', elbowR: '右肘', wristR: '右腕',
  hipL: '左髋', kneeL: '左膝', ankleL: '左踝', toesL: '左趾',
  hipR: '右髋', kneeR: '右膝', ankleR: '右踝', toesR: '右趾',
}

/** 21 项测量分组（key = manifest measure 名）。基准 cm 不手填：构建期实测写进
 *  manifest 的 baseCm，运行时经 readAsset 读到（2026-11-17 审计：手填 21 项有
 *  13 项与资产实测不符，最大 frontchest 18 vs 27.2，滑杆量程随之错位）。 */
const MEASURE_GROUPS: Array<{ title: string; items: Array<{ key: string; label: string }> }> = [
  {
    title: '躯干',
    items: [
      { key: 'bust-circ', label: '胸围' },
      { key: 'underbust-circ', label: '下胸围' },
      { key: 'waist-circ', label: '腰围' },
      { key: 'hips-circ', label: '臀围' },
      { key: 'frontchest-dist', label: '前胸宽' },
      // MakeHuman 的 shoulder-dist 实测是「颈根→肩峰」单侧斜距（≈14.7cm），不是肩宽；
      // 真肩宽另立 shoulder-breadth（左右肩峰两点，≈37.3cm）。
      { key: 'shoulder-breadth', label: '肩宽' },
      { key: 'shoulder-dist', label: '肩颈距' },
      { key: 'napetowaist-dist', label: '颈至腰' },
      { key: 'waisttohip-dist', label: '腰至髋' },
    ],
  },
  {
    title: '四肢',
    items: [
      { key: 'upperarm-circ', label: '上臂围' },
      { key: 'wrist-circ', label: '腕围' },
      { key: 'upperarm-length', label: '上臂长' },
      { key: 'lowerarm-length', label: '前臂长' },
      { key: 'thigh-circ', label: '大腿围' },
      { key: 'knee-circ', label: '膝围' },
      { key: 'calf-circ', label: '小腿围' },
      { key: 'ankle-circ', label: '踝围' },
      { key: 'upperleg-height', label: '大腿长' },
      { key: 'lowerleg-height', label: '小腿长' },
    ],
  },
  {
    title: '头颈',
    items: [
      { key: 'neck-circ', label: '颈围' },
      { key: 'neck-height', label: '颈高' },
    ],
  },
]

/** 精选雕刻滑杆（morph 名 + 中文标签），按部位分组。
 *  胸型相关的 morph 不在这里——它们由「胸型」段的 cup/firmness/point/gap/droop 驱动，
 *  同一 morph 两处驱动会重复叠加。 */
const SCULPT_GROUPS: Array<{ title: string; items: Array<{ key: string; label: string }> }> = [
  {
    title: '臀/背',
    items: [
      { key: 'buttocks/buttocks-volume-incr', label: '臀容积' },
      { key: 'torso/torso-vshape-incr', label: 'V 形背' },
      { key: 'hip/hip-scale-horiz-incr', label: '髋宽' },
    ],
  },
  {
    title: '脸型',
    items: [
      { key: 'head/head-age-incr', label: '年龄感' },
      { key: 'head/head-scale-horiz-incr', label: '脸宽' },
      { key: 'head/head-scale-vert-incr', label: '脸长' },
      { key: 'chin/chin-width-incr', label: '下颌宽' },
      { key: 'cheek/l-cheek-bones-incr', label: '颧骨' },
    ],
  },
  {
    title: '五官',
    items: [
      { key: 'nose/nose-hump-incr', label: '鼻梁' },
      { key: 'nose/nose-flaring-incr', label: '鼻翼' },
      { key: 'eyes/l-eye-scale-incr', label: '眼大' },
      { key: 'mouth/mouth-scale-horiz-incr', label: '嘴宽' },
      { key: 'ears/l-ear-scale-incr', label: '耳大' },
    ],
  },
  {
    title: '手/四肢',
    items: [
      { key: 'armslegs/l-hand-fingers-length-incr', label: '手指长' },
      { key: 'armslegs/l-hand-scale-incr', label: '手尺寸' },
      { key: 'armslegs/l-upperarm-muscle-incr', label: '上臂肌' },
      { key: 'armslegs/l-upperleg-muscle-incr', label: '大腿肌' },
    ],
  },
]

/** 胸型滑杆：cup/firmness/droop 双向（−1..1），point/gap/nipple 单向（0..1）。 */
const BREAST_SLIDERS: Array<{ key: keyof PreciseBodyParams['breast']; label: string; min: number; max: number }> = [
  { key: 'cup', label: '罩杯', min: -1, max: 1 },
  { key: 'firmness', label: '紧致', min: -1, max: 1 },
  { key: 'droop', label: '上提/下垂', min: -1, max: 1 },
  { key: 'point', label: '尖挺', min: 0, max: 1 },
  { key: 'gap', label: '间距', min: 0, max: 1 },
  { key: 'nipple', label: '乳头', min: 0, max: 1 },
]

/** 宏观体型滑杆（macrodetails 全族；0..1，0.5 = 平均/中性）。 */
const MACRO_SLIDERS: Array<{ key: 'age' | 'muscle' | 'weight' | 'proportions'; label: string; hint: string }> = [
  { key: 'age', label: '年龄', hint: '青年 ↔ 老年' },
  { key: 'muscle', label: '肌肉', hint: '少 ↔ 多（同体重下肌肉少 = 腹部更松）' },
  { key: 'weight', label: '体重', hint: '瘦 ↔ 胖' },
  { key: 'proportions', label: '比例', hint: '不常见 ↔ 理想（0.5 不施加）' },
]

/**
 * 动作片段库（issue 010 Phase 5b）。
 *
 * 片段 = 一串**意图关键帧**（手该在哪 / 脚该在哪 / 根位多高），帧间 smoothstep 插值后
 * 交给求解器，于是接触、平衡、力矩上限、解剖限位全部复用；换个体型同一个片段按新体型重解。
 * 关键帧由预设序列生成（viewer.buildClip 按当前体型换算意图）。
 * `seconds[i]` = 第 i 帧到下一帧的时长；首尾预设相同才能无缝循环（loop）。
 */
const CLIP_LIBRARY: Array<{
  id: string
  name: string
  /** 预设序列型（`ids`）或动捕型（`mocap`：CMU BVH 资产名）。二者只填其一。 */
  ids?: string[]
  seconds?: number[]
  mocap?: string
  loop: boolean
}> = [
  { id: 'walk-run-walk', name: '行走 → 奔跑 → 行走', ids: ['walk', 'run', 'walk'], seconds: [0.7, 0.7, 0.7], loop: true },
  { id: 'stand-sit-stand', name: '站立 → 坐下 → 站起', ids: ['stand', 'sit', 'stand'], seconds: [1.0, 1.0, 1.0], loop: true },
  { id: 'stand-kneel-stand', name: '站立 → 跪坐 → 站起', ids: ['stand', 'kneel', 'stand'], seconds: [1.0, 1.0, 1.0], loop: true },
  { id: 'pose-tour', name: '预设巡演（A → 站 → 叉腰 → 走 → 跑 → 坐 → 跪 → T → A）', ids: ['a-pose', 'stand', 'hands-on-hips', 'walk', 'run', 'sit', 'kneel', 't-pose', 'a-pose'], seconds: [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8], loop: false },
  // CMU 动捕（Phase 5c）：BVH → 意图关键帧，按当前体型重定向后再重解。
  // 资产来自 mocap.cs.cmu.edu（致谢见包 README），BVH 文本经 host 的 readAsset 读。
  { id: 'mocap-walk', name: '动捕 · 行走（CMU 02_01）', mocap: 'mocap/02_01.bvh', loop: true },
  { id: 'mocap-run', name: '动捕 · 奔跑（CMU 02_03）', mocap: 'mocap/02_03.bvh', loop: true },
  { id: 'mocap-wave', name: '动捕 · 挥手（CMU 141_16）', mocap: 'mocap/141_16.bvh', loop: true },
]

/** 播放速度档（时间轴）。 */
const CLIP_SPEEDS: Array<{ value: string; label: string }> = [
  { value: '0.25', label: '0.25×' },
  { value: '0.5', label: '0.5×' },
  { value: '1', label: '1×' },
  { value: '2', label: '2×' },
]

/** 种族滑杆（三项自动归一）。 */
const RACE_SLIDERS: Array<{ key: keyof RaceMix; label: string }> = [
  { key: 'caucasian', label: '高加索' },
  { key: 'asian', label: '亚洲' },
  { key: 'african', label: '非洲' },
]

/** 性别滑杆读数（0=男 1=女，中间为混合态）。 */
function genderLabel(g: number): string {
  if (g < 0.2) return '男'
  if (g > 0.8) return '女'
  return `中性 ${Math.round(g * 100)}%`
}

export function MannequinView({ api }: { api: ImageDesignApi }): ReactNode {
  const s = useClientState()
  const man = s.man
  const containerRef = useRef<HTMLDivElement | null>(null)
  const paramsRef = useRef<HTMLDivElement | null>(null)
  const viewerRef = useRef<Viewer | null>(null)
  /** 上一轮测量预览（重定基差值的参照；空表 = 首轮不重定基）。 */
  const previewsRef = useRef<Record<string, number>>({})
  const [assetsLoading, setAssetsLoading] = useState(true)
  /** 测量基准 cm（来自 manifest.baseCm，构建期实测），资产到位前为空表；
   *  仅作 viewer 未就绪时的兜底，就绪后滑杆基准用 previewMeasurements（随性别/体型联动）。 */
  const [measureBases, setMeasureBases] = useState<Record<string, number>>({})
  /** 测量预览（viewer 实测：性别/宏观/雕刻/胸型已应用、无测量 morph 的体形）。
   *  基准若用裸网格 baseCm，一动滑杆就把目标写成裸网格值，求解器把性别形变
   *  出来的胸压回去——2026-11-18 实机「胸围极速坍塌且滑回原位无法恢复」根因。 */
  const [measurePreviews, setMeasurePreviews] = useState<Record<string, number>>({})
  /** 连续动作（Phase 5b）：当前片段 id（'' = 无，单帧姿势）与时间轴读数。 */
  const [clipId, setClipId] = useState('')
  const [clipLoop, setClipLoop] = useState(false)
  const [clipUi, setClipUi] = useState({ time: 0, duration: 0, playing: false, speed: 1 })
  /** 舒适度提示：接近限位的关节（轮询求解器读数，变了才写 state）。 */
  const [comfort, setComfort] = useState<Array<{ joint: string; swing: number; twist: number }>>([])

  // 懒挂载：拉资产 → 建 viewer → GLB 解码 + morph 就绪
  useEffect(() => {
    if (containerRef.current === null || viewerRef.current !== null) return
    let cancelled = false
    const cur = getState().man
    void (async () => {
      try {
        const [glb, json, bin] = await Promise.all([
          api.readAsset(BODY_GLB_FILE),
          api.readAsset(MORPH_MANIFEST_FILE),
          api.readAsset(MORPH_BIN_FILE),
        ])
        if (cancelled) return
        // 测量基准先于 viewer 建立就绪（轻量 JSON.parse），滑杆量程不等 3D 加载
        const manifest = JSON.parse(new TextDecoder().decode(json.bytes)) as MorphManifest
        const bases: Record<string, number> = {}
        for (const m of manifest.measurements) {
          if (typeof m.baseCm === 'number' && Number.isFinite(m.baseCm) && m.baseCm > 0) bases[m.name] = m.baseCm
        }
        setMeasureBases(bases)
        const assets: ViewerAssets = { glb: glb.bytes, morphJson: json.bytes, morphBin: bin.bytes }
        const viewer = createViewer(containerRef.current!, cur.precise, cur.orbit, cur.shot, assets, {
          onOrbit: (orbit) => { patchMan({ orbit }) },
          // 拖完肢体 = 手调过姿势：姿势标签置 unknown（不再是任何库内预设）✓
          onTargets: (targets) => { patchMan({ targets, poseId: 'unknown' }) },
        }, { skinMode: RENDER_SKIN_MODE })
        if (cancelled) { viewer.dispose(); return }
        viewerRef.current = viewer
        viewer.setPose(POSES.find((p) => p.id === cur.poseId)?.joints ?? {})
        viewer.ready
          .then(() => {
            patchMan({ modelReady: true, measured: viewer.measured() })
            // 预设走求解器（意图目标 → 物理 + IK → 关节角）；失败才退回姿势表 ✓
            if (cur.poseId !== 'unknown' && !viewer.applyPreset(cur.poseId)) {
              viewer.setPose(POSES.find((p) => p.id === cur.poseId)?.joints ?? {})
            }
            patchMan({ targets: viewer.getTargets() })
            const previews = viewer.previewMeasurements()
            previewsRef.current = previews
            setMeasurePreviews(previews)
            setAssetsLoading(false)
          })
          .catch((e) => { setState({ error: e instanceof Error ? e.message : String(e) }); setAssetsLoading(false) })
      } catch (e) {
        if (!cancelled) {
          setState({ error: `素体资产加载失败：${e instanceof Error ? e.message : String(e)}` })
          setAssetsLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
      viewerRef.current?.dispose()
      viewerRef.current = null
    }
  }, [api])

  // 精确体位变化 → 重新求解 morph + 刷新测量预览（滑杆基准随性别/体型联动）
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === null) return
    viewer.setPreciseBody(man.precise)
    const previews = viewer.previewMeasurements()
    // 已设测量目标按预览差值重定基：性别/体脂/雕刻等变化时目标跟随体形平移，
    // 保持用户的相对调节量。否则目标是绝对值钉死，求解器会把体形往旧目标上压
    // （实机表现：动性别滑杆后胸被旧目标拽住，「滑回原位也无法恢复」的最后一类）。
    // 重定基只动 measurementsCm（不碰权重），二次进入时差值为零，不会循环。
    const last = previewsRef.current
    const goals = man.precise.measurementsCm
    const rebased: Record<string, number> = {}
    let changed = false
    const hasPrev = Object.keys(last).length > 0
    for (const [k, g] of Object.entries(goals)) {
      const d = hasPrev ? (previews[k] ?? 0) - (last[k] ?? 0) : 0
      if (Math.abs(d) > 1e-9) { rebased[k] = g + d; changed = true } else rebased[k] = g
    }
    previewsRef.current = previews
    setMeasurePreviews(previews)
    patchMan({ measured: viewer.measured() })
    if (changed) patchPrecise({ measurementsCm: rebased })
  }, [man.precise])

  // 姿势选择 → 意图目标（求解器版预设）；「unknown」= 手动调过，不再回放预设
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === null || man.poseId === 'unknown') return
    if (viewer.applyPreset(man.poseId)) {
      patchMan({ targets: viewer.getTargets() })
    } else {
      viewer.setPose(POSES.find((p) => p.id === man.poseId)?.joints ?? {})
    }
  }, [man.poseId])

  // 舒适度提示（issue 009 Phase 4 的 UI 增量）：每 400ms 读一次求解器的限位利用率，
  // 读数变了才写 state。落定、播放片段、拖肢体都不给 store 发「姿势变了」的事件，
  // 定时轮询是最省事又不漏的口径（21 个关节的读数，代价可忽略）。
  useEffect(() => {
    if (!man.modelReady) return
    let last = ''
    const read = (): void => {
      const c = viewerRef.current?.comfort() ?? {}
      const rows = Object.entries(c)
        .map(([joint, v]) => ({ joint, swing: v.swing, twist: v.twist }))
        .filter((r) => Math.max(r.swing, r.twist) >= COMFORT_WARN)
        .sort((a, b) => Math.max(b.swing, b.twist) - Math.max(a.swing, a.twist))
      const key = rows.map((r) => `${r.joint}:${r.swing.toFixed(2)}:${r.twist.toFixed(2)}`).join('|')
      if (key !== last) { last = key; setComfort(rows) }
    }
    read()
    const timer = setInterval(read, 400)
    return () => { clearInterval(timer) }
  }, [man.modelReady])

  // 视口模式：转视角 / 摆姿势
  useEffect(() => {
    viewerRef.current?.setMode(man.mode)
  }, [man.mode])

  useEffect(() => {
    viewerRef.current?.setCamera(man.orbit, man.shot)
  }, [man.orbit, man.shot])

  // 滑杆防轨道跳值（2026-11-18）：原生 range 点轨道任意处会把值直接跳到点击处，
  // 素体 cm 滑杆误触一下就是十几 cm 形变、性别滑杆一下切到端点，滑回原位也难复原。
  // CSS pointer-events 方案在 Chromium 里连 thumb 伪元素一起禁死（实机验证拖 thumb
  // 失效），改 mousedown 命中测试：点在 thumb（含 ±4px 容差）上放行原生拖拽，
  // 点在轨道上 preventDefault 拦掉跳值，键盘微调不受影响。
  useEffect(() => {
    const el = paramsRef.current
    if (el === null) return
    const THUMB_W = 14
    const SLACK = 4
    const onMouseDown = (e: MouseEvent): void => {
      const input = e.target
      if (!(input instanceof HTMLInputElement) || !input.classList.contains('img-slider')) return
      const r = input.getBoundingClientRect()
      const min = parseFloat(input.min)
      const max = parseFloat(input.max)
      const t = (parseFloat(input.value) - min) / (max - min)
      const thumbX = r.left + THUMB_W / 2 + t * (r.width - THUMB_W)
      const dx = Math.abs(e.clientX - thumbX)
      const dy = Math.abs(e.clientY - (r.top + r.height / 2))
      if (dx > THUMB_W / 2 + SLACK || dy > 10) e.preventDefault()
    }
    el.addEventListener('mousedown', onMouseDown, true)
    return () => { el.removeEventListener('mousedown', onMouseDown, true) }
  }, [])

  useEffect(() => { void reloadRefs(api) }, [api])

  // 参考图字节 → blob URL
  useEffect(() => {
    const missing = man.refs.filter((r) => getState().man.refUrls[REF_KEY(r.id, r.file)] === undefined && r.file !== '')
    if (missing.length === 0) return
    let cancelled = false
    void (async () => {
      for (const r of missing) {
        try {
          const { bytes, mime } = await api.readRefImage(r.id, r.file)
          if (cancelled) return
          const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }))
          patchMan({ refUrls: { ...getState().man.refUrls, [REF_KEY(r.id, r.file)]: url } })
        } catch {
          if (cancelled) return
          patchMan({ refUrls: { ...getState().man.refUrls, [REF_KEY(r.id, r.file)]: 'broken' } })
        }
      }
    })()
    return () => { cancelled = true }
  }, [api, man.refs])

  // 时间轴读数：播放中时间由 viewer 的渲染循环按真实流逝时间推进，这里只做低频同步；
  // 片段被拖肢体 / 切预设清掉时（clipState().clipId 变了）也在这里发现并复位面板。
  useEffect(() => {
    if (clipId === '') {
      setClipUi({ time: 0, duration: 0, playing: false, speed: 1 })
      return
    }
    const sync = (): void => {
      const viewer = viewerRef.current
      if (viewer === null) return
      const st = viewer.clipState()
      if (st.clipId !== clipId) { setClipId(''); return }
      setClipUi({ time: st.time, duration: st.duration, playing: st.playing, speed: st.speed })
    }
    sync()
    const timer = setInterval(sync, 80)
    return () => { clearInterval(timer) }
  }, [clipId])

  /** 载入（或清空）一个片段：关键帧意图按当前体型换算，交给 viewer。 */
  const loadClip = (id: string, loop: boolean): void => {
    const viewer = viewerRef.current
    if (viewer === null) return
    const def = CLIP_LIBRARY.find((c) => c.id === id)
    if (def === undefined) {
      viewer.setClip(null)
      setClipId('')
      return
    }
    // 动片段：BVH 文本要先从 host 资产读出来（异步），其余路径同步
    if (def.mocap !== undefined) {
      void (async () => {
        try {
          const asset = await api.readAsset(def.mocap!)
          const text = new TextDecoder().decode(asset.bytes)
          const built = viewer.buildMocapClip(text, def.id, def.name, { loop })
          if (built === null) { setClipId(''); return }
          viewer.setClip(built)
          patchMan({ targets: viewer.getTargets() })
          setClipId(def.id)
          const st = viewer.clipState()
          setClipUi({ time: st.time, duration: st.duration, playing: st.playing, speed: st.speed })
        } catch (e) {
          // 资产读不到 / BVH 解析失败：如实落错误（面板顶部的错误条），片段置空
          setState({ error: e instanceof Error ? e.message : String(e) })
          setClipId('')
        }
      })()
      return
    }
    const built = viewer.buildClip(def.id, def.name, def.ids ?? [], def.seconds, { loop })
    if (built === null) { setClipId(''); return }
    viewer.setClip(built)
    // 片段接管意图：面板的目标滑杆显示第一帧的意图
    patchMan({ targets: viewer.getTargets() })
    setClipId(def.id)
    const st = viewer.clipState()
    setClipUi({ time: st.time, duration: st.duration, playing: st.playing, speed: st.speed })
  }
  const toggleClipPlay = (): void => {
    const viewer = viewerRef.current
    if (viewer === null || clipId === '') return
    if (viewer.clipState().playing) viewer.pauseClip()
    else viewer.playClip()
    const st = viewer.clipState()
    setClipUi({ time: st.time, duration: st.duration, playing: st.playing, speed: st.speed })
  }
  /** 拖时间轴：规范复位后解到该时刻（同 t 必得同关节表，与播放历史无关）。 */
  const seekClip = (t: number): void => {
    const viewer = viewerRef.current
    if (viewer === null || clipId === '') return
    viewer.pauseClip()
    viewer.seekClip(t)
    patchMan({ targets: viewer.getTargets() })
    const st = viewer.clipState()
    setClipUi({ time: st.time, duration: st.duration, playing: st.playing, speed: st.speed })
  }
  const setClipSpeed = (speed: number): void => {
    const viewer = viewerRef.current
    if (viewer === null) return
    viewer.setClipSpeed(speed)
    setClipUi((u) => ({ ...u, speed }))
  }

  const patchPrecise = (next: Partial<PreciseBodyParams>): void => {
    patchMan({ precise: { ...getState().man.precise, ...next } })
  }
  const setMeasure = (key: string, cm: number): void => {
    const p = getState().man.precise
    patchPrecise({ measurementsCm: { ...p.measurementsCm, [key]: cm } })
  }
  const setSculpt = (key: string, w: number): void => {
    const p = getState().man.precise
    patchPrecise({ sculpt: { ...p.sculpt, [key]: w } })
  }
  const setMacro = (key: 'gender' | 'age' | 'muscle' | 'weight' | 'proportions', v: number): void => {
    const p = getState().man.precise
    patchPrecise({ macro: { ...p.macro, [key]: v } })
  }
  const setRace = (key: keyof RaceMix, v: number): void => {
    const p = getState().man.precise
    patchPrecise({ macro: { ...p.macro, race: { ...normalizeMacro(p.macro).race, [key]: v } } })
  }
  const setBreast = (key: keyof PreciseBodyParams['breast'], v: number): void => {
    const p = getState().man.precise
    patchPrecise({ breast: { ...p.breast, [key]: v } })
  }

  /** 面板调末端目标（局部坐标，cm → m）。 */
  const setTargetAxis = (axis: 'x' | 'y' | 'z', valueCm: number): void => {
    const viewer = viewerRef.current
    const targets = getState().man.targets
    if (viewer === null || targets === null) return
    const selected = getState().man.selectedEnd
    // 展开保留骨盆 / 手型 / 平衡 / 接触等意图字段（只重建 root + effectors 会把它们抹掉）
    const next: PoseTargets = { ...targets, root: { ...targets.root }, effectors: { ...targets.effectors } }
    const prev = next.effectors[selected] ?? {}
    const pos = { x: prev.pos?.x ?? 0, y: prev.pos?.y ?? 0, z: prev.pos?.z ?? 0 }
    pos[axis] = valueCm / 100
    // 手动位置取代语义锚点（否则锚点会把目标拉回腿面）✓
    next.effectors[selected] = { ...prev, pos, anchor: undefined }
    viewer.setTargets(next, { reset: false })
    patchMan({ targets: next, poseId: 'unknown' })
  }

  const measuredMap = new Map(man.measured.map((m) => [m.name, m]))
  /** 滑杆基准：优先 viewer 实时预览（性别/体型联动），资产未就绪时退 manifest baseCm。 */
  const measurementBase = (key: string): number | undefined => measurePreviews[key] ?? measureBases[key]

  /**
   * 语义动作：在当前意图上打一个补丁（只动这一条语义，其余作者调好的意图保留）。
   */
  const applySemantic = (action: SemanticActionId): void => {
    const viewer = viewerRef.current
    const cur = getState().man
    if (viewer === null || cur.targets === null) return
    const bodyMetrics = viewer.bodyMetrics()
    if (bodyMetrics === null) return
    const next = applySemanticAction(action, cur.targets, bodyMetrics)
    viewer.setTargets(next, { reset: false })
    patchMan({ targets: next, poseId: 'unknown' })
  }

  const doCapture = async (): Promise<void> => {
    const viewer = viewerRef.current
    if (viewer === null || getState().man.capturing) return
    const cur = getState().man
    const clipNow = viewer.clipState()
    patchMan({ capturing: true })
    try {
      const dataUrl = viewer.capture(cur.length, cur.ratio)
      const saved = await api.saveRefShot({
        dataUrl,
        body: { height: cur.precise.height },
        poseId: cur.poseId,
        // 关节表记**当前实际生效**的（求解器解出来的），不是姿势库的静态表 ——
        // 姿势库那张表跟渲染出来的姿势已经不是一回事了（005 起姿势由物理解算）✓
        joints: viewer.currentJoints(),
        camera: { shot: cur.shot, azimuthDeg: cur.orbit.azimuthDeg, elevationDeg: cur.orbit.elevationDeg, distanceScale: cur.orbit.distanceScale, length: cur.length, ratio: cur.ratio },
        precise: {
          height: cur.precise.height,
          measurementsCm: { ...cur.precise.measurementsCm },
          sculpt: { ...cur.precise.sculpt },
          macro: { ...cur.precise.macro },
          breast: { ...cur.precise.breast },
        },
        measured: cur.measured.map((m) => ({ ...m })),
        // 意图目标也存进档：回放时按当前体型重解，同一个意图换个身高也是对的姿势 ✓
        // 取 viewer 当前**实际生效**的那份（播放中的片段每帧都在换意图，store 那份是旧的）
        targets: toRefTargets(viewer.getTargets() ?? cur.targets),
        // 连续动作（Phase 5b）：拍了片段的哪一帧要记下来，否则这一帧的姿势复现不出来
        ...(clipNow.clipId !== null ? { clipId: clipNow.clipId, clipTime: clipNow.time } : {}),
      })
      patchMan({ capturing: false, refAbsPaths: { ...getState().man.refAbsPaths, [saved.refId]: saved.absPath } })
      await reloadRefs(api)
      setState({ error: '' })
    } catch (e) {
      patchMan({ capturing: false })
      setState({ error: e instanceof Error ? e.message : String(e) })
    }
  }

  const useAsReference = (r: RefSummaryView): void => {
    try {
      const cached = getState().man.refAbsPaths[r.id]
      const absPath = r.absPath !== '' ? r.absPath : cached
      if (absPath === undefined || absPath === '') throw new Error('该参考图缺少落盘路径，请重新拍摄后使用')
      const form = getState().form
      const refs = form.refImages.includes(absPath) ? form.refImages : [...form.refImages, absPath].slice(0, 16)
      patchForm({ model: 'MiniMax-H3-Image', refImages: refs })
      setState({ tab: 'generate', error: '' })
    } catch (e) {
      setState({ error: e instanceof Error ? e.message : String(e) })
    }
  }

  const removeRef = (r: RefSummaryView): void => {
    void (async () => {
      try {
        await api.deleteRef(r.id)
        const urls = { ...getState().man.refUrls }
        delete urls[REF_KEY(r.id, r.file)]
        patchMan({ refUrls: urls })
        await reloadRefs(api)
      } catch (e) {
        setState({ error: e instanceof Error ? e.message : String(e) })
      }
    })()
  }

  /**
   * 从归档回放姿势。
   *
   * 档里有**意图**（005 之后拍的都有）→ 按当前体型重解：同一个意图，换个身高
   * 仍然是站得住的姿势 ✓；只有关节表（换骨之后拍的）→ 直接钉关节表（逐字节复现）✓。
   *
   * **换骨前的旧档**（没有 `schemaVersion`）：不钉旧骨架关节表，走 `legacyReplayPlan`：
   * 有意图按意图重解，无意图按 poseId 映射当前同名预设；两者都没有才拒绝。
   * 图片本身照常可读、可当生成参考图。
   */
  const replayRefPose = (r: RefSummaryView): void => {
    void (async () => {
      try {
        const viewer = viewerRef.current
        if (viewer === null) throw new Error('素体还没加载好')
        const raw = await api.readRefRecord(r.id)
        if (isLegacyRefRecord(raw)) {
          const plan = legacyReplayPlan(raw)
          if (plan === null) {
            throw new Error('旧档（换骨前的骨架）：没有意图且不是库内姿势，无法回放；参考图本身仍可用')
          }
          if (plan.kind === 'preset') {
            if (!viewer.applyPreset(plan.poseId)) {
              throw new Error(`旧档姿势「${plan.poseId}」在当前素体上不可用`)
            }
            patchMan({ targets: viewer.getTargets(), poseId: plan.poseId })
          } else {
            viewer.restorePose(raw.joints, plan.targets)
            patchMan({
              targets: viewer.getTargets(),
              poseId: POSES.some((p) => p.id === raw.poseId) ? raw.poseId : 'unknown',
            })
          }
          setState({ error: '' })
          return
        }
        const record = migrateRefRecord(raw)
        const targets = fromRefTargets(record.targets)
        viewer.restorePose(record.joints, targets)
        // 没意图：钉关节表，姿势标签置 unknown（否则姿势下拉会把它当预设重解覆盖掉）
        patchMan({ targets: viewer.getTargets(), poseId: targets === null ? 'unknown' : record.poseId })
        setState({ error: '' })
      } catch (e) {
        setState({ error: e instanceof Error ? e.message : String(e) })
      }
    })()
  }

  return (
    <div className="idi-man-root">
      <div className="idi-man-viewport" ref={containerRef} data-testid="mannequin-viewport">
        {assetsLoading && <div className="idi-man-loading"><Spinner /><span>加载精确素体…</span></div>}
        <div className="idi-man-overlay">
          <span className="idi-man-hint">
            {man.mode === 'pose' ? '拖动肢体摆姿势 · 右侧面板调目标' : '拖拽转方位 / 俯仰 · 滚轮推拉'}
          </span>
          <div className="idi-man-cambar">
            <SegmentedControl id="idi-man-mode" label="操作" value={man.mode}
              options={[{ value: 'orbit', label: '转视角' }, { value: 'pose', label: '摆姿势' }]}
              onChange={(v: 'orbit' | 'pose') => { patchMan({ mode: v }) }} />
            <Select aria-label="姿势" value={man.poseId} onChange={(e) => { patchMan({ poseId: e.target.value }) }}
              options={[
                // 手调过（poseId='unknown'）时补一项占位，否则下拉会显示成空白
                ...(POSES.some((p) => p.id === man.poseId) ? [] : [{ value: 'unknown', label: '手动调整' }]),
                ...POSES.map((p) => ({ value: p.id, label: p.title })),
              ]} />
            <SegmentedControl id="idi-shot" label="景别" value={man.shot}
              options={[{ value: 'full', label: '全身' }, { value: 'threeQuarter', label: '七分身' }, { value: 'half', label: '半身' }, { value: 'closeup', label: '特写' }]}
              onChange={(v: ShotKind) => { patchMan({ shot: v, orbit: { ...getState().man.orbit, distanceScale: 1 } }) }} />
          </div>
          <Button variant="primary" className="idi-man-shutter" disabled={man.capturing || !man.modelReady} onClick={() => { void doCapture() }}>
            {man.capturing ? '拍摄中…' : man.modelReady ? '拍摄' : '加载素体…'}
          </Button>
        </div>
      </div>
      <div className="idi-man-params" ref={paramsRef}>
        <div className="idi-sec">
          <div className="idi-row"><span className="idi-meta">身高</span><span className="idi-spacer" /><span className="idi-meta">{Math.round(man.precise.height)}cm</span></div>
          <Slider aria-label="身高" min={130} max={210} step={1} value={man.precise.height}
            onValueChange={(v) => patchPrecise({ height: v })} />
        </div>

        <div className="idi-sec">
          <span className="idi-meta">测量（cm · 基准随性别/体型联动 · 括号内为实测）</span>
          {Object.keys(measurePreviews).length === 0 && Object.keys(measureBases).length === 0 &&
            <span className="idi-hint">测量基准加载中…</span>}
          {(Object.keys(measurePreviews).length > 0 || Object.keys(measureBases).length > 0) && MEASURE_GROUPS.map((g) => (
            <details key={g.title} className="idi-fold">
              <summary>{g.title}</summary>
              {g.items.map((it) => {
                const base = measurementBase(it.key)
                const echo = measuredMap.get(it.key)
                const target = man.precise.measurementsCm[it.key] ?? base ?? 0
                return (
                  <div className="idi-slider-row" key={it.key}>
                    <span className="idi-slider-label">{it.label}</span>
                    <div className="idi-grow">
                      <Slider aria-label={it.label} min={(base ?? 0) * 0.6} max={(base ?? 1) * 1.6} step={0.5}
                        value={target} onValueChange={(v) => setMeasure(it.key, v)} />
                    </div>
                    <span className="idi-slider-val">{target.toFixed(1)}{echo !== undefined ? ` (${echo.measuredCm.toFixed(1)})` : ''}</span>
                  </div>
                )
              })}
            </details>
          ))}
          <Button variant="ghost" onClick={() => patchPrecise({ measurementsCm: {} })}>重置测量</Button>
        </div>

        <div className="idi-sec">
          <span className="idi-meta">性别与胸型</span>
          <div className="idi-slider-row">
            <span className="idi-slider-label">性别</span>
            <div className="idi-grow">
              <Slider aria-label="性别" min={0} max={1} step={0.02} value={normalizeMacro(man.precise.macro).gender}
                onValueChange={(v) => setMacro('gender', v)} />
            </div>
            <span className="idi-slider-val">{genderLabel(normalizeMacro(man.precise.macro).gender)}</span>
          </div>
          {normalizeMacro(man.precise.macro).gender > 0.02 && (
            <>
              <span className="idi-hint">胸型决定形状（罩杯/紧致/尖挺），胸围数值只校准尺寸。上提/下垂：左=上提，右=下垂。男性体上自动淡出。</span>
              {BREAST_SLIDERS.map((it) => (
                <div className="idi-slider-row" key={it.key}>
                  <span className="idi-slider-label">{it.label}</span>
                  <div className="idi-grow">
                    <Slider aria-label={it.label} min={it.min} max={it.max} step={0.05}
                      value={man.precise.breast[it.key]} onValueChange={(v) => setBreast(it.key, v)} />
                  </div>
                  <span className="idi-slider-val">{man.precise.breast[it.key].toFixed(2)}</span>
                </div>
              ))}
              <Button variant="ghost" onClick={() => patchPrecise({ breast: { cup: 0, firmness: 0, point: 0, gap: 0, droop: 0, nipple: 0 } })}>重置胸型</Button>
            </>
          )}
        </div>

        <div className="idi-sec">
          <span className="idi-meta">宏观体型（macrodetails 全族）</span>
          <span className="idi-hint">种族 / 性别 / 年龄 / 肌肉 / 体重 / 比例各自独立归一后相乘，骨架与能力跟着体型走。身高走整体缩放（cm 精确），不做比例性身高 morph。</span>
          {MACRO_SLIDERS.map((it) => (
            <div className="idi-slider-row" key={it.key}>
              <span className="idi-slider-label" title={it.hint}>{it.label}</span>
              <div className="idi-grow">
                <Slider aria-label={it.label} min={0} max={1} step={0.05} value={normalizeMacro(man.precise.macro)[it.key]}
                  onValueChange={(v) => setMacro(it.key, v)} />
              </div>
              <span className="idi-slider-val">{normalizeMacro(man.precise.macro)[it.key].toFixed(2)}</span>
            </div>
          ))}
          {RACE_SLIDERS.map((it) => (
            <div className="idi-slider-row" key={it.key}>
              <span className="idi-slider-label">{it.label}</span>
              <div className="idi-grow">
                <Slider aria-label={it.label} min={0} max={1} step={0.05} value={normalizeMacro(man.precise.macro).race[it.key]}
                  onValueChange={(v) => setRace(it.key, v)} />
              </div>
              <span className="idi-slider-val">{normalizeMacro(man.precise.macro).race[it.key].toFixed(2)}</span>
            </div>
          ))}
          <Button variant="ghost" onClick={() => patchPrecise({ macro: { ...normalizeMacro(undefined) } })}>重置宏观</Button>
        </div>

        <div className="idi-sec">
          <span className="idi-meta">局部雕刻（−1..1）</span>
          {SCULPT_GROUPS.map((g) => (
            <details key={g.title} className="idi-fold">
              <summary>{g.title}</summary>
              {g.items.map((it) => (
                <div className="idi-slider-row" key={it.key}>
                  <span className="idi-slider-label">{it.label}</span>
                  <div className="idi-grow">
                    <Slider aria-label={it.label} min={-1} max={1} step={0.05} value={man.precise.sculpt[it.key] ?? 0}
                      onValueChange={(v) => setSculpt(it.key, v)} />
                  </div>
                  <span className="idi-slider-val">{(man.precise.sculpt[it.key] ?? 0).toFixed(2)}</span>
                </div>
              ))}
            </details>
          ))}
          <Button variant="ghost" onClick={() => patchPrecise({ sculpt: {} })}>重置雕刻</Button>
        </div>

        <div className="idi-sec">
          <span className="idi-meta">摆姿势（物理求解）</span>
          <div className="idi-row-wrap">
            <Select aria-label="末端" value={man.selectedEnd} disabled={man.targets === null}
              onChange={(e) => { patchMan({ selectedEnd: e.target.value as EndEffectorId }) }}
              options={[
                { value: 'handL', label: '左手' },
                { value: 'handR', label: '右手' },
                { value: 'footL', label: '左脚' },
                { value: 'footR', label: '右脚' },
              ]} />
          </div>
          {(['y', 'z', 'x'] as const).map((axis) => {
            const pos = man.targets?.effectors[man.selectedEnd]?.pos
            const value = Math.round((pos?.[axis] ?? 0) * 100)
            const label = axis === 'y' ? '高度' : axis === 'z' ? '前后' : '内外'
            return (
              <div className="idi-slider-row" key={axis}>
                <span className="idi-slider-label">{label}</span>
                <div className="idi-grow">
                  <Slider aria-label={`${label}（cm）`} min={axis === 'y' ? -20 : -90} max={axis === 'y' ? 160 : 90}
                    step={1} value={value} disabled={pos === undefined}
                    onValueChange={(v) => setTargetAxis(axis, v)} />
                </div>
                {/* 语义锚点（贴腿面）没有固定坐标 → 显示「锚点」而不是 0cm */}
                <span className="idi-slider-val">{pos === undefined ? '锚点' : `${value}cm`}</span>
              </div>
            )
          })}
          <span className="idi-meta">
            {man.poseId === 'unknown' ? '已手动调整（不再是预设）' : '预设解算中：重力 + 接触 + IK'}
          </span>
          <div className="idi-row-wrap">
            {(Object.keys(SEMANTIC_ACTION_LABELS) as SemanticActionId[]).map((id) => (
              <Button key={id} variant="ghost" disabled={man.targets === null} onClick={() => { applySemantic(id) }}>
                {SEMANTIC_ACTION_LABELS[id]}
              </Button>
            ))}
          </div>
          <span className="idi-hint">语义动作只改这一条意图，其余（骨盆高度、头朝向）保留。</span>
          <span className="idi-meta">舒适度（限位利用率 ≥ 80% 的关节）</span>
          {comfort.length === 0
            ? <span className="idi-hint">各关节都在限位内。</span>
            : comfort.map((r) => (
              <div className="idi-row" key={r.joint}>
                <span className="idi-meta">{JOINT_LABELS[r.joint] ?? r.joint}</span>
                <span className="idi-spacer" />
                <span className="idi-meta">
                  {r.swing >= COMFORT_WARN ? `摆角 ${Math.round(r.swing * 100)}%` : ''}
                  {r.swing >= COMFORT_WARN && r.twist >= COMFORT_WARN ? ' · ' : ''}
                  {r.twist >= COMFORT_WARN ? `扭转 ${Math.round(r.twist * 100)}%` : ''}
                </span>
              </div>
            ))}
        </div>

        <div className="idi-sec">
          <span className="idi-meta">连续动作（意图关键帧 · 按当前体型重解）</span>
          <div className="idi-row-wrap">
            <Select aria-label="动作片段" value={clipId} onChange={(e) => { loadClip(e.target.value, clipLoop) }}
              options={[
                { value: '', label: '无（单帧姿势）' },
                ...CLIP_LIBRARY.map((c) => ({ value: c.id, label: c.name })),
              ]} />
          </div>
          {clipId !== '' && (
            <>
              <div className="idi-slider-row">
                <span className="idi-slider-label">时间</span>
                <div className="idi-grow">
                  <Slider aria-label="片段时间（秒）" min={0} max={Math.max(0.01, clipUi.duration)} step={0.01}
                    value={Math.min(clipUi.time, Math.max(0.01, clipUi.duration))}
                    onValueChange={(v) => { seekClip(v) }} />
                </div>
                <span className="idi-slider-val">{clipUi.time.toFixed(2)}s</span>
              </div>
              <div className="idi-row-wrap">
                <Button variant="primary" onClick={() => { toggleClipPlay() }}>
                  {clipUi.playing ? '暂停' : '播放'}
                </Button>
                <Button variant="ghost" onClick={() => {
                  const next = !clipLoop
                  setClipLoop(next)
                  loadClip(clipId, next)
                }}>
                  {clipLoop ? '循环：开' : '循环：关'}
                </Button>
                <SegmentedControl id="idi-clip-speed" label="速度" value={String(clipUi.speed)}
                  options={CLIP_SPEEDS}
                  onChange={(v: string) => { setClipSpeed(Number(v)) }} />
              </div>
              <span className="idi-hint">
                拖时间轴 = 规范复位后解到该时刻（同 t 必得同一关节表）；手拖肢体或换预设会让片段让位。
              </span>
            </>
          )}
          {clipId === '' && (
            <span className="idi-hint">选一个片段：帧间插值的是意图，接触 / 平衡 / 解剖限位由求解器现算。</span>
          )}
        </div>

        <div className="idi-sec">
          <span className="idi-meta">拍摄规格</span>
          <div className="idi-row-wrap">
            <Select aria-label="拍摄长边" value={String(man.length)} onChange={(e) => { patchMan({ length: Number(e.target.value) as CaptureLength }) }}
              options={CAPTURE_LENGTHS.map((l) => ({ value: String(l), label: `${l}px` }))} />
            <Select aria-label="拍摄比例" value={man.ratio} onChange={(e) => { patchMan({ ratio: e.target.value as CaptureRatio }) }}
              options={CAPTURE_RATIOS.map((r) => ({ value: r, label: r }))} />
          </div>
        </div>

        <RefList onUse={useAsReference} onRemove={removeRef} onReplay={replayRefPose} />
      </div>
    </div>
  )
}

function reloadRefs(api: ImageDesignApi): Promise<void> {
  patchMan({ refsLoading: true })
  return api.listRefs()
    .then((refs) => { patchMan({ refs, refsLoading: false }) })
    .catch((e: unknown) => { patchMan({ refsLoading: false }); setState({ error: e instanceof Error ? e.message : String(e) }) })
}

function RefList({ onUse, onRemove, onReplay }: {
  onUse: (r: RefSummaryView) => void
  onRemove: (r: RefSummaryView) => void
  onReplay: (r: RefSummaryView) => void
}): ReactNode {
  const s = useClientState()
  const man = s.man
  if (man.refsLoading && man.refs.length === 0) {
    return <div className="idi-row"><Spinner /><span className="idi-meta">加载参考图…</span></div>
  }
  if (man.refs.length === 0) {
    return (
      <Empty>
        <EmptyTitle>还没有参考图</EmptyTitle>
        <EmptyDescription>调好体型、姿势与机位后点「拍摄」。参考图可一键作为生成的参考图片。</EmptyDescription>
      </Empty>
    )
  }
  return (
    <div className="idi-sec">
      <span className="idi-meta">参考图（{man.refs.length}）</span>
      <div className="idi-hist">
        {man.refs.map((r) => {
          const url = man.refUrls[REF_KEY(r.id, r.file)]
          const poseTitle = POSES.find((p) => p.id === r.poseId)?.title ?? r.poseId
          return (
            <div className="idi-ref-row" key={r.id}>
              {url !== undefined && url !== 'broken'
                ? <img className="idi-ref-thumb" src={url} alt={r.file} />
                : <div className="idi-ref-thumb" />}
              <div className="idi-ref-meta">
                <div className="idi-row"><Tag tone="neutral">{poseTitle}</Tag><span className="idi-meta">{formatTime(r.createdAt)}</span></div>
                <span className="idi-meta">{r.file}</span>
              </div>
              <Button variant="outline" onClick={() => { onUse(r) }}>用作参考图</Button>
              <Button variant="ghost" aria-label={`回放 ${r.id} 的姿势`} onClick={() => { onReplay(r) }}>回放姿势</Button>
              <Button variant="ghost" aria-label={`删除 ${r.id}`} onClick={() => { onRemove(r) }}>
                <IconCloseOutlineRegular size={12} />
              </Button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}
