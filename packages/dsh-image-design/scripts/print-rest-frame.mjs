import { loadRigFixture } from '../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture } from '../tests/helpers/solver-host.ts'

const rig = loadRigFixture()
const { host } = createSolverHostFixture(rig)
for (const side of ['Left', 'Right']) {
  const f = host.restHandFrame(side)
  console.log(`${side}: forward (${f.forward.x.toFixed(3)},${f.forward.y.toFixed(3)},${f.forward.z.toFixed(3)}) normal (${f.normal.x.toFixed(3)},${f.normal.y.toFixed(3)},${f.normal.z.toFixed(3)})`)
}
