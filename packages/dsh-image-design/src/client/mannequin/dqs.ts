// 双四元数蒙皮（DQS）—— 评估件（issue 010 Phase 4）。
//
// 为什么先做「评估件」而不是直接改 shader：LBS 在**扭转**处会把体积压掉（糖果纸效应），
// DQS 在扭转处保体积、但在屈曲处可能鼓包；哪一个更接近真人要拿同一组姿势、同一把尺子
// （环带半径比 + 网格体积比）量出来再决定。这里只提供与 LBS 同口径的纯函数实现，
// 门禁 `tests/dqs-eval.spec.ts` 用它对拍；达标后运行时切换（three 的 SkinnedMesh 走
// `onBeforeCompile` 换蒙皮公式 + 矫正层重标）是下一步。
//
// 口径：
//   · 输入与 LBS 完全一致（骨矩阵 = boneWorld · boneInverse、同一份权重、同一份 bind 位置，
//     矫正位移同样先加在 bind 位置上）⇒ 差异只来自混合公式；
//   · 每骨一个单位双四元数 (q_r, q_d)，q_d = ½ · t ⊗ q_r；
//   · 混合前做**符号对齐**（与参考四元数点积为负就整体取反），否则相反朝向的骨会互相抵消；
//   · 归一化后变换：p' = rotate(p, q_r) + 2 · (q_d · conj(q_r)).xyz。

import * as THREE from 'three'

/** 一根骨的双四元数（实部 q_r + 对偶部 q_d）。 */
export interface DualQuat {
  /** 实部（旋转）。 */
  r: THREE.Quaternion
  /** 对偶部（平移编码）。 */
  d: THREE.Quaternion
}

/** 骨矩阵 → 单位双四元数。 */
export function dualQuatOf(matrix: THREE.Matrix4): DualQuat {
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  matrix.decompose(pos, quat, scale)
  // 对偶部：q_d = ½ · (t, 0) ⊗ q_r（手写四元数乘法：THREE.Quaternion 没有 multiplyScalar）
  const tx = pos.x, ty = pos.y, tz = pos.z
  const d = new THREE.Quaternion(
    0.5 * (tx * quat.w + ty * quat.z - tz * quat.y),
    0.5 * (-tx * quat.z + ty * quat.w + tz * quat.x),
    0.5 * (tx * quat.y - ty * quat.x + tz * quat.w),
    0.5 * (-tx * quat.x - ty * quat.y - tz * quat.z),
  )
  return { r: quat, d }
}

/**
 * 双四元数蒙皮（与 `skinPositions` 的 LBS 同输入口径）。
 *
 * @param boneMatrices 每根骨的蒙皮矩阵（boneWorld · boneInverse）
 * @param skinIndex 顶点 → 4 个骨下标
 * @param skinWeight 顶点 → 4 个权重
 * @param bindPositions 绑定姿态顶点（xyz 连续；已含矫正位移）
 * @param vertexCount 顶点数
 */
export function skinDualQuat(
  boneMatrices: readonly THREE.Matrix4[],
  skinIndex: THREE.BufferAttribute,
  skinWeight: THREE.BufferAttribute,
  bindPositions: ArrayLike<number>,
  vertexCount: number,
): Float32Array {
  const dqs = boneMatrices.map(dualQuatOf)
  const out = new Float32Array(vertexCount * 3)
  const q = new THREE.Quaternion()
  const qd = new THREE.Quaternion()
  const ref = new THREE.Quaternion()
  const conj = new THREE.Quaternion()
  const v = new THREE.Vector3()
  for (let i = 0; i < vertexCount; i++) {
    // 累加器每顶点清零（否则会带上一个顶点的和）
    q.set(0, 0, 0, 0)
    qd.set(0, 0, 0, 0)
    let has = false
    let first = true
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w === 0) continue
      const bi = skinIndex.getComponent(i, k)
      const dq = dqs[bi]
      if (dq === undefined) continue
      // 符号对齐：与第一根参与骨的实部同侧（否则相反朝向的骨会互相抵消）
      const sign = first ? 1 : (ref.dot(dq.r) < 0 ? -1 : 1)
      if (first) { ref.copy(dq.r); first = false }
      q.x += sign * w * dq.r.x
      q.y += sign * w * dq.r.y
      q.z += sign * w * dq.r.z
      q.w += sign * w * dq.r.w
      qd.x += sign * w * dq.d.x
      qd.y += sign * w * dq.d.y
      qd.z += sign * w * dq.d.z
      qd.w += sign * w * dq.d.w
      has = true
    }
    if (!has) {
      out[i * 3] = bindPositions[i * 3]
      out[i * 3 + 1] = bindPositions[i * 3 + 1]
      out[i * 3 + 2] = bindPositions[i * 3 + 2]
      continue
    }
    // 归一化（按实部模长；实部退化时退化为原位）
    const len = Math.hypot(q.x, q.y, q.z, q.w)
    if (len < 1e-12) {
      out[i * 3] = bindPositions[i * 3]
      out[i * 3 + 1] = bindPositions[i * 3 + 1]
      out[i * 3 + 2] = bindPositions[i * 3 + 2]
      continue
    }
    q.set(q.x / len, q.y / len, q.z / len, q.w / len)
    qd.set(qd.x / len, qd.y / len, qd.z / len, qd.w / len)
    // 平移 = 2 · (q_d · conj(q_r)).xyz
    conj.copy(q).invert()
    const tr = qd.clone().multiply(conj)
    v.set(bindPositions[i * 3], bindPositions[i * 3 + 1], bindPositions[i * 3 + 2])
      .applyQuaternion(q)
    out[i * 3] = v.x + 2 * tr.x
    out[i * 3 + 1] = v.y + 2 * tr.y
    out[i * 3 + 2] = v.z + 2 * tr.z
  }
  return out
}

/**
 * DQS 蒙皮的**运行时**版本（无分配内循环；位置 + 法线一起出）。
 *
 * 与 `skinDualQuat` 同口径，区别只在工程上：
 *   · 每骨双四元数一次算好（`dqs` 数组），循环里不分配对象（`skinDualQuat` 每顶点
 *     `clone()` 一次，1.9 万顶点会拖垮拖拽帧率）；
 *   · 法线按混合后的实部旋转（单位四元数旋转，权重混合后归一化）。
 *
 * @param dqs 每根骨的双四元数（`boneDualQuats` 的产物）
 * @param outPos 输出位置（xyz 连续，长度 ≥ vertexCount×3）
 * @param outNor 输出法线（可空 = 不算）
 */
export function skinDualQuatInto(
  dqs: readonly DualQuat[],
  skinIndex: { getComponent(i: number, k: number): number },
  skinWeight: { getComponent(i: number, k: number): number },
  bindPositions: ArrayLike<number>,
  bindNormals: ArrayLike<number> | null,
  vertexCount: number,
  outPos: Float32Array,
  outNor: Float32Array | null,
): void {
  for (let i = 0; i < vertexCount; i++) {
    let qx = 0, qy = 0, qz = 0, qw = 0
    let dx = 0, dy = 0, dz = 0, dw = 0
    let refX = 0, refY = 0, refZ = 0, refW = 1
    let first = true
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w === 0) continue
      const dq = dqs[skinIndex.getComponent(i, k)]
      if (dq === undefined) continue
      if (first) { refX = dq.r.x; refY = dq.r.y; refZ = dq.r.z; refW = dq.r.w; first = false }
      const sign = (refX * dq.r.x + refY * dq.r.y + refZ * dq.r.z + refW * dq.r.w) < 0 ? -1 : 1
      qx += sign * w * dq.r.x; qy += sign * w * dq.r.y; qz += sign * w * dq.r.z; qw += sign * w * dq.r.w
      dx += sign * w * dq.d.x; dy += sign * w * dq.d.y; dz += sign * w * dq.d.z; dw += sign * w * dq.d.w
    }
    const o = i * 3
    const px = bindPositions[o], py = bindPositions[o + 1], pz = bindPositions[o + 2]
    if (first) {
      outPos[o] = px; outPos[o + 1] = py; outPos[o + 2] = pz
      if (outNor !== null && bindNormals !== null) {
        outNor[o] = bindNormals[o]; outNor[o + 1] = bindNormals[o + 1]; outNor[o + 2] = bindNormals[o + 2]
      }
      continue
    }
    const len = Math.hypot(qx, qy, qz, qw)
    if (len < 1e-12) {
      outPos[o] = px; outPos[o + 1] = py; outPos[o + 2] = pz
      if (outNor !== null && bindNormals !== null) {
        outNor[o] = bindNormals[o]; outNor[o + 1] = bindNormals[o + 1]; outNor[o + 2] = bindNormals[o + 2]
      }
      continue
    }
    qx /= len; qy /= len; qz /= len; qw /= len
    dx /= len; dy /= len; dz /= len; dw /= len
    // 平移 = 2 · (q_d · conj(q_r)).xyz
    const tx = 2 * (-dw * qx + dx * qw - dy * qz + dz * qy)
    const ty = 2 * (-dw * qy + dx * qz + dy * qw - dz * qx)
    const tz = 2 * (-dw * qz - dx * qy + dy * qx + dz * qw)
    // v' = q · v · q⁻¹（单位四元数旋转）
    const rot = (vx: number, vy: number, vz: number): [number, number, number] => {
      const ix = qw * vx + qy * vz - qz * vy
      const iy = qw * vy + qz * vx - qx * vz
      const iz = qw * vz + qx * vy - qy * vx
      const iw = -qx * vx - qy * vy - qz * vz
      return [
        ix * qw + iw * -qx + iy * -qz - iz * -qy,
        iy * qw + iw * -qy + iz * -qx - ix * -qz,
        iz * qw + iw * -qz + ix * -qy - iy * -qx,
      ]
    }
    const [rx, ry, rz] = rot(px, py, pz)
    outPos[o] = rx + tx; outPos[o + 1] = ry + ty; outPos[o + 2] = rz + tz
    if (outNor !== null && bindNormals !== null) {
      const [nx, ny, nz] = rot(bindNormals[o], bindNormals[o + 1], bindNormals[o + 2])
      outNor[o] = nx; outNor[o + 1] = ny; outNor[o + 2] = nz
    }
  }
}

/** 骨矩阵数组 → 双四元数数组（每姿势一次）。 */
export function boneDualQuats(matrices: readonly THREE.Matrix4[]): DualQuat[] {
  return matrices.map(dualQuatOf)
}
