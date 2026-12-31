# 岗位任务与流转 · dsh-position-tasks

在 [dsh-position](https://github.com/elfgzp/dsh-position) 的岗位会话上，按项目和原单生成下一步工作。宿主通过 Cordis 使用 `positionTasks` v1。默认加载只注册接口。接入流转后，插件将岗位处理结论保存在本机 SQLite，原单、业务写权、预算和验收仍由原系统管理。

## 一张卡怎样走

每张原卡保留执行岗 `role`，当前需处理的岗位记作 `reviewRole`。例如研发在执行中遇到技术分歧，原系统提交一版 `blocked` 原卡，原因是 `advisor`。

```mermaid
flowchart LR
  A[研发遇阻] --> B[顾问核对]
  B -->|已解决| C[直属主管转交结论]
  C --> D[项目经理复核恢复条件]
  D --> E[原执行岗确认收到]
  E --> F[等待原单更新与执行授权]
  B -->|仍未解决| G[直属主管]
  G -->|逐级上报| H[项目经理]
  H -->|需裁决| I[总负责人]
  I -->|已有结论| D
  I -->|需本人决定| J[保留原题待答复]
```

| 原单情况 | 跟进顺序 | 结束条件 |
|---|---|---|
| 待澄清、待办无执行人、已有执行人 | 分别给产品、项目经理、原执行岗 | 补充需求、提出人选或确认待办后，等来源更新 |
| 设备、预算、依赖、技术分歧、独立复核 | 分别给运维、预算、项目经理、顾问、质量岗 | 解决后按汇报链回传，未解决继续上报 |
| 缺交付物、验收退回 | 原执行岗补件 | 等待新版本，旧回执不沿用 |
| 已交付待验收 | 独立质量岗 → 产品 → 项目经理 → 总负责人 | 全部通过仍等原系统正式验收 |
| 原会话忙碌、人工暂停、处于退避、需本人处理 | 保留原因，等待来源变化 | 不向该岗位追加工作 |
| 进行中、完成或取消 | 进行中只观察，终态退出队列 | 保留已有回执供核查 |

只有当前卡、当前阶段和已核实的会话能提交相应结论。岗位跟进不会签发写入许可、发送提示词、调用模型或改动原卡。技术人员和审批人是否为同一人，须由可信接入端另验。

## 宿主接入

使用 Node.js 22.19+ 的 22.x 或 24 以上版本。先加载岗位插件和本包。在原有 `companyResources` 提供端组合服务，再加载 [Company Roles](https://github.com/elfgzp/dsh-company/tree/main/plugins/dsh-company-roles)。每个工作区只保留一个资源提供端。部署参数、岗位目录、会话地址和回执库保存在受控环境。

```js
// company 是 openCompany() 的结果。host 是原有的资源实现。
// 每次原单、预算或岗位变化都应触发重新读取。
const flow = ctx.positionTasks.connect({
  company, host, path: privateReportPath, mode: readCurrentMode,
  projects: [{
    project: 'Demo', manager: 'Manager', leader: 'Lead',
    product: 'Product', quality: 'QA', advisor: 'Advisor',
    budget: 'Budget', device: 'Ops',
    reportsTo: { Dev: 'TechLead', TechLead: 'Manager' }
  }],
  verifyReport: verifyAuthenticatedEvidence
})
const stop = ctx.reflect.provide('companyResources', flow.resources)
```

- `host` 提供 v1 的 `roleDevice()`、`demand()` 和 `onUpdate(fn)`，可选 `attachRoleDesk`。宿主保留既有岗位、交接和忙碌记录。仅补符合条件的空缺跟进岗。接入前须核实名册、目录、设备、项目和版本。岗位名匹配 `positions.directory()`，没有直属主管时默认交项目经理。循环关系会被拒绝。
- `mode()` 仅在项目已允许岗位跟进时同步返回 `native`。每个公司实例使用单独的私有库，测试可用 `:memory:`。原单有变化时，从已有 `openCompany` 的 `onChange` 回调调用 `flow.refresh()`。不调用公司的调度刷新。到期由公司或宿主通知。
- `flow.snapshot()` 查看步骤和等待原因，`flow.demand()` 返回本插件的待核行。Roles 负责按优先级挑选空闲岗位。监听 `companyRoles.onUpdate` 与 `flow.onUpdate` 后重新核实队首。仅注册一次处理器，避免在通知中同步递归派单。
- 停用时先移除依赖服务、注销监听，再调用 `stop()` 和 `flow.close()`。不删除原会话或记录。底层 `openFlow({source,projects,path})` 只供已有独立来源的宿主使用，要求 `source.read()` 同步返回完整、可信的 `{complete:true, mode:'native', release, cards}` 和当前阶段代次，并提供 `onUpdate` 与 `verifyReport`。

### 领取与回报

```js
const ticket = await flow.offer('Demo', 'Advisor')
if (ticket) {
  // 由接入端独立核对权限、身份与原件。按 actionId 去重。
  const result = await readVerifiedResult(ticket)
  if (result) await flow.report(ticket, result)
}
```

`offer` 是复核候选，包含设备、工作区、会话、原单版本、`step`、`blockedBy`、允许的 `outcomes` 和上一处理结论 `previous`。缺少唯一空闲会话返回 null。接入端应通过原通道取回证据，传入 `{outcome, evidenceRef}` 和核验所需的其他字段。同步 `verifyReport(ticket, result)` 只有在来源、实际操作人、绑定、独立性和证据均已核实后才能返回 true。不得用聊天文本、标题、岗位名或客户端自报代替。

| 步骤 | 可提交结论 |
|---|---|
| clarify / correct | submitted |
| assign / prepare | 分别为 proposed / noted |
| assist | resolved / unresolved |
| report / return | 分别为 forward / noted |
| escalate | resolved / escalate |
| decide | resolved / decision-required |
| recheck | ready，允许再次上报时还可选 escalate |
| quality / product / manager / leader | pass / reject |

`recorded` 后下一岗位收到变化通知。`duplicate` 不重复推进。`conflict`、`rejected` 和 `stale` 需回查原件。若岗位尚未空闲或宿主重启，保留原回执并重新核对同一动作，不重派业务。运行时按公司、模板、发布版本、岗位规则、卡片版本和阶段隔离。用 `flow.history(project,id,version)` 追溯该版全部历史。只有当前票据的 `previous` 可作本轮汇报依据。终态由公司可信来源提交。

## 按项目规则流转成员回执

宿主用 `ctx.positionTasks.openMemberFlow({path,verifyReport})` 打开私有 SQLite 账本。每个公司独立保存，重启时复用同一路径。三个接口都是同步调用。

- `flow.observe(input)` 返回当前步骤、普通岗位列表、下一岗、原因、动作编号及本轮事件。相同状态重复读取不追加记录。只传当前原单及有效规则，按项目和卡号隔离。版本、阶段代次、状态、发布或规则内容变化后从第一岗重新核实。宿主每次修改规则配置时递增 `input.revision`，包括停用再启用。该值为非负安全整数，默认 0。
- `flow.report(input,receipt)` 核对当前动作、岗位和结论。先由宿主核实真实操作人、原件和证据，只有同步的 `verifyReport(input,receipt)` 精确返回 `true` 才记录。结果为 `recorded`、`duplicate`、`conflict`、`stale` 或 `rejected`。动作编号用于去重，不授予执行权。
- `flow.close()` 关闭账本。插件不发送消息、不启动任务，也不改变原单。

```js
const input = {
  release, project:'Demo', id:'T-1', version:1, epoch:1, revision:1, status:'todo',
  sourceVerified, busy, deviceReady,
  rule:{id:'delivery', name:'交付复核', kind:'feature', project:'Demo', enabled:true,
    steps:[{role:'Dev',work:'核对交付物'},{role:'QA',work:'复核结果'}],
    device:'Ops', advisor:'Advisor', manager:'Manager'}
}
const ticket = flow.observe(input)
// 收到独立核实的回调后，重新读取当前 input。保留回调原有的动作编号和岗位。
const status = flow.report(currentInput, {actionId,role,outcome,evidenceRef})
```

原单状态支持 `todo`、`blocked`、`review`。2 到 8 个普通岗位及三个异常处理岗须互异且已登记。来源未核实或会话忙碌时等待。设备不可用时转设备岗，设备恢复后继续原步骤。普通岗可通过、退回第一岗或提出争议（`pass/reject/dispute`）。顾问解决后返回原岗，未解决交经理（`resolved/unresolved`）。经理只接受 `resolved`。全员通过后等待原单更新，正式验收仍由原系统决定。

## 岗位下的跨机任务

`registerCompanyLinks(company, read)` 注册一个同步读取函数，返回注销函数。每次导航时读取当前可信快照，并核对原单、阶段订阅和执行会话。接入端先确认当前用户访问权、设备实例、主会话归属及所有附加执行会话。示例如下。

```js
const detach = ctx.positionTasks.registerCompanyLinks(company, () => ({
  complete: true, validUntil: verifiedSnapshotExpiry,
  links: [{
    project: 'Demo', role: 'Dev', id: 'A', version: 2, stageEpoch: 2,
    status: 'review', label: '核对交付',
    seat: verifiedPositionSession,
    primary: verifiedExecutionSession,
    others: verifiedAdditionalSessions
  }]
}))
```

`seat`、`primary` 和 `others` 中的元素含 `deviceId, workspaceId, sessionId`。本机设备取 `local`，远端另带当前 32 位小写十六进制 `instance`。使用岗位插件自动登记的项目与岗位 ID。仅补充明确信任的关联，无法核实、过期或有歧义时保留原列表。打开会话前仍由宿主验权。

- `navigation(view)` 供岗位插件读取。对已独立核验全量关联的来源，可用 `registerLinks(read)` 或直接调用 `sessionTree(view,links)`。同一时刻只允许一个导航提供方。
- 保留 v1 的 `groups(cards)` 与 `children(seat,cards,{deviceId,events})`。前者按项目、执行岗和负责人返回快照下标组。后者只认同机 SDK 直接父子会话，跨机关系须另有可信证据。

## 验证

`node --test` 运行单元和回归测试。设置 `COMPANY_DIR`、`POSITION_DIR` 为源码目录，`DSH_MODULES` 为含 Cordis 的 node_modules 目录，运行 `node role-integration.mjs`。它使用临时 DSH_HOME、真实插件和模拟会话，覆盖忙碌、阻塞解除、汇报、复核、原会话退回、跨机导航和终态退出。需要支持 navigation 的岗位插件。原看板分组和 Chrome 验证另外见 `integration.mjs`。

### 已有 Company 原单的只读接入

仓库的 `adapters/native.mjs` 供已有本机 Company 服务的宿主单独部署，插件包默认不启用。它从同一事务读取 `inbox_cards` 与 `company_stages`，以 `companyResources.demand()` 为范围。每次只认当前模板、原单版本、阶段订阅、可信本机设备和已核实的本机会话。项目暂停、职责不明、设备未获准或库有活动日志时，保留原有导航。跟进岗不会替换执行岗。

```js
// control 为同版 Company 的 packages/control/index.js。
// readView 返回岗位插件校验后的本机视图。
// placed 必须核实会话唯一属于该工作区且未归档。
const reader = attachNative({
  api: ctx.positionTasks, host: ctx.companyResources,
  path: nativeDb, control, readView, placed
})
const status = reader.health()
const facts = reader.receipts(project, id, version)
// 卸载时注销唯一导航提供方。
reader.close()
```

`sourceRead` 表示原单读取成功。设备资格另看 `deviceReady`。原生执行回执只读取同卡、同版本、同设备和会话的唯一尝试，按原引擎逐条校验，返回序号和类型。缺失、冲突或证据不全时返回空数组。它不签发任务，也不会把签收或工具结果算作验收。岗位处理结论仍须走上面的 `flow.report`。运行 `COMPANY_DIR=/path/to/dsh-company node --test` 可使用实际 Company 回执规则核对适配器。
