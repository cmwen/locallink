import type { TaskRuntime } from './contracts';
import { isCommandMissingResult, runCommand, type CommandOptions, type CommandRunner } from './utils';

export type ExternalToolKey = 'docker' | 'pm2' | 'task' | 'systemctl';

export interface ExternalToolSpec {
  key: ExternalToolKey;
  command: string;
  label: string;
  versionArgs: string[];
  installHint: string;
}

export interface ExternalToolProbe {
  spec: ExternalToolSpec;
  status: 'ok' | 'missing' | 'degraded';
  detail: string;
}

const EXTERNAL_TOOL_SPECS: Record<ExternalToolKey, ExternalToolSpec> = {
  docker: {
    key: 'docker',
    command: 'docker',
    label: 'Docker CLI',
    versionArgs: ['--version'],
    installHint:
      'Install Docker Desktop or Docker Engine and ensure `docker` is on PATH.',
  },
  pm2: {
    key: 'pm2',
    command: 'pm2',
    label: 'PM2',
    // PM2's version and help commands both connect to (and may initialize) its
    // daemon, so PM2 availability is resolved through PATH instead.
    versionArgs: [],
    installHint:
      'Install PM2 with `pnpm add -g pm2` or `npm install -g pm2`, then retry the PM2-backed service.',
  },
  systemctl: {
    key: 'systemctl', command: 'systemctl', label: 'systemd', versionArgs: ['--version'],
    installHint: 'Run LocalLink on a Linux host with systemd.',
  },
  task: {
    key: 'task',
    command: 'task',
    label: 'Task',
    versionArgs: ['--version'],
    installHint:
      'Install go-task from https://taskfile.dev/installation/ and ensure `task` is on PATH.',
  },
};

export function getExternalToolSpec(key: ExternalToolKey): ExternalToolSpec {
  return EXTERNAL_TOOL_SPECS[key];
}

export function getExternalToolSpecForRuntime(runtime: TaskRuntime): ExternalToolSpec {
  switch (runtime) {
    case 'docker':
      return EXTERNAL_TOOL_SPECS.docker;
    case 'pm2':
      return EXTERNAL_TOOL_SPECS.pm2;
    case 'systemd':
      return EXTERNAL_TOOL_SPECS.systemctl;
    case 'taskfile':
      return EXTERNAL_TOOL_SPECS.task;
  }
}

export async function probeExternalTool(
  key: ExternalToolKey,
  commandRunner: CommandRunner = runCommand,
  commandOptions: CommandOptions = {},
): Promise<ExternalToolProbe> {
  const spec = getExternalToolSpec(key);
  const probeCommand = key === 'pm2'
    ? (process.platform === 'win32' ? 'where' : 'which')
    : spec.command;
  const probeArgs = key === 'pm2' ? [spec.command] : spec.versionArgs;
  const versionResult = await commandRunner(probeCommand, probeArgs, {
    ...commandOptions,
    timeoutMs: commandOptions.timeoutMs ?? 2_000,
  });

  if (isCommandMissingResult(versionResult) || (key === 'pm2' && !versionResult.ok)) {
    return {
      spec,
      status: 'missing',
      detail: `${spec.label} is not installed. ${spec.installHint}`,
    };
  }

  if (!versionResult.ok) {
    return {
      spec,
      status: 'degraded',
      detail: `${spec.label} is installed but did not respond cleanly. ${
        versionResult.stderr || versionResult.error || spec.installHint
      }`.trim(),
    };
  }

  if (key === 'docker') {
    const daemonResult = await commandRunner('docker', ['info', '--format', '{{json .ServerVersion}}'], {
      ...commandOptions,
      timeoutMs: 2_500,
    });

    if (isCommandMissingResult(daemonResult)) {
      return {
        spec,
        status: 'missing',
        detail: `${spec.label} is not installed. ${spec.installHint}`,
      };
    }

    if (!daemonResult.ok) {
      return {
        spec,
        status: 'degraded',
        detail:
          'Docker is installed but the daemon is unavailable. Start Docker Desktop or the Docker service before using Docker-backed actions.',
      };
    }
  }

  return {
    spec,
    status: 'ok',
    detail: `${spec.label} is available on PATH.`,
  };
}
