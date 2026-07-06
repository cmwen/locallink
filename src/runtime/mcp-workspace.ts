import fs from 'node:fs/promises';
import path from 'node:path';

import type { McpServerRecord, McpWorkspace, ServiceRecord, StatCard } from '../shared/contracts';
import { slugify } from '../shared/utils';

interface McpRegistryServer {
  id?: string;
  name?: string;
  transport?: string;
  command?: string;
  args?: unknown;
  cwd?: string;
  url?: string;
  env?: unknown;
}

interface McpRegistry {
  servers?: unknown;
}

const SECRET_PATTERN = /(token|secret|password|key|credential)/i;

function isMcpService(service: ServiceRecord): boolean {
  const haystack = [
    service.group,
    service.kind,
    service.name,
    service.tags,
    service.notes,
    service.detail,
    service.toolSource?.ref,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return service.group === 'mcp' || /\bmcp\b/.test(haystack);
}

function normalizeTransport(value: unknown): McpServerRecord['transport'] {
  const transport = String(value || '').toLowerCase();
  if (transport === 'stdio' || transport === 'http' || transport === 'sse') {
    return transport;
  }
  return 'unknown';
}

function normalizeArgs(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/\s+/).map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function normalizeEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => Boolean(key))
      .map(([key, entry]) => [key, maskEnvValue(key, String(entry ?? ''))]),
  );
}

function maskEnvValue(key: string, value: string): string {
  if (!value) {
    return '';
  }
  return SECRET_PATTERN.test(key) ? '••••••••' : value;
}

function commandFromService(service: ServiceRecord): string | undefined {
  if (!service.script) {
    return undefined;
  }
  return service.args && Array.isArray(service.args)
    ? [service.script, ...service.args.map(String)].join(' ')
    : [service.script, service.args ? String(service.args) : ''].filter(Boolean).join(' ');
}

function transportFromService(service: ServiceRecord, env: Record<string, string>): McpServerRecord['transport'] {
  const mode = env.LOCALLINK_MCP_MODE;
  if (mode) {
    return normalizeTransport(mode);
  }
  return service.port && service.port !== '—' ? 'http' : 'stdio';
}

function serviceEnv(service: ServiceRecord, env: Record<string, string>): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const key of service.envVars || []) {
    if (env[key] !== undefined) {
      entries[key] = maskEnvValue(key, env[key]);
    }
  }
  for (const key of Object.keys(env).filter((entry) => entry.startsWith('LOCALLINK_MCP_'))) {
    entries[key] = maskEnvValue(key, env[key]);
  }
  return entries;
}

function registryServers(raw: unknown): McpRegistryServer[] {
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is McpRegistryServer => !!entry && typeof entry === 'object');
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter((entry): entry is [string, McpRegistryServer] => !!entry[1] && typeof entry[1] === 'object')
      .map(([id, server]) => ({ id, ...server }));
  }
  return [];
}

async function readRegistry(root: string): Promise<McpRegistry> {
  try {
    const raw = await fs.readFile(path.join(root, 'mcp-registry.json'), 'utf8');
    return raw.trim() ? (JSON.parse(raw) as McpRegistry) : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    return {};
  }
}

export function buildMcpEnvironment(
  root: string,
  env: Record<string, string>,
  services: Pick<ServiceRecord, 'name' | 'runtimeName' | 'group' | 'kind' | 'tags' | 'notes' | 'detail' | 'toolSource' | 'script' | 'args'>[],
): Record<string, string> {
  const mcpService = services.find((service) => {
    const record = {
      ...service,
      status: 'unknown',
      statusLabel: 'Unknown',
      statusTone: 'warn',
      port: '—',
      cpu: '—',
      memory: '—',
      uptime: '—',
    } as ServiceRecord;
    return isMcpService(record);
  });
  const command = mcpService?.script
    ? commandFromService(mcpService as ServiceRecord)
    : `node ${path.join(root, 'node_modules', '.bin', 'locallink')} mcp --workspace ${root}`;

  return {
    LOCALLINK_MCP_MODE: env.LOCALLINK_MCP_MODE || 'stdio',
    LOCALLINK_MCP_REGISTRY_PATH: env.LOCALLINK_MCP_REGISTRY_PATH || path.join(root, 'mcp-registry.json'),
    LOCALLINK_MCP_SERVICE_NAME: env.LOCALLINK_MCP_SERVICE_NAME || mcpService?.name || 'LocalLink MCP Core',
    LOCALLINK_MCP_RUNTIME_NAME: env.LOCALLINK_MCP_RUNTIME_NAME || mcpService?.runtimeName || '',
    LOCALLINK_MCP_COMMAND: env.LOCALLINK_MCP_COMMAND || command || '',
  };
}

export async function buildMcpWorkspace(
  root: string,
  env: Record<string, string>,
  services: ServiceRecord[],
): Promise<McpWorkspace> {
  const registry = await readRegistry(root);
  const registryPath = env.LOCALLINK_MCP_REGISTRY_PATH || path.join(root, 'mcp-registry.json');
  const derivedEnv = buildMcpEnvironment(root, env, services);
  const mcpServices = services.filter(isMcpService);

  const serviceServers = mcpServices.map<McpServerRecord>((service) => ({
    id: service.id || slugify(service.name),
    name: service.name,
    transport: transportFromService(service, { ...env, ...derivedEnv }),
    status: service.status,
    statusLabel: service.statusLabel,
    statusTone: service.statusTone,
    detail: service.detail,
    command: commandFromService(service) || service.blueprint?.command || derivedEnv.LOCALLINK_MCP_COMMAND,
    args: normalizeArgs(service.args),
    cwd: service.cwd,
    url: service.port && service.port !== '—' ? `http://${env.LOCALLINK_BIND_HOST || '127.0.0.1'}:${service.port}` : undefined,
    serviceName: service.name,
    runtimeName: service.runtimeName,
    env: serviceEnv(service, { ...env, ...derivedEnv }),
  }));

  const registryRecords = registryServers(registry.servers).map<McpServerRecord>((server) => ({
    id: slugify(server.id || server.name || server.command || 'mcp-server'),
    name: server.name || server.id || 'MCP server',
    transport: normalizeTransport(server.transport || (server.url ? 'http' : 'stdio')),
    status: 'unknown',
    statusLabel: 'Configured',
    statusTone: 'warn',
    detail: server.url ? 'MCP registry endpoint declared in mcp-registry.json.' : 'MCP registry stdio command declared in mcp-registry.json.',
    command: server.command,
    args: normalizeArgs(server.args),
    cwd: server.cwd,
    url: server.url,
    env: normalizeEnv(server.env),
  }));

  const deduped = new Map<string, McpServerRecord>();
  for (const server of [...serviceServers, ...registryRecords]) {
    const key = server.serviceName || server.name || server.id;
    const existing = deduped.get(key);
    if (existing) {
      deduped.set(key, {
        ...server,
        ...existing,
        command: existing.command || server.command,
        args: existing.args && existing.args.length > 0 ? existing.args : server.args,
        cwd: existing.cwd || server.cwd,
        url: existing.url || server.url,
        env: {
          ...(server.env || {}),
          ...(existing.env || {}),
        },
      });
      continue;
    }
    deduped.set(key, server);
  }
  const servers = [...deduped.values()];
  const running = servers.filter((server) => server.status === 'running').length;
  const configured = registryRecords.length;
  const summary: StatCard[] = [
    {
      label: 'MCP servers',
      value: String(servers.length),
      detail: 'Declared services + registry entries',
    },
    {
      label: 'Running',
      value: String(running),
      detail: 'Verified from runtime probes',
    },
    {
      label: 'Registry entries',
      value: String(configured),
      detail: 'Read from mcp-registry.json',
    },
    {
      label: 'Mode',
      value: derivedEnv.LOCALLINK_MCP_MODE,
      detail: 'Exported to service environments',
    },
  ];

  return {
    summary,
    servers,
    registryPath,
    env: Object.fromEntries(Object.entries(derivedEnv).map(([key, value]) => [key, maskEnvValue(key, value)])),
  };
}
