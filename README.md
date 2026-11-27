# LocalLink Phase 1 MVP

LocalLink Phase 1 is a local-first orchestration MVP for a developer workstation. Multiple isolated LocalLink workspaces can run on the same machine. Each workspace gets its own identity, state, PM2 namespace, Docker Compose project, and dashboard port. The Node + TypeScript control plane, loopback-only HTTP dashboard, and MCP stdio server let local tools and AI agents inspect config, allocate ports, and trigger lifecycle actions from one place.

## Product goal

LocalLink's dashboard and local web server must work without any optional
extension. Users can manage their own Docker, PM2, and development services and
ports; LocalLink makes those services easy to find and operate when they provide
clear runtime metadata, environment-variable names, dependencies, health
information, and a Dockerfile or Dockerfile blueprint.

Private Edge, Identity, and Observability are optional capability layers. They
should automate local installation and derived configuration while clearly
pausing for external security decisions that only the user can make. Services
should consume generic OIDC and OpenTelemetry contracts so Pocket ID,
OpenObserve, or another compatible provider can be replaced without rewriting
the application.

Coding agents are also a first-class user. LocalLink includes an installable
agent skill that teaches agents how to discover workspace
configuration, declare services and Dockerfile blueprints, and integrate generic
OIDC and OTLP interfaces without copying secrets or coupling applications to one
provider.

See [the full product goal and capability boundaries](docs/product-goal.md).
Planned work is tracked separately in the
[future-features roadmap](docs/future-features.md) so future automation is not
confused with the current product.

## What is implemented

- Node + TypeScript backend/control plane
- Local-only HTTP dashboard server, bound to a loopback host in Phase 1
- React + TypeScript frontend in `frontend/`, built with Vite into `public/`
  - `public/` is the generated/static browser shell served by Fastify
  - `/` launcher
  - `/dashboard` dashboard
  - `/current`, `/extensions`, `/external`, `/resources` direct workspace routes
  - `/template` dashboard template surface
  - `/docs` static project documentation
  - `manifest.webmanifest` + `sw.js`
- MCP stdio workspace toolset including:
  - `read_infra_config`
  - `write_infra_config`
  - `get_available_port`
  - `execute_task`
  - `plan_extension_onboarding`
  - `apply_extension_workspace_plan`
  - `apply_private_edge_routes`
  - `reconcile_private_edge_routes`
- Infra source of truth in:
  - `.env`
  - `.env.example`
  - `docker-compose.yml`
  - `locallink.services.yml`
  - `locallink.extensions.yml`
  - `ecosystem.config.js`
- Sample topology already declared in `docker-compose.yml`, `ecosystem.config.js`, and `Taskfile.yml`
- Backend endpoints for state, config editing, port allocation, task execution, and log streaming
- Evidence-backed extension lifecycle reporting in the dashboard, `locallink extensions`, and `/api/extensions`
- Live dashboard state rehydrated from Docker, PM2, and Windows process probes on each read, with last-known browser snapshot fallback for relaunches

This repository's sample topology currently includes:

- Docker: `pocket-id` (sample identity extension, explicit `identity` profile) and `postgres`
- PM2/PWA: `LocalLink MCP Core`, `Queue Worker`, `LocalLink Dashboard UI`
- Taskfile-backed placeholders: `Windows File Indexer`, `AgentGateway Proxy`

## Install and run

### Prerequisites

- Node.js + pnpm
- Optional but required for live lifecycle control: `docker`, `pm2`, and `task`
- WSL + `tasklist.exe` if you want Windows process detection

LocalLink now runs startup diagnostics on boot and through `locallink doctor`. Missing PM2, Docker, Task, PWA assets, or Node runtime packages are surfaced with install guidance instead of failing silently. `locallink doctor` also appends the workspace foundation report; use `locallink onboard` when you only want the read-only automatic/manual/blocked/optional capability steps.

### Setup

```bash
pnpm install
cp .env.example .env
```

`.env.example` ships with these defaults:

- `LOCALLINK_WORKSPACE_ID=locallink-dev`
- `COMPOSE_PROJECT_NAME=locallink_locallink_dev`
- `PM2_HOME=.locallink/pm2`
- `LOCALLINK_BIND_HOST=127.0.0.1`
- `LOCALLINK_WEB_PORT=auto`
- `LOCALLINK_WEB_PORT_START=4010`
- `LOCALLINK_DEFAULT_PORT_START=5000`
- `LOCALLINK_ENABLE_PHASE2_ADVISOR=true`
- `LOCALLINK_PHASE2_PREFERRED_EDGE=auto`
- `POCKET_ID_APP_URL=https://pocket-id.example-tailnet.ts.net` (replace with the private Tailscale Serve issuer)
- `POCKET_ID_PORT=1411`

LocalLink resolves `PM2_HOME` to one absolute, normalized workspace path before invoking PM2. Lifecycle, status, logs, save, and resurrect operations share that value and the same daemon-initialization lock.

### Build

```bash
pnpm build
```

The build runs the React/Vite frontend first, then compiles the Node + TypeScript control plane, then copies `public/` into `dist/public`.

### Run the packaged CLI

```bash
pnpm doctor
pnpm start
```

LocalLink ships as a single CLI entrypoint in `bin/locallink.js`. Inside this repository, the pnpm scripts call that CLI for you:

```bash
node ./bin/locallink.js init
pnpm start
pnpm mcp
pnpm snapshot
pnpm doctor
node ./bin/locallink.js web --log-level debug
```

If you want the `locallink` command directly on your machine, link the package once:

```bash
pnpm add -g .
locallink web
locallink start
locallink mcp
locallink snapshot --log-level debug
locallink extensions
locallink onboard
locallink extension plan private-edge
locallink extension apply private-edge
locallink extension plan private-edge "My API"
locallink extension apply-routes private-edge "private-edge:<token-from-fresh-plan>"
locallink extension reconcile-routes private-edge "private-edge-removal:<token-from-fresh-plan>"
locallink extension reload private-edge "My API"
locallink oidc check "My API"
locallink service access "My API"
locallink access apply
```

When you launch `locallink` from another folder, it reads environment, service, extension, and runtime declarations from that current working directory.
Use `--log-level debug` or `LOCALLINK_LOG_LEVEL=debug` when you want stderr traces for startup, state discovery, HTTP requests, and runtime probe failures.

`locallink start` restores the saved PM2 process list for the current workspace and starts its declared LocalLink dashboard. PM2 service lifecycle actions save the workspace process list, so the next `locallink start` restores the latest service state. `locallink web` remains the dashboard-only command. Docker services still require Docker to be running.

While `locallink web` is running, LocalLink watches the workspace service and extension declarations. If Private Edge is already enabled, a change to a watched declaration automatically refreshes the selected routes and reloads managed Caddy/Tailscale configuration. New services remain private until their ports are explicitly added to the extension's `exposedPorts` selection.

Service definitions may declare private-edge compatibility under `integrations.privateEdge`. Set `localOrigin: true` when an upstream validates browser `Host` or `Origin` headers against its loopback origin, and set `anonymousCors: true` when browser `crossorigin` assets need an anonymous `Access-Control-Allow-Origin` response. LocalLink carries those declarations into generated Caddy routes; application-specific proxy workarounds should not be hand-authored in the workspace Caddyfile.

### Access profiles

Services can declare three independent access profiles under `integrations.access.endpoints`:

```js
integrations: {
  access: {
    endpoints: [
      { id: 'tailnet', profile: 'tailscale', adapter: 'tailscale-serve' },
      {
        id: 'domain',
        profile: 'tailscale-custom-domain',
        hostname: 'dashboard.example.com',
        adapter: 'caddy',
        dnsReady: true,
      },
      {
        id: 'home',
        profile: 'lan-mdns',
        hostname: 'dashboard.local',
        serviceType: '_locallink._tcp',
        adapter: 'caddy',
      },
    ],
  },
}
```

`tailscale` uses the existing confirmed Tailscale Serve lifecycle; Caddy is optional unless `tailscale-caddy` is selected for upstream compatibility. `tailscale-custom-domain` requires external DNS plus Caddy. `dnsReady: true` is an explicit operator attestation that the external record is in place. `lan-mdns` uses only mDNS/DNS-SD: `direct` advertises an already LAN-reachable service, while `caddy` proxies a loopback service and is therefore the only local mode that requires Caddy.

`locallink service access SERVICE` returns the normalized prerequisites and route, listener, DNS, and DNS-SD intents. `locallink access apply` validates one composed Caddyfile, replaces only the `CUSTOM DOMAIN ROUTES` and `LAN MDNS ROUTES` managed sections, and reloads the workspace-owned Caddy service. Private Edge remains in its own managed section, so applying or removing one profile does not overwrite the others. The `locallink web` process advertises ready LAN profiles and sends TTL-zero goodbye records on shutdown.

Local mDNS defaults to HTTP. A custom-domain HTTPS route still needs a certificate strategy appropriate to the private network; standard public HTTP validation generally cannot reach a tailnet-only address, so use a Caddy build/provider capable of DNS-01, a pre-provisioned certificate, or a locally trusted CA.

With the repository defaults, open the URL reported at startup or read it from
`.locallink/runtime.json`. The first workspace normally receives port 4010;
additional workspaces automatically use the next free port. Normal SIGINT or
SIGTERM shutdown removes that workspace’s runtime record; the next LocalLink
command also removes a record whose process is no longer alive. Typical routes
are:

- `http://127.0.0.1:4010/` - launcher
- `http://127.0.0.1:4010/dashboard` - dashboard
- `http://127.0.0.1:4010/current` - current workspace
- `http://127.0.0.1:4010/extensions` - extensions workspace
- `http://127.0.0.1:4010/resources` - resources workspace
- `http://127.0.0.1:4010/template` - dashboard template surface
- `http://127.0.0.1:4010/docs` - static project documentation

For a deeper implementation and operations guide, open [docs/index.html](docs/index.html) directly or use the dashboard docs route after starting the web server. See [docs/future-features.md](docs/future-features.md) for the prioritized roadmap and its completion criteria.

### Private Pocket ID application SSO

Pocket ID is an installable application-identity extension. A newly initialized workspace remains extension-free until the operator chooses Identity. Tailscale remains the network gate with its existing login provider; Pocket ID supplies passkey-backed OIDC sessions to internal applications after the user joins the tailnet.

```bash
locallink extension plan identity
locallink extension apply identity

# The resulting plan includes Pocket ID's fresh, reviewed Private Edge token.
locallink extension apply-routes private-edge "<token-from-plan>"
```

The apply command adds a loopback-only Pocket ID v2 service, persistent `/app/data` volume, built-in healthcheck, safe defaults, and explicit Private Edge selection. New workspaces receive a mode-`0600` encryption key under `.locallink/secrets`; an existing environment key is preserved and never rotated automatically. LocalLink derives `POCKET_ID_APP_URL` from the deterministic private route, starts and checks the service, and leaves route confirmation, the first administrator/passkey, and per-application OIDC clients as explicit user decisions.

Use [the private Pocket ID + Tailscale setup guide](docs/pocket-id-tailscale.html) for the remaining administrator and OIDC steps. Client IDs, client secrets, encryption keys, and real issuer domains belong in local secret management—not committed templates. Applications without native OIDC can use an OIDC-aware proxy documented by Pocket ID.

### OpenObserve observability

OpenObserve is an installable observability extension with conservative adoption for existing data:

```bash
locallink extension plan observability
locallink extension apply observability

# Only when the plan returns a fresh Private Edge confirmation token:
locallink extension apply-routes private-edge "<token-from-plan>"
```

For a new workspace, LocalLink chooses available loopback ports, installs the official OpenObserve OSS image and OpenTelemetry Collector image, creates persistent storage, generates local root credentials, starts both containers, and verifies OpenObserve `/healthz`, authenticated API access, the collector configuration, and its health endpoint. Existing OpenObserve images, volumes, credentials, organizations, streams, and matching Tailscale+Caddy routes are preserved and adopted.

Applications send standard OTLP to the workspace collector:

```dotenv
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:<workspace-http-port>
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_SERVICE_NAME=<application-name>
```

LocalLink writes the first two values to the workspace `.env`; each application owns its distinct service name and instrumentation. The generated `.locallink/otel-collector.yaml` forwards logs, metrics, and traces to OpenObserve. It contains environment references but no credential value: Docker injects the derived authorization into the collector at runtime. Apply sends a timestamped OTLP canary through the same receiver and requires it to appear in the configured OpenObserve stream; a non-secret verification timestamp is recorded locally. OTLP receiver and health ports remain loopback-only and are never selected for Private Edge; only the OpenObserve UI is privately published.

Docker applications must map `${LOCALLINK_OTEL_DOCKER_ENDPOINT}` into their own `OTEL_EXPORTER_OTLP_ENDPOINT`; `127.0.0.1` inside an application container is not the collector. LocalLink derives the Compose endpoint from the workspace collector service name.

If an existing password no longer authenticates or its data is not persistent, LocalLink stops for an explicit recovery or migration decision. It never silently resets the root account, replaces the volume, or treats a reinstall as login recovery. See [the OpenObserve and OTLP operations guide](docs/openobserve.html).

LocalLink's Dashboard, reverse proxy, Tailscale edge, Pocket ID, and observability capabilities are explained in [the out-of-box extension guide](docs/extensions.html). Workspace capability declarations live in `locallink.extensions.yml`; runtime services and secrets remain separately explicit. Extensions are optional: a workspace that enables none of them still retains the dashboard, service discovery, runtime state, ports, logs, and lifecycle controls.

Private Edge service exposure is opt-in per workspace. LocalLink records selected service ports in the network-edge declaration and only associates Tailscale routes or dashboard edge URLs with those selected ports.
The read-only onboarding plan also derives workspace-specific HTTPS listeners, compares them with live Tailscale Serve routes, and returns exact apply and rollback argument arrays. By default the listener range is derived from the stable workspace ID so separate LocalLink workspaces do not intentionally share a machine-wide port. Set `LOCALLINK_PRIVATE_EDGE_PORT_START` to pin the first listener for a workspace; LocalLink blocks a generated route when that listener is already occupied instead of replacing it. The plan itself remains read-only; route mutation requires its fresh confirmation token and uses verified apply or reconciliation endpoints.
Private Edge declarations name their route adapter explicitly. `adapter: tailscale-serve` supports the complete confirmed apply and reconciliation lifecycle. `adapter: tailscale-caddy` supports Docker Caddy services that mount `/etc/caddy/Caddyfile` from inside the active workspace. When Caddy uses `network_mode: service:<tailscale-service>` and that Tailscale service has a workspace-mounted `TS_SERVE_CONFIG`, LocalLink automatically routes status and mutation commands through `docker compose exec`, persists both original configuration files, and owns their lifecycle as one transaction. In this shared-sidecar topology, generated proxy listeners bind the shared container network namespace and are not published through Docker. A Docker Caddy service using `network_mode: host` can instead pair with a connected host Tailscale CLI and retains loopback-only proxy listeners. Other network layouts are blocked because Tailscale could not safely reach Caddy’s generated listeners. LocalLink can start stopped Caddy and Tailscale services, write the Caddy managed block and Serve JSON, verify live routes, reconcile deselected services, restore both files and running states on failure, and stop only services it started. A directory mount for the Tailscale config is recommended so containerboot can observe atomic file replacement; an existing workspace-local file bind is also supported because LocalLink applies the matching live commands and keeps the file correct for restart. Host-installed Caddy is detection-only and is intentionally never treated as an automated runtime. Adapter identity is recorded in plans, confirmation tokens, configuration backups, and local ownership state; unknown adapters are rejected before command generation.

For native Docker Engine shared-sidecar Caddy, declare `extra_hosts: ["host.docker.internal:host-gateway"]` on the Caddy service; Docker Desktop supplies this alias automatically.

### Hosted apps

Register existing external apps in `locallink.extensions.yml`. A
`hosted-provider` extension selects the provider adapter, and each
`hostedApps` entry adds one app to Services and Connections. An app can
reference several provider resources, such as a Pages frontend and a Worker
API, or a ChatGPT Site and its Cloudflare DNS record. Start with the
[example manifest](examples/hosted-apps/locallink.extensions.yml).

- Cloudflare reads recent Worker or Pages deployments and DNS record presence.
  Set the extension's token environment variable in the workspace `.env`.
  Scope the token to the accounts and zones involved, with
  Workers Scripts Read, Pages Read, or DNS Read as needed. Use the full deployed
  script name for a Worker environment. Its `environment` is a display label.
- ChatGPT Sites records the published URL and project ID. Add `manageUrl` for a
  direct link to the provider UI. Site deployments are managed in ChatGPT.
- Set `probe: true` to run a credential-free HEAD request against the app's
  HTTPS URL on port 443. LocalLink reports sign-in responses and redirects
  separately and leaves redirects unfollowed. Probe results describe what the
  LocalLink host can reach. The optional `access` field describes intended access.

The inventory is read-only and also available through `GET /api/hosted-apps` and
the `read_hosted_apps` MCP tool.

The dashboard end-to-end tests use Chromium and a temporary workspace. The
Cloudflare responses are fixtures, so the tests run without provider credentials.

```sh
pnpm exec playwright install chromium
pnpm build
pnpm test:e2e
```

### Run the MCP server directly

```bash
pnpm mcp
```

This starts the LocalLink MCP server on stdio for an MCP-capable client.

### Scaffold a new workspace

```bash
locallink init
locallink init my-local-infra
```

`locallink init` creates:

- `.env`
- `.env.example`
- `.gitignore`
- `Taskfile.yml`
- `docker-compose.yml`
- `locallink.extensions.yml`
- `ecosystem.config.js`
- `mcp-registry.json`
- `AGENTS.md`
- `README.md` or `README.locallink.md` if a README already exists

The generated starter is extension-free: it includes the dashboard declaration, isolated Docker/PM2 namespaces, automatic dashboard port selection, the Dockerfile blueprint convention, optional service metadata fields, the Phase 2 advisor toggle, and the agent guardrails file. Private Edge, identity, and observability capabilities can be added later per workspace.

### Inject or install the coding-agent skill

```bash
# Inject the skill into this workspace (recommended for project collaborators)
locallink skill inject

# Default Codex home: ${CODEX_HOME:-~/.codex}/skills
locallink skill install

# Generic agent home: ${AGENTS_HOME:-~/.agents}/skills
locallink skill install --target agents

# Keep the skill inside this workspace
locallink skill install --target workspace
```

`locallink skill inject` writes the bundled skill to `.agents/skills/locallink-workspace` in the current workspace so compatible coding agents can discover the project-specific instructions. It is the workspace-first equivalent of `locallink skill install --target workspace`.

LocalLink-managed copies update idempotently by content digest. If an unowned `locallink-workspace` skill already exists, installation stops without changing it. `--force` explicitly moves that directory to a timestamped backup before installing the bundled version.

For a declared application, print one read-only integration view:

```bash
locallink service contract example-api
```

The contract joins its Private Edge route, generic OIDC registration values,
and topology-correct OpenTelemetry settings. It includes secret key names and
configured/not-configured booleans, never credential values. Application
integrations remain opt-in through service metadata.

### Dev/test helpers

```bash
pnpm dev
pnpm dev:frontend
pnpm dev:mcp
pnpm test
```

## HTTP API

All dashboard APIs are local-only and served from the same process as the UI.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/state` | Rebuilds the current dashboard snapshot from external runtime managers: services, ports, PWA status, logs, and constraints. |
| `GET` | `/api/hosted-apps` | Returns declared hosted apps, endpoint observations, and read-only provider status. |
| `GET` | `/api/extensions` | Separates available capabilities, workspace declarations, host installation, manual onboarding, configuration, and runtime health. |
| `GET` | `/api/onboarding` | Consolidates core readiness plus automatic, manual, blocked, and optional foundation onboarding work. |
| `GET` | `/api/services/:selector/contract` | Returns the selected service’s secret-free Private Edge, OIDC, and OpenTelemetry integration contract. |
| `GET` | `/api/services/:selector/oidc-check` | Returns the canonical OIDC issuer, public callback, proxy-boundary check, environment key names, and coding-agent instructions without secrets. |
| `POST` | `/api/extensions/plan` | Preview workspace-owned Private Edge, Identity, or Observability changes and user-owned security checkpoints without writing files. |
| `POST` | `/api/extensions/apply` | Idempotently apply a Private Edge selection, install/configure Pocket ID, or install/adopt OpenObserve while preserving existing secrets, data, and edge selections. |
| `POST` | `/api/extensions/reload` | Refresh the selected Private Edge services, regenerate managed Caddy/Tailscale configuration, and apply routes when runtime prerequisites are ready. |
| `POST` | `/api/extensions/routes/apply` | Apply a freshly confirmed Tailscale Serve route plan, verify every selected route, record workspace ownership, and roll back newly created routes on failure. |
| `POST` | `/api/extensions/routes/reconcile` | Remove only deselected listeners that still match LocalLink ownership, forget stale ownership safely, verify the result, and restore earlier removals if the attempt fails. |
| `GET` | `/api/configs` | Returns the raw infra files plus the derived service list. |
| `POST` | `/api/configs` | Writes one infra file using full `content` or a structured `patch`. |
| `POST` | `/api/ports/next` | Returns the next free local port, optionally starting from a supplied number. |
| `POST` | `/api/tasks` | Executes a lifecycle action for a declared service and returns the result plus a fresh snapshot. |
| `POST` | `/api/pm2/workspace` | Saves or resurrects the isolated workspace PM2 process list. |
| `GET` | `/api/processes/:pid` | Inspect one local process with CPU, RAM, uptime, parent PID, and full command. |
| `GET` | `/api/processes/:pid/termination-review` | Review process identity, parent/child relationships, and open bindings before termination. |
| `POST` | `/api/processes/:pid/terminate` | Send `SIGTERM` or `SIGKILL` to a selected local process, then refresh the dashboard snapshot. |
| `GET` | `/api/workspace/settings` | Read persisted extension preferences, temporary runtime plans, version queues, and port reservations. |
| `PATCH` | `/api/workspace/settings` | Persist extension preferences for the current workspace. |
| `POST` | `/api/workspace/runtimes` | Persist a temporary runtime plan without claiming that it has been launched. |
| `POST` | `/api/workspace/updates` | Queue a version update plan. |
| `DELETE` | `/api/workspace/updates/:id` | Cancel a queued version update plan. |
| `POST` | `/api/ports/reservations` | Bind and persist a loopback port reservation. |
| `DELETE` | `/api/ports/reservations/:id` | Release a port reservation. |
| `GET` | `/api/logs/stream` | Server-sent events stream of lifecycle, Docker, and PM2 log lines. |

HTTP request bodies use camelCase:

- `/api/configs`: `{ "targetFile": "...", "content"?: "...", "patch"?: { ... } }`
- `/api/ports/next`: `{ "startFrom"?: 5000, "reserve"?: true, "service"?: "new service" }`
- `/api/tasks`: `{ "runtime": "docker|pm2|taskfile", "serviceName": "...", "action": "start|stop|restart|reload|up" }` (`reload` is PM2-only)
- `/api/pm2/workspace`: `{ "action": "save|resurrect" }`
- `/api/extensions/plan` and `/api/extensions/apply`: `{ "capability": "private-edge|identity", "services"?: ["service-id"] }`
- `/api/extensions/routes/apply`: `{ "capability": "private-edge", "confirmationToken": "private-edge:<token-from-fresh-plan>" }`
- `/api/extensions/routes/reconcile`: `{ "capability": "private-edge", "confirmationToken": "private-edge-removal:<token-from-fresh-plan>" }`

## MCP tools

MCP inputs use snake_case:

| Tool | Input | Purpose |
| --- | --- | --- |
| `read_workspace_blueprint` | none | Returns a structural view of `.env`, `.env.example`, `docker-compose.yml`, `ecosystem.config.js`, and `mcp-registry.json`. |
| `patch_workspace_blueprint` | `target_file`, `content?`, `patch_payload?` | Updates one source-of-truth file with either raw content or a supported structured patch. |
| `allocate_system_port` | `preferred_start?` | Scans for the next sequentially free local port. |
| `verify_blueprint_compliance` | `service_name` | Checks whether a declared local service has a readable Dockerfile blueprint. |
| `plan_extension_onboarding` | `capability` | Previews workspace changes and manual security checkpoints without writing files. |
| `read_onboarding_report` | — | Returns the consolidated core and foundation onboarding ownership report without changing state. |
| `apply_extension_workspace_plan` | `capability` | Applies only the workspace-owned portion of a reviewed extension plan. |
| `apply_private_edge_routes` | `capability`, `confirmation_token` | Applies the exact current route plan after explicit confirmation, verifies it, records ownership, and rolls back this attempt on failure. |
| `reconcile_private_edge_routes` | `capability`, `confirmation_token` | Removes stale owned listeners after fresh confirmation, never deletes changed listeners, and restores earlier removals when a later step fails. |
| `orchestrate_service` | `runtime`, `service_name`, `action` | Runs Docker, PM2, or Taskfile lifecycle commands for a declared service. |
| `orchestrate_pm2_workspace` | `action` (`save` or `resurrect`) | Persists or restores the canonical workspace PM2 process list. |

## Configuration model and patch expectations

LocalLink treats these files as the committable infra contract:

- `.env`: active local values
- `.env.example`: shareable defaults/template
- `docker-compose.yml`: Docker services plus `locallink.*` labels for UI/runtime metadata
- `locallink.services.yml`: preferred PM2, PWA, Windows, and task-backed service registry
- `locallink.extensions.yml`: optional dashboard, proxy, private edge, identity, observability, and custom capability declarations
- `ecosystem.config.js`: PM2/PWA/Windows/taskfile app definitions plus `locallink` metadata
- `mcp-registry.json`: optional registry for local-build MCP servers and mapped external volumes

Service discovery is metadata-driven:

- Docker services come from `docker-compose.yml > services`
- PM2, PWA, Windows, and taskfile-backed services come from `ecosystem.config.js > module.exports.apps`
- PM2 apps use slug-safe internal `name` values for reliable PM2 lifecycle control; the dashboard display name comes from `locallink.name`
- Native PM2 services can declare `locallink.dockerfile`, which LocalLink parses as a static blueprint (`EXPOSE`, `ENV`, `CMD` / `ENTRYPOINT`)
- PM2 and task-backed services can declare `locallink.dockerfile`; LocalLink surfaces that Dockerfile as blueprint metadata and warns when the declared blueprint is missing
- Taskfile-backed placeholder services use `taskName`/`runtimeName` from `ecosystem.config.js`, with commands resolved from `Taskfile.yml`

Optional service metadata now supported in both config surfaces:

| Field | Compose label | Ecosystem metadata | Purpose |
| --- | --- | --- | --- |
| Dependencies | `locallink.dependsOn` | `dependsOn` | Upstream services this service needs before it is useful |
| Downstream | `locallink.downstream` | `downstream` | Services or consumers that depend on this service |
| Env vars | `locallink.envVars` | `envVars` | Relevant environment variables to look at when operating the service |
| Docs link | `locallink.docsUrl` | `docsUrl` | Canonical external documentation for the service |
| Dockerfile blueprint | n/a | `dockerfile` | Declarative Dockerfile path for Dockerfile-as-blueprint parsing on native PM2 services |

Dependency and downstream metadata render as clickable service links in the dashboard so you can jump straight to the referenced service card and use its lifecycle actions there.

Prefer structured patches when possible:

```json
{ "kind": "env", "set": { "LOCALLINK_WEB_PORT": "4011" }, "unset": ["OLD_PORT"] }
```

```json
{
  "kind": "compose",
  "serviceName": "postgres",
  "updates": {
    "ports": ["5433:5432"],
    "labels": { "locallink.name": "Postgres Compose" }
  }
}
```

```json
{
  "kind": "ecosystem",
  "appName": "Queue Worker",
  "updates": {
    "env": { "PORT": { "sourceEnv": "QUEUE_WORKER_PORT" } },
    "locallink": { "group": "pm2", "runtime": "pm2" }
  }
}
```

Practical MVP rules:

- `write_infra_config` must target exactly one of the four source-of-truth files.
- Supported patches are intentionally narrow:
  - env patches set/unset keys
  - compose patches update one service at a time
  - ecosystem patches update one app at a time
- `ecosystem.config.js` patch support expects `module.exports = { apps: [...] }`.
- `{ "sourceEnv": "NAME" }` inside an ecosystem env patch writes `process.env.NAME`.
- If you need a shape the patcher does not support, send full `content` instead of a structured patch.
- Supported patch flows aim to preserve existing comments/formatting where practical.
- Task execution targets the LocalLink service `name` exposed by the config model.
- Starting or bringing up a service automatically resolves its declared `dependsOn` entries (including Docker Compose `depends_on`) and starts each dependency first. Missing dependencies, cycles, or a failed dependency prevent the requested service from starting.

## Assumptions and limitations

- Phase 1 is local-only: the dashboard coerces non-loopback bind hosts back to `127.0.0.1`, even if `.env` drifts.
- The HTTP dashboard is the only network listener here; the implemented MCP server is stdio-based, not an HTTP/TCP MCP endpoint.
- LocalLink treats Docker, PM2, and Windows process probes as the source of truth for service state; restarting LocalLink triggers a fresh runtime re-query instead of trusting stale in-memory state.
- If Docker, PM2, or Windows probing is unavailable, or a declared service has no trustworthy runtime probe, the dashboard reports that service as `Unknown` instead of guessing `Down`.
- Windows process detection is WSL-only and allowlist-based: a service is considered present only if `windowsProcessName` is declared in `ecosystem.config.js` and found via `tasklist.exe`.
- Live lifecycle control and log tailing depend on external binaries existing on `PATH`:
  - Docker flows call `docker`
  - PM2 flows call `pm2`
  - Taskfile flows call `task`
- Startup checks warn when those binaries are missing and the CLI/API error payloads include install guidance.
- `execute_task` only works for services already declared in `docker-compose.yml` or `ecosystem.config.js`.
- Blueprint compliance is warning-only in this MVP: LocalLink surfaces missing Dockerfile blueprints in the dashboard and logs, but it does not block lifecycle actions.
- The Resource view reads the current host process table, flags high CPU / RAM consumers, and exposes inspect / terminate actions for local processes.
- The Phase 2 advisor is opt-out. Set `LOCALLINK_ENABLE_PHASE2_ADVISOR=false` to suppress Tailscale and reverse-proxy suggestions entirely.
- Taskfile-backed services are placeholders in this MVP; the sample `Taskfile.yml` currently echoes start/stop/restart actions.
- Taskfile lifecycle lookup is convention-based: LocalLink tries `<taskName>:<action>` and `<action>:<taskName>`; for `up` it tries `<taskName>:up` and then `<taskName>`.
- The service worker caches shell assets only; `/api/*` routes are not cached. Live dashboard pages separately retain the last successful `/api/state` snapshot in browser storage so relaunches can reopen with the most recent live view while the API reconnects.
- Port suggestions are sequential and only count as free when the port is available on both `127.0.0.1` and `0.0.0.0`.
