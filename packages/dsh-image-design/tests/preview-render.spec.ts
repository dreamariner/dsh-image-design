// 预览渲染（issue 010 Phase 4）：软件光栅化出 LBS | DQS 并排图，给无头环境做「目检」用。
//
// 为什么要有：切换渲染蒙皮公式（LBS / DQS）原本要求实机目检，无头环境看不到画面。这里用
// 同一份网格 / 权重 / 矫正场（各自按自己的口径烘焙）做纯 CPU 光栅化（正交相机 + z 缓冲 +
// 平面着色），把两种模式并排画出来，人可以直接看肩 / 髋 / 膝的塌陷与鼓包。
//
// 用法（默认跳过，不进 CI）：
//   MANNEQUIN_PREVIEW=1 npx vitest run tests/preview-render.spec.ts
//   可选 MANNEQUIN_PREVIEW_DIR=/some/dir（缺省 /tmp/mannequin-preview）
// 蓝 = LBS，橙 = DQS；每张图前两格是 20° 视角，后两格是 110° 侧视。
import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import * as THREE from 'three'
import { POSES, poseJoints } from '../src/client/mannequin/poses.ts'
import { applyRigPose, type RigBinding } from '../src/client/mannequin/rig.ts'
import { loadRigFixture , snapshotPoseFor } from './helpers/rig-fixture.ts'
import { accumulateCorrective, bakeCorrective, ELBOW_CORRECTIVE_SPECS, KNEE_CORRECTIVE_SPECS, type CorrectiveInput } from '../src/client/mannequin/corrective.ts'
import { skinDualQuat } from '../src/client/mannequin/dqs.ts'

const fixture = loadRigFixture()
const binding = { bones: fixture.bones, zSign: fixture.zSign } as unknown as RigBinding
const OUT = process.env.MANNEQUIN_PREVIEW_DIR ?? '/tmp/mannequin-preview'
const ENABLED = process.env.MANNEQUIN_PREVIEW !== undefined

const bindHipsPos = fixture.byName.get('mixamorigHips')!.position.clone()
const corrInput: CorrectiveInput = {
  position: Float32Array.from({ length: fixture.position.count * 3 }, (_, i) => fixture.position.array[i] as number),
  vertexCount: fixture.position.count,
  skinIndex: fixture.skinIndex,
  skinWeight: fixture.skinWeight,
  boneIndex: (name) => fixture.boneList.findIndex((b) => b.name === name),
  bindBonePos: (idx) => fixture.bindWorld.get(fixture.boneList[idx].name)?.clone() ?? new THREE.Vector3(),
  skinMatrixOf: (idx) => new THREE.Matrix4().multiplyMatrices(fixture.boneList[idx].matrixWorld, fixture.boneInverses[idx]),
  poseTo: (joints) => {
    const hips = fixture.byName.get('mixamorigHips')
    if (hips !== undefined) hips.position.copy(bindHipsPos)
    applyRigPose(binding, joints)
    fixture.root.updateMatrixWorld(true)
  },
  snapshotPose: snapshotPoseFor(fixture),
  meshIndex: fixture.index,
}
const angleCtx = { bonePos: (name: string) => fixture.byName.get(name)?.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3() }

function bindWithCorr(corr?: Map<number, THREE.Vector3>): Float32Array {
  const { position } = fixture
  const bind = new Float32Array(position.count * 3)
  for (let i = 0; i < position.count; i++) {
    const c = corr?.get(i)
    bind[i * 3] = position.getX(i) + (c?.x ?? 0)
    bind[i * 3 + 1] = position.getY(i) + (c?.y ?? 0)
    bind[i * 3 + 2] = position.getZ(i) + (c?.z ?? 0)
  }
  return bind
}

function skinLbs(joints: ReturnType<typeof poseJoints>, corr?: Map<number, THREE.Vector3>): Float32Array {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  const { skinIndex, skinWeight, boneList, boneInverses } = fixture
  const bind = bindWithCorr(corr)
  const out = new Float32Array(bind.length)
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  for (let i = 0; i < fixture.position.count; i++) {
    const px = bind[i * 3], py = bind[i * 3 + 1], pz = bind[i * 3 + 2]
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k)
      if (w === 0) continue
      const b = skinIndex.getComponent(i, k)
      const bone = boneList[b]
      if (bone === undefined) continue
      m.multiplyMatrices(bone.matrixWorld, boneInverses[b])
      v.set(px, py, pz).applyMatrix4(m)
      x += v.x * w; y += v.y * w; z += v.z * w
    }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z
  }
  return out
}

function skinDqs(joints: ReturnType<typeof poseJoints>, corr?: Map<number, THREE.Vector3>): Float32Array {
  applyRigPose(binding, joints)
  fixture.root.updateMatrixWorld(true)
  const { skinIndex, skinWeight, boneList, boneInverses, position } = fixture
  const mats = boneList.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, boneInverses[i]))
  return skinDualQuat(mats, skinIndex, skinWeight, bindWithCorr(corr), position.count)
}

// ── PNG ──
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function writePng(path: string, w: number, h: number, rgba: Uint8Array): void {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  writeFileSync(path, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0)),
  ]))
}

// ── 光栅化（正交相机 + z 缓冲 + 平面着色）──
function render(pos: Float32Array, w: number, h: number, yawDeg: number, tint: [number, number, number]): { rgba: Uint8Array; depth: Float32Array } {
  const rgba = new Uint8Array(w * h * 4)
  const depth = new Float32Array(w * h).fill(Infinity)
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = 24; rgba[i * 4 + 1] = 26; rgba[i * 4 + 2] = 32; rgba[i * 4 + 3] = 255 }
  const yaw = (yawDeg * Math.PI) / 180
  const cy = Math.cos(yaw), sy = Math.sin(yaw)
  // 相机：绕 y 轴转 yaw，看向 -z；正交投影
  const scale = h / 2.05
  const cx = 0, cyWorld = 0.92
  const proj = (x: number, y: number, z: number): [number, number, number] => {
    const rx = x * cy + z * sy
    const rz = -x * sy + z * cy
    return [w / 2 + rx * scale, h - (h / 2 + (y - cyWorld) * scale), -rz]
  }
  const light = new THREE.Vector3(0.35, 0.6, 0.72).normalize()
  const idx = fixture.index
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
  const n = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3()
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const i0 = idx[t], i1 = idx[t + 1], i2 = idx[t + 2]
    if (i0 >= fixture.bodyVertexCount || i1 >= fixture.bodyVertexCount || i2 >= fixture.bodyVertexCount) continue
    a.set(pos[i0 * 3], pos[i0 * 3 + 1], pos[i0 * 3 + 2])
    b.set(pos[i1 * 3], pos[i1 * 3 + 1], pos[i1 * 3 + 2])
    c.set(pos[i2 * 3], pos[i2 * 3 + 1], pos[i2 * 3 + 2])
    n.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a))
    if (n.lengthSq() < 1e-16) continue
    n.normalize()
    const [ax, ay, az] = proj(a.x, a.y, a.z)
    const [bx, by, bz] = proj(b.x, b.y, b.z)
    const [cx2, cy2, cz] = proj(c.x, c.y, c.z)
    // 背面剔除（相机看向 -z ⇒ 朝相机的面法线 z 分量为负）
    const nz = -(-n.x * sy + n.z * cy)
    if (nz > 0) continue
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx2)))
    const maxX = Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx2)))
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy2)))
    const maxY = Math.min(h - 1, Math.ceil(Math.max(ay, by, cy2)))
    const area = (bx - ax) * (cy2 - ay) - (cx2 - ax) * (by - ay)
    if (Math.abs(area) < 1e-9) continue
    const shade = Math.max(0.18, Math.min(1, 0.25 + 0.85 * Math.max(0, n.dot(light))))
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5, py = y + 0.5
        const w0 = ((bx - px) * (cy2 - py) - (cx2 - px) * (by - py)) / area
        const w1 = ((cx2 - px) * (ay - py) - (ax - px) * (cy2 - py)) / area
        const w2 = 1 - w0 - w1
        if (w0 < 0 || w1 < 0 || w2 < 0) continue
        const z = w0 * az + w1 * bz + w2 * cz
        const k = y * w + x
        if (z >= depth[k]) continue
        depth[k] = z
        rgba[k * 4] = Math.round(tint[0] * shade)
        rgba[k * 4 + 1] = Math.round(tint[1] * shade)
        rgba[k * 4 + 2] = Math.round(tint[2] * shade)
      }
    }
  }
  return { rgba, depth }
}

function compose(panels: { rgba: Uint8Array; w: number; h: number }[]): { w: number; h: number; rgba: Uint8Array } {
  const w = panels.reduce((acc, p) => acc + p.w, 0)
  const h = Math.max(...panels.map((p) => p.h))
  const out = new Uint8Array(w * h * 4)
  let off = 0
  for (const p of panels) {
    for (let y = 0; y < p.h; y++) {
      out.set(p.rgba.subarray(y * p.w * 4, (y + 1) * p.w * 4), y * w * 4 + off * 4)
    }
    off += p.w
  }
  return { w, h, rgba: out }
}

describe.skipIf(!ENABLED)('预览渲染（LBS | DQS）', () => {
  it('LBS | DQS 预览图', () => {
    mkdirSync(OUT, { recursive: true })
    const lbs = bakeCorrective(corrInput, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])
    const dqs = bakeCorrective({ ...corrInput, skinMode: 'dqs' }, [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS])
    const W = 420, H = 620
    for (const id of ['sit', 'run', 'hands-on-hips', 'kneel', 't-pose', 'walk']) {
      const joints = poseJoints(id)
      applyRigPose(binding, joints)
      fixture.root.updateMatrixWorld(true)
      const corrL = new Map<number, THREE.Vector3>()
      accumulateCorrective(lbs, corrL, angleCtx)
      const corrD = new Map<number, THREE.Vector3>()
      accumulateCorrective(dqs, corrD, angleCtx)
      const posL = skinLbs(joints, corrL)
      const posD = skinDqs(joints, corrD)
      const panels = [
        render(posL, W, H, 20, [120, 170, 230]),
        render(posD, W, H, 20, [230, 170, 120]),
        render(posL, W, H, 110, [120, 170, 230]),
        render(posD, W, H, 110, [230, 170, 120]),
      ].map((r) => ({ rgba: r.rgba, w: W, h: H }))
      const img = compose(panels)
      writePng(`${OUT}/${id}.png`, img.w, img.h, img.rgba)
      console.log(`[render] ${id} → ${OUT}/${id}.png（${img.w}×${img.h}；蓝 = LBS，橙 = DQS；前两个 20° 视角，后两个 110° 侧视）`)
    }
    expect(POSES.length).toBeGreaterThan(0)
  }, 600_000)
})
