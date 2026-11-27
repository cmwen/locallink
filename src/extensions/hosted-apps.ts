import { z } from 'zod/v4';

import type {
  HostedAppsReport,
  HostedEndpointObservation,
  HostedResource,
  HostedResourceObservation,
  ProjectModel,
} from '../shared/contracts';
import { probeHostedEndpoint } from './hosted-probe';

const api = 'https://api.cloudflare.com/client/v4';
const resultSchema = z.object({ success: z.literal(true), result: z.unknown() });
const deployment = z.object({ id: z.string(), created_on: z.string() });
const workers = z.object({ deployments: z.array(deployment) });
const pages = z.array(deployment.extend({
  environment: z.enum(['production', 'preview']),
  is_skipped: z.boolean().optional(),
  latest_stage: z.object({
    name: z.string(),
    status: z.enum(['success', 'failure', 'active', 'idle', 'canceled']).catch('idle'),
  }).optional(),
}));
const records = z.array(z.object({ name: z.string(), type: z.string() }));

type CloudflareResource = Exclude<HostedResource, { kind: 'site' }>;
type Deployment = NonNullable<HostedResourceObservation['deployments']>[number];

function providerExtension(resource: HostedResource, model: ProjectModel) {
  const adapter = resource.kind === 'site' ? 'chatgpt-sites' : 'cloudflare';
  const extension = model.extensions.find((entry) => entry.id === resource.extension);
  return { adapter, extension: extension?.kind === 'hosted-provider' && extension.adapter === adapter ? extension : undefined };
}

function deploymentObservation(deployments: Deployment[]): HostedResourceObservation {
  return deployments.length
    ? { state: 'observed', detail: 'Deployment history from Cloudflare.', deployments }
    : { state: 'absent', detail: 'Cloudflare returned no deployments for this resource.' };
}

function pagesState(entry: z.infer<typeof pages>[number]): string {
  if (entry.is_skipped) return 'skipped';
  const stage = entry.latest_stage;
  if (!stage) return 'unknown';
  if (stage.status === 'success') return stage.name === 'deploy' ? 'succeeded' : 'in progress';
  if (stage.status === 'failure') return 'failed';
  if (stage.status === 'active') return 'in progress';
  if (stage.status === 'canceled') return 'canceled';
  return 'unknown';
}

async function observeCloudflare(
  resource: CloudflareResource,
  token: string,
  request: typeof fetch,
): Promise<HostedResourceObservation> {
  const namespace = resource.kind === 'dns' ? `zones/${resource.zoneId}` : `accounts/${resource.accountId}`;
  const route = resource.kind === 'worker'
    ? `workers/scripts/${resource.script}/deployments`
    : resource.kind === 'pages'
      ? `pages/projects/${resource.project}/deployments?env=${resource.environment}&per_page=5`
      : `dns_records?name.exact=${encodeURIComponent(resource.recordName)}`;
  try {
    const response = await request(`${api}/${namespace}/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        state: 'unknown',
        detail: response.status === 401 || response.status === 403
          ? 'Cloudflare rejected the credentials or permissions.'
          : `Cloudflare returned HTTP ${response.status}.`,
      };
    }
    const { result } = resultSchema.parse(await response.json());
    if (resource.kind === 'worker') {
      return deploymentObservation(workers.parse(result).deployments.slice(0, 5).map((entry, index) => ({
        id: entry.id, createdAt: entry.created_on, state: index === 0 ? 'serving' : 'previous',
      })));
    }
    if (resource.kind === 'pages') {
      return deploymentObservation(pages.parse(result)
        .filter((entry) => entry.environment === resource.environment)
        .sort((left, right) => Date.parse(right.created_on) - Date.parse(left.created_on))
        .slice(0, 5)
        .map((entry) => ({ id: entry.id, createdAt: entry.created_on, state: pagesState(entry) })));
    }
    const matches = records.parse(result).filter((record) => record.name.toLowerCase() === resource.recordName);
    return matches.length
      ? { state: 'observed', detail: `Cloudflare DNS records: ${[...new Set(matches.map((record) => record.type))].join(', ')}.` }
      : { state: 'absent', detail: 'Cloudflare returned no matching DNS records.' };
  } catch {
    return { state: 'unknown', detail: 'Cloudflare could not be queried or returned an unexpected response.' };
  }
}

async function observeResource(
  resource: HostedResource,
  model: ProjectModel,
  request: typeof fetch,
): Promise<HostedResourceObservation> {
  const { adapter, extension } = providerExtension(resource, model);
  if (!extension) {
    return { state: 'configuration-required', detail: `Declare hosted-provider extension "${resource.extension}" with adapter "${adapter}".` };
  }
  if (!extension.enabled) return { state: 'disabled', detail: 'The workspace disabled this extension.' };
  if (resource.kind === 'site') {
    return { state: 'provider-managed', detail: 'View deployment details in ChatGPT Sites.' };
  }
  const envKey = extension.tokenEnv ?? 'CLOUDFLARE_API_TOKEN';
  const token = model.env[envKey]?.trim();
  if (!token || extension.missingEnv.includes(envKey)) {
    return { state: 'configuration-required', detail: `Set ${envKey} to read Cloudflare status.` };
  }
  return observeCloudflare(resource, token, request);
}

export async function reportHostedApps(
  model: ProjectModel,
  {
    request = fetch,
    probe = probeHostedEndpoint,
  }: {
    request?: typeof fetch;
    probe?: (url: string) => Promise<HostedEndpointObservation>;
  } = {},
): Promise<HostedAppsReport> {
  const { apps = [], issues = [] } = model.hostedApps ?? {};
  const observed = await Promise.all(apps.map(async ({ probe: shouldProbe, resources, ...app }) => {
    const active = resources.some((resource) => providerExtension(resource, model).extension?.enabled);
    const [endpoint, observations] = await Promise.all([
      shouldProbe && active ? probe(app.url).catch(() => ({ state: 'unavailable' as const })) : { state: 'unchecked' as const },
      Promise.all(resources.map(async (resource) => ({
        ...resource,
        observation: await observeResource(resource, model, request),
      }))),
    ]);
    return { ...app, endpoint, resources: observations };
  }));
  return { checkedAt: new Date().toISOString(), issues, apps: observed };
}
