import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
const rig = loadRigFixture()
const handIdx = []
for (let i = 0; i < rig.position.count; i++) {
  let bw=0,bj=0
  for (let k=0;k<4;k++){const w=rig.skinWeight.getComponent(i,k); if(w>bw){bw=w;bj=rig.skinIndex.getComponent(i,k)}}
  const n = rig.boneList[bj]?.name ?? ''
  if (/Hand$|HandEnd$/.test(n)) handIdx.push(i)
}
console.log('顶点总数', rig.position.count, '· 手部顶点', handIdx.length, '· 手部顶点号范围', Math.min(...handIdx), '~', Math.max(...handIdx))
console.log('morph 顶点范围 = 前 13380 ⇒ 手在 morph 范围内?', Math.max(...handIdx) < 13380)
