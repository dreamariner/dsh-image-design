import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'

const ASSET_DIR = join(import.meta.dirname, '..', 'assets')
const rig = loadRigFixture()
const handIdx = []
for (let i = 0; i < rig.position.count; i++) {
  let bw=0,bj=0
  for (let k=0;k<4;k++){const w=rig.skinWeight.getComponent(i,k); if(w>bw){bw=w;bj=rig.skinIndex.getComponent(i,k)}}
  const n = rig.boneList[bj]?.name ?? ''
  if (/Hand$|HandEnd$/.test(n)) handIdx.push(i)
}
console.log('顶点总数', rig.position.count, '· 手部顶点', handIdx.length, '· 手部顶点号范围', Math.min(...handIdx), '~', Math.max(...handIdx))
// v3 起 morph 覆盖 OBJ 全量顶点（含关节立方体），所以手必然在范围内；这里改为
// 报告 manifest 记的顶点范围，资产被截回 13380 时能一眼看出来。
const manifest = JSON.parse(readFileSync(join(ASSET_DIR, 'mannequin-morphs.json'), 'utf8'))
console.log('manifest vertexCount =', manifest.vertexCount, '· bodyVertexCount =', manifest.bodyVertexCount,
  '· 手在 morph 范围内?', manifest.vertexCount >= rig.position.count)
