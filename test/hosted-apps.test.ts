import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { filterHostedApps, HostedApps } from '../frontend/src/HostedApps';
import { ConfigRepository } from '../src/config/files';
import { reportHostedApps } from '../src/extensions/hosted-apps';
import { readHostedApps } from '../src/extensions/hosted-config';
import { classifyHostedResponse, isPublicProbeAddress, probeHostedEndpoint } from '../src/extensions/hosted-probe';
import { buildExtensionLifecycles } from '../src/extensions/lifecycle';

test('the example inventory ties hosted apps to their resources and keeps checks independent', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-hosted-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = 'locallink.extensions.yml';
  const example = await fs.readFile(path.join('examples', 'hosted-apps', file), 'utf8');
  await fs.writeFile(path.join(root, file), example.replace(
    'url: https://clef.example.com/',
    'url: https://clef.example.com/\n    probe: true',
  ));
  await fs.writeFile(path.join(root, '.env'), 'CLOUDFLARE_API_TOKEN=private-test-token\n');
  const model = await new ConfigRepository(root, false).loadProjectModel();
  assert.deepEqual(model.hostedApps?.issues, []);
  const keys: string[] = [];
  const report = await reportHostedApps(model, {
    probe: async (url) => classifyHostedResponse(new URL(url), 302, 'https://example.cloudflareaccess.com/login'),
    request: async (input, init) => {
      const url = new URL(String(input));
      keys.push(url.pathname.split('/').at(-2) ?? '');
      assert.equal(url.origin, 'https://api.cloudflare.com');
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer private-test-token');
      if (url.pathname.endsWith('/clef-tagger/deployments')) {
        return new Response(null, { status: 403 });
      }
      if (url.pathname.endsWith('/openrouter-chat-api/deployments')) {
        return Response.json({ success: true, result: { deployments: [
          { id: 'active', created_on: '2026-11-26T00:00:00Z' },
          { id: 'older', created_on: '2026-11-25T00:00:00Z' },
        ] } });
      }
      if (url.pathname.endsWith('/openrouter-chat/deployments')) {
        assert.equal(url.searchParams.get('env'), 'production');
        return Response.json({ success: true, result: [
          { id: 'preview', created_on: '2026-11-28T00:00:00Z', environment: 'preview' },
          { id: 'older', created_on: '2026-11-25T00:00:00Z', environment: 'production', latest_stage: { name: 'deploy', status: 'success' } },
          { id: 'latest', created_on: '2026-11-27T00:00:00Z', environment: 'production', latest_stage: { name: 'build', status: 'failure' } },
        ] });
      }
      assert.equal(url.searchParams.get('name.exact'), 'gpt.example.com');
      return Response.json({ success: true, result: [{ name: 'gpt.example.com', type: 'CNAME', content: 'provider-internal' }] });
    },
  });

  assert.equal(keys.length, 4);
  const [clef, openrouter, luma, aiCostLens] = report.apps;
  assert.deepEqual(clef.endpoint, { state: 'restricted', statusCode: 302 });
  assert.match(clef.resources[0].observation.detail, /rejected the credentials/);
  assert.deepEqual(openrouter.resources[0].observation.deployments?.map(({ id, state }) => [id, state]), [
    ['latest', 'failed'], ['older', 'succeeded'],
  ]);
  assert.deepEqual(openrouter.resources[1].observation.deployments?.map(({ state }) => state), ['serving', 'previous']);
  assert.deepEqual(luma.resources.map(({ observation }) => observation.state), ['provider-managed', 'observed']);
  assert.equal(aiCostLens.access, 'restricted');
  assert.equal(aiCostLens.endpoint.state, 'unchecked');
  assert.doesNotMatch(JSON.stringify(report), /private-test-token|provider-internal/);

  const matching = filterHostedApps(report, 'openrouter-chat-api');
  assert.deepEqual(matching.apps.map(({ id }) => id), ['openrouter-chat']);
  const markup = renderToStaticMarkup(React.createElement(HostedApps, { ...matching, unavailable: false }));
  assert.match(markup, /Cloudflare Pages/);
  assert.match(markup, /Cloudflare Worker/);
  assert.match(markup, /Latest deployment: failed/);
  assert.doesNotMatch(markup, /Clef Tagger/);
});

test('malformed hosted app records stay isolated and disabled or unconfigured providers cause no API calls', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-hosted-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const example = await fs.readFile(path.join('examples', 'hosted-apps', 'locallink.extensions.yml'), 'utf8');
  await fs.writeFile(path.join(root, 'locallink.extensions.yml'), example
    .replace('tokenEnv: CLOUDFLARE_API_TOKEN', 'tokenEnv: LOCALLINK_HOSTED_TEST_TOKEN')
    .replace('adapter: chatgpt-sites', 'adapter: chatgpt-sites\n    enabled: false')
    .replace('https://chat.example.com/', 'http://chat.example.com/')
    .replace('url: https://cost.example.com/', 'url: https://cost.example.com/\n    probe: true'));
  const model = await new ConfigRepository(root, false).loadProjectModel();
  let requests = 0;
  let probes = 0;
  const report = await reportHostedApps(model, {
    request: async () => {
      requests += 1;
      return new Response(null, { status: 403 });
    },
    probe: async () => {
      probes += 1;
      return { state: 'reachable' };
    },
  });
  assert.equal(requests, 0);
  assert.equal(probes, 0);
  assert.match(report.issues[0], /hostedApps\[1\]\.url/);
  assert.equal(report.apps.length, 3);
  assert.equal(report.apps[0].resources[0].observation.state, 'configuration-required');
  assert.equal(report.apps[2].resources[0].observation.state, 'disabled');
  assert.equal(report.apps[2].endpoint.state, 'unchecked');
  assert.deepEqual((await buildExtensionLifecycles(model.extensions))
    .filter(({ kind }) => kind === 'hosted-provider').map(({ state }) => state), ['waiting-configuration', 'disabled']);
  assert.deepEqual(readHostedApps(undefined), { apps: [], issues: [] });
});

test('hosted probes distinguish auth and redirects and exclude local and special-use addresses', async () => {
  const url = new URL('https://service.example.com/');
  assert.deepEqual(classifyHostedResponse(url, 200), { state: 'reachable', statusCode: 200 });
  assert.equal(classifyHostedResponse(url, 401).state, 'restricted');
  assert.equal(classifyHostedResponse(url, 302, '/different-page').state, 'redirected');
  assert.equal(classifyHostedResponse(url, 503).state, 'unhealthy');
  for (const address of ['127.0.0.1', '169.254.169.254', '100.100.100.200', '192.168.1.7', '::1', '::ffff:127.0.0.1', 'fd00::123']) {
    assert.equal(isPublicProbeAddress(address), false, address);
  }
  assert.equal(isPublicProbeAddress('1.1.1.1'), true);
  assert.equal(isPublicProbeAddress('2606:4700:4700::1111'), true);
  assert.deepEqual(await probeHostedEndpoint('https://127.0.0.1/'), { state: 'unchecked' });
});
