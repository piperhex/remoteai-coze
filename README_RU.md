# Remote AI Coze

[简体中文](README.md) · [English](README_EN.md) · Русский

Coze — дополнительный локальный модуль Remote AI для рабочих процессов, агентов, баз знаний и таблиц.
Откройте **Coze** на боковой панели и установите подписанный пакет. Опубликуйте ресурс, введите `#`
в чате Codex в Agent Hub, выберите ресурс и опишите задачу.

## Автономный запуск

Распакуйте [архив выпуска](https://github.com/piperhex/remoteai-coze/releases) и создайте `config.json`.
Укажите абсолютный путь к данным, адрес провайдера и ключ. Храните файл вне системы контроля версий.

```json
{
  "dataDir": "/path/to/coze-data",
  "proxyUrl": "https://provider.example/v1",
  "proxyToken": "YOUR_API_KEY"
}
```

Запустите `./remoteai-coze --config config.json` или `.\remoteai-coze.exe --config config.json` в Windows.
Откройте в браузере адрес `url` из терминала. Для выхода нажмите Ctrl+C. Провайдер должен поддерживать
список моделей и Chat Completions. Для удалённого сервиса нужен HTTPS, для локального прокси
подойдёт `http://127.0.0.1:<port>/v1`.

## Работа и данные

- Редактор принимает только локальные подключения и при каждом запуске создаёт новые учётные данные.
  Для интеграции с Remote AI служат `--serve` и `--coze-mcp=<runtime.json>`.
  См. [события задач](docs/job-stream.md).
- Данные хранятся в `coze/data/coze.sqlite3` в каталоге данных приложения и сохраняются при обновлении.
  Резервная копия включает документы, индексы и историю. Для восстановления нужна совместимая схема базы.
  После восстановления старые ссылки общего доступа перестают работать.
- Текстовые векторы вычисляются локально. Изображения и сканы PDF могут передаваться выбранной модели.
  Импорт отклоняет неподдерживаемые узлы. Код JavaScript, TypeScript и Python выполняется в ограниченной
  среде без произвольного доступа к файлам и сети.

## Внешний доступ

В настройках опубликованного ресурса выберите область доступа и создайте ключ. Он отображается один раз.
Передавайте `Authorization: Bearer <key>`. Порт по умолчанию — `15461`. Для доступа из других сетей
используйте VPN или шлюз HTTPS.

| Адрес | Назначение |
| --- | --- |
| `/mcp` | Вызов `coze_list`, `coze_call` и `coze_resume` по Streamable HTTP |
| `POST /api/run` | Поле `input` для процессов и инструментов, `message` для агентов, `query` для баз знаний |
| `POST /api/resume` | Продолжение Chatflow с тем же ключом, `run_id`, `interaction_id` и `input` |

## Разработка и выпуск

Установите Node.js, npm и Rust. Выполните команды в корне репозитория.

```sh
npm ci
npm run check
npx playwright install chromium
npm run test:e2e
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

См. [тесты в браузере](docs/browser-tests.md). Перед тестами локальных векторов и сборкой пакета
выполните `npm run prepare:model`. Согласуйте версии в манифестах и файлах блокировки Cargo и npm,
а также в `runtime.json`. [CI](.github/workflows/ci.yml) подписывает выпуски `coze-v*` ключом
`COZE_SIGNING_PRIVATE_KEY`. После публикации обновите `shared/coze/runtime.json` в Remote AI.
