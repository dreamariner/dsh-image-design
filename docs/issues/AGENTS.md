---
type: agent-context
scope: dsh-image-design/docs/issues
version: 1.0
last-updated: 2026-12-23
---

# AGENTS.md · dsh-image-design/docs/issues

> **你是 Agent，进入这里处理本项目的 issue 跟踪任务。**
> 本文档是此目录的入口与**唯一索引**（状态真相源）；每个 issue 的正文记录背景与方案。

## 文档定位：issues 记录「过程」

本目录的文档是**需求 / 开发等迭代过程中的专项任务跟踪**：背景、方案、决策、进度、
验收结论。任务结束后成为档案，不再随代码变化而更新。「系统现在是什么样」不在这里，
看代码与 README；两者冲突时，代码代表当前事实，issue 描述当时语境。
系统现状的稳定文档在 [docs/wiki/](../wiki/index.md)。

## 目录速览

| 文件 | 用途 |
|---|---|
| `_template.md` | 新建 issue 时复制的模板 |
| `0XX-<type>-<title>.md` | 具体 issue，编号自增（三位） |
| `AGENTS.md`（本文件） | Agent 入口：规范、索引、工作流 |

**本目录只放 issue。** 验证记录、实测数据、临时分析一律并进所属 issue 的正文
（方案节或进度日志），不另立文件。

## 命名规范

```
<3位编号>-<type>-<kebab-case-标题>.md
```

- 编号：已有最大编号 +1，保留三位（001、002…）
- type：`feat`（新功能）/ `fix`（缺陷修复）/ `perf`（性能优化）/ `chore`（工程杂务）/ `refactor`（重构）/ `docs`（文档）/ `test`（测试）
- 标题：中文短句，用 `-` 连接语义片段（kebab-case 风格），例：`002-feat-导出账单页.md`
- frontmatter 必填：`id / type / title / status / priority / created / updated / assignee / related`

## status / priority 取值

| status | 含义 |
|---|---|
| `todo` | 已登记，尚未评审或未开始 |
| `in-progress` | 正在开发 |
| `review` | 开发完成，待验收或评审 |
| `done` | 验收通过，已完成 |
| `blocked` | 被外部条件阻塞（注明阻塞项） |
| `cancelled` | 主动取消（写明原因） |
| `deprecated` | 因架构或需求演进整体失效，保留档案不再执行 |
| `superseded` | 被另一个 issue 取代（`related` 指明取代者） |

| priority | 含义 |
|---|---|
| `P0` | 影响数据正确性 / 不可用 |
| `P1` | 明显影响使用体验 |
| `P2` | 优化项 |
| `P3` | 可延后处理 |

## 工作流

### 场景 1：用户给了新需求 / 发现新问题

```
1. 读 _template.md 理清字段
2. 新编号 = 已有最大编号 + 1（三位）
3. cp _template.md 0XX-<type>-<标题>.md
4. 填 frontmatter（status: todo）
5. 写正文：背景（带证据）/ 目标 / 方案 / 影响面 / 验收标准
6. 在本文件「活跃 Issue」表追加一行
7. git commit: docs(issues): 新增 0XX <type> <标题>
```

### 场景 2：更新现有 issue

```
1. 改 frontmatter（status / updated）
2. 「进度日志」末尾追加一行（YYYY-MM-DD HH:MM  user  说明）
3. 同步本文件索引表状态列
4. 同步受影响的 docs/wiki 页面与根目录 CHANGELOG.md
5. git commit: docs(issues): 更新 0XX <简述>
```

### 场景 3：问状态

```
1. 读本文件「活跃 Issue」表直接回答
2. 需要细节再读具体 issue 正文
```

## 活跃 Issue

当前无活跃 Issue。

## 已完成 Issue

| # | type | 标题 | 完成日 |
|---|---|---|---|
| 001 | feat | 图片生成面板（mmx image generate 全能力 + 结果查看对比） | 2026-11-15 |
| 002 | chore | 产出目录改隐藏目录 .image-design 并从工作区仓库忽略 | 2026-11-15 |
| 003 | feat | 素体设计参考图（3D 素体 → 姿势 → 机位 → 拍摄 → 生成参考图） | 2026-11-17 |
| 004 | feat | 精确人体素体模型（cm 级测量 + 局部雕刻 + 身体/脸/手全覆盖） | 2026-12-22 |
| 005 | feat | 物理驱动的自由姿势系统（目标 + 重力/接触 + IK 求解，支持自由摆动作） | 2026-11-18 |
| 006 | chore | 复制件升级到 0.6.1 | 2026-11-20 |
| 007 | feat | 顶栏 Tab 改侧栏导航（面板布局重构） | 2026-11-20 |
| 008 | refactor | 侧栏导航迁移 dsh-ui-cell 复制件（sidebar + sidebar-nav） | 2026-11-20 |
| 009 | refactor | 素体物理仿真度系统重构（球云碰撞 + corrective morph + 全身物理 + 解剖约束） | 2026-12-22 |
| 010 | refactor | 素体物理与生物仿真重构（骨架跟随体型 + 解剖运动学 + 全身物理 + 连续动作） | 2026-12-22 |
| 011 | feat | 全身物理引擎（刚体 + 接触 + 摩擦 + 平衡 + 意图软约束，替换目标空间补丁） | 2026-12-22 |
| 012 | refactor | 全身物理引擎约束求解性能优化（位置级接触闸门） | 2026-12-22 |
| 013 | fix | 摆放动作后素体网格撕裂（矫正层径向恢复与 DQS 逆映射） | 2026-12-22 |
| 014 | fix | 矫正层位移场跨折痕跳变（残余网格拉伸） | 2026-12-23 |
