import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildManagedTailscaleServeConfig,
  configuredPrivateEdgePort,
  discoverServiceEdgeUrls,
  parseCaddyReverseProxyPorts,
  parseTailscaleServeRoutes,
  planPrivateEdgeRouteRemovals,
  planPrivateEdgeRoutes,
  resolvePrivateEdgeRouteAdapter,
} from '../src/runtime/network-edge';
import { detectCaddyRuntime } from '../src/runtime/caddy-runtime';
import type { PrivateEdgeRouteOwnership, ServiceDefinition, WorkspaceExtension } from '../src/shared/contracts';
import type { CommandRunner } from '../src/shared/utils';

const SERVE_STATUS = JSON.stringify({
  TCP: {
    443: { HTTPS: true },
    80: { HTTP: true },
  },
  Web: {
    'workstation.example-tailnet.ts.net:443': {
      Handlers: {
        '/': { Proxy: 'http://127.0.0.1:4010' },
        '/queue': { Proxy: 'http://localhost:6012' },
      },
    },
    'workstation.example-tailnet.ts.net:80': {
      Handlers: {
        '/health': { Proxy: 'http://127.0.0.1:9090' },
      },
    },
  },
  Services: {
    'svc:pocket-id': {
      TCP: { 8443: { HTTPS: true } },
      Web: {
        'pocket-id.example-tailnet.ts.net:8443': {
          Handlers: {
            '/': { Proxy: 'https+insecure://localhost:1411' },
          },
        },
      },
    },
  },
});

function service(id: string, port: string): ServiceDefinition {
  return {
    id,
    name: id,
    kind: 'PWA',
    group: 'pwa',
    port,
    notes: 'Test service.',
    detail: 'Test service.',
    tags: 'test',
  };
}

function extension(enabled = true): WorkspaceExtension {
  return {
    id: 'tailscale',
    name: 'Network Edge',
    kind: 'network-edge',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    command: 'tailscale',
    detail: 'Private edge.',
    exposedPorts: ['4010', '6012'],
    requiredEnv: [],
    missingEnv: [],
    dependsOn: [],
  };
}

test('parseTailscaleServeRoutes resolves HTTPS, HTTP, paths, and Tailscale Services', () => {
  assert.deepEqual(parseTailscaleServeRoutes(SERVE_STATUS), [
    { url: 'https://workstation.example-tailnet.ts.net/', targetPort: '4010' },
    { url: 'https://workstation.example-tailnet.ts.net/queue', targetPort: '6012' },
    { url: 'http://workstation.example-tailnet.ts.net/health', targetPort: '9090' },
    { url: 'https://pocket-id.example-tailnet.ts.net:8443/', targetPort: '1411' },
  ]);
});

test('discoverServiceEdgeUrls associates active routes with declared service ports', async () => {
  const commandRunner: CommandRunner = async (command, args) => {
    assert.equal(command, 'tailscale');
    assert.deepEqual(args, ['serve', 'status', '--json']);
    return { ok: true, code: 0, signal: null, stdout: SERVE_STATUS, stderr: '', timedOut: false };
  };

  const routes = await discoverServiceEdgeUrls(
    [extension()],
    [service('dashboard', '4010'), service('queue', '6012'), service('local-only', '7777')],
    commandRunner,
  );

  assert.deepEqual(routes.get('dashboard'), ['https://workstation.example-tailnet.ts.net/']);
  assert.deepEqual(routes.get('queue'), ['https://workstation.example-tailnet.ts.net/queue']);
  assert.equal(routes.has('local-only'), false);
});

test('parseCaddyReverseProxyPorts resolves static Caddy listeners and environment-backed ports', () => {
  const ports = parseCaddyReverseProxyPorts(`
:2010 {
  reverse_proxy host.docker.internal:4011
}

other.home.example.test {
  reverse_proxy host.docker.internal:9999
}

:{$LITELLM_EDGE_PORT} {
  reverse_proxy {$PWA_EDGE_UPSTREAM_HOST}:{$LITELLM_PORT}
}
`, {
    LITELLM_EDGE_PORT: '2020',
    PWA_EDGE_UPSTREAM_HOST: 'host.docker.internal',
    LITELLM_PORT: '4000',
  });

  assert.deepEqual(ports.get('2010'), ['4011']);
  assert.deepEqual(ports.get('2020'), ['4000']);
});

test('discoverServiceEdgeUrls skips probing when Network Edge is disabled', async () => {
  let probed = false;
  const commandRunner: CommandRunner = async () => {
    probed = true;
    throw new Error('should not run');
  };

  const routes = await discoverServiceEdgeUrls([extension(false)], [service('dashboard', '4010')], commandRunner);
  assert.equal(probed, false);
  assert.equal(routes.size, 0);
});

test('discoverServiceEdgeUrls follows a live route even when workspace selection is stale', async () => {
  const commandRunner: CommandRunner = async () => {
    return { ok: true, code: 0, signal: null, stdout: SERVE_STATUS, stderr: '', timedOut: false };
  };
  const unselected = extension();
  unselected.exposedPorts = [];

  const routes = await discoverServiceEdgeUrls([unselected], [service('dashboard', '4010')], commandRunner);

  assert.deepEqual(routes.get('dashboard'), ['https://workstation.example-tailnet.ts.net/']);
});

test('discoverServiceEdgeUrls includes the live Pocket ID issuer owned by the edge sidecar', async () => {
  const commandRunner: CommandRunner = async () => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: SERVE_STATUS,
    stderr: '',
    timedOut: false,
  });
  const pocketIdExtension: WorkspaceExtension = {
    ...extension(),
    id: 'pocket-id',
    name: 'Pocket ID',
    kind: 'identity-provider',
  };
  const selectedEdge = extension();
  selectedEdge.exposedPorts = ['1411'];

  const routes = await discoverServiceEdgeUrls(
    [selectedEdge, pocketIdExtension],
    [service('pocket-id', '1411')],
    commandRunner,
    { POCKET_ID_APP_URL: 'https://pocket-id.example.ts.net:7452' },
  );

  assert.deepEqual(routes.get('pocket-id'), ['https://pocket-id.example-tailnet.ts.net:8443/']);
});

test('Tailscale+Caddy blocks native Docker Engine sidecars without a host gateway', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-native-edge-'));
  await fs.writeFile(path.join(root, 'edge.Caddyfile'), ':8080 { respond "ok" }\n', 'utf8');
  await fs.writeFile(path.join(root, 'serve.json'), '{}\n', 'utf8');
  await fs.writeFile(path.join(root, 'docker-compose.yml'), `services:
  tailscale-edge:
    image: tailscale/tailscale:latest
    environment: { TS_SERVE_CONFIG: /config/serve.json }
    volumes: ["./serve.json:/config/serve.json"]
  caddy-edge:
    image: caddy:2.10-alpine
    network_mode: service:tailscale-edge
    volumes: ["./edge.Caddyfile:/etc/caddy/Caddyfile:ro"]
`, 'utf8');
  const commandRunner: CommandRunner = async (command, args) => {
    if (command === 'docker' && args[0] === 'info') return { ok: true, code: 0, signal: null, stdout: 'Ubuntu 24.04.2 LTS', stderr: '', timedOut: false };
    if (command === 'docker') return { ok: true, code: 0, signal: null, stdout: JSON.stringify({ State: 'running' }), stderr: '', timedOut: false };
    if (args[0] === 'status') return { ok: true, code: 0, signal: null, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'edge.ts.net.' } }), stderr: '', timedOut: false };
    return { ok: true, code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false };
  };
  const plan = await resolvePrivateEdgeRouteAdapter('tailscale-caddy').planRoutes(
    'native-workspace', [{ id: 'api', name: 'API', port: '5050' }], commandRunner, undefined, root,
  );
  assert.equal(plan.state, 'blocked-runtime');
  assert.equal(plan.applySupported, false);
  assert.match(plan.summary, /supported reachable network namespace|guaranteed host reachability/i);
});

test('Caddy host reachability requires an explicit gateway on native Linux, while Desktop is supported', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-caddy-host-'));
  await fs.writeFile(path.join(root, 'Caddyfile'), ':8080 { respond "ok" }\n', 'utf8');
  await fs.writeFile(path.join(root, 'docker-compose.yml'), `services:
  caddy:
    image: caddy:2
    network_mode: service:tailscale
    volumes: ["./Caddyfile:/etc/caddy/Caddyfile:ro"]
`, 'utf8');
  const detect = (info: string) => detectCaddyRuntime(root, async (_command, args) => ({
    ok: true, code: 0, signal: null,
    stdout: args[0] === 'info' ? info : JSON.stringify({ State: 'running' }),
    stderr: '', timedOut: false,
  }));
  assert.equal((await detect('Ubuntu 24.04.2 LTS')).hostReachable, false);
  assert.equal((await detect('Docker Desktop 4.40.0 (Linux)')).hostReachable, true);
  await fs.writeFile(path.join(root, 'docker-compose.yml'), `services:
  caddy:
    image: caddy:2
    network_mode: service:tailscale
    extra_hosts: ["host.docker.internal:host-gateway"]
    volumes: ["./Caddyfile:/etc/caddy/Caddyfile:ro"]
`, 'utf8');
  assert.equal((await detect('Ubuntu 24.04.2 LTS')).hostReachable, true);
});

test('discoverServiceEdgeUrls resolves Docker sidecar routes through saved Caddy ownership', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-edge-urls-'));
  await fs.mkdir(path.join(root, 'edge'), { recursive: true });
  await fs.writeFile(path.join(root, 'edge', 'serve.json'), '{}\n', 'utf8');
  await fs.writeFile(path.join(root, 'docker-compose.yml'), `services:
  tailscale-edge:
    image: tailscale/tailscale:latest
    environment:
      TS_SERVE_CONFIG: /config/serve.json
    volumes: ["./edge:/config:ro"]
`, 'utf8');
  await fs.mkdir(path.join(root, '.locallink'), { recursive: true });
  await fs.writeFile(path.join(root, '.locallink', 'workspace-state.json'), `${JSON.stringify({
    privateEdgeRoutes: [{
      adapter: 'tailscale-caddy',
      serviceId: 'api',
      serviceName: 'API',
      targetPort: '5050',
      proxyPort: '22001',
      httpsPort: '7443',
      url: 'https://edge.tailnet.ts.net:7443',
      command: 'docker',
      applyArgs: [],
      rollbackArgs: [],
      appliedAt: '2026-07-25T00:00:00.000Z',
      status: 'active',
    }],
  }, null, 2)}\n`, 'utf8');
  const commandRunner: CommandRunner = async (_command, args) => {
    if (args.includes('ps')) {
      return { ok: true, code: 0, signal: null, stdout: JSON.stringify({ State: 'running' }), stderr: '', timedOut: false };
    }
    if (args.includes('status') && !args.includes('serve')) {
      return { ok: true, code: 0, signal: null, stdout: JSON.stringify({ BackendState: 'Running' }), stderr: '', timedOut: false };
    }
    return {
      ok: true,
      code: 0,
      signal: null,
      stdout: JSON.stringify({
        TCP: { 7443: { HTTPS: true } },
        Web: {
          'edge.tailnet.ts.net:7443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:22001' } },
          },
        },
      }),
      stderr: '',
      timedOut: false,
    };
  };
  const edge = extension();
  edge.adapter = 'tailscale-caddy';
  edge.exposedPorts = ['5050'];

  const routes = await discoverServiceEdgeUrls([edge], [service('api', '5050')], commandRunner, {}, root);

  assert.deepEqual(routes.get('api'), ['https://edge.tailnet.ts.net:7443/']);
});

test('discoverServiceEdgeUrls prefers an active custom DNS route over its legacy Serve port', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-custom-edge-urls-'));
  await fs.mkdir(path.join(root, 'edge'), { recursive: true });
  await fs.writeFile(path.join(root, 'edge', 'serve.json'), '{}\n', 'utf8');
  await fs.writeFile(path.join(root, 'edge', 'Caddyfile'), `{
  https_port 8443
}

home.example.test {
  root * /srv/edge
  file_server
}

dashboard.home.example.test {
  reverse_proxy http://host.docker.internal:4011 {
    header_up X-Forwarded-Proto https
  }
}

:22001 {
  reverse_proxy http://host.docker.internal:4011
}
`, 'utf8');
  await fs.writeFile(path.join(root, 'docker-compose.yml'), `services:
  tailscale-edge:
    image: tailscale/tailscale:latest
    environment:
      TS_SERVE_CONFIG: /config/serve.json
    volumes: ["./edge:/config:ro"]
  caddy:
    image: caddy:2
    network_mode: service:tailscale-edge
    volumes: ["./edge/Caddyfile:/etc/caddy/Caddyfile:ro"]
`, 'utf8');
  const dashboard = service('dashboard', '4011');
  dashboard.integrations = {
    access: { endpoints: [{
      id: 'domain', profile: 'tailscale-custom-domain', hostname: 'dashboard.home.example.test',
      protocol: 'https', adapter: 'caddy', dnsReady: true,
    }] },
  };
  let serveStatus = JSON.stringify({
    TCP: { 443: { TCPForward: '127.0.0.1:8443' }, 7443: { HTTPS: true } },
    Web: { 'edge.tailnet.ts.net:7443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:22001' } } } },
  });
  const commandRunner: CommandRunner = async (_command, args) => ({
    ok: true, code: 0, signal: null,
    stdout: args.includes('ps') ? JSON.stringify({ State: 'running' }) : args.includes('serve') ? serveStatus : JSON.stringify({ BackendState: 'Running' }),
    stderr: '', timedOut: false,
  });

  const edgeService = service('tailscale-edge', '8080');
  const custom = await discoverServiceEdgeUrls(
    [extension()], [dashboard, edgeService], commandRunner,
    { LOCALLINK_CUSTOM_DNS_LANDING_HOST: 'home.example.test' }, root,
  );
  assert.deepEqual(custom.get('dashboard'), ['https://dashboard.home.example.test/']);
  assert.deepEqual(custom.get('tailscale-edge'), ['https://home.example.test/']);

  serveStatus = JSON.stringify({
    TCP: { 7443: { HTTPS: true } },
    Web: { 'edge.tailnet.ts.net:7443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4011' } } } },
  });
  const legacy = await discoverServiceEdgeUrls([extension()], [dashboard], commandRunner, {}, root);
  assert.deepEqual(legacy.get('dashboard'), ['https://edge.tailnet.ts.net:7443/']);
});

test('discoverServiceEdgeUrls ignores placeholder Pocket ID issuers', async () => {
  const commandRunner: CommandRunner = async () => ({ ok: false, code: 1, signal: null, stdout: '', stderr: '', timedOut: false });
  const pocketIdExtension: WorkspaceExtension = { ...extension(), id: 'pocket-id', kind: 'identity-provider' };
  const selectedEdge = extension();
  selectedEdge.exposedPorts = ['1411'];
  const routes = await discoverServiceEdgeUrls(
    [selectedEdge, pocketIdExtension],
    [service('pocket-id', '1411')],
    commandRunner,
    { POCKET_ID_APP_URL: 'https://pocket-id.example-tailnet.ts.net' },
  );

  assert.equal(routes.has('pocket-id'), false);
});

test('parseTailscaleServeRoutes tolerates unavailable or malformed status output', () => {
  assert.deepEqual(parseTailscaleServeRoutes(''), []);
  assert.deepEqual(parseTailscaleServeRoutes('{not json'), []);
});

test('buildManagedTailscaleServeConfig preserves unmanaged listeners and rejects malformed source JSON', () => {
  const content = buildManagedTailscaleServeConfig(
    JSON.stringify({
      TCP: { 443: { HTTPS: true } },
      Web: {
        '${TS_CERT_DOMAIN}:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } },
        },
      },
    }),
    [{
      serviceId: 'api',
      serviceName: 'API',
      targetPort: '5050',
      proxyPort: '22001',
      httpsPort: '7443',
      status: 'missing',
      detail: 'test',
      apply: { command: 'docker', args: [] },
      rollback: { command: 'docker', args: [] },
    }],
  );
  const parsed = JSON.parse(content);
  assert.equal(parsed.Web['${TS_CERT_DOMAIN}:443'].Handlers['/'].Proxy, 'http://127.0.0.1:8080');
  assert.equal(parsed.Web['${TS_CERT_DOMAIN}:7443'].Handlers['/'].Proxy, 'http://127.0.0.1:22001');
  assert.throws(
    () => buildManagedTailscaleServeConfig('{broken', []),
    (error: any) => error?.code === 'PRIVATE_EDGE_TAILSCALE_CONFIG_INVALID',
  );
});

test('planPrivateEdgeRoutes generates exact reversible commands without mutating Tailscale', async () => {
  const calls: string[][] = [];
  const commandRunner: CommandRunner = async (_command, args) => {
    calls.push(args);
    if (args[0] === 'status') {
      return { ok: true, code: 0, signal: null, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'minipc.tailnet.ts.net.' } }), stderr: '', timedOut: false };
    }
    return { ok: true, code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false };
  };

  const plan = await planPrivateEdgeRoutes(
    'workspace-a',
    [{ id: 'pocket-id', name: 'Pocket ID', port: '1411' }],
    'tailscale',
    commandRunner,
    '7451',
  );

  assert.equal(plan.state, 'ready');
  assert.equal(plan.mutatesHost, false);
  assert.deepEqual(calls, [['status', '--json'], ['serve', 'status', '--json']]);
  assert.deepEqual(plan.routes[0], {
    serviceId: 'pocket-id',
    serviceName: 'Pocket ID',
    targetPort: '1411',
    httpsPort: '7451',
    url: 'https://minipc.tailnet.ts.net:7451',
    status: 'missing',
    detail: 'This listener can be added without replacing an observed root Serve route.',
    apply: { command: 'tailscale', args: ['serve', '--bg', '--yes', '--https=7451', 'http://127.0.0.1:1411'] },
    rollback: { command: 'tailscale', args: ['serve', '--yes', '--https=7451', 'off'] },
  });
  assert.match(plan.confirmationToken || '', /^private-edge:[a-f0-9]{64}$/);
});

test('planPrivateEdgeRoutes preserves an owned listener instead of reallocating it', async () => {
  const commandRunner: CommandRunner = async (_command, args) => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: args[0] === 'status'
      ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'workspace.tailnet.ts.net.' } })
      : JSON.stringify({
          TCP: { 7452: { HTTPS: true } },
          Web: {
            'workspace.tailnet.ts.net:7452': {
              Handlers: { '/': { Proxy: 'http://127.0.0.1:1411' } },
            },
          },
        }),
    stderr: '',
    timedOut: false,
  });

  const plan = await planPrivateEdgeRoutes(
    'workspace-a',
    [{ id: 'pocket-id', name: 'Pocket ID', port: '1411' }],
    'tailscale',
    commandRunner,
    '31000',
    [],
    undefined,
    new Map([['pocket-id', '7452']]),
  );

  assert.equal(plan.state, 'in-sync');
  assert.equal(plan.routes[0]?.httpsPort, '7452');
  assert.equal(plan.routes[0]?.url, 'https://workspace.tailnet.ts.net:7452');
});

test('workspace-configured Tailscale ports take precedence over owned and generated ports', async () => {
  const commandRunner: CommandRunner = async (_command, args) => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: args[0] === 'status'
      ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'workspace.tailnet.ts.net.' } })
      : '{}',
    stderr: '',
    timedOut: false,
  });

  const plan = await planPrivateEdgeRoutes(
    'workspace-a',
    [{ id: 'open-connector', name: 'OpenConnector', port: '3000', configuredHttpsPort: '7456' }],
    'tailscale',
    commandRunner,
    '31000',
    [],
    undefined,
    new Map([['open-connector', '7452']]),
  );

  assert.equal(plan.routes[0]?.httpsPort, '7456');
  assert.deepEqual(plan.routes[0]?.apply.args, [
    'serve', '--bg', '--yes', '--https=7456', 'http://127.0.0.1:3000',
  ]);
});

test('configured workspace environment resolves service Tailscale ports and HTTPS URL ports', () => {
  assert.equal(
    configuredPrivateEdgePort(
      { id: 'openconnector', name: 'OpenConnector', runtimeName: 'open-connector' },
      { OPEN_CONNECTOR_TAILSCALE_PORT: '7456' },
    ),
    '7456',
  );
  assert.equal(
    configuredPrivateEdgePort(
      { id: 'litellm', name: 'LiteLLM', runtimeName: 'litellm' },
      { LITELLM_SSO_BASE_URL: 'https://edge.example.ts.net:7453' },
    ),
    '7453',
  );
  assert.equal(
    configuredPrivateEdgePort(
      {
        id: 'litellm-model-gateway',
        name: 'LiteLLM Model Gateway',
        runtimeName: 'litellm',
        integrations: { privateEdge: { publicOriginEnv: 'LITELLM_SSO_BASE_URL' } },
      },
      { LITELLM_SSO_BASE_URL: 'https://edge.example.ts.net:7453' },
    ),
    '7453',
  );
  assert.equal(
    configuredPrivateEdgePort(
      {
        id: 'dashboard',
        name: 'Dashboard',
        runtimeName: 'dashboard',
        integrations: { identity: { callbackPath: '/auth/oidc/callback', postLogoutPath: '/', scopes: [], envPrefix: 'LOCALLINK_DASHBOARD' } },
      },
      { LOCALLINK_DASHBOARD_OIDC_REDIRECT_URI: 'https://edge.example.ts.net:47624/auth/oidc/callback' },
    ),
    '47624',
  );
});

test('planPrivateEdgeRoutes detects active listeners and conflicts instead of replacing them', async () => {
  const status = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'minipc.tailnet.ts.net.' } });
  const runnerWithTarget = (targetPort: string): CommandRunner => async (_command, args) => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: args[0] === 'status' ? status : JSON.stringify({
      TCP: { 7451: { HTTPS: true } },
      Web: { 'minipc.tailnet.ts.net:7451': { Handlers: { '/': { Proxy: `http://127.0.0.1:${targetPort}` } } } },
    }),
    stderr: '',
    timedOut: false,
  });

  const selected = [{ id: 'pocket-id', name: 'Pocket ID', port: '1411' }];
  const active = await planPrivateEdgeRoutes('workspace-a', selected, 'tailscale', runnerWithTarget('1411'), '7451');
  assert.equal(active.state, 'in-sync');
  assert.equal(active.routes[0]?.status, 'active');

  const conflict = await planPrivateEdgeRoutes('workspace-a', selected, 'tailscale', runnerWithTarget('4010'), '7451');
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.routes[0]?.status, 'conflict');
  assert.match(conflict.routes[0]?.detail || '', /already owned/i);
});

test('planPrivateEdgeRoutes treats a stopped sidecar config as restartable rather than live', async () => {
  const commandRunner: CommandRunner = async () => ({
    ok: false,
    code: 1,
    signal: null,
    stdout: '',
    stderr: 'container is stopped',
    timedOut: false,
  });
  const offline = JSON.stringify({
    TCP: { 7443: { HTTPS: true } },
    Web: {
      '${TS_CERT_DOMAIN}:7443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:22001' } },
      },
    },
  });

  const plan = await planPrivateEdgeRoutes(
    'workspace-a',
    [{ id: 'api', name: 'API', port: '22001' }],
    'docker',
    commandRunner,
    '7443',
    ['compose', 'exec', '-T', 'tailscale-edge', 'tailscale'],
    offline,
  );

  assert.equal(plan.state, 'ready');
  assert.equal(plan.routes[0]?.status, 'missing');
  assert.match(plan.prerequisites[0]?.detail || '', /stopped/i);
});

test('planPrivateEdgeRoutes does not treat a Tailscale Service virtual IP listener as a node listener conflict', async () => {
  const commandRunner: CommandRunner = async (_command, args) => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: args[0] === 'status'
      ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'minipc.tailnet.ts.net.' } })
      : JSON.stringify({
          Services: {
            'svc:other-workspace': {
              TCP: { 7451: { HTTPS: true } },
              Web: { 'other.tailnet.ts.net:7451': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4010' } } } },
            },
          },
        }),
    stderr: '',
    timedOut: false,
  });

  const plan = await planPrivateEdgeRoutes(
    'workspace-a',
    [{ id: 'pocket-id', name: 'Pocket ID', port: '1411' }],
    'tailscale',
    commandRunner,
    '7451',
  );

  assert.equal(plan.state, 'ready');
  assert.equal(plan.routes[0]?.status, 'missing');
});

test('default generated listener stays stable when another service is selected later', async () => {
  const commandRunner: CommandRunner = async (_command, args) => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: args[0] === 'status'
      ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'minipc.tailnet.ts.net.' } })
      : '{}',
    stderr: '',
    timedOut: false,
  });
  const pocketId = { id: 'pocket-id', name: 'Pocket ID', port: '1411' };
  const first = await planPrivateEdgeRoutes('workspace-a', [pocketId], 'tailscale', commandRunner);
  const expanded = await planPrivateEdgeRoutes(
    'workspace-a',
    [{ id: 'dashboard', name: 'Dashboard', port: '4010' }, pocketId],
    'tailscale',
    commandRunner,
  );

  assert.equal(
    first.routes.find((route) => route.serviceId === 'pocket-id')?.httpsPort,
    expanded.routes.find((route) => route.serviceId === 'pocket-id')?.httpsPort,
  );
});

test('planPrivateEdgeRouteRemovals removes only matching owned listeners and forgets stale ownership safely', async () => {
  const owned = (serviceId: string, targetPort: string, httpsPort: string): PrivateEdgeRouteOwnership => ({
    adapter: 'tailscale-serve',
    serviceId,
    serviceName: serviceId,
    targetPort,
    httpsPort,
    command: 'tailscale',
    applyArgs: ['serve', '--bg', '--yes', `--https=${httpsPort}`, `http://127.0.0.1:${targetPort}`],
    rollbackArgs: ['serve', '--yes', `--https=${httpsPort}`, 'off'],
    appliedAt: '2026-07-21T00:00:00.000Z',
    status: 'active',
  });
  const commandRunner: CommandRunner = async (_command, args) => ({
    ok: true,
    code: 0,
    signal: null,
    stdout: args[0] === 'status'
      ? JSON.stringify({ BackendState: 'Running' })
      : JSON.stringify({
          TCP: { 7451: { HTTPS: true }, 7452: { HTTPS: true } },
          Web: {
            'minipc.tailnet.ts.net:7451': { Handlers: { '/': { Proxy: 'http://127.0.0.1:1411' } } },
            'minipc.tailnet.ts.net:7452': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } },
          },
        }),
    stderr: '',
    timedOut: false,
  });

  const plan = await planPrivateEdgeRouteRemovals(
    'workspace-a',
    [owned('pocket-id', '1411', '7451'), owned('dashboard', '4010', '7452'), owned('missing', '6060', '7453')],
    [{
      serviceId: 'dashboard',
      serviceName: 'dashboard',
      targetPort: '4010',
      httpsPort: '7452',
      url: 'https://minipc.tailnet.ts.net:7452',
      status: 'conflict',
      detail: 'Listener changed.',
      apply: { command: 'tailscale', args: ['serve', '--bg', '--yes', '--https=7452', 'http://127.0.0.1:4010'] },
      rollback: { command: 'tailscale', args: ['serve', '--yes', '--https=7452', 'off'] },
    }],
    'tailscale',
    commandRunner,
  );

  assert.equal(plan.state, 'ready');
  assert.match(plan.confirmationToken || '', /^private-edge-removal:[a-f0-9]{64}$/);
  assert.deepEqual(plan.removals.map(({ serviceId, liveStatus, action }) => ({ serviceId, liveStatus, action })), [
    { serviceId: 'pocket-id', liveStatus: 'active', action: 'remove' },
    { serviceId: 'dashboard', liveStatus: 'changed', action: 'forget' },
    { serviceId: 'missing', liveStatus: 'absent', action: 'forget' },
  ]);
});

test('discoverServiceEdgeUrls verifies a declared host listener alongside sidecar routes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-host-listener-'));
  try {
    await fs.writeFile(path.join(root, 'docker-compose.yml'), 'services:\n  tailscale-edge:\n    image: tailscale/tailscale:latest\n');
    const graph = service('graph', '4310');
    graph.integrations = { access: { endpoints: [{ id: 'tailnet', profile: 'tailscale', adapter: 'tailscale-serve', hostname: 'host.tailnet.ts.net', listenerPort: '8443', protocol: 'https' }] } };
    let active = true;
    const runner: CommandRunner = async (command, args) => ({ ok: true, code: 0, signal: null, timedOut: false, stderr: '', stdout: args.includes('ps') ? JSON.stringify({ State: 'running' }) : args.includes('serve') ? JSON.stringify(active && command === 'tailscale' ? { TCP: { 8443: { HTTPS: true } }, Web: { 'host.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4310' } } } } } : {}) : '{}' });
    const urls = await discoverServiceEdgeUrls([extension()], [graph], runner, {}, root);
    assert.deepEqual(urls.get('graph'), ['https://host.tailnet.ts.net:8443/']);
    active = false;
    assert.equal((await discoverServiceEdgeUrls([extension()], [graph], runner, {}, root)).has('graph'), false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
