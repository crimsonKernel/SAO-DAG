# SAO公司AI任务派遣平台

SAO公司AI任务派遣平台 is a shared workspace for building and running real AI workflows. The server uses Node.js 24 built-ins, including `node:sqlite`; it has no npm application dependencies. Provider execution is real: a graph can use the Codex CLI or the OpenAI Responses API. There is no mock execution mode in this deployment.

## Requirements

- Node.js 24 for local use. The SQLite API is available through the built-in `node:sqlite` module.
- For cloud use, Linux, Docker Engine with the Compose plugin, one replica, a persistent volume, and a TLS reverse proxy in front of the app.
- A random `SAO_ACCESS_TOKEN` of at least 32 characters, plus credentials for each provider the workflows use.

## Local Windows setup

In PowerShell, from this directory:

```
Copy-Item .env.example .env
$bytes = [byte[]]::new(32)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$token = [Convert]::ToHexString($bytes).ToLowerInvariant()
$content = Get-Content .env -Raw
[IO.File]::WriteAllText((Resolve-Path .env), $content.Replace('SAO_ACCESS_TOKEN=', "SAO_ACCESS_TOKEN=$token"), [Text.UTF8Encoding]::new($false))
node --env-file-if-exists=.env server.mjs
```

常用验证命令是 `npm run check` 和 `npm test`。生产启动也可以使用 `npm start`。

运行记录页会调用受保护的 `/api/metrics` 接口，展示当前保留记录的运行总量、成功率、排队/运行平均时长，以及工作流、模板和执行器归属。界面可以按 UTC 日期筛选并导出对应 CSV；接口也支持时间窗查询，例如 `/api/metrics?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z`。指标只统计平台真实运行记录；provider 未返回的费用或 token 不会被估算。失败运行可以在运行详情中登记原因、责任人、下一步和验收证据；关闭复盘前服务端要求至少一条证据。

By default the process listens only on `127.0.0.1:8787` and stores SQLite and workspace data under `./data`. Keep `.env` private. Open `http://127.0.0.1:8787` and enter the access token when prompted.

To use a provider, place its credentials in `.env`. The OpenAI Responses provider uses `OPENAI_API_KEY`; set `SAO_OPENAI_MODEL` or enter a model on every OpenAI node. The Codex provider uses `CODEX_API_KEY` when supplied, and the configured `SAO_CODEX_BIN` (default `codex`), `SAO_CODEX_HOME`, and optional `SAO_CODEX_MODEL`. The CLI also supports its own login state in the configured Codex home. Select `openai` or `codex` on each AI execution node. Provider secrets remain server-side.

To let Codex work on an existing internal project, configure an explicit server-side allowlist. Use semicolon separated `id=absolute-path` entries, for example on Windows `SAO_PROJECT_ROOTS=repo=C:\\work\\sao;docs=D:\\team-docs`, or on Linux `SAO_PROJECT_ROOTS=repo=/srv/repos/sao;docs=/srv/docs`. The service resolves these directories at startup, rejects missing or symbolic-link roots, and exposes only the configured IDs in the workspace start node. A selected project root is persisted with the conversation workspace and becomes the Codex process working directory. In a reused workspace, an omitted project selection inherits the workspace binding; choosing `仅使用平台工作空间` writes an explicit null and clears the persisted binding for that workspace, affecting all workflows that reuse it. The selected root is resolved again before a run is enqueued. `read-only` remains the default; choose `workspace-write` on an AI node only when that task is explicitly allowed to modify the selected project.

To authenticate the Codex provider with its managed CLI home on Windows, use the same directory configured by `SAO_CODEX_HOME`. When that setting is unset, the application uses `./data/codex-home`:

```
New-Item -ItemType Directory -Force .\data\codex-home | Out-Null
$env:CODEX_HOME = (Resolve-Path .\data\codex-home).Path
codex login
codex login status
Remove-Item Env:CODEX_HOME
```

For a Compose deployment, run the login command inside the service so the credentials are written to its persistent `/data/codex` volume:

```
docker compose exec -it sao codex login
docker compose exec sao codex login status
```

The first command may require completing the authentication flow shown by the CLI. The status card in the application checks this managed Codex home. Alternatively, configure `CODEX_API_KEY` in `.env` and recreate the service.

## Linux cloud with Docker Compose

Create the secret and deployment settings first:

```
cp .env.example .env
openssl rand -hex 32
```

Set the generated value as `SAO_ACCESS_TOKEN`. Set `SAO_ORIGIN` to the exact public origin, for example `https://sao.example.com`, with no path or trailing slash. Set `SAO_SECURE_COOKIE=1`. Put the provider credentials you need in this file, restrict its permissions (for example, `chmod 600 .env`), and do not commit it.

```
chmod 600 .env
docker compose config
docker compose up -d --build
docker compose ps
```

Compose publishes the container only on host loopback at `127.0.0.1:8787`. Configure a host-level TLS proxy to forward to that address, preserve the public `Host`, and set the matching origin in `SAO_ORIGIN`. Do not expose port 8787 directly to the public network. The application accepts non-loopback binds only when an HTTPS `SAO_ORIGIN` is configured; the proxy is responsible for TLS.

For Caddy, copy `Caddyfile.example` to `Caddyfile`, replace `sao.example.com`, and reload Caddy on the host. The proxy must forward the original `Host` header and the browser origin must exactly match `SAO_ORIGIN`.

The image installs the actual `@openai/codex@0.141.0` CLI, runs as the unprivileged `node` user, includes an init process, and stores application and Codex home data in the named `sao-data` volume. It does not request privileged mode or disable the Codex sandbox.

**Qualify the cloud host before accepting production work.** The Codex Linux sandbox uses bubblewrap and Linux user namespaces. The host kernel and container runtime must permit the unprivileged user namespace operations required by bubblewrap, and the container must have the required seccomp and namespace support. Test a real Codex graph on the exact target host and inspect startup/runtime logs. A successful image build or `/healthz` response does not prove sandbox execution works. Do not solve a failed sandbox check with `privileged: true`, disabled seccomp, or a no-sandbox Codex option. Use the OpenAI Responses provider as the real execution alternative when that host cannot support the Codex sandbox; it does not execute through the Codex CLI sandbox.

Keep one application replica: SQLite uses an exclusive database lock, and workspace conversations and durable runs belong to the shared volume. Do not mount the same live database into multiple replicas.

## Authentication and health

The browser prompts once for the shared access token and keeps an HTTP-only, same-site session cookie. API clients can send `Authorization: Bearer <SAO_ACCESS_TOKEN>`. This is one shared team space and one shared access boundary, with no individual accounts, roles, per-user data isolation, or SSO. Distribute the token only to intended team members; anyone holding it can access the same workflows, templates, presets, run history, and workspaces.

`GET /healthz` is unauthenticated and returns `200` when the process is responding. It is an operational liveness check, not a provider credential or execution check.

## Workflow execution

The first workspace node starts a new app-managed conversation or selects an existing app-managed conversation workspace. Conversations and provider state belong to that application-managed workspace under the data directory. This is not a browser-selected local project directory. New Codex conversations always use the SAO-managed `SAO_CODEX_HOME`. Administrators may add external read-only history sources with `SAO_CODEX_HISTORY_ROOTS=id=absolute-path;team=absolute-path`. The browser can only browse these configured sources; importing a conversation copies its rollout into the managed home without overwriting either an existing source file or a different managed file, then binds the new workspace to the managed copy. Running a reused workspace therefore cannot write into an external history root.

Reusable templates snapshot a graph and its referenced presets. AI nodes can also reference reusable prompt presets and text skill presets. Preset text and prompts are resolved at run time, so use expressions to pass earlier results and declared inputs:

- `{{ inputs.task }}` reads the declared workflow input whose key is `task`.
- `{{ nodes.research.text }}` reads the `text` result from the upstream node with id `research`.
- `{{ nodes.research.json.title }}` reads a field from an upstream AI node configured for JSON output.
- `{{ workspace.id }}` and other workspace properties read the current workspace context.

Expressions support `inputs`, upstream `nodes`, and `workspace` roots. They are data substitution, not JavaScript evaluation. Declare inputs in the graph before referencing their keys; node references must point to upstream nodes.

## Data contract and canvas rules

Every node receives its declared workflow inputs, the workspace created or selected by the starting node, and the outputs of its completed transitive ancestors. A branch cannot inspect a sibling branch's output before the branches join. A join node waits for all direct parents, then can reference outputs from either branch. Node outputs are available as `{{ nodes.node_id }}`; text and object properties use paths such as `{{ nodes.codex.text }}` or `{{ nodes.research.json.title }}`. A value consisting of one expression preserves its JSON type, including arrays, objects, numbers, booleans, and `null`; expressions embedded in text are rendered into text.

An input node can additionally declare `config.bindings`, a JSON object whose values use the same expression syntax. The binding values are evaluated together against the node's incoming context, then published to that node and its downstream nodes as `inputs.key`. A binding from another branch is unavailable until the branches join. Declared workflow input names and binding names must be unique across the graph. This makes a join explicit and prevents results from parallel work from becoming visible nondeterministically.

The graph must contain exactly one workspace start node, with no incoming edges. Connections cannot point to themselves, repeat an existing edge, create a cycle, target the workspace start, or leave an output node. Every runnable node must be reachable from the workspace start, and a runnable graph must contain an output. AI nodes share one conversation workspace and project directory, so the runner serializes every AI node within a run in deterministic DAG scheduling order. Independent transform and input branches can still execute concurrently. The same graph planner validates saved graphs, canvas connections, and execution. Dragging a node records one undo step after actual movement; canceling the pointer gesture reverts it. Keyboard deletion, arrow movement, and undo/redo work outside form fields; zoom stays anchored to its canvas position.

Workspace content is captured at the start node and after each completed AI turn. A node sees the snapshot with the greatest runtime sequence among its transitive ancestors, so downstream nodes can read files written by an upstream AI turn while unrelated branches cannot see later conversation or file changes. At a join, the selected workspace snapshot is the most recently generated snapshot available through the join's ancestors; node results and bound inputs still follow their own explicit ancestor scope.

Codex history access is limited to session records under configured sources. Imported conversations retain their Codex thread ID and source ID and can be resumed by a Codex execution node. Session details read complete JSONL records in bounded pages, with a byte-offset cursor to continue through long transcripts without silently skipping the middle. The workspace content view combines available transcript messages, summarized tool activity, durable execution events with run/node attribution, and safely browsable text files in that app-managed workspace. It reports message/event counts, byte coverage, file scan limits, and whether a snapshot omitted content. Original Codex project files outside the app workspace are not automatically mounted into the task; copy or produce task files inside the managed workspace to expose them in the file browser. Session and file views apply bounded reads, and the file browser refuses links, paths outside the workspace root, secret-like file names, and binary previews.

`SAO_MAX_RUNS` (default `2`, range 1–16) limits simultaneously active runs. `SAO_MAX_NODES` (default `4`, range 1–16) limits parallel node execution within each run; AI nodes remain serialized within each run, while independent data nodes can run concurrently. The durable queue holds up to 200 queued runs. Runs are stored before execution; after restart, queued runs resume and formerly running runs become `interrupted`. Interrupted runs are visible in history and are not automatically replayed, avoiding accidental repeated external side effects. Start a new run to retry them.

## Backups and upgrades

The named volume is durable across container replacement, but it is not a backup. For a simple consistent offline backup, stop the single service, archive the Docker volume, then start the service again:

```
 docker compose stop sao
 docker run --rm -v sao-dag_sao-data:/data:ro -v "$PWD/backups:/backup" alpine:3.21 tar -C /data -czf /backup/sao-data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz .
 docker compose start sao
```

If the Compose project or volume name differs, substitute the actual volume shown by `docker volume ls`. Store backups encrypted and off-host with access restricted like the provider credentials. Periodically restore a backup to a separate test volume and verify workflows, templates, presets, workspaces, and run history. Stop the service before replacing its live database from a backup.

Build and update with `docker compose up -d --build`. Keep the existing volume; back it up before upgrades. Review application changes and test provider execution on the target host after updates. Inspect `docker compose logs -f sao` for provider and sandbox failures.

## Configuration reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `SAO_HOST` | `127.0.0.1` | Bind address; Compose sets `0.0.0.0` inside the container. |
| `SAO_PORT` | `8787` | HTTP listen port. |
| `SAO_DATA_DIR` | `./data` | SQLite database, workspace files, and Codex home parent. |
| `SAO_ACCESS_TOKEN` | required | 32–256 non-whitespace characters; use a random secret. |
| `SAO_SECURE_COOKIE` | `0` | Set to `1` behind HTTPS; cloud requires it with `SAO_ORIGIN`. |
| `SAO_ORIGIN` | unset | Exact public HTTPS origin, no trailing slash; required for non-loopback bind. |
| `SAO_MAX_RUNS` | `2` | Active run limit, 1–16. |
| `SAO_MAX_NODES` | `4` | Parallel node limit per run, 1–16. |
| `OPENAI_API_KEY` | unset | OpenAI Responses API credential. |
| `SAO_OPENAI_MODEL` | unset | Responses model used when an OpenAI node has no node-level model; required for such nodes. |
| `CODEX_API_KEY` | unset | Optional Codex CLI API credential; CLI login state is also supported. |
| `SAO_CODEX_BIN` | `codex` | Codex CLI executable path; Compose points to the pinned image binary. |
| `SAO_CODEX_HOME` | Codex default | Codex home directory; Compose persists it at `/data/codex`. |
| `SAO_CODEX_HISTORY_ROOTS` | unset | Additional administrator configured Codex history roots, formatted as `id=absolute-path` entries separated by `;`; source IDs are exposed in the workspace start node and history library. |
| `SAO_CODEX_MODEL` | CLI default | Optional Codex model override. |
| `SAO_PROJECT_ROOTS` | unset | Semicolon separated `id=absolute-path` allowlist for existing Codex project directories. |

