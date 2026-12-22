// issue 011 M3：支撑多边形、质心裕度、捕获点与平衡控制器。
//
// 平衡控制器的活只有一件：按「质心投影」（静态）或「捕获点」（动态）离支撑多边形质心的偏差，
// 挪根目标（骨盆质心的目标位置），让偏差归零。姿态由关节驱动保持，接触与摩擦由引擎管；
// 站不站得住由物理决定，控制器不直接改任何体段的位置。

import * as THREE from 'three'
import type { ContactReading, Engine } from './engine.ts'

export interface SupportPolygon {
  /** 凸包顶点（世界系，逆时针）。少于 3 个点时是线段或单点。 */
  points: THREE.Vector3[]
  /** 支撑面法线（接触法线的平均，朝上）。 */
  normal: THREE.Vector3
  /** 凸包质心（世界系，落在支撑面上）。 */
  centroid: THREE.Vector3
  /** 凸包平面的两个基向量（u × v = normal）。 */
  u: THREE.Vector3
  v: THREE.Vector3
}

/** 把世界系点投到支撑面的二维坐标。 */
function toPlane(poly: SupportPolygon, p: THREE.Vector3, out: THREE.Vector2): THREE.Vector2 {
  _d.subVectors(p, poly.points[0]!)
  return out.set(_d.dot(poly.u), _d.dot(poly.v))
}

/** 二维凸包（单调链，逆时针）。 */
function hull2d(pts: THREE.Vector2[]): THREE.Vector2[] {
  const sorted = [...pts].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x))
  const cross = (o: THREE.Vector2, a: THREE.Vector2, b: THREE.Vector2): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
  const lower: THREE.Vector2[] = []
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-12) lower.pop()
    lower.push(p)
  }
  const upper: THREE.Vector2[] = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]!
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-12) upper.pop()
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

/**
 * 支撑多边形：支撑体段与静态世界之间、间隙小于 maxGap 的接触点的凸包。
 *
 * 接触点少于两个时返回 null（踩在一个球上不是支撑面）。
 */
export function supportPolygon(
  contacts: readonly ContactReading[],
  support: ReadonlySet<string>,
  maxGap = 0.01,
): SupportPolygon | null {
  const hits = contacts.filter((c) => c.b === null && support.has(c.a) && c.gap < maxGap)
  if (hits.length < 2) return null
  const normal = new THREE.Vector3()
  for (const c of hits) normal.add(new THREE.Vector3(...c.normal))
  if (normal.lengthSq() < 1e-12) return null
  normal.normalize()
  if (normal.y < 0) normal.negate()
  const u = new THREE.Vector3(1, 0, 0)
  if (Math.abs(normal.x) > 0.9) u.set(0, 0, 1)
  u.addScaledVector(normal, -u.dot(normal)).normalize()
  const v = new THREE.Vector3().crossVectors(normal, u)
  const flat = hits.map((c) => new THREE.Vector2(new THREE.Vector3(...c.point).dot(u), new THREE.Vector3(...c.point).dot(v)))
  const hull = hull2d(flat)
  if (hull.length === 0) return null
  // 二维坐标是相对世界原点的投影；平面过 hits[0]，所以世界系点 = u·x + v·y + n·(n·hits[0])
  const lift = new THREE.Vector3(...hits[0]!.point).dot(normal)
  const points = hull.map((q) => new THREE.Vector3().addScaledVector(u, q.x).addScaledVector(v, q.y).addScaledVector(normal, lift))
  // 质心：面积质心；退化（线段 / 单点）时取顶点平均
  let area2 = 0
  let cx = 0
  let cy = 0
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!
    const b = hull[(i + 1) % hull.length]!
    const w = a.x * b.y - b.x * a.y
    area2 += w
    cx += (a.x + b.x) * w
    cy += (a.y + b.y) * w
  }
  if (Math.abs(area2) > 1e-10) {
    cx /= 3 * area2
    cy /= 3 * area2
  } else {
    cx = 0
    cy = 0
    for (const q of hull) {
      cx += q.x
      cy += q.y
    }
    cx /= hull.length
    cy /= hull.length
  }
  const centroid = new THREE.Vector3().addScaledVector(u, cx).addScaledVector(v, cy).addScaledVector(normal, lift)
  return { points, normal, centroid, u, v }
}

/**
 * 点到支撑多边形的带符号边距（米）：在多边形内为正，离边界越远越大；在外为负。
 *
 * 退化成线段或单点时，边距是「到线段 / 点的距离」的相反数。
 */
export function planarMargin(poly: SupportPolygon, p: THREE.Vector3): number {
  const q = toPlane(poly, p, new THREE.Vector2())
  const pts = poly.points.map((w) => toPlane(poly, w, new THREE.Vector2()))
  if (pts.length === 1) return -q.distanceTo(pts[0]!)
  if (pts.length === 2) {
    const a = pts[0]!
    const b = pts[1]!
    const ab = _ab.subVectors(b, a)
    const t = Math.min(1, Math.max(0, _aq.subVectors(q, a).dot(ab) / Math.max(ab.lengthSq(), 1e-18)))
    return -q.distanceTo(_aq.copy(a).addScaledVector(ab, t))
  }
  let margin = Infinity
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!
    const b = pts[(i + 1) % pts.length]!
    const ex = b.x - a.x
    const ey = b.y - a.y
    const len = Math.hypot(ex, ey)
    if (len < 1e-12) continue
    // 逆时针凸包：点在边的左侧为正
    margin = Math.min(margin, (ex * (q.y - a.y) - ey * (q.x - a.x)) / len)
  }
  return margin
}

/** 捕获点 ξ = 质心 + 质心速度 · √(h / g)：倒立摆的「落脚点」，动态平衡里要把它留在支撑面内。 */
export function capturePoint(com: THREE.Vector3, velocity: THREE.Vector3, height: number, g: number): THREE.Vector3 {
  const k = Math.sqrt(Math.max(height, 0) / g)
  return new THREE.Vector3(com.x + velocity.x * k, com.y, com.z + velocity.z * k)
}

const _d = new THREE.Vector3()
const _c = new THREE.Vector3()
const _p = new THREE.Vector3()
const _g = new THREE.Vector3()
const _ab = new THREE.Vector2()
const _aq = new THREE.Vector2()

/**
 * 把点沿重力方向投到支撑面上：静态平衡看的是重力作用线（铅垂线）落在支撑多边形的哪儿，
 * 不是沿支撑面法线投影。水平面上两者相同；斜面上差一个「高度 × 坡角」的横向偏移（1m 高的
 * 质心在 15° 坡上差 26cm，比整只脚还长），沿法线投影会把人往错误的方向判。
 */
function projectAlongGravity(poly: SupportPolygon, p: THREE.Vector3, gravity: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  out.copy(p)
  const gl = gravity.length()
  if (gl < 1e-12) return out
  _g.copy(gravity).divideScalar(gl)
  const denom = _g.dot(poly.normal)
  if (Math.abs(denom) < 1e-9) return out
  const t = (poly.points[0]!.dot(poly.normal) - p.dot(poly.normal)) / denom
  return out.addScaledVector(_g, t)
}

export interface BalanceOptions {
  /** 支撑体段名（默认双脚）。 */
  support: readonly string[]
  /**
   * 质心偏差里补进根目标的比例（0~1）。1 = 根目标直接落在「骨盆质心 + 全部偏差」上。
   * 根驱动是弹簧，等效的质心刚度 = gain × 根刚度，取太大（> 0.5）会把人偶推得来回晃。
   */
  gain: number
  /** true = 盯捕获点（动态），false = 盯质心投影（静态）。 */
  dynamic: boolean
}

export interface BalanceReading {
  /** 有没有支撑面（支撑体段与静态世界之间至少两个接触点）。 */
  supported: boolean
  /** 质心投影 / 捕获点到支撑多边形边界的带符号距离（米）；没有支撑面时为 -Infinity。 */
  margin: number
  polygon: SupportPolygon | null
  /** 全身质心（世界系）。 */
  com: THREE.Vector3
  /** 质心速度（世界系）。 */
  velocity: THREE.Vector3
  /** 捕获点（世界系）。 */
  capture: THREE.Vector3
}

/**
 * 平衡控制器：每帧调用一次 update()，它读支撑多边形与质心，把根目标朝支撑质心挪。
 *
 * 静态模式盯质心投影，动态模式盯捕获点（被人推一把时捕获点先跑出去，控制器提前把身体往回带）。
 * 根目标只是意图：根驱动是速度级的软约束，挪不挪得动由接触与摩擦说了算。
 */
export class Balancer {
  constructor(private readonly engine: Engine, private readonly options: BalanceOptions) {}

  update(): BalanceReading {
    const { engine, options } = this
    const com = engine.centerOfMass(new THREE.Vector3())
    const velocity = engine.centerOfMassVelocity(new THREE.Vector3())
    const polygon = supportPolygon(engine.contacts(), new Set(options.support))
    if (polygon === null) {
      return { supported: false, margin: -Infinity, polygon: null, com, velocity, capture: com.clone() }
    }
    const height = Math.max(0, _d.subVectors(com, polygon.centroid).dot(polygon.normal))
    const capture = capturePoint(com, velocity, height, engine.gravity.length())
    const point = options.dynamic ? capture : com
    // 边距按重力作用线投到支撑面上的落点算（斜面上铅垂线落点与法线投影不是一回事）
    projectAlongGravity(polygon, point, engine.gravity, _p)
    const margin = planarMargin(polygon, _p)
    const root = engine.rootDrive
    if (root !== null) {
      // 根目标 = 骨盆质心 + gain × 偏差（只取支撑面内的分量，法向分量保持原值：高度由腿伸多长决定）
      // 早先写成 target += gain × 偏差，这是积分器：质心跟不上时目标一路跑出去（实测 0.3 秒跑出
      // 1.5 米），根驱动再把人往那儿拽，人偶直接被甩飞。目标必须由「当前骨盆位置 + 偏差」定出来，
      // 偏差再大也只领先 gain 倍，物理推不动就推不动。
      _d.subVectors(polygon.centroid, _p)
      _d.addScaledVector(polygon.normal, -_d.dot(polygon.normal))
      const lift = root.target.dot(polygon.normal)
      root.target.copy(engine.rootBody().com(_c))
      root.target.addScaledVector(_d, options.gain)
      root.target.addScaledVector(polygon.normal, lift - root.target.dot(polygon.normal))
    }
    return { supported: true, margin, polygon, com, velocity, capture }
  }
}
