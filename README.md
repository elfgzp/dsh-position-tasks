# 个人岗位任务管理 · dsh-position-tasks

依赖 [岗位](https://github.com/elfgzp/dsh-position) 提供的 positions v1，向宿主提供 positionTasks v1。数据随一人公司的原单快照刷新。无本地任务库、定时器、派单或状态写入接口。

- `groups(cards)` 仅需 project、role、owner，返回同一项目、执行岗位、负责人的原单下标组。下标只在本次快照内有效。由一人公司看板负责筛选、状态显示和会话跳转。
- `children(seat, cards, {deviceId, events})` 返回指定岗位主会话直接派生的任务下标。由可信适配器提供当前执行岗位绑定、含设备与执行会话的原单及同一设备的 SDK 父子关系。只需 parentSessionId、childSessionId。无需传递对话或模型输出。跨设备、父会话冲突、缺少关系均不关联。不能把复核候选直接当成执行岗位。此接口尚未接入在线事件源。

宿主先加载岗位插件，再加载本包。看板须支持可选的 positionTasks 服务。缺少服务时原看板照常工作。用 `node --test` 验证分组与关联。联调见 integration.mjs 文件头。此版本没有单独的 UI。
