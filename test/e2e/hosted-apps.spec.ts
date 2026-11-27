import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect, test as base } from '@playwright/test';

import { AppContext } from '../../dist/app-context';

const test = base.extend<{
  workspace: { url: string; rejectCloudflare: () => void };
}>({
  workspace: async ({}, use) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-hosted-e2e-'));
    const originalFetch = globalThis.fetch;
    let server: ReturnType<AppContext['createServer']> | undefined;
    let rejectCloudflare = false;
    try {
      const manifest = await fs.readFile('examples/hosted-apps/locallink.extensions.yml', 'utf8');
      await fs.writeFile(path.join(root, 'locallink.extensions.yml'), manifest.replace(
        'url: https://cost.example.com/',
        'url: https://cost.example.com/\n    manageUrl: https://chatgpt.com/',
      ));
      await fs.writeFile(path.join(root, '.env'), 'CLOUDFLARE_API_TOKEN=browser-test-token\n');
      await fs.writeFile(path.join(root, 'docker-compose.yml'), [
        'services:',
        '  local-fixture:',
        '    image: example/local-fixture',
        '    labels:',
        '      locallink.name: Local Fixture',
      ].join('\n'));

      // Stub the provider boundary. Chromium uses LocalLink's real HTTP endpoints.
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== 'https://api.cloudflare.com') return originalFetch(input, init);
        if (rejectCloudflare || new Headers(init?.headers).get('Authorization') !== 'Bearer browser-test-token') {
          return new Response(null, { status: 403 });
        }
        if (url.pathname.endsWith('/workers/scripts/clef-tagger/deployments')) {
          return Response.json({ success: true, result: { deployments: [
            { id: 'clef-current', created_on: '2026-11-25T00:00:00Z' },
          ] } });
        }
        if (url.pathname.endsWith('/pages/projects/openrouter-chat/deployments') && url.searchParams.get('env') === 'production') {
          return Response.json({ success: true, result: [
            { id: 'pages-failed', created_on: '2026-11-26T00:00:00Z', environment: 'production', latest_stage: { name: 'build', status: 'failure' } },
            { id: 'pages-succeeded', created_on: '2026-11-25T00:00:00Z', environment: 'production', latest_stage: { name: 'deploy', status: 'success' } },
          ] });
        }
        if (url.pathname.endsWith('/workers/scripts/openrouter-chat-api/deployments')) {
          return Response.json({ success: true, result: { deployments: [
            { id: 'api-current', created_on: '2026-11-25T00:00:00Z' },
          ] } });
        }
        if (url.pathname.endsWith('/dns_records') && url.searchParams.get('name.exact') === 'gpt.example.com') {
          return Response.json({ success: true, result: [{ type: 'CNAME', name: 'gpt.example.com' }] });
        }
        return new Response(null, { status: 404 });
      };

      const context = new AppContext(root);
      server = context.createServer();
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      await use({ url, rejectCloudflare: () => { rejectCloudflare = true; } });
    } finally {
      globalThis.fetch = originalFetch;
      await server?.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
});

test('reads the hosted inventory and shows deployment history and provider links in the dashboard', async ({ page, workspace }) => {
  await page.goto(`${workspace.url}/current`);
  await expect(page.getByRole('button', { name: /Local Fixture/ })).toBeVisible();
  const hosted = page.getByRole('region', { name: 'Hosted apps' });
  await expect(hosted.getByRole('article')).toHaveCount(4);

  const openRouter = hosted.getByRole('article').filter({ hasText: 'OpenRouter Chat' });
  await expect(openRouter.getByText('Cloudflare Worker · openrouter-chat-api · production')).toBeVisible();
  await expect(openRouter.getByText('Latest deployment: serving')).toBeVisible();
  await openRouter.getByText('Latest deployment: failed').click();
  await expect(openRouter.getByText(/· succeeded$/)).toBeVisible();

  const luma = hosted.getByRole('article').filter({ hasText: 'Luma Image Studio' });
  await expect(luma.getByText('ChatGPT Site', { exact: true })).toBeVisible();
  await expect(luma.getByText('Cloudflare DNS records: CNAME.')).toBeVisible();

  const aiCostLens = hosted.getByRole('article').filter({ hasText: 'AI Cost Lens' });
  await expect(aiCostLens.getByText(/Declared access: restricted/)).toBeVisible();
  await expect(aiCostLens.getByRole('link', { name: 'Open app' })).toHaveAttribute('href', 'https://cost.example.com/');
  await expect(aiCostLens.getByRole('link', { name: 'Manage with provider' })).toHaveAttribute('href', 'https://chatgpt.com/');

  const nav = page.getByRole('navigation', { name: 'Workspace navigation' });
  await nav.getByRole('link', { name: /Connections/ }).click();
  await expect(page).toHaveURL(/\/extensions$/);
  await page.getByRole('searchbox').fill('openrouter-chat-api');
  await expect(hosted.getByRole('article')).toHaveCount(1);
  await expect(openRouter).toBeVisible();
  await expect(page.getByText('No matching connections or configuration')).toHaveCount(0);
});

test('refresh reports lost provider access while local services and ChatGPT Sites stay visible', async ({ page, workspace }) => {
  await page.goto(`${workspace.url}/current`);
  const hosted = page.getByRole('region', { name: 'Hosted apps' });
  const clef = hosted.getByRole('article').filter({ hasText: 'Clef Tagger' });
  await expect(clef.getByText('Latest deployment: serving')).toBeVisible();

  workspace.rejectCloudflare();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(clef.getByText('Cloudflare rejected the credentials or permissions.')).toBeVisible();
  await expect(clef.getByText('Latest deployment: serving')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Local Fixture/ })).toBeVisible();
  const aiCostLens = hosted.getByRole('article').filter({ hasText: 'AI Cost Lens' });
  await expect(aiCostLens.getByText('View deployment details in ChatGPT Sites.')).toBeVisible();
});
