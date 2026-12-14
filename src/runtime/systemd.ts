import type { ServiceDefinition } from '../shared/contracts';

export function serviceUnit(name?: string): string {
  if (!name || name.length > 255 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:@-]*\.(?:service|socket)$/.test(name)) {
    throw new Error('systemd requires an explicit runtimeName such as worker.service');
  }
  return name;
}

export function systemdArgs(definition: ServiceDefinition, action: string): string[] {
  const unit = serviceUnit(definition.runtimeName);
  const verb = action === 'up' ? 'start' : action;
  if (!['start', 'restart', 'stop'].includes(verb)) {
    throw new Error('Unsupported systemd action');
  }
  const args = [definition.systemdScope === 'user' ? '--user' : '--system', '--no-ask-password'];
  if (definition.startOnBoot && verb === 'start') {
    return [...args, 'enable', '--now', unit];
  }
  return [...args, verb, unit];
}
