import { serviceUnit } from '../runtime/systemd';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

import { parse, print, types } from 'recast';
import { YAMLMap, YAMLSeq, parseDocument } from 'yaml';

import { readHostedApps } from '../extensions/hosted-config';
import {
  TARGET_FILES,
  type ComposePatch,
  type EcosystemPatch,
  type ExtensionPatch,
  type EnvPatch,
  type EnvPatchValue,
  type InfraConfigFileView,
  type InfraConfigView,
  type ProjectModel,
  type ServiceDefinition,
  type ServiceAccessEndpoint,
  type ServiceAccessEndpointAdapter,
  type ServiceAccessIntegration,
  type ServiceAccessProfile,
  type ServiceAccessProtocol,
  type ServiceGroup,
  type ServiceIdentityIntegration,
  type ServiceIntegrations,
  type ServiceObservabilityIntegration,
  type ServicePrivateEdgeIntegration,
  type TargetFile,
  type WorkspaceExtension,
  type WriteInfraConfigInput,
  type WriteInfraConfigResult,
} from '../shared/contracts';
import { AppError } from '../shared/errors';
import { logDebug } from '../shared/logger';
import { getInfraFilePath } from '../shared/paths';
import { normalizeTags, slugify, titleCaseFromKey } from '../shared/utils';

const { builders: b, namedTypes: n, visit } = types;

type BabelParse = (source: string, options?: any) => any;

let babelParsePromise: Promise<BabelParse> | undefined;
const HYDRATED_PROCESS_ENV = new Map<string, string>();

function loadBabelParse(): Promise<BabelParse> {
  babelParsePromise ??= import('@babel/parser').then(({ parse: babelParse }) => babelParse as BabelParse);
  return babelParsePromise;
}

type EnvLine = {
  raw: string;
  key?: string;
  prefix?: string;
  separator?: string;
  comment?: string;
};

const ENV_LINE_PATTERN = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*?)(\s+#.*)?$/;

function kindLabelForGroup(group: ServiceGroup): string {
  switch (group) {
    case 'docker':
      return 'Docker';
    case 'pwa':
      return 'PWA / Dev Server';
    case 'linux':
      return 'Linux systemd service';
    case 'windows':
      return 'Windows exe';
    case 'pm2':
    default:
      return 'PM2';
  }
}

function defaultNotes(group: ServiceGroup, name: string): { notes: string; detail: string } {
  switch (group) {
    case 'docker':
      return {
        notes: `Docker service for ${name}.`,
        detail: 'Managed through docker-compose.yml and surfaced in the LocalLink runtime snapshot.',
      };
    case 'pwa':
      return {
        notes: `Dashboard-facing service for ${name}.`,
        detail: 'Managed through locallink.services.yml and surfaced as an installable local app surface.',
      };
    case 'linux':
      return { notes: `Linux service for ${name}.`, detail: 'Managed by the system systemd manager.' };
    case 'windows':
      return {
        notes: `Host-side Windows executable for ${name}.`,
        detail: 'Detected under WSL using an allowlisted Windows process name from locallink.services.yml.',
      };
    case 'pm2':
    default:
      return {
        notes: `PM2 app for ${name}.`,
        detail: 'Managed through locallink.services.yml and surfaced in the LocalLink runtime snapshot.',
      };
  }
}

function formatEnvValue(value: string): string {
  return /[\s#"'`]/.test(value) ? JSON.stringify(value) : value;
}

function parseEnvLines(content: string): EnvLine[] {
  return content.split(/\r?\n/).map((raw) => {
    const match = ENV_LINE_PATTERN.exec(raw);
    if (!match) {
      return { raw };
    }

    return {
      raw,
      key: match[2],
      prefix: match[1],
      separator: match[3],
      comment: match[5] ?? '',
    };
  });
}

function parseEnvMap(content: string): Record<string, string> {
  const values: Record<string, string> = {};

  for (const line of content.split(/\r?\n/)) {
    const match = ENV_LINE_PATTERN.exec(line);
    if (!match) {
      continue;
    }

    let value = match[4].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    values[match[2]] = value;
  }

  return values;
}

function mergeRuntimeEnv(
  values: Record<string, string>,
  includeProcessOverrides = true,
): Record<string, string> {
  if (!includeProcessOverrides) return values;
  const runtimeOverrides = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => (
      typeof entry[1] === 'string' && HYDRATED_PROCESS_ENV.get(entry[0]) !== entry[1]
    )),
  );
  return {
    ...values,
    ...runtimeOverrides,
  };
}

function applyEnvPatch(content: string, patch: EnvPatch): string {
  const lines = parseEnvLines(content);
  const setEntries = Object.entries(patch.set ?? {});
  const unsetKeys = new Set(patch.unset ?? []);

  const handledKeys = new Set<string>();
  const nextLines = lines
    .map((line) => {
      if (!line.key) {
        return line.raw;
      }

      if (unsetKeys.has(line.key)) {
        handledKeys.add(line.key);
        return null;
      }

      const newValue = patch.set?.[line.key];
      if (newValue === undefined) {
        return line.raw;
      }

      handledKeys.add(line.key);
      return `${line.prefix ?? ''}${line.key}${line.separator ?? '='}${formatEnvValue(newValue)}${line.comment ?? ''}`;
    })
    .filter((line): line is string => line !== null);

  for (const [key, value] of setEntries) {
    if (!handledKeys.has(key)) {
      nextLines.push(`${key}=${formatEnvValue(value)}`);
    }
  }

  return nextLines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/u, '') + '\n';
}

function splitComposePortSegments(value: string): string[] {
  const segments: string[] = [];
  let current = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  for (const character of value) {
    if (character === '{') braceDepth += 1;
    if (character === '}') braceDepth = Math.max(0, braceDepth - 1);
    if (character === '[') bracketDepth += 1;
    if (character === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    if (character === ':' && braceDepth === 0 && bracketDepth === 0) {
      segments.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  segments.push(current);
  return segments;
}

function parseComposePort(serviceConfig: any, env: Record<string, string>, fallbackPort?: string): string {
  if (fallbackPort && env[fallbackPort]) {
    return env[fallbackPort];
  }

  const ports = Array.isArray(serviceConfig?.ports) ? serviceConfig.ports : [];
  const firstPort = ports[0];
  if (typeof firstPort === 'string') {
    const segments = splitComposePortSegments(firstPort);
    const candidate = (segments.length > 1 ? segments.at(-2) : segments[0])?.trim();
    const envMatch = candidate?.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}$/);
    if (envMatch) {
      return env[envMatch[1]] || envMatch[2] || '—';
    }
    return candidate || '—';
  }

  if (firstPort && typeof firstPort === 'object') {
    if (typeof firstPort.published === 'number') {
      return String(firstPort.published);
    }
    if (typeof firstPort.published === 'string') {
      return firstPort.published;
    }
  }

  return '—';
}

function normalizeLabels(labels: unknown): Record<string, string> {
  if (!labels) {
    return {};
  }

  const node = labels as { toJSON?: () => unknown };
  if (typeof node.toJSON === 'function') {
    return normalizeLabels(node.toJSON());
  }

  if (Array.isArray(labels)) {
    return Object.fromEntries(
      labels
        .filter((label): label is string => typeof label === 'string')
        .map((label) => {
          const [key, ...rest] = label.split('=');
          return [key, rest.join('=')];
        }),
    );
  }

  if (typeof labels === 'object') {
    return Object.fromEntries(
      Object.entries(labels as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
    );
  }

  return {};
}

function normalizeStringList(value: unknown): string[] {
  if (!value) return [];
  const node = value as { toJSON?: () => unknown };
  const plain = typeof node.toJSON === 'function' ? node.toJSON() : value;
  return Array.isArray(plain) ? plain.map(String) : [];
}

function normalizeMetadataList(input: unknown): string[] {
  if (Array.isArray(input)) {
    return input.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof input === 'string') {
    return input
      .split(/[,;|]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

function normalizeComposeDependencies(input: unknown): string[] {
  const node = input as { toJSON?: () => unknown } | undefined;
  const plain = typeof node?.toJSON === 'function' ? node.toJSON() : input;
  if (Array.isArray(plain)) {
    return plain.map((item) => String(item).trim()).filter(Boolean);
  }
  if (plain && typeof plain === 'object') {
    return Object.keys(plain).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function normalizePath(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.startsWith('/') && !trimmed.startsWith('//') ? trimmed : fallback;
}

function normalizeEnvPrefix(value: unknown, fallback: string): string {
  const normalized = String(value || fallback)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || fallback;
}

function normalizeIdentityIntegration(
  input: unknown,
  fallbackPrefix: string,
): ServiceIdentityIntegration | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.enabled === false) return undefined;
  return {
    callbackPath: normalizePath(value.callbackPath, '/auth/oidc/callback'),
    postLogoutPath: normalizePath(value.postLogoutPath, '/'),
    scopes: normalizeMetadataList(value.scopes).length > 0
      ? normalizeMetadataList(value.scopes)
      : ['openid', 'profile', 'email'],
    envPrefix: normalizeEnvPrefix(value.envPrefix, fallbackPrefix),
  };
}

function normalizeObservabilityIntegration(
  input: unknown,
  fallbackServiceName: string,
): ServiceObservabilityIntegration | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.enabled === false) return undefined;
  const serviceName = typeof value.serviceName === 'string' && value.serviceName.trim()
    ? value.serviceName.trim()
    : fallbackServiceName;
  return { serviceName };
}

function normalizePrivateEdgeIntegration(input: unknown): ServicePrivateEdgeIntegration | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const localOrigin = value.localOrigin === true;
  const anonymousCors = value.anonymousCors === true;
  const publicPortEnv = typeof value.publicPortEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.publicPortEnv)
    ? value.publicPortEnv
    : undefined;
  const publicOriginEnv = typeof value.publicOriginEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.publicOriginEnv)
    ? value.publicOriginEnv
    : undefined;
  return localOrigin || anonymousCors || publicPortEnv || publicOriginEnv
    ? { localOrigin, anonymousCors, publicPortEnv, publicOriginEnv }
    : undefined;
}

const SERVICE_ACCESS_PROFILES = new Set<ServiceAccessProfile>([
  'tailscale',
  'tailscale-custom-domain',
  'lan-mdns',
]);

const SERVICE_ACCESS_ADAPTERS = new Set<ServiceAccessEndpointAdapter>([
  'direct',
  'caddy',
  'tailscale-serve',
]);

function plainConfigValue(input: unknown): unknown {
  const node = input as { toJSON?: () => unknown } | undefined;
  return typeof node?.toJSON === 'function' ? node.toJSON() : input;
}

function nonEmptyConfigString(input: unknown): string | undefined {
  if (typeof input !== 'string' && typeof input !== 'number') return undefined;
  const value = String(input).trim();
  return value || undefined;
}

function normalizeAccessProfile(input: unknown): ServiceAccessProfile | undefined {
  const value = nonEmptyConfigString(input)?.toLowerCase();
  return value && SERVICE_ACCESS_PROFILES.has(value as ServiceAccessProfile)
    ? value as ServiceAccessProfile
    : undefined;
}

function normalizeAccessAdapter(input: unknown): ServiceAccessEndpointAdapter | undefined {
  const value = nonEmptyConfigString(input)?.toLowerCase();
  return value && SERVICE_ACCESS_ADAPTERS.has(value as ServiceAccessEndpointAdapter)
    ? value as ServiceAccessEndpointAdapter
    : undefined;
}

function normalizeAccessProtocol(input: unknown): ServiceAccessProtocol | undefined {
  const value = nonEmptyConfigString(input)?.toLowerCase();
  return value === 'http' || value === 'https' ? value : undefined;
}

function normalizeAccessEndpoint(input: unknown, index: number): ServiceAccessEndpoint | undefined {
  const plain = plainConfigValue(input);
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) return undefined;

  const value = plain as Record<string, unknown>;
  const profile = normalizeAccessProfile(value.profile);
  if (!profile) return undefined;

  const id = nonEmptyConfigString(value.id) || `${profile}-${index + 1}`;
  const hostname = nonEmptyConfigString(value.hostname);
  const serviceType = nonEmptyConfigString(value.serviceType ?? value.service_type);
  const port = nonEmptyConfigString(value.port);
  const protocol = normalizeAccessProtocol(value.protocol);
  const adapter = normalizeAccessAdapter(value.adapter);
  const path = nonEmptyConfigString(value.path);
  const listenerPort = nonEmptyConfigString(value.listenerPort ?? value.listener_port);
  const instanceName = nonEmptyConfigString(value.instanceName ?? value.instance_name);
  const targetHost = nonEmptyConfigString(value.targetHost ?? value.target_host);
  const txtValue = plainConfigValue(value.txt);
  const txt = txtValue && typeof txtValue === 'object' && !Array.isArray(txtValue)
    ? Object.fromEntries(Object.entries(txtValue as Record<string, unknown>)
        .filter(([, entry]) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
        .map(([key, entry]) => [key, String(entry)]))
    : undefined;
  const dnsReady = value.dnsReady === true || value.dns_ready === true;

  return {
    id,
    profile,
    ...(hostname ? { hostname } : {}),
    ...(serviceType ? { serviceType } : {}),
    ...(port ? { port } : {}),
    ...(protocol ? { protocol } : {}),
    ...(adapter ? { adapter } : {}),
    ...(path ? { path } : {}),
    ...(listenerPort ? { listenerPort } : {}),
    ...(instanceName ? { instanceName } : {}),
    ...(targetHost ? { targetHost } : {}),
    ...(txt && Object.keys(txt).length > 0 ? { txt } : {}),
    ...(dnsReady ? { dnsReady: true } : {}),
  };
}

function normalizeAccessEndpoints(input: unknown): ServiceAccessEndpoint[] {
  const plain = plainConfigValue(input);
  const values = Array.isArray(plain)
    ? plain
    : plain && typeof plain === 'object' && !Array.isArray(plain)
      ? Object.values(plain as Record<string, unknown>)
      : [];

  return values
    .map((endpoint, index) => normalizeAccessEndpoint(endpoint, index))
    .filter((endpoint): endpoint is ServiceAccessEndpoint => endpoint !== undefined);
}

function normalizeAccessIntegration(input: unknown): ServiceAccessIntegration | undefined {
  const plain = plainConfigValue(input);
  if (Array.isArray(plain)) {
    const endpoints = normalizeAccessEndpoints(plain);
    return endpoints.length > 0 ? { endpoints } : undefined;
  }
  if (!plain || typeof plain !== 'object') return undefined;

  const value = plain as Record<string, unknown>;
  if (value.enabled === false) return undefined;
  const endpoints = normalizeAccessEndpoints(value.endpoints);
  return endpoints.length > 0 ? { endpoints } : undefined;
}

function normalizeIntegrations(
  input: unknown,
  serviceId: string,
): ServiceIntegrations | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const identity = normalizeIdentityIntegration(value.identity, normalizeEnvPrefix(serviceId, 'SERVICE'));
  const observability = normalizeObservabilityIntegration(value.observability, serviceId);
  const privateEdge = normalizePrivateEdgeIntegration(value.privateEdge);
  const access = normalizeAccessIntegration(value.access);
  return identity || observability || privateEdge || access
    ? { identity, observability, privateEdge, access }
    : undefined;
}

function parseAccessLabelValue(input: string): unknown {
  try {
    return parseDocument(input).toJS();
  } catch {
    return undefined;
  }
}

function accessIntegrationFromLabels(labels: Record<string, string>): ServiceAccessIntegration | undefined {
  const endpoints: unknown[] = [];
  const serialized = labels['locallink.accessEndpoints'];
  if (serialized !== undefined) {
    const parsed = parseAccessLabelValue(serialized);
    if (Array.isArray(parsed)) endpoints.push(...parsed);
  }

  const singleFieldNames = new Set([
    'id', 'profile', 'hostname', 'serviceType', 'service_type', 'port', 'protocol', 'adapter',
    'path', 'listenerPort', 'listener_port', 'instanceName', 'instance_name', 'targetHost', 'target_host', 'dnsReady', 'dns_ready',
  ]);
  const single: Record<string, unknown> = {};
  const grouped = new Map<string, Record<string, unknown>>();
  for (const [key, labelValue] of Object.entries(labels)) {
    if (!key.startsWith('locallink.access.')) continue;
    const suffix = key.slice('locallink.access.'.length);
    if (singleFieldNames.has(suffix)) {
      single[suffix] = suffix === 'dnsReady' || suffix === 'dns_ready' ? labelValue === 'true' : labelValue;
      continue;
    }

    const separator = suffix.indexOf('.');
    if (separator <= 0 || separator === suffix.length - 1) continue;
    const endpointId = suffix.slice(0, separator);
    const field = suffix.slice(separator + 1);
    if (!singleFieldNames.has(field)) continue;
    const endpoint = grouped.get(endpointId) || {};
    endpoint[field] = field === 'dnsReady' || field === 'dns_ready' ? labelValue === 'true' : labelValue;
    grouped.set(endpointId, endpoint);
  }

  if (Object.keys(single).length > 0) endpoints.push(single);
  for (const [id, endpoint] of grouped) {
    endpoints.push({ id, ...endpoint });
  }

  return normalizeAccessIntegration({ endpoints });
}

function integrationsFromLabels(
  labels: Record<string, string>,
  serviceId: string,
): ServiceIntegrations | undefined {
  const identityDeclared = [
    'locallink.oidcCallbackPath',
    'locallink.oidcPostLogoutPath',
    'locallink.oidcScopes',
    'locallink.oidcEnvPrefix',
  ].some((key) => key in labels);
  const observabilityDeclared = 'locallink.otelServiceName' in labels;
  const privateEdgeDeclared = [
    'locallink.privateEdgePortEnv',
    'locallink.privateEdgeOriginEnv',
    'locallink.privateEdgeLocalOrigin',
    'locallink.privateEdgeAnonymousCors',
  ].some((key) => key in labels);
  const access = accessIntegrationFromLabels(labels);
  if (!identityDeclared && !observabilityDeclared && !privateEdgeDeclared && !access) return undefined;
  return {
    identity: identityDeclared
      ? normalizeIdentityIntegration({
          callbackPath: labels['locallink.oidcCallbackPath'],
          postLogoutPath: labels['locallink.oidcPostLogoutPath'],
          scopes: labels['locallink.oidcScopes'],
          envPrefix: labels['locallink.oidcEnvPrefix'],
        }, normalizeEnvPrefix(serviceId, 'SERVICE'))
      : undefined,
    observability: observabilityDeclared
      ? normalizeObservabilityIntegration({
          serviceName: labels['locallink.otelServiceName'],
        }, serviceId)
      : undefined,
    privateEdge: privateEdgeDeclared
      ? normalizePrivateEdgeIntegration({
          publicPortEnv: labels['locallink.privateEdgePortEnv'],
          publicOriginEnv: labels['locallink.privateEdgeOriginEnv'],
          localOrigin: labels['locallink.privateEdgeLocalOrigin'] === 'true',
          anonymousCors: labels['locallink.privateEdgeAnonymousCors'] === 'true',
        })
      : undefined,
    access,
  };
}

function resolveEnvValue(input: unknown, env: Record<string, string>): string {
  const value = String(input ?? '');
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, key: string, fallback = '') => env[key] || fallback);
}

function isConfiguredEnvValue(value: string | undefined): boolean {
  if (!value?.trim()) return false;
  return !/(?:example\.com|example-tailnet|change[-_]?me|<[^>]+>)/i.test(value);
}

function extensionDefaultDetail(kind: WorkspaceExtension['kind']): string {
  switch (kind) {
    case 'dashboard': return 'LocalLink control surface for services, connections, and resources.';
    case 'reverse-proxy': return 'Routes stable private origins to local application ports.';
    case 'network-edge': return 'Publishes selected services privately to an authenticated tailnet.';
    case 'identity-provider': return 'Provides application-level OIDC sign-in after the network gate.';
    case 'observability': return 'Collects runtime telemetry for the workspace.';
    case 'hosted-provider': return 'Connects hosted app resources to the workspace inventory.';
    default: return 'Optional workspace capability declared through LocalLink.';
  }
}

function buildExtensionDefinitions(input: unknown, env: Record<string, string>): WorkspaceExtension[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((extension): extension is Record<string, unknown> => !!extension && typeof extension === 'object')
    .map((extension) => {
      const id = typeof extension.id === 'string' ? extension.id : slugify(String(extension.name || 'extension'));
      const kind = (typeof extension.kind === 'string' ? extension.kind : 'custom') as WorkspaceExtension['kind'];
      const enabled = extension.enabled !== false;
      const adapter = typeof extension.adapter === 'string' ? extension.adapter : undefined;
      const tokenEnv = kind === 'hosted-provider' && adapter === 'cloudflare'
        ? typeof extension.tokenEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(extension.tokenEnv)
          ? extension.tokenEnv
          : 'CLOUDFLARE_API_TOKEN'
        : undefined;
      const requiredEnv = normalizeMetadataList(extension.requiredEnv);
      if (tokenEnv && !requiredEnv.includes(tokenEnv)) requiredEnv.push(tokenEnv);
      const missingEnv = requiredEnv.filter((key) => !isConfiguredEnvValue(env[key]));
      return {
        id,
        name: typeof extension.name === 'string' ? extension.name : titleCaseFromKey(id),
        kind,
        enabled,
        detail: typeof extension.detail === 'string' ? extension.detail : extensionDefaultDetail(kind),
        status: !enabled ? 'disabled' : missingEnv.length > 0 ? 'setup' : 'ready',
        command: typeof extension.command === 'string' ? extension.command : undefined,
        adapter,
        ...(tokenEnv ? { tokenEnv } : {}),
        exposedPorts: normalizeMetadataList(extension.exposedPorts).map((value) => resolveEnvValue(value, env)),
        requiredEnv,
        missingEnv,
        dependsOn: normalizeMetadataList(extension.dependsOn),
        docsUrl: typeof extension.docsUrl === 'string' ? extension.docsUrl : undefined,
      };
    });
}

function buildComposeDefinitions(raw: string, env: Record<string, string>): ServiceDefinition[] {
  if (!raw.trim()) {
    return [];
  }

  const document = parseDocument(raw);
  const parsed = document.toJS() as { services?: Record<string, any> };
  const services = parsed?.services ?? {};

  return Object.entries(services).map(([serviceName, serviceConfig]) => {
    const labels = normalizeLabels(serviceConfig?.labels);
    const group = (labels['locallink.group'] as ServiceGroup) || 'docker';
    const defaults = defaultNotes(group, titleCaseFromKey(serviceName));
    const portEnv = labels['locallink.portEnv'];
    const name = labels['locallink.name'] || titleCaseFromKey(serviceName);
    const id = slugify(name);

    return {
      id,
      name,
      kind: kindLabelForGroup(group),
      group,
      runtime: (labels['locallink.runtime'] as ServiceDefinition['runtime']) || 'docker',
      runtimeName: serviceName,
      portEnv,
      port: parseComposePort(serviceConfig, env, portEnv),
      notes: labels['locallink.notes'] || defaults.notes,
      detail: labels['locallink.detail'] || defaults.detail,
      tags: normalizeTags(labels['locallink.tags'] || ['docker']).join(' · ') || 'docker',
      dependsOn: [
        ...new Set([
          ...normalizeComposeDependencies(serviceConfig?.depends_on),
          ...normalizeMetadataList(labels['locallink.dependsOn']),
        ]),
      ],
      downstream: normalizeMetadataList(labels['locallink.downstream']),
      envVars: normalizeMetadataList(labels['locallink.envVars']),
      docsUrl: typeof labels['locallink.docsUrl'] === 'string' ? labels['locallink.docsUrl'] : undefined,
      integrations: integrationsFromLabels(labels, id),
    };
  });
}

function runEcosystemModule(filePath: string, raw: string, env: Record<string, string>): any {
  const module = { exports: {} as any };
  const sandbox = {
    module,
    exports: module.exports,
    require: createRequire(filePath),
    process: { env: { ...process.env, ...env } },
    __dirname: path.dirname(filePath),
    __filename: filePath,
  };

  try {
    const context = vm.createContext(sandbox);
    const script = new vm.Script(raw, { filename: filePath });
    script.runInContext(context, { timeout: 250 });
  } catch (error) {
    const message =
      error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    throw new AppError(
      'INVALID_ECOSYSTEM_CONFIG',
      `LocalLink could not load ${filePath}: ${message}`,
      400,
      { filePath },
    );
  }

  const exported = sandbox.module.exports ?? sandbox.exports;
  if (!exported || typeof exported !== 'object') {
    throw new AppError(
      'INVALID_ECOSYSTEM_CONFIG',
      'ecosystem.config.js must export an object with an apps array.',
      400,
    );
  }

  return exported;
}

function buildEcosystemDefinitions(
  filePath: string,
  raw: string,
  env: Record<string, string>,
): ServiceDefinition[] {
  if (!raw.trim()) {
    return [];
  }

  const ecosystem = runEcosystemModule(filePath, raw, env);
  const apps = Array.isArray(ecosystem.apps) ? ecosystem.apps : [];

  return apps.map((app: any) => {
    const metadata = app.locallink && typeof app.locallink === 'object' ? app.locallink : {};
    const group = (metadata.group as ServiceGroup) || 'pm2';
    const displayName = typeof metadata.name === 'string' ? metadata.name : app.name;
    const id = slugify(displayName);
    const defaults = defaultNotes(group, displayName);
    const resolvedCwd = typeof app.cwd === 'string' ? path.resolve(path.dirname(filePath), app.cwd) : path.dirname(filePath);
    const portEnv = typeof metadata.portEnv === 'string' ? metadata.portEnv : undefined;
    const runtime =
      (metadata.runtime as ServiceDefinition['runtime']) || (group === 'windows' ? 'taskfile' : 'pm2');
    const taskName = typeof metadata.taskName === 'string' ? metadata.taskName : undefined;
    const runtimeName =
      typeof metadata.runtimeName === 'string'
        ? metadata.runtimeName
        : runtime === 'taskfile'
          ? taskName || (typeof app.name === 'string' ? app.name : undefined)
          : typeof app.name === 'string'
            ? app.name
            : undefined;
    const resolvedPort =
      metadata.port ??
      (portEnv ? env[portEnv] : undefined) ??
      app.env?.PORT ??
      app.env?.LOCALLINK_WEB_PORT ??
      app.env?.LOCALLINK_MCP_PORT;

    return {
      id,
      name: displayName,
      kind: typeof metadata.kind === 'string' ? metadata.kind : kindLabelForGroup(group),
      group,
      definitionSource: 'ecosystem',
      runtime,
      runtimeName,
      taskName,
      cwd: resolvedCwd,
      script: typeof app.script === 'string' ? app.script : undefined,
      args: typeof app.args === 'string' || Array.isArray(app.args) ? app.args : undefined,
      dockerfilePath:
        typeof metadata.dockerfile === 'string'
          ? path.resolve(resolvedCwd, metadata.dockerfile)
          : runtime === 'pm2'
            ? resolveDefaultDockerfileBlueprint(resolvedCwd)
            : undefined,
      windowsProcessName:
        typeof metadata.windowsProcessName === 'string' ? metadata.windowsProcessName : undefined,
      portEnv,
      port: resolvedPort ? String(resolvedPort) : '—',
      notes: typeof metadata.notes === 'string' ? metadata.notes : defaults.notes,
      detail: typeof metadata.detail === 'string' ? metadata.detail : defaults.detail,
      tags: normalizeTags(metadata.tags || [group]).join(' · ') || group,
      dependsOn: normalizeMetadataList(metadata.dependsOn),
      downstream: normalizeMetadataList(metadata.downstream),
      envVars: normalizeMetadataList(metadata.envVars),
      docsUrl: typeof metadata.docsUrl === 'string' ? metadata.docsUrl : undefined,
      integrations: normalizeIntegrations(metadata.integrations, id),
    };
  });
}

function resolveDefaultDockerfileBlueprint(cwd: string): string {
  const candidates = [
    path.join(cwd, 'Dockerfile.locallink'),
    path.join(cwd, '.locallink', 'Dockerfile'),
    path.join(cwd, 'Dockerfile'),
  ];

  return candidates.find((candidate) => fsSync.existsSync(candidate)) ?? candidates[candidates.length - 1];
}

function buildServiceRegistryDefinitions(
  filePath: string,
  raw: string,
  env: Record<string, string>,
): ServiceDefinition[] {
  if (!raw.trim()) {
    return [];
  }

  const document = parseDocument(raw);
  const parsed = document.toJS() as { services?: unknown };
  const services = Array.isArray(parsed?.services) ? parsed.services : [];
  const baseDir = path.dirname(filePath);

  return services
    .filter((service): service is Record<string, unknown> => !!service && typeof service === 'object')
    .map((service) => {
      const displayName = typeof service.name === 'string' ? service.name : 'Unnamed Service';
      const id = slugify(displayName);
      const group = (service.group as ServiceGroup) || (service.runtime === 'systemd' ? 'linux' : 'pm2');
      const runtime =
        (service.runtime as ServiceDefinition['runtime']) || (group === 'linux' ? 'systemd' : group === 'windows' ? 'taskfile' : 'pm2');
      const taskName = typeof service.taskName === 'string' ? service.taskName : undefined;
      const runtimeName =
        typeof service.runtimeName === 'string'
          ? service.runtimeName
          : runtime === 'taskfile'
            ? taskName || displayName
            : slugify(displayName);
      if ((group === 'linux') !== (runtime === 'systemd')) {
        throw new Error('Linux services require the systemd runtime');
      }
      if (runtime === 'systemd') {
        serviceUnit(runtimeName);
        if (service.systemdScope !== undefined && !['system', 'user'].includes(String(service.systemdScope))) {
          throw new Error('Expected systemdScope user or system');
        }
        if (service.launchHost !== undefined || service.launchClient !== undefined) {
          if (typeof service.launchHost !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/i.test(service.launchHost)
              || !['Moonlight', 'RDP', 'HTTPS'].includes(String(service.launchClient))) {
            throw new Error('Expected a DNS hostname and a supported launchClient');
          }
        }
        if (service.startOnBoot !== undefined && typeof service.startOnBoot !== 'boolean') {
          throw new Error('startOnBoot must be a boolean');
        }
      }
      const resolvedCwd = typeof service.cwd === 'string' ? path.resolve(baseDir, service.cwd) : baseDir;
      const portEnv = typeof service.portEnv === 'string' ? service.portEnv : undefined;
      const blueprint =
        typeof service.blueprint === 'string'
          ? service.blueprint
          : typeof service.dockerfile === 'string'
            ? service.dockerfile
            : undefined;
      const defaults = defaultNotes(group, displayName);

      return {
        id,
        name: displayName,
        kind: typeof service.kind === 'string' ? service.kind : kindLabelForGroup(group),
        group,
        definitionSource: 'services',
        ...(runtime === 'systemd' ? {
          startOnBoot: service.startOnBoot === true,
          systemdScope: (service.systemdScope ?? 'system') as ServiceDefinition['systemdScope'],
          launchHost: service.launchHost as string | undefined,
          launchClient: service.launchClient as ServiceDefinition['launchClient'],
        } : {}),
        runtime,
        runtimeName,
        taskName,
        cwd: resolvedCwd,
        script: typeof service.script === 'string' ? service.script : undefined,
        args:
          typeof service.args === 'string' || Array.isArray(service.args)
            ? (service.args as string | string[])
            : undefined,
        dockerfilePath: blueprint
          ? path.resolve(resolvedCwd, blueprint)
          : runtime === 'pm2'
            ? resolveDefaultDockerfileBlueprint(resolvedCwd)
            : undefined,
        windowsProcessName:
          typeof service.windowsProcessName === 'string' ? service.windowsProcessName : undefined,
        portEnv,
        port: service.port !== undefined ? String(service.port) : portEnv ? env[portEnv] || '—' : '—',
        notes: typeof service.notes === 'string' ? service.notes : defaults.notes,
        detail: typeof service.detail === 'string' ? service.detail : defaults.detail,
        tags: normalizeTags(service.tags || [group]).join(' · ') || group,
        dependsOn: normalizeMetadataList(service.dependsOn),
        downstream: normalizeMetadataList(service.downstream),
        envVars: normalizeMetadataList(service.envVars),
        docsUrl: typeof service.docsUrl === 'string' ? service.docsUrl : undefined,
        integrations: normalizeIntegrations(service.integrations, id),
      };
    });
}

function ensureComposeDocument(content: string) {
  return parseDocument(content.trim() ? content : 'services: {}\n');
}

function applyComposePatch(content: string, patch: ComposePatch): string {
  const document = ensureComposeDocument(content);
  let servicesNode = document.get('services', true) as YAMLMap<unknown, unknown> | undefined;

  if (!servicesNode || !(servicesNode instanceof YAMLMap)) {
    servicesNode = document.createNode({}) as YAMLMap<unknown, unknown>;
    document.set('services', servicesNode);
  }

  let serviceNode = servicesNode.get(patch.serviceName, true) as YAMLMap<unknown, unknown> | undefined;
  if (!serviceNode || !(serviceNode instanceof YAMLMap)) {
    serviceNode = document.createNode({}) as YAMLMap<unknown, unknown>;
    servicesNode.set(patch.serviceName, serviceNode);
  }

  const updates = patch.updates;
  if (updates.image) {
    serviceNode.set('image', updates.image);
  }
  if (updates.restart) {
    serviceNode.set('restart', updates.restart);
  }
  if (updates.profiles) {
    serviceNode.set('profiles', document.createNode(updates.profiles));
  }
  if (updates.ports) {
    serviceNode.set('ports', document.createNode(updates.ports));
  }
  if (updates.environment) {
    const existingEnvironment = normalizeLabels(serviceNode.get('environment') as unknown);
    serviceNode.set('environment', document.createNode({ ...existingEnvironment, ...updates.environment }));
  }
  if (updates.volumes) {
    const existingVolumes = normalizeStringList(serviceNode.get('volumes') as unknown);
    const volumes = [...new Set([...existingVolumes, ...updates.volumes])];
    serviceNode.set('volumes', document.createNode(volumes));
  }
  if (updates.dependsOn) {
    const existingDependsOn = normalizeStringList(serviceNode.get('depends_on') as unknown);
    const dependsOn = [...new Set([...existingDependsOn, ...updates.dependsOn])];
    serviceNode.set('depends_on', document.createNode(dependsOn));
  }
  if (updates.healthcheck) {
    serviceNode.set('healthcheck', document.createNode(updates.healthcheck));
  }
  if (updates.labels) {
    const existingLabels = normalizeLabels(serviceNode.get('labels') as unknown);
    serviceNode.set('labels', document.createNode({ ...existingLabels, ...updates.labels }));
  }
  if (patch.topLevelVolumes) {
    let volumesNode = document.get('volumes', true) as YAMLMap<unknown, unknown> | undefined;
    if (!volumesNode || !(volumesNode instanceof YAMLMap)) {
      volumesNode = document.createNode({}) as YAMLMap<unknown, unknown>;
      document.set('volumes', volumesNode);
    }
    for (const [volumeName, volumeConfig] of Object.entries(patch.topLevelVolumes)) {
      if (!volumesNode.has(volumeName)) {
        volumesNode.set(volumeName, document.createNode(volumeConfig));
      }
    }
  }

  return String(document);
}

function applyExtensionPatch(content: string, patch: ExtensionPatch): string {
  const document = parseDocument(content.trim() ? content : 'extensions: []\n');
  let extensionsNode = document.get('extensions', true) as YAMLSeq<unknown> | undefined;

  if (!extensionsNode || !(extensionsNode instanceof YAMLSeq)) {
    extensionsNode = document.createNode([]) as YAMLSeq<unknown>;
    document.set('extensions', extensionsNode);
  }

  let extensionNode = extensionsNode.items.find((item) => (
    item instanceof YAMLMap && String(item.get('id') || '') === patch.extensionId
  )) as YAMLMap<unknown, unknown> | undefined;
  if (!extensionNode) {
    extensionNode = document.createNode({ id: patch.extensionId }) as YAMLMap<unknown, unknown>;
    extensionsNode.add(extensionNode);
  }

  for (const [key, value] of Object.entries(patch.updates)) {
    if (value !== undefined) {
      extensionNode.set(key, Array.isArray(value) ? document.createNode(value) : value);
    }
  }

  return String(document);
}

function propertyKeyEquals(property: any, key: string): boolean {
  if (n.Identifier.check(property.key)) {
    return property.key.name === key;
  }
  if (n.StringLiteral.check(property.key)) {
    return property.key.value === key;
  }
  return false;
}

function getObjectProperty(objectExpression: any, key: string) {
  return objectExpression.properties.find(
    (property: any) => n.ObjectProperty.check(property) && propertyKeyEquals(property, key),
  );
}

function upsertObjectProperty(objectExpression: any, key: string, value: any): void {
  const property = getObjectProperty(objectExpression, key);
  if (property) {
    property.value = value;
    return;
  }

  objectExpression.properties.push(b.objectProperty(b.identifier(key), value));
}

function removeObjectProperty(objectExpression: any, key: string): void {
  objectExpression.properties = objectExpression.properties.filter(
    (property: any) => !(n.ObjectProperty.check(property) && propertyKeyEquals(property, key)),
  );
}

function toExpression(value: unknown): any {
  if (value === null) {
    return b.nullLiteral();
  }
  if (typeof value === 'string') {
    return b.stringLiteral(value);
  }
  if (typeof value === 'number') {
    return b.numericLiteral(value);
  }
  if (typeof value === 'boolean') {
    return b.booleanLiteral(value);
  }
  if (Array.isArray(value)) {
    return b.arrayExpression(value.map((item) => toExpression(item)));
  }
  if (typeof value === 'object' && value) {
    return b.objectExpression(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) =>
        b.objectProperty(b.identifier(key), toExpression(entry)),
      ),
    );
  }

  return b.stringLiteral(String(value));
}

function toEnvExpression(value: EnvPatchValue): any {
  if (value === null) {
    return null;
  }
  if (typeof value === 'object' && 'sourceEnv' in value) {
    return b.memberExpression(
      b.memberExpression(b.identifier('process'), b.identifier('env')),
      b.identifier(value.sourceEnv),
    );
  }

  return b.stringLiteral(String(value));
}

function findModuleExportsObject(ast: any): any {
  let result: any;

  visit(ast, {
    visitAssignmentExpression(path) {
      const { node } = path;
      if (
        n.MemberExpression.check(node.left) &&
        n.Identifier.check(node.left.object) &&
        node.left.object.name === 'module' &&
        n.Identifier.check(node.left.property) &&
        node.left.property.name === 'exports' &&
        n.ObjectExpression.check(node.right)
      ) {
        result = node.right;
        return false;
      }

      this.traverse(path);
      return undefined;
    },
  });

  if (!result) {
    throw new AppError(
      'INVALID_ECOSYSTEM_CONFIG',
      'ecosystem.config.js must use module.exports = { apps: [...] } for MVP patch support.',
      400,
    );
  }

  return result;
}

function ensureAppsArray(rootObject: any): any {
  const property = getObjectProperty(rootObject, 'apps');
  if (property && n.ArrayExpression.check(property.value)) {
    return property.value;
  }

  const arrayExpression = b.arrayExpression([]);
  upsertObjectProperty(rootObject, 'apps', arrayExpression);
  return arrayExpression;
}

function findOrCreateAppObject(appsArray: any, appName: string): any {
  const existing = appsArray.elements.find((element: any) => {
    if (!n.ObjectExpression.check(element)) {
      return false;
    }
    const nameProperty = getObjectProperty(element, 'name');
    const locallinkProperty = getObjectProperty(element, 'locallink');
    const locallinkObject =
      locallinkProperty && n.ObjectExpression.check(locallinkProperty.value) ? locallinkProperty.value : undefined;
    const displayNameProperty = locallinkObject ? getObjectProperty(locallinkObject, 'name') : undefined;

    return (
      (!!nameProperty && n.StringLiteral.check(nameProperty.value) && nameProperty.value.value === appName) ||
      (!!displayNameProperty &&
        n.StringLiteral.check(displayNameProperty.value) &&
        displayNameProperty.value.value === appName)
    );
  });

  if (existing) {
    return existing;
  }

  const created = b.objectExpression([b.objectProperty(b.identifier('name'), b.stringLiteral(appName))]);
  appsArray.elements.push(created);
  return created;
}

function ensureNestedObjectProperty(parent: any, key: string): any {
  const property = getObjectProperty(parent, key);
  if (property && n.ObjectExpression.check(property.value)) {
    return property.value;
  }

  const objectExpression = b.objectExpression([]);
  upsertObjectProperty(parent, key, objectExpression);
  return objectExpression;
}

async function applyEcosystemPatch(content: string, patch: EcosystemPatch): Promise<string> {
  const source = content.trim() ? content : 'module.exports = { apps: [] };\n';
  const babelParse = await loadBabelParse();
  const ast = parse(source, {
    parser: {
      parse(value: string) {
        return babelParse(value, { sourceType: 'script', plugins: [] });
      },
    },
  });
  const rootObject = findModuleExportsObject(ast);
  const appsArray = ensureAppsArray(rootObject);
  const appObject = findOrCreateAppObject(appsArray, patch.appName);

  const updates = patch.updates;
  if (updates.script) {
    upsertObjectProperty(appObject, 'script', b.stringLiteral(updates.script));
  }
  if (updates.cwd) {
    upsertObjectProperty(appObject, 'cwd', b.stringLiteral(updates.cwd));
  }
  if (updates.args !== undefined) {
    upsertObjectProperty(appObject, 'args', toExpression(updates.args));
  }
  if (updates.env) {
    const envObject = ensureNestedObjectProperty(appObject, 'env');
    for (const [key, value] of Object.entries(updates.env)) {
      if (value === null) {
        removeObjectProperty(envObject, key);
        continue;
      }

      upsertObjectProperty(envObject, key, toEnvExpression(value));
    }
  }
  if (updates.locallink) {
    const locallinkObject = ensureNestedObjectProperty(appObject, 'locallink');
    for (const [key, value] of Object.entries(updates.locallink)) {
      upsertObjectProperty(locallinkObject, key, toExpression(value));
    }
  }

  return print(ast).code;
}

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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function initialContentForTarget(targetFile: TargetFile): string {
  switch (targetFile) {
    case '.env':
    case '.env.example':
      return '';
    case 'docker-compose.yml':
      return 'services: {}\n';
    case 'locallink.services.yml':
      return 'services: []\n';
    case 'locallink.extensions.yml':
      return 'extensions: []\n';
    case 'ecosystem.config.js':
      return 'module.exports = {\n  apps: [],\n};\n';
    case 'mcp-registry.json':
      return '{\n  "servers": [],\n  "volumes": []\n}\n';
    default:
      return '';
  }
}

export class ConfigRepository {
  constructor(
    private readonly root: string,
    private readonly includeProcessOverrides = true,
  ) {}

  getFilePath(targetFile: TargetFile): string {
    return getInfraFilePath(this.root, targetFile);
  }

  async hydrateProcessEnv(): Promise<void> {
    const envContent = await readFileOrEmpty(this.getFilePath('.env'));
    for (const [key, value] of Object.entries(parseEnvMap(envContent))) {
      const trackedValue = HYDRATED_PROCESS_ENV.get(key);
      if (
        !this.includeProcessOverrides
        || process.env[key] === undefined
        || (trackedValue !== undefined && process.env[key] === trackedValue)
      ) {
        process.env[key] = value;
        HYDRATED_PROCESS_ENV.set(key, value);
      }
    }
  }

  async loadProjectModel(): Promise<ProjectModel> {
    const envContent = await readFileOrEmpty(this.getFilePath('.env'));
    const env = mergeRuntimeEnv(parseEnvMap(envContent), this.includeProcessOverrides);
    const composeContent = await readFileOrEmpty(this.getFilePath('docker-compose.yml'));
    const servicesContent = await readFileOrEmpty(this.getFilePath('locallink.services.yml'));
    const extensionsContent = await readFileOrEmpty(this.getFilePath('locallink.extensions.yml'));
    const ecosystemPath = this.getFilePath('ecosystem.config.js');
    const ecosystemContent = await readFileOrEmpty(ecosystemPath);
    const serviceDefinitions = buildServiceRegistryDefinitions(
      this.getFilePath('locallink.services.yml'),
      servicesContent,
      env,
    );
    const ecosystemDefinitions = buildEcosystemDefinitions(ecosystemPath, ecosystemContent, env);
    const composeDefinitions = buildComposeDefinitions(composeContent, env);
    const extensionConfig = parseDocument(extensionsContent).toJS() as { extensions?: unknown; hostedApps?: unknown } | null;
    const extensions = buildExtensionDefinitions(extensionConfig?.extensions, env);

    logDebug('Loaded workspace model.', {
      root: this.root,
      envCount: Object.keys(env).length,
      serviceRegistryServices: serviceDefinitions.length,
      ecosystemServices: ecosystemDefinitions.length,
      composeServices: composeDefinitions.length,
      extensions: extensions.length,
      totalServices: ecosystemDefinitions.length + composeDefinitions.length,
    });

    return {
      env,
      definitions: [...serviceDefinitions, ...ecosystemDefinitions, ...composeDefinitions],
      extensions,
      hostedApps: readHostedApps(extensionConfig?.hostedApps),
    };
  }

  async readInfraConfig(): Promise<InfraConfigView> {
    const files = await Promise.all(
      TARGET_FILES.map(async (targetFile): Promise<InfraConfigFileView> => {
        const filePath = this.getFilePath(targetFile);
        const content = await readFileOrEmpty(filePath);
        return {
          targetFile,
          path: filePath,
          exists: await fileExists(filePath),
          content,
        };
      }),
    );

    const model = await this.loadProjectModel();
    return {
      root: this.root,
      files,
      services: model.definitions,
    };
  }

  async writeInfraConfig(input: WriteInfraConfigInput): Promise<WriteInfraConfigResult> {
    const filePath = this.getFilePath(input.targetFile);
    const currentContent = await readFileOrEmpty(filePath);
    const existingContent = currentContent || initialContentForTarget(input.targetFile);

    if (!input.content && !input.patch) {
      throw new AppError(
        'INVALID_WRITE_REQUEST',
        'write_infra_config requires either content or patch.',
        400,
      );
    }

    let nextContent = input.content ?? existingContent;
    if (input.patch) {
      switch (input.patch.kind) {
        case 'env':
          nextContent = applyEnvPatch(existingContent, input.patch);
          break;
        case 'compose':
          nextContent = applyComposePatch(existingContent, input.patch);
          break;
        case 'ecosystem':
          nextContent = await applyEcosystemPatch(existingContent, input.patch);
          break;
        case 'extension':
          nextContent = applyExtensionPatch(existingContent, input.patch);
          break;
        default:
          throw new AppError('UNSUPPORTED_PATCH', `Unsupported patch kind.`, 400);
      }
    }

    await fs.writeFile(filePath, nextContent, 'utf8');
    return {
      targetFile: input.targetFile,
      path: filePath,
      content: nextContent,
    };
  }
}
