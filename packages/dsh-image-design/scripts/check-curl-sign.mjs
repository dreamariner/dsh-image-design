// 卷指会不会把「掌心法向」的符号判反？
//
// 2026-11-23 实测教训：卷曲方向若自己从几何估（指尖质心 − 指根质心的垂向分量），
// 会被**拇指**带偏 ⇒ 卷到掌心背面 ⇒ host.restHandFrame 的掌向符号整个翻面
// ⇒ 求解器为凑掌心朝向把腕拧 180°（用户：「哪个人的手可以这样扭曲」）。
// 现在卷曲方向直接取宿主的掌心法向 ⇒ 符号不再翻 ✓。
//
// 用法：node --experimental-strip-types scripts/check-curl-sign.mjs

import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'
import { computeFingerCurl, applyFingerCurl } from '../src/client/mannequin/handrelax.ts'

const fx = loadRigFixture()
const { host: hostA } = createSolverHostFixture(fx)
const before = { Left: hostA.restHandFrame('Left'), Right: hostA.restHandFrame('Right') }

const field = computeFingerCurl({
  position: fx.position.array,
  vertexCount: fx.position.count,
  dominantBoneOf: (vi) => {
    let bw = 0, bj = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(vi, k)
      if (w > bw) { bw = w; bj = fx.skinIndex.getComponent(vi, k) }
    }
    return fx.boneList[bj]?.name ?? ''
  },
  boneRest: (name) => fx.bindWorld.get(name),
  palmNormalOf: (side) => hostA.restHandFrame(side).normal.clone(),
})

// 另起一个夹具，把卷指位移加到 bind 后重算静息系（= 运行时「卷指后重算」的情形）
const fx2 = loadRigFixture()
applyFingerCurl(fx2.position.array, field)
const { host: hostB } = createSolverHostFixture(fx2)
const after = { Left: hostB.restHandFrame('Left'), Right: hostB.restHandFrame('Right') }

for (const side of ['Left', 'Right']) {
  const b = before[side]
  const a = after[side]
  console.log(`${side}: 掌向点积 ${b.normal.dot(a.normal).toFixed(3)}（≈ +1 = 没翻）· 手轴点积 ${b.forward.dot(a.forward).toFixed(3)}`)
  console.log(`   前: normal(${b.normal.x.toFixed(3)},${b.normal.y.toFixed(3)},${b.normal.z.toFixed(3)})`)
  console.log(`   后: normal(${a.normal.x.toFixed(3)},${a.normal.y.toFixed(3)},${a.normal.z.toFixed(3)})`)
}
