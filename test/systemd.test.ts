import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigRepository } from '../src/config/files';
import { LogBroker } from '../src/logs/broker';
import { TaskExecutor } from '../src/tasks/executor';
import { serviceUnit, systemdArgs } from '../src/runtime/systemd';
import { collectLocalRuntimeStates } from '../src/runtime/local-state';
import type { CommandRunner } from '../src/shared/utils';

test('systemd only accepts explicit service names', () => {
  for (const name of ['--all.service', '*.service', '../bad.service', 'foo.timer', 'a b.service']) {
    assert.throws(() => serviceUnit(name));
  }
});

test('Linux foundation start opts into boot and stop preserves enablement', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'll-linux-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'docker-compose.yml'), 'services: {}');
  await fs.writeFile(path.join(root, 'locallink.services.yml'), `services:
  - name: Foundation
    group: linux
    runtimeName: foundation.service
    startOnBoot: true
`);
  const calls: string[][] = [];
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { ok: true, code: 0, signal: null, timedOut: false, stderr: '',
      stdout: 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled' };
  };
  const repo = new ConfigRepository(root, false);
  const executor = new TaskExecutor(root, repo, new LogBroker(), run);
  for (const action of ['start', 'stop'] as const) {
    await executor.execute({ action, runtime: 'systemd', serviceName: 'Foundation' });
    assert.deepEqual(calls.at(-1), ['systemctl', '--system', '--no-ask-password',
      ...(action === 'start' ? ['enable', '--now'] : ['stop']), 'foundation.service']);
  }
  const { definitions } = await repo.loadProjectModel();
  assert.equal(serviceUnit('cockpit.socket'), 'cockpit.socket');
  assert.deepEqual(systemdArgs({ ...definitions[0], systemdScope: 'user' }, 'restart'),
    ['--user', '--no-ask-password', 'restart', 'foundation.service']);
  const states = await collectLocalRuntimeStates(root, definitions, {}, run);
  assert.equal(states.get('foundation')?.status, 'running');
  for (const [active, expected] of [['failed', 'degraded'], ['inactive', 'stopped'], ['', 'unknown']]) {
    const snapshot = await collectLocalRuntimeStates(root, definitions, {}, async () => ({
      ok: Boolean(active), code: active ? 0 : 1, signal: null, timedOut: false, stderr: '',
      stdout: 'LoadState=loaded\nActiveState=' + active,
    }));
    assert.equal(snapshot.get('foundation')?.status, expected);
  }
  assert.deepEqual(systemdArgs({ ...definitions[0], startOnBoot: false }, 'up').slice(2), ['start', 'foundation.service']);
});
