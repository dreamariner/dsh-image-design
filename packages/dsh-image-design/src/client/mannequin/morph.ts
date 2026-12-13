// morph 资产加载与解析：从外部文件（readAsset Remote）读 manifest + bin，
// 解析成可直接查询的 MorphData，供测量求解器与 GPU 叠加使用。
//
// 资产走外部文件而非内联：client 产物是单文件 CJS，运行期无可靠相对资源 URL；
// host 通过 readAsset(name) 从包目录读作 base64，client 解码成字节。

import type { MeasurementDef } from './measure.ts'

/** 单个 morph 的稀疏位移（base 顶点索引 + 分米制位移增量）。 */
export interface MorphData {
  name: string
  count: number
  /**
   * 顶点索引（OBJ 全量顶点序，0..vertexCount-1）。
   *
   * v3 起**含 helper / joint 立方体**（≥ bodyVertexCount）：关节中心 = 关节顶点组的
   * 均值，丢了它们的位移，体型一变关节枢轴就不动（issue 010 根因 1）。
   */
  indices: Uint16Array
  /** 位移增量，xyz 交错（分米）。 */
  deltas: Float32Array
}

/** manifest 中单个 morph 的元信息。 */
interface MorphMeta {
  offset: number
  count: number
  bytes: number
  /** v4：int16 量化系数（= 该 morph 最大位移 / 32767）；v1~v3 无。 */
  scale?: number
}

/** manifest 结构（与 build-mannequin-morphs.mjs 产物一致）。 */
export interface MorphManifest {
  version: number
  /** v4 起为 'i16-scaled'；v1~v3 是 f32 位移（无此字段）。 */
  encoding?: string
  sourceCommit: string
  baseMesh: string
  /** morph 顶点索引的合法上界（= OBJ 顶点数；v3 起含关节立方体）。旧档缺省。 */
  vertexCount?: number
  /** 参与渲染的顶点数（body 组）；其后是不渲染的 helper / joint 立方体。 */
  bodyVertexCount?: number
  unit: string
  byteOrder: string
  morphs: Record<string, MorphMeta>
  measurements: Array<{ name: string; target: string; morph?: string; baseCm?: number }>
  rings: Record<string, number[]>
}

/** 加载完成的全套 morph 资产。 */
export interface MorphAssets {
  manifest: MorphManifest
  data: Map<string, MorphData>
  measurements: MeasurementDef[]
}

/** base64 → 字节（浏览器 atob）。 */
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/**
 * 解析 morph bin。
 *
 * v1~v3：小端 u32 count + (u16 idx + f32 dx/dy/dz) × count
 * v4：   小端 u32 count + f32 scale + (u16 idx + i16 dx/dy/dz) × count
 *        （int16 量化，位移 = i16 × scale；每行 8 字节，体积比 f32 省 43%）
 */
export function parseMorphBin(
  bytes: Uint8Array,
  manifest: MorphManifest,
): Map<string, MorphData> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const quantized = manifest.version >= 4
  const out = new Map<string, MorphData>()
  for (const [name, meta] of Object.entries(manifest.morphs)) {
    const count = view.getUint32(meta.offset, true)
    if (count !== meta.count) {
      throw new Error(`morph ${name} 顶点数不符：manifest=${meta.count} bin=${count}`)
    }
    const indices = new Uint16Array(count)
    const deltas = new Float32Array(count * 3)
    let off = meta.offset + 4
    const scale = quantized ? view.getFloat32(off, true) : 1
    if (quantized) {
      off += 4
      if (meta.scale !== undefined && Math.abs(meta.scale - scale) > 1e-6 * Math.max(1, Math.abs(scale))) {
        throw new Error(`morph ${name} 量化系数不符：manifest=${meta.scale} bin=${scale}`)
      }
    }
    for (let i = 0; i < count; i++) {
      indices[i] = view.getUint16(off, true); off += 2
      // 越界索引会静默写丢（typed array 越界写不报错），关节立方体的位移一丢，
      // 骨架就不跟随体型 —— 这里显式炸掉，别让它悄悄退化。
      if (manifest.vertexCount !== undefined && indices[i] >= manifest.vertexCount) {
        throw new Error(`morph ${name} 顶点索引 ${indices[i]} 越界（vertexCount=${manifest.vertexCount}）`)
      }
      if (quantized) {
        deltas[i * 3] = view.getInt16(off, true) * scale; off += 2
        deltas[i * 3 + 1] = view.getInt16(off, true) * scale; off += 2
        deltas[i * 3 + 2] = view.getInt16(off, true) * scale; off += 2
      } else {
        deltas[i * 3] = view.getFloat32(off, true); off += 4
        deltas[i * 3 + 1] = view.getFloat32(off, true); off += 4
        deltas[i * 3 + 2] = view.getFloat32(off, true); off += 4
      }
    }
    out.set(name, { name, count, indices, deltas })
  }
  return out
}

/** 从 manifest 组装测量项定义（顶点环 + 名称 + 构建期实测基准）。 */
export function toMeasurementDefs(manifest: MorphManifest): MeasurementDef[] {
  return manifest.measurements.map((m) => ({
    name: m.name,
    target: m.target,
    morph: m.morph,
    ring: manifest.rings[`measure-${m.name}`] ?? [],
    baseCm: m.baseCm,
  })).filter((d) => d.ring.length > 0)
}

/**
 * 从 readAsset 的两个 base64 载入 morph 资产。
 * @param jsonBase64 manifest.json 的 base64
 * @param binBase64 morph bin 的 base64
 */
export function parseMorphAssets(jsonBase64: string, binBase64: string): MorphAssets {
  const jsonText = new TextDecoder().decode(base64ToBytes(jsonBase64))
  const manifest = JSON.parse(jsonText) as MorphManifest
  if (manifest.version < 1 || manifest.version > 4) {
    throw new Error(`未知的 morph manifest 版本：${manifest.version}`)
  }
  const data = parseMorphBin(base64ToBytes(binBase64), manifest)
  return { manifest, data, measurements: toMeasurementDefs(manifest) }
}

/** 资产文件名（readAsset 白名单用）。 */
export const MORPH_MANIFEST_FILE = 'mannequin-morphs.json'
export const MORPH_BIN_FILE = 'mannequin-morphs.bin'
export const BODY_GLB_FILE = 'mannequin-body.glb'
