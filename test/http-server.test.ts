import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AppContext } from '../src/app-context';

async function createTempProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-http-'));
  await fs.mkdir(path.join(root, 'public'), { recursive: true });
  await fs.writeFile(path.join(root, 'public', 'index.html'), '<!doctype html><title>ok</title>', 'utf8');
  await fs.writeFile(path.join(root, 'public', 'dashboard.html'), '<!doctype html><title>ok</title>', 'utf8');
  await fs.writeFile(path.join(root, 'public', 'template.html'), '<!doctype html><title>ok</title>', 'utf8');
  await fs.writeFile(path.join(root, 'public', 'manifest.webmanifest'), '{}', 'utf8');
  await fs.writeFile(path.join(root, 'public', 'sw.js'), '// sw', 'utf8');
  await fs.writeFile(
    path.join(root, '.env'),
    'LOCALLINK_BIND_HOST=127.0.0.1\nLOCALLINK_WEB_PORT=4010\nLOCALLINK_DEFAULT_PORT_START=5000\nPOSTGRES_PORT=5432\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(root, 'docker-compose.yml'),
    'services:\n  postgres:\n    image: postgres:16-alpine\n    ports:\n      - "${POSTGRES_PORT}:5432"\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(root, 'ecosystem.config.js'),
    "module.exports = {\n  apps: [\n    {\n      name: 'Queue Worker',\n      script: './worker.js',\n      locallink: {\n        group: 'pm2',\n        runtime: 'pm2',\n        notes: 'Worker service.',\n        detail: 'Processes local jobs.',\n        tags: ['pm2', 'worker'],\n      },\n    },\n  ],\n};\n",
    'utf8',
  );

  return root;
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('HTTP server exposes the dashboard state endpoint', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const response = await server.inject({
    method: 'GET',
    url: '/api/state',
  });

  assert.equal(response.statusCode, 200, response.body);
  const payload = response.json();
  assert.equal(payload.app.name, 'LocalLink');
  assert.ok(Array.isArray(payload.services));
  assert.ok(Array.isArray(payload.extensions));
  assert.ok(Array.isArray(payload.extensionLifecycle));
  assert.equal(payload.pwa.manifest, 'Valid');
  assert.ok(Array.isArray(payload.diagnostics.checks));
  assert.ok(payload.resources.system.cpuPercent >= 0);
  assert.ok(payload.resources.system.memoryPercent >= 0);
  assert.ok(Array.isArray(payload.resources.history));
  assert.ok(Array.isArray(payload.resources.topCpu));
  assert.ok(Array.isArray(payload.resources.topMemory));

  await server.close();
});

test('HTTP server exposes the per-workspace extension lifecycle', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const response = await server.inject({ method: 'GET', url: '/api/extensions' });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().map((record: { id: string }) => record.id), [
    'private-edge', 'reverse-proxy', 'identity', 'observability',
  ]);
  assert.ok(response.json().every((record: { state: string }) => record.state === 'available'));
  await server.close();
});

test('HTTP server keeps hosted app reporting independent of the local runtime snapshot', async (t) => {
  const root = await createTempProject();
  const config = await fs.readFile(path.join('examples', 'hosted-apps', 'locallink.extensions.yml'), 'utf8');
  await fs.writeFile(path.join(root, 'locallink.extensions.yml'), config.replace(
    'tokenEnv: CLOUDFLARE_API_TOKEN',
    'tokenEnv: LOCALLINK_MISSING_HOSTED_TEST_TOKEN',
  ));
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();
  t.after(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const [hosted, state] = await Promise.all([
    server.inject({ method: 'GET', url: '/api/hosted-apps' }),
    server.inject({ method: 'GET', url: '/api/state' }),
  ]);
  assert.equal(hosted.statusCode, 200, hosted.body);
  assert.equal(hosted.headers['cache-control'], 'no-store');
  assert.equal(hosted.json().apps.length, 4);
  assert.equal(hosted.json().apps[0].resources[0].observation.state, 'configuration-required');
  assert.equal(hosted.json().apps[3].resources[0].observation.state, 'provider-managed');
  assert.equal(state.statusCode, 200, state.body);
  assert.ok(state.json().services.some(({ id }: { id: string }) => id === 'postgres'));
});

test('AppContext automatically reloads enabled Private Edge after a workspace declaration changes', async () => {
  const root = await createTempProject();
  await fs.writeFile(
    path.join(root, 'locallink.extensions.yml'),
    'extensions:\n  - id: private-edge\n    name: Private Edge\n    kind: network-edge\n    enabled: true\n    exposedPorts: ["5432"]\n',
    'utf8',
  );
  const context = new AppContext(root);
  await context.initialize();
  const reloads: Array<{ capability: string; services?: string[] }> = [];
  context.reloadExtension = async (capability, services) => {
    reloads.push({ capability, services });
    return { reloaded: true } as any;
  };

  context.startAutomaticExtensionReload();
  await fs.writeFile(
    path.join(root, 'docker-compose.yml'),
    'services:\n  postgres:\n    image: postgres:16-alpine\n    ports:\n      - "${POSTGRES_PORT}:5432"\n  api:\n    image: example/api:latest\n    ports:\n      - "5050:5050"\n',
    'utf8',
  );
  await waitFor(() => reloads.length === 1);
  context.stopAutomaticExtensionReload();

  assert.deepEqual(reloads, [{ capability: 'private-edge', services: undefined }]);
});

test('HTTP server exposes a read-only application integration contract', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  context.readApplicationContract = async (selector: string) => ({
    version: 1,
    workspace: await context.getWorkspaceIdentity(),
    service: {
      id: selector,
      name: 'Example API',
      group: 'docker',
    },
    local: { url: 'http://127.0.0.1:5100' },
    privateEdge: {
      state: 'not-selected',
      declared: true,
      selected: false,
      requiresConfirmation: false,
      detail: 'Not selected.',
    },
    identity: {
      state: 'not-declared',
      declared: false,
      provider: 'oidc',
      scopes: ['openid'],
      confidentialClient: true,
      environment: [],
      manualRegistrationRequired: true,
      detail: 'Not declared.',
    },
    observability: {
      state: 'not-declared',
      declared: false,
      provider: 'opentelemetry',
      topology: 'docker',
      endpoint: 'http://otel-collector:4318',
      protocol: 'http/protobuf',
      serviceName: selector,
      deliveryVerified: true,
      environment: [],
      detail: 'Not declared.',
    },
    nextSteps: [],
  });
  const server = context.createServer();

  const response = await server.inject({
    method: 'GET',
    url: '/api/services/example-api/contract',
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().service.id, 'example-api');
  assert.equal(response.headers['cache-control'], 'no-store');
  await server.close();
});

test('HTTP server exposes consolidated read-only onboarding ownership', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  context.readOnboardingReport = async () => ({
    version: 1,
    workspace: await context.getWorkspaceIdentity(),
    core: {
      state: 'ok',
      summary: 'Core ready.',
    },
    summary: 'One manual step remains.',
    capabilities: [{
      capability: 'identity',
      name: 'Identity',
      declared: true,
      enabled: true,
      state: 'action-required',
      planState: 'waiting-user',
      summary: 'Create the first administrator.',
      automaticSteps: [],
      manualSteps: [{
        id: 'create-admin',
        label: 'Create first administrator',
        owner: 'user',
        status: 'pending',
        automatic: false,
        detail: 'Create a passkey.',
      }],
      blockedSteps: [],
      commands: [],
    }],
  });
  const server = context.createServer();

  const response = await server.inject({
    method: 'GET',
    url: '/api/onboarding',
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().capabilities[0].manualSteps[0].owner, 'user');
  assert.equal(response.headers['cache-control'], 'no-store');
  await server.close();
});

test('HTTP server plans before applying workspace-owned Private Edge changes', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const planResponse = await server.inject({
    method: 'POST',
    url: '/api/extensions/plan',
    payload: { capability: 'private-edge' },
  });
  assert.equal(planResponse.statusCode, 200);
  assert.equal(planResponse.json().canApply, true);
  assert.ok(planResponse.json().steps.some((step: { owner: string }) => step.owner === 'user'));
  await assert.rejects(() => fs.access(path.join(root, 'locallink.extensions.yml')), { code: 'ENOENT' });

  const applyResponse = await server.inject({
    method: 'POST',
    url: '/api/extensions/apply',
    payload: { capability: 'private-edge' },
  });
  assert.equal(applyResponse.statusCode, 200);
  assert.equal(applyResponse.json().applied, true);
  assert.deepEqual(applyResponse.json().changedFiles, ['locallink.extensions.yml', '.env']);
  assert.match(await fs.readFile(path.join(root, 'locallink.extensions.yml'), 'utf8'), /kind: network-edge/);
  assert.match(await fs.readFile(path.join(root, '.env'), 'utf8'), /LOCALLINK_PHASE2_PREFERRED_EDGE=tailscale/);
  await server.close();
});

test('HTTP server exposes a read-only Pocket ID onboarding plan', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();
  const composeBefore = await fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8');

  const response = await server.inject({
    method: 'POST',
    url: '/api/extensions/plan',
    payload: { capability: 'identity' },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().capability, 'identity');
  assert.equal(response.json().provider, 'pocket-id');
  assert.equal(response.json().canApply, true);
  assert.ok(response.json().steps.some((step: { owner: string }) => step.owner === 'user'));
  assert.equal(await fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8'), composeBefore);
  await server.close();
});

test('HTTP server exposes a read-only OpenObserve onboarding plan', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  (context.observabilityPlanner as unknown as {
    portAllocator: { findNextAvailablePort: (startFrom: number) => Promise<{ startFrom: number; nextFree: number; busy: number[] }> };
  }).portAllocator = {
    findNextAvailablePort: async (startFrom) => ({
      startFrom,
      nextFree: startFrom === 5080 ? 5508 : startFrom,
      busy: startFrom === 5080 ? [5080] : [],
    }),
  };
  await context.initialize();
  const server = context.createServer();
  const composeBefore = await fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8');

  const response = await server.inject({
    method: 'POST',
    url: '/api/extensions/plan',
    payload: { capability: 'observability' },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().capability, 'observability');
  assert.equal(response.json().provider, 'openobserve');
  assert.equal(response.json().canApply, true);
  assert.equal(response.json().service.installed, false);
  assert.equal(response.json().collector.installed, false);
  assert.equal(response.json().collector.httpPort, '4318');
  assert.ok(response.json().steps.some((step: { id: string }) => step.id === 'configure-openobserve-credentials'));
  assert.equal(await fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8'), composeBefore);
  await server.close();
});

test('HTTP server accepts Docker Caddy route confirmation tokens', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const response = await server.inject({
    method: 'POST',
    url: '/api/extensions/routes/apply',
    payload: {
      capability: 'private-edge',
      confirmationToken: `private-edge-caddy:${'a'.repeat(64)}`,
    },
  });

  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, 'PRIVATE_EDGE_WORKSPACE_PLAN_PENDING');
  await server.close();
});

test('HTTP health identifies the current workspace', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const response = await server.inject({ method: 'GET', url: '/health' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, true);
  assert.match(response.json().workspace.id, /^locallink-http-/);
  assert.equal(response.json().workspace.name, path.basename(root));
  await server.close();
});

test('AppContext records and clears the workspace runtime URL', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();

  const descriptor = await context.recordRuntimeBinding({
    host: '127.0.0.1',
    port: 4567,
    automatic: true,
  });
  const persisted = JSON.parse(await fs.readFile(context.paths.runtimeStateFile, 'utf8'));

  assert.equal(persisted.id, descriptor.id);
  assert.equal(persisted.url, 'http://127.0.0.1:4567');
  assert.equal(persisted.pid, process.pid);

  await context.clearRuntimeBinding();
  await assert.rejects(() => fs.readFile(context.paths.runtimeStateFile, 'utf8'), { code: 'ENOENT' });
});

test('AppContext removes a dead workspace runtime descriptor during initialization', async () => {
  const root = await createTempProject();
  const runtimePath = path.join(root, '.locallink', 'runtime.json');
  await fs.mkdir(path.dirname(runtimePath), { recursive: true });
  await fs.writeFile(runtimePath, JSON.stringify({
    id: 'stale',
    name: path.basename(root),
    root,
    host: '127.0.0.1',
    port: 4999,
    automatic: true,
    pid: 2_147_483_647,
    url: 'http://127.0.0.1:4999',
    startedAt: '2026-01-01T00:00:00.000Z',
  }), 'utf8');

  const context = new AppContext(root);
  await context.initialize();

  await assert.rejects(() => fs.readFile(runtimePath, 'utf8'), { code: 'ENOENT' });
});

test('HTTP server exposes static project docs', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const response = await server.inject({
    method: 'GET',
    url: '/docs/',
  });

  assert.equal(response.statusCode, 200);
  assert.match(response.body, /LocalLink Documentation/);

  const pocketIdGuide = await server.inject({
    method: 'GET',
    url: '/docs/pocket-id-tailscale.html',
  });
  assert.equal(pocketIdGuide.statusCode, 200);
  assert.match(pocketIdGuide.body, /Private application SSO with Pocket ID and Tailscale/);

  const extensionGuide = await server.inject({ method: 'GET', url: '/docs/extensions.html' });
  assert.equal(extensionGuide.statusCode, 200);
  assert.match(extensionGuide.body, /How LocalLink out-of-box extensions work/);

  await server.close();
});

test('HTTP server exposes direct workspace shell routes', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  for (const url of ['/dashboard', '/current', '/launchpad', '/extensions', '/external', '/resources']) {
    const response = await server.inject({
      method: 'GET',
      url,
    });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /<title>LocalLink - Dashboard<\/title>|<title>ok<\/title>/);
  }

  await server.close();
});

test('HTTP server persists workspace workflows', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  await context.initialize();
  const server = context.createServer();

  const preferences = await server.inject({
    method: 'PATCH',
    url: '/api/workspace/settings',
    payload: { edgeEnabled: true, pocketIdEnabled: false },
  });
  assert.equal(preferences.statusCode, 200);
  assert.equal(preferences.json().edgeEnabled, true);
  assert.equal(preferences.json().pocketIdEnabled, false);

  const runtime = await server.inject({
    method: 'POST',
    url: '/api/workspace/runtimes',
    payload: { name: 'Temp API', type: 'Docker', port: 6080, command: 'docker run api' },
  });
  assert.equal(runtime.statusCode, 200);
  assert.equal(runtime.json().temporaryRuntimes[0].status, 'planned');

  const update = await server.inject({
    method: 'POST',
    url: '/api/workspace/updates',
    payload: { from: '0.12.4', to: '0.13.0' },
  });
  assert.equal(update.statusCode, 200);
  assert.equal(update.json().versionUpdates[0].status, 'queued');

  const missingIdentity = await server.inject({
    method: 'POST',
    url: '/api/processes/999999/terminate',
    payload: { signal: 'SIGTERM' },
  });
  assert.equal(missingIdentity.statusCode, 400);

  await server.close();
});

test('HTTP server exposes guarded PM2 save and resurrect actions', async () => {
  const root = await createTempProject();
  const context = new AppContext(root);
  let received: string | undefined;
  context.executePm2WorkspaceAction = async (action) => {
    received = action;
    return {
      result: {
        ok: true,
        action,
        command: `pm2 ${action}`,
        pm2Home: path.join(root, '.locallink', 'pm2'),
        exitCode: 0,
        stdout: '',
        stderr: '',
      },
      snapshot: {} as never,
    };
  };
  const server = context.createServer();

  const response = await server.inject({
    method: 'POST',
    url: '/api/pm2/workspace',
    payload: { action: 'save' },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(received, 'save');
  assert.equal(response.json().result.pm2Home, path.join(root, '.locallink', 'pm2'));

  const invalid = await server.inject({
    method: 'POST',
    url: '/api/pm2/workspace',
    payload: { action: 'delete' },
  });
  assert.equal(invalid.statusCode, 400);
  await server.close();
});
