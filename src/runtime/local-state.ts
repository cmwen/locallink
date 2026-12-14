import { serviceUnit } from './systemd';
import os from 'node:os';

import type { ServiceDefinition, ServiceRecord } from '../shared/contracts';
import { logDebug, logWarn } from '../shared/logger';
import {
  type CommandRunner,
  formatDurationFromTimestamp,
  formatMemory,
  parseCsvLine,
  parseJsonOutput,
} from '../shared/utils';
import { buildWorkspaceProcessEnv } from '../workspace/identity';
import { selectPm2Row, type Pm2Row } from './pm2';
import { withPm2WorkspaceLock } from './pm2-workspace';

interface DockerPsRow {
  ID?: string;
  Name?: string;
  Names?: string;
  Service?: string;
  State?: string;
  Status?: string;
  RunningFor?: string;
}

interface DockerStatsRow {
  Name?: string;
  CPUPerc?: string;
  MemUsage?: string;
}

type RuntimeState = Pick<ServiceRecord, 'status' | 'statusLabel' | 'statusTone' | 'cpu' | 'memory' | 'uptime'>;

function stoppedRuntimeState(group: ServiceDefinition['group']): RuntimeState {
  return {
    status: 'stopped',
    statusLabel: 'Down',
    statusTone: 'off',
    cpu: group === 'windows' ? '—' : '0%',
    memory: group === 'windows' ? '—' : '0 MB',
    uptime: '—',
  };
}

export function unknownRuntimeState(): RuntimeState {
  return {
    status: 'unknown',
    statusLabel: 'Unknown',
    statusTone: 'warn',
    cpu: '—',
    memory: '—',
    uptime: '—',
  };
}

function restartingRuntimeState(cpu: string, memory: string, uptime: string): RuntimeState {
  return {
    status: 'degraded',
    statusLabel: 'Restarting',
    statusTone: 'warn',
    cpu,
    memory,
    uptime,
  };
}

function runningRuntimeState(cpu: string, memory: string, uptime: string): RuntimeState {
  return {
    status: 'running',
    statusLabel: 'Up',
    statusTone: 'healthy',
    cpu,
    memory,
    uptime,
  };
}

function lineOrDefault(value: string | undefined, fallback: string): string {
  return value && value.trim() ? value.trim() : fallback;
}

function isRestartingState(value: string | undefined): boolean {
  return /restart|launch|starting|stopping|initializing/i.test(value ?? '');
}

async function collectDockerStates(
  root: string,
  definitions: ServiceDefinition[],
  env: Record<string, string>,
  commandRunner: CommandRunner,
): Promise<Map<string, RuntimeState>> {
  const dockerDefinitions = definitions.filter((definition) => definition.group === 'docker');
  const stateMap = new Map<string, RuntimeState>();
  if (dockerDefinitions.length === 0) {
    return stateMap;
  }

  const [psResult, statsResult] = await Promise.all([
    commandRunner('docker', ['compose', 'ps', '--all', '--format', 'json'], {
      cwd: root,
      env: buildWorkspaceProcessEnv(root, env),
      timeoutMs: 1200,
    }),
    commandRunner('docker', ['stats', '--no-stream', '--format', '{{json .}}'], {
      cwd: root,
      timeoutMs: 1200,
    }),
  ]);

  if (!psResult.ok) {
    logWarn('Docker state probe failed; marking Docker services unknown.', {
      workspaceRoot: root,
      stderr: psResult.stderr || psResult.error || 'No docker compose output',
    });
    for (const definition of dockerDefinitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  const psOutput = psResult.stdout.trim();
  const psRows = parseJsonOutput<DockerPsRow>(psResult.stdout);
  if (psOutput && psOutput !== '[]' && psRows.length === 0) {
    logWarn('Docker state probe returned unreadable output; marking Docker services unknown.', {
      workspaceRoot: root,
    });
    for (const definition of dockerDefinitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  const statsRows = statsResult.ok ? parseJsonOutput<DockerStatsRow>(statsResult.stdout) : [];

  for (const definition of dockerDefinitions) {
    const runtimeName = definition.runtimeName?.toLowerCase() ?? definition.name.toLowerCase();
    const psRow = psRows.find((row) => row.Service?.toLowerCase() === runtimeName)
      ?? psRows.find((row) => {
        if (row.Service) return false;
        const name = (row.Name || row.Names)?.toLowerCase();
        return name?.includes(runtimeName) || name?.includes(definition.name.toLowerCase());
      });

    if (!psRow) {
      stateMap.set(definition.id, stoppedRuntimeState(definition.group));
      continue;
    }

    const statsRow = statsRows.find((row) => {
      const name = row.Name?.toLowerCase();
      return !!name && ((psRow.Name || psRow.Names) ? name.includes((psRow.Name || psRow.Names || '').toLowerCase()) : false);
    });

    const rawState = (psRow.State || psRow.Status || '').toLowerCase();
    const running = rawState.includes('running');
    stateMap.set(
      definition.id,
      running
        ? runningRuntimeState(
            lineOrDefault(statsRow?.CPUPerc, '—'),
            lineOrDefault(statsRow?.MemUsage?.split('/')[0], '—'),
            lineOrDefault(psRow.RunningFor, '—'),
          )
        : isRestartingState(rawState)
          ? restartingRuntimeState(
              lineOrDefault(statsRow?.CPUPerc, '—'),
              lineOrDefault(statsRow?.MemUsage?.split('/')[0], '—'),
              lineOrDefault(psRow.RunningFor, '—'),
            )
          : stoppedRuntimeState(definition.group),
    );
  }

  return stateMap;
}

async function collectPm2States(
  root: string,
  definitions: ServiceDefinition[],
  env: Record<string, string>,
  commandRunner: CommandRunner,
): Promise<Map<string, RuntimeState>> {
  const pm2Definitions = definitions.filter(
    (definition) => definition.runtime === 'pm2' && (definition.group === 'pm2' || definition.group === 'pwa'),
  );
  const stateMap = new Map<string, RuntimeState>();
  if (pm2Definitions.length === 0) {
    return stateMap;
  }

  let result;
  try {
    result = await withPm2WorkspaceLock(
      root,
      env,
      { allowSpawn: false },
      (processEnv) => commandRunner('pm2', ['jlist'], {
        cwd: root,
        env: processEnv,
        timeoutMs: 1200,
      }),
    );
  } catch (error) {
    logWarn('PM2 workspace isolation check failed; marking PM2 services unknown.', {
      workspaceRoot: root,
      error: error instanceof Error ? error.message : String(error),
    });
    for (const definition of pm2Definitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }
  if (!result) {
    for (const definition of pm2Definitions) {
      stateMap.set(definition.id, stoppedRuntimeState(definition.group));
    }
    return stateMap;
  }
  if (!result.ok) {
    logWarn('PM2 state probe failed; marking PM2 services unknown.', {
      stderr: result.stderr || result.error || 'No PM2 output',
    });
    for (const definition of pm2Definitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  const resultOutput = result.stdout.trim();
  const rows = parseJsonOutput<Pm2Row>(result.stdout);
  if (resultOutput && resultOutput !== '[]' && rows.length === 0) {
    logWarn('PM2 state probe returned unreadable output; marking PM2 services unknown.', {});
    for (const definition of pm2Definitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  for (const definition of pm2Definitions) {
    const row = selectPm2Row(definition, rows);
    if (!row) {
      stateMap.set(definition.id, stoppedRuntimeState(definition.group));
      continue;
    }

    const status = row.pm2_env?.status ?? 'stopped';
    const cpu = `${row.monit?.cpu ?? 0}%`;
    const memory = formatMemory(row.monit?.memory ?? 0);
    const uptime = formatDurationFromTimestamp(row.pm2_env?.pm_uptime);
    if (status === 'online') {
      stateMap.set(
        definition.id,
        runningRuntimeState(cpu, memory, uptime),
      );
      continue;
    }

    stateMap.set(
      definition.id,
      isRestartingState(status) ? restartingRuntimeState(cpu, memory, uptime) : stoppedRuntimeState(definition.group),
    );
  }

  return stateMap;
}

async function collectWindowsStates(
  definitions: ServiceDefinition[],
  commandRunner: CommandRunner,
): Promise<Map<string, RuntimeState>> {
  const windowsDefinitions = definitions.filter((definition) => definition.group === 'windows');
  const stateMap = new Map<string, RuntimeState>();
  if (windowsDefinitions.length === 0) {
    return stateMap;
  }

  const isWsl = Boolean(process.env.WSL_INTEROP) || os.release().toLowerCase().includes('microsoft');
  if (!isWsl) {
    logDebug('Windows process probing is unavailable outside WSL; marking Windows services unknown.');
    for (const definition of windowsDefinitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  const result = await commandRunner('tasklist.exe', ['/FO', 'CSV', '/NH'], {
    timeoutMs: 1200,
  });
  if (!result.ok) {
    logWarn('Windows process probe failed; marking Windows services unknown.', {
      stderr: result.stderr || result.error || 'No tasklist output',
    });
    for (const definition of windowsDefinitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  const processes = new Map<string, string[]>();
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const values = parseCsvLine(line);
    if (values.length > 0) {
      processes.set(values[0].toLowerCase(), values);
    }
  }

  if (result.stdout.trim() && processes.size === 0) {
    logWarn('Windows process probe returned unreadable output; marking Windows services unknown.');
    for (const definition of windowsDefinitions) {
      stateMap.set(definition.id, unknownRuntimeState());
    }
    return stateMap;
  }

  for (const definition of windowsDefinitions) {
    const processName = definition.windowsProcessName?.toLowerCase();
    if (!processName) {
      stateMap.set(definition.id, unknownRuntimeState());
      continue;
    }

    const processRow = processes.get(processName);

    if (!processRow) {
      stateMap.set(definition.id, stoppedRuntimeState(definition.group));
      continue;
    }

    stateMap.set(
      definition.id,
      runningRuntimeState('—', lineOrDefault(processRow[4], '—'), '—'),
    );
  }

  return stateMap;
}

export async function collectLocalRuntimeStates(
  root: string,
  definitions: ServiceDefinition[],
  env: Record<string, string>,
  commandRunner: CommandRunner,
): Promise<Map<string, RuntimeState>> {
  const [dockerStates, pm2States, windowsStates, linuxStates] = await Promise.all([
    collectDockerStates(root, definitions, env, commandRunner),
    collectPm2States(root, definitions, env, commandRunner),
    collectWindowsStates(definitions, commandRunner),
    collectSystemdStates(definitions, commandRunner),
  ]);

  return new Map([...linuxStates, ...windowsStates, ...pm2States, ...dockerStates]);
}

async function collectSystemdStates(definitions: ServiceDefinition[], run: CommandRunner) {
  const states = new Map<string, RuntimeState>();
  await Promise.all(definitions.filter(d => d.runtime === 'systemd').map(async definition => {
    states.set(definition.id, unknownRuntimeState());
    try {
      const result = await run('systemctl', [
        definition.systemdScope === 'user' ? '--user' : '--system', 'show', '--property=LoadState,ActiveState,UnitFileState', serviceUnit(definition.runtimeName),
      ], { timeoutMs: 3000 });
      if (!result.ok) return;
      const fields = Object.fromEntries(result.stdout.trim().split(/\r?\n/).map(line => line.split('=')));
      if (fields.LoadState !== 'loaded') return;
      const state = fields.ActiveState;
      if (state === 'active') {
        states.set(definition.id, {
          ...runningRuntimeState('—', '—', '—'),
          statusLabel: fields.UnitFileState === 'enabled' ? 'Up · enabled' : 'Up',
        });
      } else if (state === 'inactive') {
        states.set(definition.id, { ...stoppedRuntimeState('linux'), cpu: '—', memory: '—' });
      } else if (state) {
        states.set(definition.id, { ...unknownRuntimeState(), status: 'degraded', statusLabel: state === 'failed' ? 'Failed' : 'Changing' });
      }
    } catch {
      // A missing system bus must not break snapshots of other runtimes.
    }
  }));
  return states;
}
