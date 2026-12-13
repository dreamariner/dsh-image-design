// 步态的质心轨迹与加速度（issue 010 Phase 5 余项）。
//
// 背景：ZMP = 质心 − (质心高 / g)·质心水平加速度。上一批的加速度取**骨盆根位**的二阶
// 差分，实测有两个硬伤：
//   ① 根 ≠ 质心：摆臂与摆腿让质心相对骨盆以步频来回摆（幅度几厘米），根位差分看不见
//      这一项，而它恰好是 ZMP 判据里量级最大的那一项；
//   ② 钉地锚切换处的根位跳变：可达域投影在接触核心的首尾帧开关，根位一帧内跳几毫米
//      到一两厘米，120fps 下 1mm 的跳变就是 14 m/s² 的假加速度。
//
// 这个模块只做一件事：把一条位置轨迹变成**对跳变稳健**的加速度轨迹。
// 做法（逐分量、确定性、无状态）：
//   1. 中心差分得速度；
//   2. 速度做**中值滤波**（窗口 ±W 帧）：孤立的跳变在速度里是一两个离群值，中值直接
//      把它抹掉，而正常步态的速度在 ±50ms 内变化平缓，中值几乎不动它；
//   3. 低通（三遍 5 抽头二项式）去掉中值留下的台阶；
//   4. 再做一次中心差分得加速度，并按生理上限封顶。
//
// 为什么不用「检测跳变再减掉」：跳变检测要定阈值，阈值与步速耦合；中值滤波不需要
// 知道哪里跳了，代价是窗口边缘（片段首尾几帧）的读数偏保守。

/** 轨迹上的一点（模型空间，米）。 */
export interface TrackPoint {
  x: number
  y: number
  z: number
}

/** 轨迹低通：n 遍 5 抽头二项式（端点夹住）。 */
export function smoothTrack(src: readonly TrackPoint[], passes: number): TrackPoint[] {
  let cur = src.map((p) => ({ ...p }))
  for (let k = 0; k < passes; k++) {
    const next = cur.map((p) => ({ ...p }))
    for (let i = 0; i < cur.length; i++) {
      const a = cur[Math.max(0, i - 2)]
      const b = cur[Math.max(0, i - 1)]
      const c = cur[i]
      const d = cur[Math.min(cur.length - 1, i + 1)]
      const e = cur[Math.min(cur.length - 1, i + 2)]
      next[i] = {
        x: (a.x + 4 * b.x + 6 * c.x + 4 * d.x + e.x) / 16,
        y: (a.y + 4 * b.y + 6 * c.y + 4 * d.y + e.y) / 16,
        z: (a.z + 4 * b.z + 6 * c.z + 4 * d.z + e.z) / 16,
      }
    }
    cur = next
  }
  return cur
}

function medianOf(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

export interface AccelOptions {
  /** 速度中值滤波半宽（帧，默认 6 = ±50ms @120fps）。 */
  medianHalfWindow?: number
  /** 低通遍数（默认 3）。 */
  smoothPasses?: number
  /** 加速度封顶（m/s²，默认 8：真人奔跑约 ±8）。 */
  maxAccel?: number
  /** 判「这一帧的速度是跳变」的阈值（米/秒，默认 0.5；只影响 jumpFrames 诊断）。 */
  jumpSpeedMps?: number
}

export interface AccelResult {
  /** 逐帧加速度（m/s²）。 */
  accel: TrackPoint[]
  /** 被中值滤波改掉超过阈值的帧（钉地锚切换等跳变点；诊断用）。 */
  jumpFrames: number[]
}

/**
 * 位置轨迹 → 稳健的加速度轨迹。
 *
 * 轨迹短于 3 帧时加速度无定义，返回全零（调用方按「没有加速度」处理）。
 */
export function robustAcceleration(
  track: readonly TrackPoint[],
  frameTime: number,
  opts: AccelOptions = {},
): AccelResult {
  const n = track.length
  if (n < 3) return { accel: track.map(() => ({ x: 0, y: 0, z: 0 })), jumpFrames: [] }
  const dt = Math.max(1e-6, frameTime)
  const half = Math.max(1, Math.floor(opts.medianHalfWindow ?? 6))
  const passes = Math.max(0, Math.floor(opts.smoothPasses ?? 3))
  const max = opts.maxAccel ?? 8
  const jumpSpeed = opts.jumpSpeedMps ?? 0.5

  // 1. 中心差分速度（两端单侧）
  const vel: TrackPoint[] = track.map((_, i) => {
    const lo = Math.max(0, i - 1)
    const hi = Math.min(n - 1, i + 1)
    const span = (hi - lo) * dt
    const a = track[lo]!
    const b = track[hi]!
    return { x: (b.x - a.x) / span, y: (b.y - a.y) / span, z: (b.z - a.z) / span }
  })

  // 2. 中值滤波（逐分量）
  const med: TrackPoint[] = vel.map((_, i) => {
    const lo = Math.max(0, i - half)
    const hi = Math.min(n - 1, i + half)
    const xs: number[] = []
    const ys: number[] = []
    const zs: number[] = []
    for (let k = lo; k <= hi; k++) {
      xs.push(vel[k]!.x)
      ys.push(vel[k]!.y)
      zs.push(vel[k]!.z)
    }
    return { x: medianOf(xs), y: medianOf(ys), z: medianOf(zs) }
  })
  const jumpFrames: number[] = []
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(med[i]!.x - vel[i]!.x, med[i]!.y - vel[i]!.y, med[i]!.z - vel[i]!.z)
    if (d > jumpSpeed) jumpFrames.push(i)
  }

  // 3. 低通 + 4. 再差分
  const sm = passes > 0 ? smoothTrack(med, passes) : med
  const accel: TrackPoint[] = sm.map((_, i) => {
    const lo = Math.max(0, i - 1)
    const hi = Math.min(n - 1, i + 1)
    const span = (hi - lo) * dt
    const a = sm[lo]!
    const b = sm[hi]!
    let ax = (b.x - a.x) / span
    let ay = (b.y - a.y) / span
    let az = (b.z - a.z) / span
    const mag = Math.hypot(ax, ay, az)
    if (mag > max) {
      ax *= max / mag
      ay *= max / mag
      az *= max / mag
    }
    return { x: ax, y: ay, z: az }
  })
  return { accel, jumpFrames }
}
