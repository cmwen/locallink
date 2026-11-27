import { isIP } from 'node:net';

import { z } from 'zod/v4';

import type { HostedApp, ProjectModel } from '../shared/contracts';

export function hostedHttpsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
      return url;
    }
  } catch {
    return undefined;
  }
}

const identifier = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]*$/i);
const httpsUrl = z.string().trim().refine(hostedHttpsUrl, 'Use an HTTPS URL without credentials, a query, or a fragment.');
const resource = { id: identifier, extension: identifier };
const resourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...resource, kind: z.literal('worker'), accountId: identifier, script: identifier, environment: identifier }),
  z.strictObject({ ...resource, kind: z.literal('pages'), accountId: identifier, project: identifier, environment: z.enum(['production', 'preview']) }),
  z.strictObject({ ...resource, kind: z.literal('dns'), zoneId: identifier, recordName: z.hostname().transform((name) => name.toLowerCase()) }),
  z.strictObject({ ...resource, kind: z.literal('site'), projectId: identifier }),
]);

const appSchema = z.strictObject({
  id: identifier,
  name: z.string().trim().min(1),
  url: httpsUrl,
  manageUrl: httpsUrl.optional(),
  access: z.enum(['public', 'restricted']).optional(),
  probe: z.boolean().default(false),
  resources: z.array(resourceSchema).min(1),
}).superRefine((app, context) => {
  const url = hostedHttpsUrl(app.url);
  if (app.probe && url && (url.port || !url.hostname.includes('.') || isIP(url.hostname))) {
    context.addIssue({ code: 'custom', path: ['url'], message: 'Probes require a public DNS hostname on port 443.' });
  }

  const seen = new Set<string>();
  app.resources.forEach(({ id }, index) => {
    if (seen.has(id)) {
      context.addIssue({ code: 'custom', path: ['resources', index, 'id'], message: 'Resource IDs must be unique within an app.' });
    }
    seen.add(id);
  });
});

export function readHostedApps(input: unknown): NonNullable<ProjectModel['hostedApps']> {
  const apps: HostedApp[] = [];
  const issues: string[] = [];
  if (input === undefined) return { apps, issues };
  if (!Array.isArray(input)) return { apps, issues: ['hostedApps must be a list.'] };

  const seen = new Set<string>();
  input.forEach((entry, index) => {
    const result = appSchema.safeParse(entry);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const location = [`hostedApps[${index}]`, ...issue.path].join('.');
        const detail = issue.code === 'custom' ? issue.message : 'Invalid value or field.';
        issues.push(`${location}: ${detail}`);
      }
      return;
    }
    if (seen.has(result.data.id)) {
      issues.push(`hostedApps[${index}].id: App IDs must be unique.`);
      return;
    }
    seen.add(result.data.id);
    apps.push(result.data);
  });
  return { apps, issues };
}
