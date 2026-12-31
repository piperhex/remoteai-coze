# Coze 本地任务推送

智能体对话、工作流运行与恢复、知识库导入和刷新共用本地编辑器的 `/api/v1/jobs/ws`。
每个窗口按需建立一条同源 WebSocket，最后一个订阅结束时关闭连接。任务仍由原有
`POST /api` 命令启动，用户点击停止时发送一次 `job_cancel`。页面打开或任务完成后，
编辑器按需加载会话历史、文档列表等数据。

## 连接与订阅

运行时只监听本机回环地址。客户端使用编辑器页面的主机和端口，握手需携带对应的
`Origin` 和 `Host`。令牌仅放在第一条 JSON 文本消息中。握手地址禁止查询参数。

| 方向 | 消息 | 行为 |
| --- | --- | --- |
| 客户端发出 | `{"type":"authenticate","token":"<session>"}` | 在连接建立后 10 秒内认证。使用桌面会话或现有协作授权。 |
| 服务端发出 | `{"type":"ready"}` | 认证成功，可以订阅任务。 |
| 客户端发出 | `{"type":"subscribe","subscription":1,"id":"<job-id>","after":0}` | 使用连接内唯一的订阅号，并指定最后处理的事件序号。 |
| 服务端发出 | `{"type":"job","subscription":1,"id":"<job-id>","status":"running","events":[],"lastSequence":0,"result":null,"error":null}` | 首次返回当前状态。后续只在有新事件或任务结束时推送。 |
| 服务端发出 | `{"type":"error","subscription":1,"status":404,"error":"…"}` | 错误码沿用本地 API。认证和协议错误的订阅号为 `null`，连接随后关闭。 |
| 客户端发出 | `{"type":"unsubscribe","subscription":1}` | 停止接收该订阅，任务可继续执行。 |

单条连接可同时订阅 16 个任务。每页最多 256 条事件，每条包含 `sequence` 和 `event`。
服务端自动连续推送积压页面，最后一页才发送 `completed`、`failed` 或 `cancelled`。
处于等待交互状态的工作流会在 `result.status` 中返回 `paused`。
协作授权在订阅前和每页发送前都会检查是否有效、是否拥有该任务。

断线后客户端退避重连，使用最后处理的 `sequence` 续订。重复事件只处理一次，发现缺口
会重新连接。连续 8 次重试仍失败时显示错误。知识库会保留原导入任务，点击「查看进度」
可从上次收到的事件继续订阅，也可直接取消。确认任务结束或不存在前，不会启动新的导入。
运行时重启会清空内存中的任务日志。
旧编辑器仍可使用原有 `job_status` 命令，新编辑器需要与提供该 WebSocket 的本地运行时
一起分发，不会切换到定时查询。桌面启动协议、MCP 和外部工具端口均沿用现有约定。

## 本地验证

运行 `cargo test --locked --lib server::job_socket` 验证真实握手、权限隔离、撤销、
分页、重连、取消和旧接口兼容。按照[浏览器测试说明](browser-tests.md)准备内置 Chromium，
执行 `npm run build`、`npm run prepare:model` 和 `cargo build --locked`，再运行
`node scripts/test-job-runtime.mjs`。脚本使用临时工作区、本地模型响应样例和真实离线向量模型，
验证聊天中途断线续传、停止、工作流和知识库导入，并将截图和不含凭据的请求记录保存到
`.codex-tmp/job-runtime/`。
