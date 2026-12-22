// issue 011：全身物理引擎（自研 XPBD）。M1 = 刚体与关节；M2 = 接触与摩擦；M3 = 平衡；
// M4 = 意图软约束（compliance）、力矩上限与舒适度场。
export {
  buildEngineModel,
  type EngineBodySpec,
  type EngineJointSpec,
  type EngineModel,
  type EngineModelInput,
  type EngineSphere,
} from './model.ts'
export {
  Engine,
  EngineBody,
  type ComfortField,
  type JointDrive,
  type RootDrive,
  readJoint,
  rotationVector,
  staticDistance,
  type ContactReading,
  type EngineJoint,
  type EngineStats,
  type JointReading,
  type StaticCollider,
} from './engine.ts'
export {
  Balancer,
  capturePoint,
  planarMargin,
  supportPolygon,
  type BalanceOptions,
  type BalanceReading,
  type SupportPolygon,
} from './balance.ts'
export {
  EnginePoseAdapter,
  buildAdapterModel,
  type EngineAdapterOptions,
  type PoseAdapterIntent,
} from './adapter.ts'
export {
  EnginePoseSolver,
  type EngineSolverOptions,
} from './engine-solver.ts'
export {
  bodyStateToPose,
  jointLocalQuat,
  poseToBodyState,
  tableQuat,
  quatTable,
  type PoseState,
  type Vec3Lite,
} from './bridge.ts'
