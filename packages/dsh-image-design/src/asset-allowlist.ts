// 随包分发的资产白名单（host 侧 readAsset 的唯一放行名单）。
//
// 单列一个模块的原因有两个：
//   1) 白名单与 package.json 的 `files` 必须一一对应 —— 少一条，npm 包里就没有那个
//      文件，面板一读到就 500；而「白名单里有、files 里没有」这类缺口靠人看不出，
//      所以 tests/package-assets.spec.ts 直接拿这两个来源对拍。
//   2) 测试只 import 这个模块，不必把 cordis 插件入口（src/index.ts）拉进来。

/** 资产名（相对包内 assets/）→ MIME。 */
export const ASSET_ALLOWLIST = new Map<string, string>([
  ['mannequin-body.glb', 'model/gltf-binary'],
  ['mannequin-morphs.bin', 'application/octet-stream'],
  ['mannequin-morphs.json', 'application/json'],
  // CMU 动捕（Phase 5c）：BVH 源文件（致谢见 packages/dsh-image-design/README.md）
  ['mocap/02_01.bvh', 'text/plain'],
  ['mocap/02_03.bvh', 'text/plain'],
  ['mocap/141_16.bvh', 'text/plain'],
])
