# Remote AI Coze

简体中文 · [English](README_EN.md) · [Русский](README_RU.md)

Coze 是 Remote AI 的可选本地组件，可用来编排工作流、创建智能体、管理知识库和数据表。
在 Remote AI 侧栏打开 **Coze**，点击下载并安装签名包。创建并发布资源后，在 Agent Hub 的
Codex 对话框中输入 `#`，选择资源并说明任务。

## 独立启动

解压[发布包](https://github.com/piperhex/remoteai-coze/releases)，创建 `config.json`。
将 `dataDir` 换成本机绝对路径，填写模型服务地址和密钥。请勿提交配置文件。

```json
{
  "dataDir": "/path/to/coze-data",
  "proxyUrl": "https://provider.example/v1",
  "proxyToken": "YOUR_API_KEY"
}
```

运行 `./remoteai-coze --config config.json`，Windows 使用 `.\remoteai-coze.exe --config config.json`。
在浏览器中打开终端返回的 `url`，按 Ctrl+C 退出。服务商需支持模型列表和 Chat Completions。
远程服务使用 HTTPS，本机代理可使用 `http://127.0.0.1:<port>/v1`。

## 运行与数据

- 编辑器只监听本机回环地址，每次启动都会生成凭据。桌面集成使用 `--serve` 和 `--coze-mcp=<runtime.json>`。
  工作流、会话和导入进度使用[本地任务推送](docs/job-stream.md)。
- 桌面端数据保存在应用数据目录的 `coze/data/coze.sqlite3`。升级组件保留数据。完整备份包含原始文档、
  索引和历史。恢复需要兼容的数据库结构，会使旧分享链接失效。
- 文本向量在本机计算。图片和扫描 PDF 可能经代理发送到所选视觉模型。导入画布时会拒绝不支持的节点。
  代码节点运行受限的 JavaScript、TypeScript 或 Python，无法任意访问主机文件和网络。

## 外部调用

在已发布资源的「设置 → 外部调用」中选择访问范围，为该资源创建密钥。密钥只显示一次。
请求使用 `Authorization: Bearer <key>`。默认端口为 `15461`，跨网络访问请使用 VPN 或 HTTPS 网关。

| 入口 | 用途 |
| --- | --- |
| `/mcp` | 通过 Streamable HTTP 使用 `coze_list`、`coze_call` 和 `coze_resume` |
| `POST /api/run` | 工作流和工具传 `input`，智能体传 `message`，知识库传 `query` |
| `POST /api/resume` | 用原密钥和 `run_id`、`interaction_id`、`input` 恢复 Chatflow |

## 开发与发布

本仓库可独立构建。安装 Node.js、npm 和 Rust 后，在仓库根目录运行以下命令。

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:e2e
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

参阅[浏览器测试说明](docs/browser-tests.md)。本地向量测试和完整打包前运行 `npm run prepare:model`。
发布前同步 Cargo、npm 清单及锁文件和 `runtime.json` 的版本。
[CI](.github/workflows/ci.yml) 使用 `COZE_SIGNING_PRIVATE_KEY` 签名发布 `coze-v*` 标签。
发布完成后再更新 Remote AI 的 `shared/coze/runtime.json`。
