---
id: 012
type: refactor
title: 全身物理引擎约束求解性能优化（位置级接触闸门）
status: done
priority: P1
labels: []
created: 2026-12-22
updated: 2026-12-22
assignee: jianan
related: [011]
---

# 012 · 全身物理引擎约束求解性能优化（位置级接触闸门）

## 背景

issue 011 收口后复跑性能门禁，`PERF_STRICT=1` 的交互拖动单帧从收口时的 14.9 到 15.7ms
漂到 16.6 到 17.8ms，连续三次超过 16.7ms 的 60fps 预算。DSH 实机验收的滑杆与片段初始帧
也有可感知的收敛延迟。

CPU 剖面（`--cpu-prof`，20 帧交互拖动）显示：

- 每帧 8 个子步，`ConstraintSystem.solve` 8 次 / 帧；
- `assemble` 约 219 次 / 帧（位置级带限位与接触 168 次、第二解 29 次、速度级 18 次），
  占单帧线程 CPU 约 65%（10.91ms / 16.9ms），其中第 ⑥ 段 Cholesky 与三角回代占大头；
- 用临时探针统计 `dropPulled`：约 178 次 / 帧，其中约 126 次是正间隙接触闸门整批被撤，
  真正穿透接触剔除约 11 次 / 帧，未剔除的收敛尝试约 40 次 / 帧。

根因：`detectContacts(false)` 把 `gap < CONTACT_MARGIN`（4mm）的全部候选接触都标成
`active = true`，正间隙的预测闸门也作为等式行进系统。正间隙行右端 `-gap` 几乎必然解出
受拉（μ < 0），随即被 `dropPulled` 整批撤掉后重解，每子步在位置级白跑 1 到 2 次稠密
Cholesky。4mm 带宽内大部分候选都是这种正间隙行。

## 目标

- `PERF_STRICT=1` 交互拖动单帧线程 CPU 回到 16.7ms 预算内并留出余量；
- 不改物理语义与接口、不降低穿透 / 落定 / 平衡 / 连续动作 / 视口对拍门禁精度。

## 方案

- `engine.ts` 顶部新增 `GATE_MARGIN = 0.001`；
- `detectContacts` 的位置级激活条件从 `true` 改为 `c.gap < GATE_MARGIN`：只有间隙小于
  1mm 的接触进位置级系统，1mm 到 4mm 的正间隙接触留在候选池（`seenContacts` 与摩擦垫
  记账不变）；速度级的预测接触条件保持 `rn.rate < 0` 不变；
- 收尾的 `detectContacts(false)` 继续兜住本轮限位 / 锚点挪动带出的残余穿透；
- 试过并否定的方向：
  1. `dropPulled` 改为一次剔除全部受拉穿透接触：性能降到 14.8 到 15.2ms，但布娃娃落地
     穿深 12.9mm（门禁 8mm）、重推不加持倾倒（margin +0.022），破坏主动集路径，撤回；
  2. Cholesky 对角预求倒数 + 索引复用：只快约 0.3ms，却让 `viewer-parity` 的 sit 对拍
     偏差 0.00115rad（门禁 1e-4），撤回。

## 影响面

- 仅引擎 `ConstraintSystem` 位置级接触激活策略；wire / 归档 / UI / 资产零改动。
- 1mm 余量覆盖 issue 011 实测限位 / 锚点单子步把体段推进的 0.3 到 0.6mm；候选检测仍
  保留 4mm 带宽，静摩擦垫与载荷记账不变。
- 不触碰确定性、无头 viewer 回归与 DQS 渲染链路。

## 验收标准

- [x] `PERF_STRICT=1 npx vitest run packages/dsh-image-design/tests/viewer-engine.spec.ts`
      通过，交互拖动单帧 CPU 实测 13.8 到 15.3ms（≤ 16.7ms）
- [x] 引擎 M1 到 M6、椅子坐、单脚、斜面、推一把、ZMP、clips、viewer-parity 门禁全绿
- [x] 全量 `npx vitest run`、`pnpm typecheck`、`pnpm build` 通过

## 依赖

- 前置 issue 011（全身物理引擎，含性能门禁与已知局限）。
- 阻塞项：无。

## 进度日志

- 2026-12-22  agent  创建（复测性能门禁超预算，定位为正间隙接触闸门空转）
- 2026-12-22  agent  **收口：位置级接触闸门激活余量收到 1mm**
  - `engine.ts` 新增 `GATE_MARGIN = 0.001`，位置级 `c.active` 改为 `c.gap < GATE_MARGIN`；
    4mm 候选池、速度级预测接触、摩擦垫与载荷记账保持不变。候选 1 到 4mm 的正间隙接触不再
    作为等式闸门进系统，省掉每子步约 126 次 / 帧的闸门空转与重复 Cholesky。
  - 实测：`PERF_STRICT=1` 交互拖动单帧 CPU 从基线 16.6 到 17.8ms 降到 13.8 到 15.3ms；
    临时探针确认 assemble 约 65% 的帧耗时热点按预期下降。
  - 门禁：`viewer-engine` 2 条、`viewer-parity` 8 条、engine M1 到 M6 / chair-sit /
    zmp-consistency / clips 核心 75 条全绿；全量 `npx vitest run` 76 个文件通过、1 个跳过
    （566 通过 4 跳过，313.49s）；`pnpm typecheck` 无错、`pnpm build` 通过。
  - 保留记录：全量首轮在高并发下 `engine-m3` 的 5s 墙钟性能门禁到过 7.46s（单独跑 3.0s，
    预算 5s），与本次改动无关；Cholesky 对角倒数优化因改变 sit 视口对拍 0.00115rad 已撤回。
  - 验收清单全勾，status 改 `done`。本轮未提交。
