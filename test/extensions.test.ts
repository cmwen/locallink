import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildExtensionWorkspace } from '../src/runtime/extensions';
import type { CommandResult, CommandRunner } from '../src/shared/utils';

function result(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    ok: true,
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    ...overrides,
  };
}

test('Tailscale extension exposes Serve routes without appending internal ports to tailnet hosts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-extensions-'));
  await fs.writeFile(
    path.join(root, 'locallink.extensions.yml'),
    [
      'extensions:',
      '  - id: tailscale',
      '    enabled: true',
      '    command: tailscale',
      '',
    ].join('\n'),
    'utf8',
  );

  const commandRunner: CommandRunner = async (command, args) => {
    if (command !== 'tailscale') {
      return result({ ok: false, code: null, stderr: `spawn ${command} ENOENT`, error: `spawn ${command} ENOENT` });
    }

    if (args[0] === 'version') {
      return result({ stdout: '1.80.0' });
    }

    if (args[0] === 'status') {
      return result({
        stdout: JSON.stringify({
          Self: {
            DNSName: 'mini-wsl.tail2e322f.ts.net.',
            TailscaleIPs: ['100.118.5.8'],
          },
        }),
      });
    }

    if (args.join(' ') === 'serve status --json') {
      return result({
        stdout: JSON.stringify({
          Services: {
            'svc:locallink': {
              Web: {
                'locallink.tail2e322f.ts.net:443': {
                  Handlers: {
                    '/': {
                      Proxy: 'http://127.0.0.1:8791',
                    },
                  },
                },
              },
            },
          },
        }),
      });
    }

    return result();
  };

  const workspace = await buildExtensionWorkspace(root, {}, commandRunner);
  const tailscale = workspace.extensions.find((extension) => extension.id === 'tailscale');

  assert.ok(tailscale);
  assert.equal(tailscale.status, 'enabled');
  assert.equal(tailscale.routes?.[0]?.url, 'https://locallink.tail2e322f.ts.net/');
  assert.equal(tailscale.routes?.[0]?.targetPort, '8791');
  assert.equal(tailscale.routes?.[0]?.sourcePort, '443');
  assert.ok(!tailscale.urls?.some((url) => url.includes(':8791')));
});

test('Tailscale extension reads Docker serve config from workspace extension service', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locallink-extensions-'));
  await fs.mkdir(path.join(root, 'edge'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'locallink.extensions.yml'),
    [
      'extensions:',
      '  - id: tailscale',
      '    enabled: true',
      '    command: tailscale',
      '',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(root, 'locallink.services.yml'),
    [
      'services:',
      '  - name: locallink-dashboard-ui',
      '    portEnv: LOCALLINK_DASHBOARD_PORT',
      '',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(root, 'docker-compose.yml'),
    [
      'services:',
      '  tailscale-pwa-edge:',
      '    image: tailscale/tailscale:latest',
      '    environment:',
      '      TS_SERVE_CONFIG: /config/serve-config.json',
      '      TS_HOSTNAME: "${TAILSCALE_HOSTNAME}"',
      '    volumes:',
      '      - ./edge/tailscale-serve.json:/config/serve-config.json:ro',
      '    labels:',
      '      locallink.name: tailscale-pwa-edge',
      '      locallink.tags: docker,tailscale,https,edge',
      '',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(root, 'edge', 'Caddyfile'),
    [
      ':2010 {',
      '  reverse_proxy {$PWA_EDGE_UPSTREAM_HOST}:{$LOCALLINK_DASHBOARD_PORT}',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(root, 'edge', 'tailscale-serve.json'),
    JSON.stringify({
      TCP: {
        '443': {
          HTTPS: true,
        },
        '7443': {
          HTTPS: true,
        },
      },
      Web: {
        '${TS_CERT_DOMAIN}:443': {
          Handlers: {
            '/': {
              Proxy: 'http://127.0.0.1:8080',
            },
          },
        },
        '${TS_CERT_DOMAIN}:7443': {
          Handlers: {
            '/': {
              Proxy: 'http://127.0.0.1:2010',
            },
          },
        },
      },
    }),
    'utf8',
  );

  const commandRunner: CommandRunner = async (command, args) => {
    if (command === 'docker' && args.join(' ').includes('tailscale-pwa-edge tailscale status --json')) {
      return result({
        stdout: JSON.stringify({
          CurrentTailnet: {
            Name: 'tail2e322f.ts.net',
          },
        }),
      });
    }

    if (command !== 'tailscale') {
      return result({ ok: false, code: null, stderr: `spawn ${command} ENOENT`, error: `spawn ${command} ENOENT` });
    }

    if (args[0] === 'version') {
      return result({ stdout: '1.98.4' });
    }

    if (args[0] === 'status') {
      return result({
        stdout: JSON.stringify({}),
      });
    }

    if (args.join(' ') === 'serve status --json') {
      return result({
        stdout: JSON.stringify({}),
      });
    }

    return result();
  };

  const workspace = await buildExtensionWorkspace(
    root,
    {
      TAILSCALE_HOSTNAME: 'locallink-pwa-edge',
      LOCALLINK_DASHBOARD_PORT: '4011',
      PWA_EDGE_UPSTREAM_HOST: 'host.docker.internal',
    },
    commandRunner,
  );
  const tailscale = workspace.extensions.find((extension) => extension.id === 'tailscale');

  assert.ok(tailscale);
  assert.equal(tailscale.status, 'enabled');
  assert.deepEqual(tailscale.exposedPorts, ['443', '7443']);
  assert.equal(tailscale.routes?.[0]?.url, 'https://locallink-pwa-edge.tail2e322f.ts.net/');
  assert.equal(tailscale.routes?.[1]?.url, 'https://locallink-pwa-edge.tail2e322f.ts.net:7443/');
  assert.equal(tailscale.routes?.[1]?.targetPort, '2010');
  assert.equal(tailscale.routes?.[1]?.serviceName, 'locallink-dashboard-ui');
});
