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

// ── 骨盆轨迹的动态一致性修正（issue 010 Phase 5 余项）─────────────────
//
// 背景：ZMP = 质心 − (h / g)·质心水平加速度，要它落进支撑多边形。逐子步挪骨盆会把钉死
// 的脚拖走（实测 walk 脚滑动 0.5 → 43mm），所以修正必须**沿时间轴整体**做：在片段层
// 改质心轨迹，根位跟着平移，脚的钉点不动。
//
// 做法（线性倒立摆，线性 ⇒ 可叠加，确定性）：
//   1. 逐帧量当前 ZMP；落出「内缩 inset 的支撑多边形」的那部分位移记作 viol；
//   2. 把 viol 摊到质心上：线性倒立摆 c̈ = ω²(c − p)（ω² = g / h）的**有界解**是
//      c = G * p，格林函数 G(τ) = (ω/2)·e^{−ω|τ|}（时间常数 1/ω ≈ 0.3s）。也就是说
//      「ZMP 偏了 v」对应「质心轨迹要加上 G * v」，修正后 ZMP 恰好回到 p。
//      离散版取 g_m = A·r^{|m|}（r 由 (r + 1/r − 2)/dt² = ω² 定），中心二阶差分下
//      逐帧精确成立；
//   3. 加速度用与片段层同一把尺子（`robustAcceleration`：中值 + 低通 + 封顶），固定点
//      迭代几轮直到不再落出多边形。
//
// 性质：ZMP 本来就在多边形里的帧**不动**（viol = 0）；修正量只在落出的时刻附近按
// 0.3s 时间常数长出来，量级是「落出距离 × (h/g)·ω² 量级」的一小部分 —— 支撑末期补上
// 蹬地加速度、支撑初期补上减速，根位只需挪几厘米。

/** 水平面上的点（米）。 */
export interface PlanarPoint {
  x: number
  z: number
}

/** 凸包（XZ 平面；单调链，逆时针；少于 3 个点原样返回）。 */
export function planarHull(points: readonly PlanarPoint[]): PlanarPoint[] {
  if (points.length <= 2) return points.map((p) => ({ ...p }))
  const sorted = points.map((p) => ({ ...p })).sort((a, b) => (a.x !== b.x ? a.x - b.x : a.z - b.z))
  const cross = (o: PlanarPoint, a: PlanarPoint, b: PlanarPoint): number =>
    (a.x - o.x) * (b.z - o.z) - (a.z - o.z) * (b.x - o.x)
  const lower: PlanarPoint[] = []
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop()
    lower.push(p)
  }
  const upper: PlanarPoint[] = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]!
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop()
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

/** 点到凸包的带符号距离（米）：包内 ≥ 0（到最近边的距离），包外 < 0；不足 3 点返回 Infinity。 */
export function planarMargin(p: PlanarPoint, hull: readonly PlanarPoint[]): number {
  if (hull.length < 3) return Infinity
  let best = Infinity
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!
    const b = hull[(i + 1) % hull.length]!
    const len = Math.hypot(b.x - a.x, b.z - a.z)
    if (len < 1e-9) continue
    const cr = (b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x)
    best = Math.min(best, cr / len)
  }
  return best
}

/** 两个凸包的交（Sutherland–Hodgman 逐半平面裁剪；任一不足 3 点返回空数组）。 */
export function intersectHulls(a: readonly PlanarPoint[], b: readonly PlanarPoint[]): PlanarPoint[] {
  if (a.length < 3 || b.length < 3) return []
  let poly = a.map((p) => ({ ...p }))
  for (const e of halfPlanes(b)) {
    const next: PlanarPoint[] = []
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i]!
      const q = poly[(i + 1) % poly.length]!
      const dp = e.nx * p.x + e.nz * p.z - e.c
      const dq = e.nx * q.x + e.nz * q.z - e.c
      if (dp >= 0) next.push(p)
      if ((dp >= 0) !== (dq >= 0)) {
        const t = dp / (dp - dq)
        next.push({ x: p.x + (q.x - p.x) * t, z: p.z + (q.z - p.z) * t })
      }
    }
    poly = next
    if (poly.length < 3) return []
  }
  return poly
}

/** 凸包的各边半平面（指向包内的单位法向 n 与常数 c：n·x ≥ c 为包内）。 */
function halfPlanes(hull: readonly PlanarPoint[]): Array<{ nx: number; nz: number; c: number }> {
  const out: Array<{ nx: number; nz: number; c: number }> = []
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!
    const b = hull[(i + 1) % hull.length]!
    const ex = b.x - a.x
    const ez = b.z - a.z
    const len = Math.hypot(ex, ez)
    if (len < 1e-9) continue
    // 逆时针包：指向包内的法向 = 边向量逆时针转 90°（(−ez, ex)）
    const nx = -ez / len
    const nz = ex / len
    out.push({ nx, nz, c: nx * a.x + nz * a.z })
  }
  return out
}

/** 半平面（指向包内的单位法向 n 与常数 c：n·x ≥ c 为包内）。 */
export interface HalfPlane {
  nx: number
  nz: number
  c: number
}

/**
 * 点到半平面交的最近点（Dykstra 投影；已在交内则原样返回；空交退化时返回原点）。
 *
 * 60 轮定序迭代（确定性）。交为空时迭代不收敛，按「到各半平面的总违背最小」兜底：返回
 * 投影到违背最小的那个半平面上的点。
 */
export function projectOntoPlanes(p: PlanarPoint, planes: readonly HalfPlane[]): PlanarPoint {
  if (planes.length === 0) return { x: p.x, z: p.z }
  if (planes.every((e) => e.nx * p.x + e.nz * p.z >= e.c)) return { x: p.x, z: p.z }
  let x = p.x
  let z = p.z
  const inc = planes.map(() => ({ x: 0, z: 0 }))
  for (let round = 0; round < 60; round++) {
    for (let k = 0; k < planes.length; k++) {
      const e = planes[k]!
      const yx = x + inc[k]!.x
      const yz = z + inc[k]!.z
      const viol = e.c - (e.nx * yx + e.nz * yz)
      const nx = viol > 0 ? yx + viol * e.nx : yx
      const nz = viol > 0 ? yz + viol * e.nz : yz
      inc[k] = { x: yx - nx, z: yz - nz }
      x = nx
      z = nz
    }
  }
  // 交为空时 Dykstra 不收敛：退回违背最小的那个半平面上的投影
  let worst = Infinity
  for (const e of planes) worst = Math.min(worst, e.nx * x + e.nz * z - e.c)
  if (worst < -1e-6) {
    let best = planes[0]!
    let bestV = Infinity
    for (const e of planes) {
      const v = e.c - (e.nx * p.x + e.nz * p.z)
      if (v < bestV) { bestV = v; best = e }
    }
    return { x: p.x + bestV * best.nx, z: p.z + bestV * best.nz }
  }
  return { x, z }
}

/**
 * 点到「内缩 `inset` 米的凸包」的最近点（已在包内则原样返回）。
 *
 * 内缩量超过内切圆半径的一半时按一半算（内缩多边形不能为空）。
 */
export function nearestInside(p: PlanarPoint, hull: readonly PlanarPoint[], inset: number): PlanarPoint {
  const planes = halfPlanes(hull)
  if (planes.length === 0) return { ...p }
  let cx = 0
  let cz = 0
  for (const q of hull) { cx += q.x; cz += q.z }
  cx /= hull.length
  cz /= hull.length
  let inradius = Infinity
  for (const e of planes) inradius = Math.min(inradius, e.nx * cx + e.nz * cz - e.c)
  const ins = Math.max(0, Math.min(inset, inradius * 0.5))
  return projectOntoPlanes(p, planes.map((e) => ({ nx: e.nx, nz: e.nz, c: e.c + ins })))
}

/**
 * 线性倒立摆的有界解算子：输入「ZMP 的位移」v，输出「质心轨迹的位移」G * v，
 * 满足 c̈ − ω²c = −ω²v（中心二阶差分下逐帧精确；ω = sqrt(g / h)，dt = 帧时长）。
 *
 * 两遍一阶递归（前向 + 后向指数衰减），O(N)，端点自然截断。
 */
export function spreadLIPM(v: readonly PlanarPoint[], omega: number, dt: number): PlanarPoint[] {
  const n = v.length
  if (n === 0) return []
  const w = Math.max(0, omega) * Math.max(1e-9, dt)
  const r = 1 + (w * w) / 2 - w * Math.sqrt(1 + (w * w) / 4)
  const amp = (w * w) / (w * w + 2 * (1 - r))
  const fwd: PlanarPoint[] = new Array(n)
  const bwd: PlanarPoint[] = new Array(n)
  let ax = 0
  let az = 0
  for (let i = 0; i < n; i++) {
    ax = v[i]!.x + r * ax
    az = v[i]!.z + r * az
    fwd[i] = { x: ax, z: az }
  }
  ax = 0
  az = 0
  for (let i = n - 1; i >= 0; i--) {
    // bwd[i] = Σ_{j>i} r^{j−i}·v_j（i = n−1 时为空和）
    bwd[i] = { x: ax, z: az }
    ax = r * (v[i]!.x + ax)
    az = r * (v[i]!.z + az)
  }
  return fwd.map((f, i) => ({ x: amp * (f.x + bwd[i]!.x), z: amp * (f.z + bwd[i]!.z) }))
}

export interface ZmpConsistencyOptions {
  /** 质心离地高度（米）。 */
  heightM: number
  /** 重力（m/s²，默认 9.81）。 */
  gravity?: number
  /** 支撑多边形内缩（米，默认 0.02）：ZMP 离多边形的边至少这么远。 */
  insetM?: number
  /** 最多迭代几轮（默认 8）。 */
  rounds?: number
  /**
   * 提前量（帧，默认 8 ≈ 67ms @120fps）：第 i 帧的约束取 [i, i + lookahead] 各帧支撑
   * 多边形的**交**。支撑多边形在「后脚离地」那一帧会从双脚突变成单脚，ZMP 提前几十毫秒
   * 就要往承重脚转移（真人如此），否则切换后的头几帧必然落出。
   */
  lookahead?: number
  /** 收敛判据：最大落出量小于它就停（米，默认 0.5mm）。 */
  toleranceM?: number
  /** 读数用的加速度封顶（m/s²，默认 8，与片段层一致；只用于诊断对照）。 */
  accelCapMps2?: number
}

export interface ZmpConsistencyResult {
  /** 修正后的质心轨迹（y 原样带过）。 */
  com: TrackPoint[]
  /** 逐帧修正量（水平，米）。 */
  delta: PlanarPoint[]
  /** 修正前 / 后逐帧的 ZMP 裕度（米，负 = 落出支撑多边形；无多边形的帧为 Infinity）。 */
  marginBefore: number[]
  marginAfter: number[]
  /** 实际迭代了几轮。 */
  rounds: number
}

/**
 * 质心轨迹的动态一致性修正：把 ZMP 落出支撑多边形的部分按线性倒立摆摊回质心轨迹。
 *
 * 固定点迭代：每轮用与片段层同一把尺子（`robustAcceleration`：中值 + 低通 + 封顶）量
 * 当前的 ZMP，落出量 v 直接交给格林函数（c += G·v）。
 *
 * 为什么不做「精确反解」：尺子里的中值滤波对速度的**台阶**是完全放行的（单调段上中值
 * 等于原值），而任何线性化的模型都以为高频会被低通抹掉。按线性模型反解出来的修正量带
 * 速度台阶，真尺子看得比模型以为的多得多，于是越修越偏（实测 walk 的落出帧 72 → 199）。
 * G 本身是时间常数 0.3s 的低通，修正量天然光滑，真尺子对它的响应就是 v（低频处
 * M ≈ I），所以直接迭代是稳的：低频成分每轮几乎全部消掉，高频尖峰被摊平后逐轮收敛。
 *
 * 留最好的一轮作结果（落出量**平方和**最小的那一轮；最大值作度量太严，run 上会把有用的
 * 修正也退掉），不收敛也不会比原来差。
 *
 * @param com 逐帧质心（模型空间，米）
 * @param supports 逐帧支撑多边形（XZ 平面凸包；空数组 = 腾空帧，不约束）
 * @param dt 帧时长（秒）
 */
export function zmpConsistentCom(
  com: readonly TrackPoint[],
  supports: ReadonlyArray<readonly PlanarPoint[]>,
  dt: number,
  opts: ZmpConsistencyOptions,
): ZmpConsistencyResult {
  const g = opts.gravity ?? 9.81
  const h = Math.max(0.3, opts.heightM)
  const omega = Math.sqrt(g / h)
  const omega2 = g / h
  const inset = opts.insetM ?? 0.02
  const maxRounds = Math.max(0, Math.floor(opts.rounds ?? 8))
  const tol = opts.toleranceM ?? 5e-4
  const accelCap = opts.accelCapMps2 ?? 8
  const zmpOf = (track: readonly TrackPoint[]): PlanarPoint[] => {
    const a = robustAcceleration(track, dt, { maxAccel: accelCap }).accel
    return track.map((p, i) => ({ x: p.x - a[i]!.x / omega2, z: p.z - a[i]!.z / omega2 }))
  }
  const look = Math.max(0, Math.floor(opts.lookahead ?? 8))
  /** 逐帧的约束多边形：当前帧与未来 look 帧的支撑多边形的交（交为空 = 不约束）。 */
  const constraints: PlanarPoint[][] = supports.map((h, i) => {
    let acc = h.length >= 3 ? h.map((p) => ({ ...p })) : []
    for (let k = 1; k <= look && acc.length >= 3; k++) {
      const nx = supports[i + k]
      if (nx === undefined) break
      acc = intersectHulls(acc, nx)
    }
    return acc
  })
  /** 落出量（按约束多边形）与它的平方和（迭代优劣的度量：比「最大值」稳）。 */
  const violationOf = (zmp: readonly PlanarPoint[]): { viol: PlanarPoint[]; cost: number } => {
    let cost = 0
    const viol = zmp.map((p, i) => {
      const hull = constraints[i] ?? []
      if (hull.length < 3) return { x: 0, z: 0 }
      const q = nearestInside(p, hull, inset)
      const dx = q.x - p.x
      const dz = q.z - p.z
      cost += dx * dx + dz * dz
      return { x: dx, z: dz }
    })
    return { viol, cost }
  }
  const marginsOf = (zmp: readonly PlanarPoint[]): number[] =>
    zmp.map((p, i) => planarMargin(p, supports[i] ?? []))

  let cur = com.map((p) => ({ ...p }))
  const before = zmpOf(cur)
  const beforeV = violationOf(before)
  let best = cur
  let bestCost = beforeV.cost
  let rounds = 0
  for (; rounds < maxRounds; rounds++) {
    const { viol, cost } = rounds === 0 ? beforeV : violationOf(zmpOf(cur))
    if (cost <= tol * tol) break
    const d = spreadLIPM(viol, omega, dt)
    cur = cur.map((p, i) => ({ x: p.x + d[i]!.x, y: p.y, z: p.z + d[i]!.z }))
    const after = violationOf(zmpOf(cur)).cost
    if (after <= bestCost) {
      best = cur
      bestCost = after
    } else {
      // 变差了：退一步、收手（上一轮的结果就是最好的一轮）
      cur = best
      break
    }
  }
  const after = zmpOf(best)
  return {
    com: best,
    delta: best.map((p, i) => ({ x: p.x - com[i]!.x, z: p.z - com[i]!.z })),
    marginBefore: marginsOf(before),
    marginAfter: marginsOf(after),
    rounds,
  }
}
