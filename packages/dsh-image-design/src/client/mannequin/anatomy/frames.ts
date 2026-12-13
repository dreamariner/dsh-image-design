// 解剖系：两骨链的铰链轴由**绑定姿态的 landmark** 推导（issue 010 Phase 2）。
//
// 为什么不用「固定方向」：上一轮（009）试过给肘写死铰链方向，结果合法屈曲在关节
// 局部系里横跨近 180°（walk vs sit 都是过几何门禁的预设），固定方向必然误判，
// 跪坐的肘被当成过伸压到 5°、手浮 112mm ✗。
//
// 正确做法是让铰链轴**跟着骨架走**：绑定姿态下肘本来就弯着（本骨架约 38°），
// 「上臂静息方向 × 前臂静息方向」就是折叠平面的法向 —— 它同时垂直于两根骨，
// 于是「绑定姿态 = 绕该轴屈曲 θ_bind」严格成立，铰链方向在结构上不可能偏离
// 折叠平面（Phase 2 的退出标准之一）。绑定姿态近乎伸直（膝）时退到 landmark 兜底：
// 屈曲时远端段往 flexDir 走，轴 = 上段方向 × flexDir。

import * as THREE from 'three'

/** 两骨链的解剖系（全部在绑定姿态的模型空间里）。 */
export interface ChainFrame {
  /** 近端骨轴（单位向量）。 */
  upperAxis: THREE.Vector3
  /** 远端骨轴（单位向量）。 */
  foreAxis: THREE.Vector3
  /** 铰链轴（单位向量）：绕它**正**转 = 屈曲。 */
  hinge: THREE.Vector3
  /** 绑定姿态自带的屈曲角（弧度，≥ 0）。 */
  bindFlex: number
  /** 轴的来源：绑定姿态的折叠平面 / landmark 兜底。 */
  source: 'bind' | 'landmark'
}

/** 绑定姿态屈曲角小于这个值（弧度）就认为「近乎伸直」，退到 landmark 兜底。 */
const MIN_BIND_FLEX = (5 * Math.PI) / 180

/**
 * 由绑定姿态的两根骨方向推导铰链轴。
 *
 * @param upperRestDir 近端骨静息方向（模型空间，不必归一）
 * @param foreRestDir 远端骨静息方向（模型空间，不必归一）
 * @param fallbackFlexDir 近乎伸直时的屈曲方向提示（远端段屈曲时往哪走；膝 = (0,0,−1)）
 */
export function chainFrameFromBind(
  upperRestDir: THREE.Vector3,
  foreRestDir: THREE.Vector3,
  fallbackFlexDir: THREE.Vector3,
  /**
   * 强制走 landmark 兜底（不按绑定姿态的折叠平面推）。
   *
   * 膝用（2026-12-12）：绑定姿态的膝只折 8.1°，而且**不在矢状面里**（大腿轴不竖直），
   * 于是「上段 × 下段」推出来的铰链轴是 (0.93, ±0.12, ∓0.34)，比解剖上的外侧轴歪了
   * 约 20° —— 小角度下叉积的方向噪声太大（审计器早就不用几何法向量膝，写的是
   * 「几何法向噪声大」）。按解剖给：屈曲时小腿往 −z 走，轴 = 大腿轴 × (−z)。
   */
  forceLandmark = false,
): ChainFrame {
  const u = upperRestDir.clone().normalize()
  const f = foreRestDir.clone().normalize()
  const cross = new THREE.Vector3().crossVectors(u, f)
  const sinA = cross.length()
  if (!forceLandmark && sinA > Math.sin(MIN_BIND_FLEX)) {
    return {
      upperAxis: u,
      foreAxis: f,
      hinge: cross.divideScalar(sinA),
      bindFlex: Math.atan2(sinA, u.dot(f)),
      source: 'bind',
    }
  }
  // 兜底：绕 h 正转把 u 往 flexDir 方向带 ⇒ h = u × flexDir（flexDir 需先投影到 ⟂ u）
  const flex = fallbackFlexDir.clone()
  flex.addScaledVector(u, -flex.dot(u))
  if (flex.lengthSq() < 1e-10) flex.set(0, 0, 1).addScaledVector(u, -u.z)
  flex.normalize()
  return {
    upperAxis: u,
    foreAxis: f,
    hinge: new THREE.Vector3().crossVectors(u, flex).normalize(),
    bindFlex: 0,
    source: 'landmark',
  }
}

/** 带符号夹角：a → b 绕 axis 转多少（弧度，(-π, π]）。 */
export function signedAngleAbout(a: THREE.Vector3, b: THREE.Vector3, axis: THREE.Vector3): number {
  const cross = new THREE.Vector3().crossVectors(a, b)
  const sin = cross.dot(axis)
  const cos = a.dot(b)
  return Math.atan2(sin, cos)
}
