// @dreamariner/dsh-image-design :: 素体纯函数测试（不渲染，不碰 WebGL）
//
// 覆盖：骨架装配语义（世界系欧拉 + 级联）、姿势表完整性、相机预设形状、拍摄尺寸。
// 体型形变已全部走 morph 管线（shape3 / macro-family / morph-precision / rig-follow
// 四个 spec 守），003 时代的解析形变场（shape.ts + tunes）已退役，本文件不再覆盖。
// GLB 加载与渲染在实机验收里走查（scripts/preview-body.mjs 可离线出图）。

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { BONE, JOINT_NAMES } from '../src/client/mannequin/body.ts'
import { POSES, poseJoints, normalizePose } from '../src/client/mannequin/poses.ts'
import { JOINT_BONES, APPLY_ORDER, bindRig, applyRigPose } from '../src/client/mannequin/rig.ts'
import { computeCameraPose, presetOrbit, SHOTS } from '../src/client/mannequin/camera.ts'
import { captureSize } from '../src/client/mannequin/capture.ts'

/** 新骨架的测试桩：局部旋转全是单位阵（与真实资产一致），角色左 = +x。 */
function stubSkeleton(): THREE.Object3D {
  const root = new THREE.Object3D()
  root.name = 'mixamorigHips'
  const mk = (name: string, parent: THREE.Object3D, p: [number, number, number]): THREE.Object3D => {
    const o = new THREE.Object3D()
    o.name = name
    o.position.set(p[0], p[1], p[2])
    parent.add(o)
    return o
  }
  // 脊柱链（y 向上）
  const spine = mk('mixamorigSpine', root, [0, 0.1, 0])
  const spine1 = mk('mixamorigSpine1', spine, [0, 0.1, 0])
  const spine2 = mk('mixamorigSpine2', spine1, [0, 0.15, 0])
  const spine3 = mk('mixamorigSpine3', spine2, [0, 0.2, 0])
  const neck = mk('mixamorigNeck', spine3, [0, 0.2, 0])
  mk('mixamorigHead', neck, [0, 0.1, 0])
  mk('mixamorigHeadTop', neck, [0, 0.12, 0])
  // 锁骨 → 上臂 → 前臂 → 手（角色左 = +x）
  for (const side of ['Left', 'Right'] as const) {
    const s = side === 'Left' ? 1 : -1
    const clav = mk(`mixamorig${side}Shoulder`, spine3, [s * 0.05, 0.05, 0])
    const arm = mk(`mixamorig${side}Arm`, clav, [s * 0.12, 0, 0])
    const fore = mk(`mixamorig${side}ForeArm`, arm, [s * 0.25, 0, 0])
    mk(`mixamorig${side}Hand`, fore, [s * 0.22, 0, 0])
  }
  // 髋 → 大腿 → 小腿 → 脚
  for (const side of ['Left', 'Right'] as const) {
    const s = side === 'Left' ? 1 : -1
    const up = mk(`mixamorig${side}UpLeg`, root, [s * 0.1, -0.05, 0])
    const leg = mk(`mixamorig${side}Leg`, up, [0, -0.4, 0])
    const foot = mk(`mixamorig${side}Foot`, leg, [0, -0.4, 0])
    mk(`mixamorig${side}ToeBase`, foot, [0, -0.05, 0.15])
    // 趾关节（21 关节表）：五根趾骨近节挂在足骨下，大脚趾近节是关节主骨
    const big = mk(`mixamorig${side}ToeBig1`, foot, [0, -0.05, 0.13])
    mk(`mixamorig${side}ToeBig2`, big, [0, 0, 0.026])
    for (const t of ['Index', 'Middle', 'Ring', 'Pinky']) mk(`mixamorig${side}Toe${t}1`, foot, [0, -0.05, 0.13])
  }
  return root
}

/** 骨轴方向（子骨世界位置 - 本骨世界位置），归一化。 */
function boneAxis(binding: { bones: Map<string, THREE.Object3D> }, from: string, to: string): THREE.Vector3 {
  const a = binding.bones.get(from)!.getWorldPosition(new THREE.Vector3())
  const b = binding.bones.get(to)!.getWorldPosition(new THREE.Vector3())
  return b.sub(a).normalize()
}

describe('骨架装配（rig）', () => {
  it('关节表每一项都有骨骼映射且与关节名一一对应', () => {
    expect(Object.keys(JOINT_BONES).sort()).toEqual([...JOINT_NAMES].sort())
    expect(APPLY_ORDER.length).toBe(JOINT_NAMES.length)
    // 父先于子：spine 在 chest 前，chest 在手臂前
    expect(APPLY_ORDER.indexOf('spine')).toBeLessThan(APPLY_ORDER.indexOf('chest'))
    expect(APPLY_ORDER.indexOf('chest')).toBeLessThan(APPLY_ORDER.indexOf('shoulderL'))
  })

  it('手性：角色左在世界系 +x → zSign = 1', () => {
    const binding = bindRig(stubSkeleton())
    expect(binding.zSign).toBe(1)
  })

  it('级联：转肩时肘与腕跟着走（子骨随父骨新朝向）', () => {
    const root = stubSkeleton()
    const binding = bindRig(root)
    applyRigPose(binding, { shoulderL: { x: 0, y: 0, z: 0.8 } })
    root.updateMatrixWorld(true)
    const dir = boneAxis(binding, 'shoulderL', 'elbowL')
    // 绑定姿态臂轴水平 +x；绕世界 z 转 0.8 → 抬起
    expect(dir.y).toBeGreaterThan(0.5)
    expect(dir.x).toBeGreaterThan(0.4)
  })

  it('脊柱前倾：x 正把上身压向模型前方（+z）', () => {
    const root = stubSkeleton()
    const binding = bindRig(root)
    applyRigPose(binding, { spine: { x: 0.3, y: 0, z: 0 } })
    root.updateMatrixWorld(true)
    const spine = binding.bones.get('spine') as THREE.Object3D
    spine.updateWorldMatrix(true, false)
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(spine.getWorldQuaternion(new THREE.Quaternion()))
    expect(up.z).toBeGreaterThan(0.2)
  })
})

describe('姿势库', () => {
  it('8 个姿势、id 唯一、每姿势全关节表完整', () => {
    expect(POSES.length).toBe(8)
    const ids = POSES.map((p) => p.id)
    expect(new Set(ids).size).toBe(8)
    for (const pose of POSES) {
      const joints = poseJoints(pose.id)
      for (const j of JOINT_NAMES) {
        expect(joints[j], `${pose.id} 缺关节 ${j}`).toBeDefined()
      }
    }
  })

  it('a-pose 是绑定姿态：全关节零位', () => {
    // 绑定姿态本身就是 A-pose（手臂外展 43°、前倾 23°），所以 a-pose 就是全零表。
    // 「自然下垂」是 stand —— 它要同时补偿前倾（肩 x）与外展（肩 z）。
    const a = poseJoints('a-pose')
    for (const j of JOINT_NAMES) {
      expect(a[j].x, `${j}.x`).toBe(0)
      expect(a[j].y, `${j}.y`).toBe(0)
      expect(a[j].z, `${j}.z`).toBe(0)
    }
  })

  it('T-pose 双臂水平展开（肩 z = ±π/2 量级，左右镜像）', () => {
    const t = poseJoints('t-pose')
    expect(t.shoulderL.z).toBeCloseTo(-t.shoulderR.z, 8)
    expect(Math.abs(t.shoulderL.z)).toBeGreaterThan(0.6)
  })

  it('normalizePose 补全缺省关节为 0、剔除未知关节', () => {
    const n = normalizePose({ shoulderL: { x: 1, y: 2, z: 3 }, bogusJoint: { x: 9, y: 9, z: 9 } })
    expect(n.shoulderL).toEqual({ x: 1, y: 2, z: 3 })
    expect(n.kneeR).toEqual({ x: 0, y: 0, z: 0 })
    expect((n as Record<string, unknown>).bogusJoint).toBeUndefined()
  })
})

describe('相机预设', () => {
  it('景别档距离递减：全身 > 七分身 > 半身 > 特写', () => {
    expect(SHOTS.full.distanceFactor).toBeGreaterThan(SHOTS.threeQuarter.distanceFactor)
    expect(SHOTS.threeQuarter.distanceFactor).toBeGreaterThan(SHOTS.half.distanceFactor)
    expect(SHOTS.half.distanceFactor).toBeGreaterThan(SHOTS.closeup.distanceFactor)
  })

  it('方位角：正面机位在 +z（模型前方），背面 = -z，正侧 = ±x', () => {
    const front = computeCameraPose('full', presetOrbit('full', 'front', 'level'), 1.7)
    expect(front.position.z).toBeGreaterThan(0)
    const back = computeCameraPose('full', presetOrbit('full', 'back', 'level'), 1.7)
    expect(back.position.x).toBeCloseTo(0, 6)
    expect(back.position.z).toBeLessThan(0)
    const side = computeCameraPose('full', presetOrbit('full', 'side', 'level'), 1.7)
    expect(Math.abs(side.position.x)).toBeGreaterThan(0)
    expect(Math.abs(side.position.z)).toBeLessThan(1e-6)
  })

  it('仰角抬高相机高度', () => {
    const level = computeCameraPose('full', presetOrbit('full', 'front', 'level'), 1.7)
    const high = computeCameraPose('full', presetOrbit('full', 'front', 'high'), 1.7)
    expect(high.position.y).toBeGreaterThan(level.position.y)
  })

  it('注视点在模型上（y 在身高带内），相机离地不穿地', () => {
    const close = computeCameraPose('closeup', presetOrbit('closeup', 'front', 'low'), 1.7)
    expect(close.target.y).toBeGreaterThan(0.5)
    expect(close.position.y).toBeGreaterThanOrEqual(0.05)
  })

  it('距离缩放（滚轮推拉）改变相机距离', () => {
    const base = computeCameraPose('full', presetOrbit('full', 'front', 'level'), 1.7)
    const zoomIn = computeCameraPose('full', { ...presetOrbit('full', 'front', 'level'), distanceScale: 0.5 }, 1.7)
    const dist = (p: typeof base): number => Math.hypot(p.position.x, p.position.z, p.position.y - p.target.y)
    expect(dist(zoomIn)).toBeCloseTo(dist(base) * 0.5, 6)
  })
})

describe('拍摄尺寸', () => {
  it('比例换算：长边钉死，短边按比例', () => {
    expect(captureSize(1024, '1:1')).toEqual({ width: 1024, height: 1024 })
    expect(captureSize(1536, '2:3')).toEqual({ width: 1024, height: 1536 })
    expect(captureSize(1536, '3:4')).toEqual({ width: 1152, height: 1536 })
    expect(captureSize(2048, '9:16')).toEqual({ width: 1152, height: 2048 })
  })
})
