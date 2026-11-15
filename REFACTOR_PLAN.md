# Agent Autoloop 插件化场景解耦与工作台流向透视改造方案

> **执行指引**：本方案由架构决策生成，交付给命令行 `agy`（Antigravity CLI）接管并落地实施。
> **目标仓库**：`hellowmq/agent-autoloop` (`/Users/wenmaoquan/KenProject/explore-agent-autoloop`)

---

## 一、 背景与核心问题复盘

卡兹克（KKKKhazix）的 `agent-autoloop` 是一个极简的命令行 Agent 调度中台，但在真实应用场景中存在四大痛点：
1. **业务工序硬编码**：早报、发版核验等业务逻辑直接以脚本绝对路径形式耦合在 `rules.json` 和工作台代码中。
2. **事件流向隐式、不可见**：事件驱动的触发与交接（`emits`）在后台运行，缺少直观的拓扑图，断链时排障成本高。
3. **硬件/交互任务缺乏物理门禁**：如 DisplayDJ TouchBar 修复案例，在无真机环境时 Agent 陷入多轮空转，消耗数百万 Token。
4. **ACP 协议通信偶发无文字假死**：`agy acp` 在遇到思考流分块时容易判定 `text` 为空而抛出异常。

---

## 二、 改造范围与设计架构

改造遵循三项核心原则：
* **原则 1：系统驱动（Plugin）与业务工序（Scenario Pack）严格解耦**
  * 底层 Plugin 维持四类：`source`、`agent`、`channel`、`delivery`。
  * 上层业务引入**场景包规范（Scenario Pack / Workflow）**，独立封装规则片段、输入输出事件契约与验证脚本。
* **原则 2：工作台（Workbench 3351）轻量只读流向预览**
  * 拒绝沉重的低代码画布框架，采用纯原生 SVG + CSS 渲染流水线拓扑图（DAG）。
  * 动态解析 `/v1/state` 中的 `rules`、`when`、`emits` 和关联插件，展示节点当前执行状态与关联驱动徽章。
* **原则 3：工业级门禁与底层通信稳定性加固**
  * 引入物理证据哨卡与累计配额熔断（融合 `matter-scheduler` 与 `kernel/governance.ts` 经验）。
  * 修复 `plugins/acp/bridge.ts` 中的 text boundary 误判，保证 `agy` 调用的绝对可靠。

---

## 三、 具体实施步骤清单

### 第一阶段：底座协议与通信加固 (ACP Stability)
- [ ] **目标文件**：`plugins/acp/bridge.ts`
- [ ] **任务**：
  1. 优化 `onUpdate` 中的 `boundary` 与 `text` 拼接逻辑，支持保留思考流之后的最终完整回复。
  2. 避免在 `session/prompt` 返回 `end_turn` 时因消息流微小延时误判为“没有回文字”。
- [ ] **验证**：单测覆盖 `plugins/acp` 模拟测试。

### 第二阶段：业务场景包规范化 (Scenario Pack Standard)
- [ ] **目标目录**：新增 `scenarios/` 规范目录
- [ ] **规范定义**：每个场景包含：
  - `scenario.json`: 声明元数据（名称、描述、依赖的 agent 驱动、通知通道、输入事件和产出事件）。
  - `rules.json`: 该场景的局部路由规则片段。
  - `scripts/`: 该场景执行或采集所需的辅助脚本。
- [ ] **迁移试点**：
  - 提取 `morning-brief`（早报起草 + 复核）为标准场景包。
  - 提取 `displaydj-release`（发版解包 + 签名校验 + 独立复核）为标准场景包。
- [ ] **CLI 加载支持**：
  - 在 `cli/` 或 `host/` 中支持一键合并或导入场景包规则至 `rules.json`。

### 第二阶段：工作台（Workbench）拓扑流向与插件关联预览
- [ ] **目标目录**：`workbench/` 或集成入 `host/workbench.ts`
- [ ] **后端接口增强**：
  - 在 `/v1/state` 或专用 `/api/topology` 接口中输出事件图拓扑数据（Nodes & Edges）。
  - 每个节点标注关联的 Agent 驱动类型（如 `Codex (edit)`、`Antigravity (read)`）、权限要求与通道。
- [ ] **前端渲染 (Pure SVG)**：
  - 在工作台上方或独立 Tab 提供「流水线流向透视」面板。
  - 用轻量 SVG 连线展示：`[事件源] ➔ [起草/执行规则] ➔ (交接事件) ➔ [复核规则] ➔ [通道通知]`。
  - 状态联动：运行中节点呼吸高亮，阻断/待审批节点黄色告警，完成节点绿色。

### 第四阶段：物理门禁与限流治理融合 (Evidence Gate & Quota)
- [ ] **目标文件**：`kernel/governance.ts`, `kernel/decide.ts`
- [ ] **任务**：
  1. 将外部不可篡改日志快照（Hash 校验）作为关键事项（Matter）唤醒的前提。
  2. 针对特定事项引入硬性配额（单任务最大启动次数、总执行时长上限，超时强行熔断）。
  3. 阻断即终态（Blocked is Terminal），不触发无谓重试。

---

## 四、 验收基准

1. **测试全绿**：`npm run typecheck`、`npm run format:check`、`npm run test:quick` 全部通过。
2. **ACP 零假死**：`agy acp` 在首轮输出文字时不触发无文字异常。
3. **工作台直观预览**：打开 `http://127.0.0.1:3351`，能清晰看到 `morning-brief` 和 `displaydj-release` 的完整调用链与关联插件徽章。
4. **代码无外部运行时依赖**：保持 `package.json` 零 `dependencies`。
