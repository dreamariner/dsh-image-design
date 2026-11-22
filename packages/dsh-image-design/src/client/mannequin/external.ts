// 外部碰撞体（issue 009 Phase 3b）：身体之外的静态碰撞面（椅子 / 桌面 / 墙）。
//
// 与体段碰撞云（sphere-cloud.ts，身体对身体的碰撞）的分工：
//   · 身体云 = 随姿势变形、从网格自动导出，管「身体不穿自己」；
//   · 外部盒 = 场景里作者摆的静态道具，管「身体不穿世界」。
// 盒是唯一内置形状：椅子座面/靠背、桌面、地面凸台都能用盒子拼（issue 009
// 的验收场景就是「椅子 = box collider」）。带符号距离 + 最小平移外推两个
// 原语就够接触求解用，不引入物理引擎。

import * as THREE from 'three'

/** 纯坐标三元组（与 solver 的 Vec3 同构；targets/solver 两边都能传）。 */
export interface Vec3Like { x: number; y: number; z: number }

/** 外部碰撞盒（轴对齐盒 + 绕 y 旋转）。 */
export interface ExternalBox {
  /** 盒中心（模型空间）。 */
  center: Vec3Like
  /** 半尺寸（盒局部系）。 */
  halfExtents: Vec3Like
  /** 绕 y 的旋转角（度，缺省 0）。 */
  yawDeg?: number
  /**
   * 支撑面语义：髋骨（root）允许**高于**盒顶多少（臀肉铺在座面上、髋骨在
   * 肉上方）。缺省 = 不参与根位支撑（纯阻挡体，如桌面）。
   *
   * 为什么 root 要「高于盒顶」：坐姿的接触发生在**皮肤**（臀最低点），髋骨
   * 本身悬在座面上方一个「臀落差」（臀最低点在髋骨下的距离，蒙皮拓扑决定）。
   * rootDrop 就是这个落差，由宿主量网格得出。
   */
  rootDrop?: number
}

/** 点在盒局部系下的坐标（平移 + yaw 旋转到盒系）。 */
function boxToLocal(p: Vec3Like, box: ExternalBox, out: THREE.Vector3): THREE.Vector3 {
  out.set(p.x, p.y, p.z).sub(box.center)
  const yaw = ((box.yawDeg ?? 0) * Math.PI) / 180
  if (yaw !== 0) {
    const c = Math.cos(-yaw)
    const s = Math.sin(-yaw)
    const x = out.x * c - out.z * s
    const z = out.x * s + out.z * c
    out.x = x
    out.z = z
  }
  return out
}

/** 点的 xz 是否落在盒脚印内（外扩 expand，供根位支撑判定）。 */
export function boxFootprintContains(p: Vec3Like, box: ExternalBox, expand: number): boolean {
  const local = boxToLocal(p, box, new THREE.Vector3())
  return Math.abs(local.x) <= box.halfExtents.x + expand && Math.abs(local.z) <= box.halfExtents.z + expand
}

/**
 * 点到盒的带符号距离（米）：外正内负（盒外是到最近面的距离，盒内是到最近面
 * 的负距离）。标准盒 SDF：q = |p| − h，d = ‖max(q,0)‖ + min(max(q),0)。
 */
export function boxDistance(p: THREE.Vector3, box: ExternalBox): number {
  const local = boxToLocal(p, box, new THREE.Vector3())
  const qx = Math.abs(local.x) - box.halfExtents.x
  const qy = Math.abs(local.y) - box.halfExtents.y
  const qz = Math.abs(local.z) - box.halfExtents.z
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0))
  return outside + Math.min(Math.max(qx, qy, qz), 0)
}

/**
 * 盒的最小平移外推：返回把 p 移到盒面（外留 margin）的**世界系位移向量**。
 * p 在盒外时位移为零（外面不用推）。
 *
 * 盒内的外推轴 = 穿透最浅的面（最小平移原理）：六个面的穿透深度里取最小，
 * 沿该面法向推出去。
 */
export function boxPushOut(p: THREE.Vector3, box: ExternalBox, margin: number): THREE.Vector3 {
  const out = new THREE.Vector3()
  const d = boxDistance(p, box)
  if (d >= 0) return out
  const local = boxToLocal(p, box, new THREE.Vector3())
  // 各轴的「到面的剩余距离」（负 = 在面内侧这一侧的深度）
  const depths = [
    { axis: 0, depth: box.halfExtents.x - Math.abs(local.x) },
    { axis: 1, depth: box.halfExtents.y - Math.abs(local.y) },
    { axis: 2, depth: box.halfExtents.z - Math.abs(local.z) },
  ]
  depths.sort((a, b) => a.depth - b.depth)
  const nearest = depths[0]
  const push = nearest.depth + margin
  const sign = nearest.axis === 0 ? Math.sign(local.x || 1) : nearest.axis === 1 ? Math.sign(local.y || 1) : Math.sign(local.z || 1)
  const localPush = new THREE.Vector3(
    nearest.axis === 0 ? sign * push : 0,
    nearest.axis === 1 ? sign * push : 0,
    nearest.axis === 2 ? sign * push : 0,
  )
  // 局部系转回世界系（yaw 转回去）
  const yaw = ((box.yawDeg ?? 0) * Math.PI) / 180
  if (yaw !== 0) {
    const c = Math.cos(yaw)
    const s = Math.sin(yaw)
    out.set(
      localPush.x * c - localPush.z * s,
      localPush.y,
      localPush.x * s + localPush.z * c,
    )
  } else {
    out.copy(localPush)
  }
  return out
}

/** 凸包（XZ 平面，点数 ≤ 8 的单调链）。 */
export function convexHullXZ(points: THREE.Vector3[]): THREE.Vector3[] {
  if (points.length <= 2) return points.slice()
  const sorted = points.slice().sort((a, b) => (a.x !== b.x ? a.x - b.x : a.z - b.z))
  const cross = (o: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number =>
    (a.x - o.x) * (b.z - o.z) - (a.z - o.z) * (b.x - o.x)
  const lower: THREE.Vector3[] = []
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop()
    lower.push(p)
  }
  const upper: THREE.Vector3[] = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop()
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

/**
 * 点到凸包的带符号距离（XZ 平面，米）：包内 ≥ 0（到最近边的距离），
 * 包外 < 0（到最近边的负距离）。支撑判定用它 + 容差。
 */
export function pointInHullXZ(p: THREE.Vector3, hull: THREE.Vector3[]): number {
  if (hull.length < 3) return Infinity // 支撑点不足（悬空单脚）：不成多边形，交给调用方
  let best = Infinity
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]
    const b = hull[(i + 1) % hull.length]
    // 边向量与指向 p 的向量的叉积 = 有符号面积（单调链产出逆时针包，包内为正）
    const cr = (b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x)
    const len = Math.hypot(b.x - a.x, b.z - a.z)
    if (len < 1e-9) continue
    const dist = cr / len // 包内 ≥ 0（到该边的距离）
    best = Math.min(best, dist)
  }
  return best
}
