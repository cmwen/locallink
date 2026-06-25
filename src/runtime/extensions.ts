import fs from 'node:fs/promises';
import path from 'node:path';

import { parseDocument } from 'yaml';

import type {
  ExtensionKind,
  ExtensionRecord,
  ExtensionRoute,
  ExtensionStatus,
  ExtensionWorkspace,
  StatCard,
} from '../shared/contracts';
import {
  type CommandRunner,
  parseJsonOutput,
  runCommand,
} from '../shared/utils';

export interface ExtensionDefinition {
  id: string;
  name?: string;
  kind?: ExtensionKind;
  enabled?: boolean;
  command?: string;
  docsUrl?: string;
  requiredEnv?: string[];
  urls?: string[];
  exposedPorts?: string[];
  routes?: ExtensionRoute[];
}

interface TailscaleStatus {
  BackendState?: string;
  AuthURL?: string;
  Self?: {
    DNSName?: string;
    TailscaleIPs?: string[];
  };
  MagicDNSSuffix?: string;
  CurrentTailnet?: {
    Name?: string;
  };
  CertDomains?: string[] | null;
}

const BUILTIN_EXTENSIONS: ExtensionDefinition[] = [
  {
    id: 'dashboard',
    name: 'Dashboard',
    kind: 'dashboard',
    enabled: false,
    docsUrl: 'https://github.com/cmwen/locallink',
  },
  {
    id: 'caddy',
    name: 'Caddy Reverse Proxy',
    kind: 'reverse-proxy',
    enabled: false,
    command: 'caddy',
    docsUrl: 'https://caddyserver.com/docs/',
  },
  {
    id: 'tailscale',
    name: 'Tailscale Network Edge',
    kind: 'network-edge',
    enabled: false,
    command: 'tailscale',
    docsUrl: 'https://tailscale.com/kb',
  },
  {
    id: 'openobserve',
    name: 'OpenObserve OTEL',
    kind: 'observability',
    enabled: false,
    docsUrl: 'https://openobserve.ai/docs/',
    requiredEnv: [
      'OPENOBSERVE_ENDPOINT',
      'OPENOBSERVE_ORGANIZATION',
      'OPENOBSERVE_STREAM',
      'OPENOBSERVE_TOKEN',
    ],
  },
];

async function readFileOrEmpty(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

function parseExtensionDefinitions(raw: string): ExtensionDefinition[] {
  if (!raw.trim()) {
    return [];
  }

  const document = parseDocument(raw);
  const parsed = document.toJS() as { extensions?: unknown };
  if (!Array.isArray(parsed?.extensions)) {
    return [];
  }

  return parsed.extensions
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => ({
      id: String(item.id ?? '').trim(),
      name: typeof item.name === 'string' ? item.name : undefined,
      kind: isExtensionKind(item.kind) ? item.kind : undefined,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : undefined,
      command: typeof item.command === 'string' ? item.command : undefined,
      docsUrl: typeof item.docsUrl === 'string' ? item.docsUrl : undefined,
      requiredEnv: normalizeStringList(item.requiredEnv),
      urls: normalizeStringList(item.urls),
      exposedPorts: normalizeStringList(item.exposedPorts),
      routes: normalizeExtensionRoutes(item.routes),
    }))
    .filter((item) => item.id);
}

function isExtensionKind(value: unknown): value is ExtensionKind {
  return (
    value === 'dashboard' ||
    value === 'reverse-proxy' ||
    value === 'network-edge' ||
    value === 'observability' ||
    value === 'custom'
  );
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const normalized = value.map((item) => String(item).trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeMetadataList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[;,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeExtensionRoutes(value: unknown): ExtensionRoute[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const routes = value
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => ({
      label: String(item.label || item.url || 'Route').trim(),
      url: String(item.url || '').trim(),
      target: typeof item.target === 'string' ? item.target.trim() : undefined,
      targetPort: item.targetPort === undefined ? undefined : String(item.targetPort).trim(),
      sourcePort: item.sourcePort === undefined ? undefined : String(item.sourcePort).trim(),
      path: typeof item.path === 'string' ? item.path.trim() : undefined,
      serviceName: typeof item.serviceName === 'string' ? item.serviceName.trim() : undefined,
    }))
    .filter((route) => route.url);

  return routes.length > 0 ? routes : undefined;
}

function mergeDefinitions(configured: ExtensionDefinition[]): ExtensionDefinition[] {
  const byId = new Map<string, ExtensionDefinition>();
  for (const extension of BUILTIN_EXTENSIONS) {
    byId.set(extension.id, extension);
  }
  for (const extension of configured) {
    byId.set(extension.id, {
      ...byId.get(extension.id),
      ...extension,
      enabled: extension.enabled ?? byId.get(extension.id)?.enabled ?? false,
    });
  }

  return [...byId.values()];
}

export async function loadExtensionDefinitions(root: string): Promise<ExtensionDefinition[]> {
  const configured = parseExtensionDefinitions(await readFileOrEmpty(path.join(root, 'locallink.extensions.yml')));
  return mergeDefinitions(configured);
}

function boolEnv(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? '');
}

function statusLabel(status: ExtensionStatus): string {
  switch (status) {
    case 'enabled':
      return 'Enabled';
    case 'available':
      return 'Available';
    case 'needs_config':
      return 'Needs config';
    case 'missing':
      return 'Missing';
    case 'disabled':
    default:
      return 'Disabled';
  }
}

function baseRecord(definition: ExtensionDefinition, status: ExtensionStatus, detail: string): ExtensionRecord {
  return {
    id: definition.id,
    name: definition.name || definition.id,
    kind: definition.kind || 'custom',
    enabled: definition.enabled === true,
    status,
    statusLabel: statusLabel(status),
    detail,
    docsUrl: definition.docsUrl,
    command: definition.command,
    requiredEnv: definition.requiredEnv,
    urls: definition.urls,
    exposedPorts: definition.exposedPorts,
    routes: definition.routes,
  };
}

async function commandVersion(
  commandRunner: CommandRunner,
  command: string,
  args: string[],
): Promise<string | undefined> {
  const result = await commandRunner(command, args, {
    timeoutMs: 1200,
  });
  if (!result.ok) {
    return undefined;
  }

  return (result.stdout || result.stderr).trim().split(/\r?\n/)[0]?.trim() || undefined;
}

async function readCaddyfileHints(root: string): Promise<{ urls: string[]; exposedPorts: string[] }> {
  const raw = await readFileOrEmpty(path.join(root, 'Caddyfile'));
  if (!raw.trim()) {
    return { urls: [], exposedPorts: [] };
  }

  const urls = new Set<string>();
  const exposedPorts = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const firstToken = trimmed.split(/\s+/)[0] ?? '';
    if (/^[A-Za-z0-9*_.:-]+$/.test(firstToken) && !['reverse_proxy', 'handle', 'route'].includes(firstToken)) {
      urls.add(firstToken);
    }
    const proxyMatch = trimmed.match(/reverse_proxy\s+(?:https?:\/\/)?[^:}\s]+:(\d+)/);
    if (proxyMatch) {
      exposedPorts.add(proxyMatch[1]);
    }
  }

  return {
    urls: [...urls].slice(0, 8),
    exposedPorts: [...exposedPorts].slice(0, 8),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeLabels(labels: unknown): Record<string, string> {
  if (!labels) return {};
  if (Array.isArray(labels)) {
    return Object.fromEntries(
      labels
        .filter((label): label is string => typeof label === 'string')
        .map((label) => {
          const index = label.indexOf('=');
          return index === -1 ? [label, ''] : [label.slice(0, index), label.slice(index + 1)];
        }),
    );
  }
  if (isRecord(labels)) {
    return Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, String(value)]));
  }
  return {};
}

function normalizeEnvironment(environment: unknown): Record<string, string> {
  if (!environment) return {};
  if (Array.isArray(environment)) {
    return Object.fromEntries(
      environment
        .filter((item): item is string => typeof item === 'string')
        .map((item) => {
          const index = item.indexOf('=');
          return index === -1 ? [item, ''] : [item.slice(0, index), item.slice(index + 1)];
        }),
    );
  }
  if (isRecord(environment)) {
    return Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, String(value)]));
  }
  return {};
}

function resolveEnvReferences(value: string, env: Record<string, string>, extraEnv: Record<string, string> = {}): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?}/g, (_match, key: string, operator: string | undefined, fallback: string | undefined) => {
    const resolved = extraEnv[key] ?? env[key];
    if (resolved !== undefined && (resolved !== '' || operator !== ':-')) {
      return resolved;
    }
    return fallback ?? '';
  });
}

function resolveWorkspacePath(root: string, value: string, env: Record<string, string>): string {
  const resolved = resolveEnvReferences(value, env);
  return path.isAbsolute(resolved) ? resolved : path.resolve(root, resolved);
}

function normalizeVolumeMounts(volumes: unknown, env: Record<string, string>): Array<{ source: string; target: string }> {
  if (!Array.isArray(volumes)) return [];
  return volumes
    .map((volume) => {
      if (typeof volume === 'string') {
        const [source, target] = volume.split(':');
        if (!source || !target) return undefined;
        return {
          source: resolveEnvReferences(source, env),
          target,
        };
      }
      if (isRecord(volume) && typeof volume.source === 'string' && typeof volume.target === 'string') {
        return {
          source: resolveEnvReferences(volume.source, env),
          target: volume.target,
        };
      }
      return undefined;
    })
    .filter((mount): mount is { source: string; target: string } => !!mount);
}

function stripServicePrefix(value: string): string {
  return value.replace(/^svc:/, '').trim();
}

function parsePortFromUrlLike(value: string | undefined): string | undefined {
  if (!value) return undefined;

  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.port) return parsed.port;
    if (parsed.protocol === 'https:') return '443';
    if (parsed.protocol === 'http:') return '80';
  } catch {
    const match = value.match(/:(\d+)(?:[/?#]|$)/);
    return match?.[1];
  }

  return undefined;
}

function inferServeProtocol(host: string): 'http' | 'https' {
  const port = parsePortFromUrlLike(host);
  return port === '80' ? 'http' : 'https';
}

function buildServeUrl(host: string, routePath: string): string {
  const hasProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(host);
  const base = hasProtocol ? host : `${inferServeProtocol(host)}://${host}`;
  try {
    const parsed = new URL(base);
    const pathPart = routePath && routePath !== '/' ? routePath : '/';
    parsed.pathname = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
    return parsed.href;
  } catch {
    return '';
  }
}

function extractTailscaleServeRoutes(input: unknown): ExtensionRoute[] {
  const routes: ExtensionRoute[] = [];

  const visit = (value: unknown, serviceName = ''): void => {
    if (!isRecord(value)) return;

    if (isRecord(value.Services)) {
      for (const [rawName, service] of Object.entries(value.Services)) {
        visit(service, stripServicePrefix(rawName));
      }
    }

    if (isRecord(value.Web)) {
      for (const [host, webRoute] of Object.entries(value.Web)) {
        if (!isRecord(webRoute) || !isRecord(webRoute.Handlers)) continue;
        for (const [routePath, handler] of Object.entries(webRoute.Handlers)) {
          if (!isRecord(handler)) continue;
          const target = typeof handler.Proxy === 'string' ? handler.Proxy : undefined;
          const url = buildServeUrl(host, routePath);
          if (!url) continue;
          routes.push({
            label: serviceName || host,
            url,
            target,
            targetPort: parsePortFromUrlLike(target),
            sourcePort: parsePortFromUrlLike(host),
            path: routePath,
            serviceName,
          });
        }
      }
    }

    for (const [key, child] of Object.entries(value)) {
      if (key === 'Services' || key === 'Web') continue;
      if (isRecord(child)) visit(child, serviceName);
    }
  };

  visit(input);
  const seen = new Set<string>();
  return routes.filter((route) => {
    const key = `${route.url}|${route.target || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractTailscaleServePorts(input: unknown): string[] {
  const ports = new Set<string>();

  const visit = (value: unknown): void => {
    if (!isRecord(value)) return;

    if (isRecord(value.TCP)) {
      for (const port of Object.keys(value.TCP)) {
        if (/^\d+$/.test(port)) ports.add(port);
      }
    }

    if (isRecord(value.Web)) {
      for (const host of Object.keys(value.Web)) {
        const port = parsePortFromUrlLike(host);
        if (port) ports.add(port);
      }
    }

    for (const child of Object.values(value)) {
      if (isRecord(child)) visit(child);
    }
  };

  visit(input);
  return [...ports];
}

function normalizeRouteUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function mergeExtensionRoutes(routes: ExtensionRoute[]): ExtensionRoute[] {
  const byUrl = new Map<string, ExtensionRoute>();
  for (const route of routes) {
    const key = normalizeRouteUrl(route.url);
    const existing = byUrl.get(key);
    if (!existing) {
      byUrl.set(key, route);
      continue;
    }

    if ((route.serviceName && !existing.serviceName) || (route.label && existing.label === existing.url)) {
      byUrl.set(key, {
        ...existing,
        ...route,
      });
    }
  }
  return [...byUrl.values()];
}

function deriveTailnetSuffix(status: TailscaleStatus | undefined): string | undefined {
  const explicit = status?.MagicDNSSuffix || status?.CurrentTailnet?.Name;
  if (explicit) return explicit.replace(/^\./, '').replace(/\.$/, '');

  const dnsName = status?.Self?.DNSName?.replace(/\.$/, '');
  if (!dnsName) return undefined;

  const [, ...suffixParts] = dnsName.split('.');
  return suffixParts.length > 0 ? suffixParts.join('.') : undefined;
}

function deriveTailscaleCertDomain(env: Record<string, string>, status: TailscaleStatus | undefined): string | undefined {
  const explicit = env.TS_CERT_DOMAIN || env.TAILSCALE_CERT_DOMAIN;
  if (explicit) return explicit.replace(/\.$/, '');

  const certDomain = status?.CertDomains?.find((domain) => Boolean(domain));
  if (certDomain) return certDomain.replace(/\.$/, '');

  const hostname = env.TAILSCALE_HOSTNAME;
  const suffix = deriveTailnetSuffix(status);
  return hostname && suffix ? `${hostname}.${suffix}` : undefined;
}

function resolveServeConfigValue(value: unknown, env: Record<string, string>, certDomain: string | undefined): unknown {
  const extraEnv: Record<string, string> = certDomain
    ? {
        TS_CERT_DOMAIN: certDomain,
        TAILSCALE_CERT_DOMAIN: certDomain,
      }
    : {};

  if (typeof value === 'string') {
    return resolveEnvReferences(value, env, extraEnv);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveServeConfigValue(item, env, certDomain));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        resolveEnvReferences(key, env, extraEnv),
        resolveServeConfigValue(child, env, certDomain),
      ]),
    );
  }
  return value;
}

async function readYamlRecord(filePath: string): Promise<Record<string, unknown>> {
  const raw = await readFileOrEmpty(filePath);
  if (!raw.trim()) return {};

  const document = parseDocument(raw);
  const parsed = document.toJS();
  return isRecord(parsed) ? parsed : {};
}

async function readServiceNameByPortEnv(root: string): Promise<Map<string, string>> {
  const servicesByPortEnv = new Map<string, string>();

  const registry = await readYamlRecord(path.join(root, 'locallink.services.yml'));
  const serviceRegistry = Array.isArray(registry.services) ? registry.services : [];
  for (const service of serviceRegistry) {
    if (!isRecord(service) || typeof service.name !== 'string' || typeof service.portEnv !== 'string') continue;
    servicesByPortEnv.set(service.portEnv, service.name);
  }

  const compose = await readYamlRecord(path.join(root, 'docker-compose.yml'));
  const composeServices = isRecord(compose.services) ? compose.services : {};
  for (const [serviceName, service] of Object.entries(composeServices)) {
    if (!isRecord(service)) continue;
    const labels = normalizeLabels(service.labels);
    const portEnv = labels['locallink.portEnv'];
    if (portEnv) {
      servicesByPortEnv.set(portEnv, labels['locallink.name'] || serviceName);
    }
  }

  return servicesByPortEnv;
}

async function readCaddyTargetServicesByPort(
  root: string,
  serviceNameByPortEnv: Map<string, string>,
): Promise<Map<string, string>> {
  const targets = new Map<string, string>();
  for (const caddyfilePath of [path.join(root, 'Caddyfile'), path.join(root, 'edge', 'Caddyfile')]) {
    const raw = await readFileOrEmpty(caddyfilePath);
    let listenerPort: string | undefined;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      const listenerMatch = trimmed.match(/^:(\d+)\s*\{/);
      if (listenerMatch) {
        listenerPort = listenerMatch[1];
        continue;
      }

      if (!listenerPort || !trimmed.startsWith('reverse_proxy')) continue;
      const upstreamPortEnv = trimmed.match(/:\{\$([A-Za-z_][A-Za-z0-9_]*)}/)?.[1];
      if (!upstreamPortEnv) continue;

      const serviceName = serviceNameByPortEnv.get(upstreamPortEnv);
      if (serviceName) {
        targets.set(listenerPort, serviceName);
      }
    }
  }
  return targets;
}

function serviceLooksLikeTailscaleEdge(serviceName: string, service: Record<string, unknown>): boolean {
  const image = typeof service.image === 'string' ? service.image : '';
  const labels = normalizeLabels(service.labels);
  const tags = normalizeMetadataList(labels['locallink.tags']);
  const environment = normalizeEnvironment(service.environment);
  return (
    serviceName.toLowerCase().includes('tailscale') ||
    image.toLowerCase().includes('tailscale/tailscale') ||
    tags.includes('tailscale') ||
    Boolean(environment.TS_SERVE_CONFIG)
  );
}

async function readTailscaleComposeStatus(
  root: string,
  commandRunner: CommandRunner,
): Promise<TailscaleStatus | undefined> {
  const compose = await readYamlRecord(path.join(root, 'docker-compose.yml'));
  const composeServices = isRecord(compose.services) ? compose.services : {};
  for (const [serviceName, service] of Object.entries(composeServices)) {
    if (!isRecord(service) || !serviceLooksLikeTailscaleEdge(serviceName, service)) continue;

    const result = await commandRunner(
      'docker',
      ['compose', '--project-directory', root, 'exec', '-T', serviceName, 'tailscale', 'status', '--json'],
      { timeoutMs: 1200 },
    );
    if (!result.ok) continue;

    const [status] = parseJsonOutput<TailscaleStatus>(result.stdout);
    if (status) return status;
  }

  return undefined;
}

function resolveMountedFilePath(
  root: string,
  containerPath: string,
  mounts: Array<{ source: string; target: string }>,
  env: Record<string, string>,
): string | undefined {
  for (const mount of mounts) {
    if (containerPath === mount.target || containerPath.startsWith(`${mount.target}/`)) {
      const relativePath = containerPath === mount.target ? '' : path.relative(mount.target, containerPath);
      return resolveWorkspacePath(root, path.join(mount.source, relativePath), env);
    }
  }
  return undefined;
}

async function readTailscaleServeConfigHints(
  root: string,
  env: Record<string, string>,
  status: TailscaleStatus | undefined,
): Promise<{ routes: ExtensionRoute[]; exposedPorts: string[] }> {
  const serviceNameByPortEnv = await readServiceNameByPortEnv(root);
  const caddyTargetByPort = await readCaddyTargetServicesByPort(root, serviceNameByPortEnv);
  const compose = await readYamlRecord(path.join(root, 'docker-compose.yml'));
  const composeServices = isRecord(compose.services) ? compose.services : {};
  const certDomain = deriveTailscaleCertDomain(env, status);
  const routeCandidates: ExtensionRoute[] = [];
  const exposedPorts = new Set<string>();
  const candidateFiles = new Set<string>();

  for (const [serviceName, service] of Object.entries(composeServices)) {
    if (!isRecord(service) || !serviceLooksLikeTailscaleEdge(serviceName, service)) continue;

    const serviceEnv = normalizeEnvironment(service.environment);
    const serveConfigPath = resolveEnvReferences(serviceEnv.TS_SERVE_CONFIG || '/config/serve-config.json', env);
    const mountedPath = resolveMountedFilePath(root, serveConfigPath, normalizeVolumeMounts(service.volumes, env), env);
    if (mountedPath) candidateFiles.add(mountedPath);
  }

  candidateFiles.add(path.join(root, 'edge', 'tailscale-serve.json'));

  for (const filePath of candidateFiles) {
    const raw = await readFileOrEmpty(filePath);
    if (!raw.trim()) continue;

    const parsed = JSON.parse(raw) as unknown;
    const resolved = resolveServeConfigValue(parsed, env, certDomain);
    for (const port of extractTailscaleServePorts(resolved)) {
      exposedPorts.add(port);
    }
    for (const route of extractTailscaleServeRoutes(resolved)) {
      const serviceName = route.targetPort ? caddyTargetByPort.get(route.targetPort) : undefined;
      routeCandidates.push({
        ...route,
        label: serviceName || route.label,
        serviceName: serviceName || route.serviceName,
      });
    }
  }

  const seenRoutes = new Set<string>();
  return {
    routes: routeCandidates.filter((route) => {
      const key = `${route.url}|${route.target || ''}`;
      if (seenRoutes.has(key)) return false;
      seenRoutes.add(key);
      return true;
    }),
    exposedPorts: [...exposedPorts],
  };
}

async function buildDashboardExtension(definition: ExtensionDefinition, env: Record<string, string>): Promise<ExtensionRecord> {
  const enabled = definition.enabled === true || boolEnv(env.LOCALLINK_DASHBOARD_ENABLED);
  const apiPort = env.LOCALLINK_API_PORT || env.LOCALLINK_WEB_PORT || '4010';
  const dashboardPort = env.LOCALLINK_DASHBOARD_PORT || env.LOCALLINK_WEB_PORT || apiPort;
  const host = env.LOCALLINK_BIND_HOST || '127.0.0.1';
  return {
    ...baseRecord(
      { ...definition, enabled },
      enabled ? 'enabled' : 'disabled',
      enabled
        ? 'Dashboard can be launched as the optional UI surface on top of the LocalLink API.'
        : 'Dashboard is kept out of the default control-plane process. Run locallink dashboard or enable this extension.',
    ),
    urls: [`http://${host}:${dashboardPort}`],
    exposedPorts: [dashboardPort],
  };
}

async function buildCaddyExtension(
  root: string,
  definition: ExtensionDefinition,
  commandRunner: CommandRunner,
): Promise<ExtensionRecord> {
  const detectedValue = definition.command
    ? await commandVersion(commandRunner, definition.command, ['version'])
    : undefined;
  const hints = await readCaddyfileHints(root);
  const enabled = definition.enabled === true;
  const status: ExtensionStatus = enabled ? (detectedValue ? 'enabled' : 'missing') : detectedValue ? 'available' : 'disabled';
  return {
    ...baseRecord(
      { ...definition, enabled },
      status,
      enabled
        ? detectedValue
          ? 'Caddy is configured as an optional workspace extension for exported service routes.'
          : 'Caddy is enabled in the extension registry, but the caddy command was not detected.'
        : detectedValue
          ? 'Caddy is installed and can be enabled as a reverse-proxy extension.'
          : 'Caddy is optional and not enabled for this workspace.',
    ),
    detectedValue,
    urls: [...(definition.urls ?? []), ...hints.urls],
    exposedPorts: [...(definition.exposedPorts ?? []), ...hints.exposedPorts],
  };
}

async function buildTailscaleExtension(
  root: string,
  definition: ExtensionDefinition,
  env: Record<string, string>,
  commandRunner: CommandRunner,
): Promise<ExtensionRecord> {
  const detectedValue = definition.command
    ? await commandVersion(commandRunner, definition.command, ['version'])
    : undefined;
  const enabled = definition.enabled === true;
  let urls = definition.urls ?? [];
  let routes = definition.routes ?? [];
  let status: TailscaleStatus | undefined;
  let detail = enabled
    ? 'Tailscale is configured as the optional private network edge.'
    : detectedValue
      ? 'Tailscale is installed and can be enabled as a network-edge extension.'
      : 'Tailscale is optional and not enabled for this workspace.';

  if (enabled && detectedValue && definition.command) {
    const statusResult = await commandRunner(definition.command, ['status', '--json'], {
      timeoutMs: 1200,
    });
    if (statusResult.ok) {
      [status] = parseJsonOutput<TailscaleStatus>(statusResult.stdout);
      const dnsName = status?.Self?.DNSName?.replace(/\.$/, '');
      detail = dnsName ? `Tailscale is active on ${dnsName}.` : 'Tailscale is enabled and reachable through the local tailscale command.';
    }

    const serveResult = await commandRunner(definition.command, ['serve', 'status', '--json'], {
      timeoutMs: 1200,
    });
    if (serveResult.ok) {
      const [serveStatus] = parseJsonOutput<unknown>(serveResult.stdout);
      const serveRoutes = extractTailscaleServeRoutes(serveStatus);
      routes = [...routes, ...serveRoutes];
      urls = [...urls, ...serveRoutes.map((route) => route.url)];
      if (serveRoutes.length > 0) {
        detail = `Tailscale Serve is exporting ${serveRoutes.length} route${serveRoutes.length === 1 ? '' : 's'} for this workspace.`;
      } else {
        detail = `${detail} No Tailscale Serve exports were reported.`;
      }
    }
  }

  if (enabled && !deriveTailscaleCertDomain(env, status)) {
    const composeStatus = await readTailscaleComposeStatus(root, commandRunner);
    if (composeStatus) {
      status = composeStatus;
      const dnsName = status.Self?.DNSName?.replace(/\.$/, '');
      if (dnsName) {
        detail = `Tailscale is active on ${dnsName}.`;
      }
    }
  }

  const configured = enabled ? await readTailscaleServeConfigHints(root, env, status) : { routes: [], exposedPorts: [] };
  if (configured.routes.length > 0) {
    routes = [...routes, ...configured.routes];
    urls = [...urls, ...configured.routes.map((route) => route.url)];
    detail = `Tailscale Serve is configured to export ${configured.routes.length} route${configured.routes.length === 1 ? '' : 's'} for this workspace.`;
  } else if (configured.exposedPorts.length > 0) {
    const needsLogin = status?.BackendState?.toLowerCase() === 'needslogin';
    detail = needsLogin
      ? `Tailscale Serve config declares ${configured.exposedPorts.length} HTTPS port${configured.exposedPorts.length === 1 ? '' : 's'}, but the Tailscale edge service needs login before LocalLink can resolve clickable URLs.`
      : `Tailscale Serve config declares ${configured.exposedPorts.length} HTTPS port${configured.exposedPorts.length === 1 ? '' : 's'}, but no clickable route could be resolved. Set TS_CERT_DOMAIN or connect Tailscale so LocalLink can derive the tailnet DNS name.`;
  }

  const hasWorkspaceConfig = configured.routes.length > 0 || configured.exposedPorts.length > 0;
  const needsRouteConfig = enabled && configured.routes.length === 0 && configured.exposedPorts.length > 0;
  const extensionStatus: ExtensionStatus = enabled
    ? needsRouteConfig
      ? 'needs_config'
      : detectedValue || hasWorkspaceConfig
      ? 'enabled'
      : 'missing'
    : detectedValue
      ? 'available'
      : 'disabled';
  const mergedRoutes = mergeExtensionRoutes(routes);
  return {
    ...baseRecord({ ...definition, enabled }, extensionStatus, detail),
    detectedValue,
    urls: [...new Set([...urls, ...mergedRoutes.map((route) => route.url)])],
    exposedPorts: [
      ...new Set([
        ...(definition.exposedPorts ?? []),
        ...configured.exposedPorts,
        ...mergedRoutes.map((route) => route.sourcePort).filter((port): port is string => !!port),
      ]),
    ],
    routes: mergedRoutes,
  };
}

function buildOpenObserveExtension(definition: ExtensionDefinition, env: Record<string, string>): ExtensionRecord {
  const enabled = definition.enabled === true || boolEnv(env.LOCALLINK_OTEL_ENABLED);
  const requiredEnv = definition.requiredEnv ?? [];
  const missingEnv = requiredEnv.filter((key) => !env[key]);
  const status: ExtensionStatus = enabled ? (missingEnv.length > 0 ? 'needs_config' : 'enabled') : 'disabled';
  return {
    ...baseRecord(
      { ...definition, enabled },
      status,
      enabled
        ? missingEnv.length > 0
          ? 'OpenObserve OTEL is enabled, but required environment variables are missing.'
          : 'OpenObserve OTEL variables are present and can be injected into managed services.'
        : 'OpenObserve OTEL is optional. Enable it when central logs and traces are wanted.',
    ),
    missingEnv,
    requiredEnv,
    urls: env.OPENOBSERVE_ENDPOINT ? [env.OPENOBSERVE_ENDPOINT] : definition.urls,
  };
}

async function buildExtensionRecord(
  root: string,
  definition: ExtensionDefinition,
  env: Record<string, string>,
  commandRunner: CommandRunner,
): Promise<ExtensionRecord> {
  switch (definition.id) {
    case 'dashboard':
      return buildDashboardExtension(definition, env);
    case 'caddy':
      return buildCaddyExtension(root, definition, commandRunner);
    case 'tailscale':
      return buildTailscaleExtension(root, definition, env, commandRunner);
    case 'openobserve':
      return buildOpenObserveExtension(definition, env);
    default:
      return baseRecord(
        definition,
        definition.enabled ? 'enabled' : 'disabled',
        definition.enabled
          ? 'Custom workspace extension is enabled.'
          : 'Custom workspace extension is declared but disabled.',
      );
  }
}

export async function buildExtensionWorkspace(
  root: string,
  env: Record<string, string>,
  commandRunner: CommandRunner = runCommand,
): Promise<ExtensionWorkspace> {
  const extensions = await Promise.all(
    (await loadExtensionDefinitions(root)).map((definition) =>
      buildExtensionRecord(root, definition, env, commandRunner),
    ),
  );
  const enabled = extensions.filter((extension) => extension.status === 'enabled').length;
  const needsConfig = extensions.filter((extension) => extension.status === 'needs_config' || extension.status === 'missing').length;
  const available = extensions.filter((extension) => extension.status === 'available').length;
  const summary: StatCard[] = [
    {
      label: 'Enabled extensions',
      value: String(enabled),
      detail: 'Active optional capabilities',
    },
    {
      label: 'Available',
      value: String(available),
      detail: 'Detected but not enabled',
    },
    {
      label: 'Needs attention',
      value: String(needsConfig),
      detail: 'Missing command or config',
    },
  ];

  return {
    summary,
    extensions,
  };
}
