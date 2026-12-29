# Remote AI Coze

[简体中文](README.md) · English · [Русский](README_RU.md)

Coze is an optional local runtime for workflows, agents, knowledge bases and data tables.
Open **Coze** in the Remote AI sidebar to download and install the signed package.
Publish a resource, then type `#` in a Codex conversation in Agent Hub to select it and describe the task.

## Standalone setup

Extract the [release archive](https://github.com/piperhex/remoteai-coze/releases) and create `config.json`.
Set an absolute data directory and enter your provider URL and key. Keep this file out of version control.

```json
{
  "dataDir": "/path/to/coze-data",
  "proxyUrl": "https://provider.example/v1",
  "proxyToken": "YOUR_API_KEY"
}
```

Run `./remoteai-coze --config config.json` or `.\remoteai-coze.exe --config config.json` on Windows.
Open the `url` printed in the terminal. Press Ctrl+C to quit. The provider must support model listing
and Chat Completions. Use HTTPS for remote providers or `http://127.0.0.1:<port>/v1` for a local proxy.

## Runtime and data

- The editor listens on loopback and generates credentials at startup. Desktop integration uses
  `--serve` and `--coze-mcp=<runtime.json>`. See [job events](docs/job-stream.md) for live progress.
- Desktop stores data in `coze/data/coze.sqlite3` under the application data directory.
  Upgrades preserve the database. Backups include original documents, indexes and history.
  Restoring requires a compatible schema and invalidates existing sharing links.
- Text embeddings run locally. Images and scanned PDFs may be sent to the selected vision model.
  Canvas import rejects unsupported nodes. JavaScript, TypeScript and Python code nodes run in
  restricted environments with no arbitrary host file or network access.

## External clients

Open the published resource's external access settings, choose a scope and create a key.
The key appears once. Use `Authorization: Bearer <key>` on the configured port (default `15461`).
Use a VPN or HTTPS gateway across networks.

| Endpoint | Use |
| --- | --- |
| `/mcp` | Call `coze_list`, `coze_call` and `coze_resume` over Streamable HTTP |
| `POST /api/run` | Send `input` for workflows or tools, `message` for agents, `query` for knowledge bases |
| `POST /api/resume` | Resume a Chatflow with the same key, `run_id`, `interaction_id` and `input` |

## Development and releases

Install Node.js, npm and Rust. Run these commands from this repository's root.

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:e2e
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

See [browser testing](docs/browser-tests.md). Run `npm run prepare:model` before local embedding tests
and packaging. Align the Cargo and npm manifests, lockfiles and `runtime.json` versions before tagging.
[CI](.github/workflows/ci.yml) signs `coze-v*` releases with `COZE_SIGNING_PRIVATE_KEY`.
Update Remote AI's `shared/coze/runtime.json` after publication.
