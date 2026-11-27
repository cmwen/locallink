import React from 'react';

import type { HostedAppsReport, HostedEndpointObservation, HostedResource } from '../../src/shared/contracts';
import { matchesWorkspaceQuery } from './view-model';

const endpointLabels: Record<HostedEndpointObservation['state'], string> = {
  unchecked: 'Endpoint unchecked',
  reachable: 'Endpoint reachable',
  restricted: 'Endpoint requires access',
  redirected: 'Endpoint redirects',
  unhealthy: 'Endpoint returned an error',
  unavailable: 'Endpoint could not be reached',
};

const hostedResourceLabels = {
  worker: 'Cloudflare Worker',
  pages: 'Cloudflare Pages',
  dns: 'Cloudflare DNS',
  site: 'ChatGPT Site',
};

function resourceLabel(resource: HostedResource) {
  const kind = hostedResourceLabels[resource.kind];
  switch (resource.kind) {
    case 'worker': return `${kind} · ${resource.script} · ${resource.environment}`;
    case 'pages': return `${kind} · ${resource.project} · ${resource.environment}`;
    case 'dns': return `${kind} · ${resource.recordName}`;
    case 'site': return kind;
  }
}

export function filterHostedApps(report: HostedAppsReport | undefined, query: string) {
  const apps = report?.apps.filter((app) => matchesWorkspaceQuery(
    query, app.name, app.id, app.url, app.access, endpointLabels[app.endpoint.state], ...app.resources.map(resourceLabel),
  )) ?? [];
  const issues = report?.issues.filter((issue) => matchesWorkspaceQuery(query, issue, 'hosted apps')) ?? [];
  return { apps, issues };
}

export function HostedApps({ apps, issues, unavailable }: Pick<HostedAppsReport, 'apps' | 'issues'> & { unavailable: boolean }) {
  return (
    <section className="hosted-apps stack" aria-label="Hosted apps">
      <h3>Hosted apps</h3>
      {unavailable ? <p role="status">Hosted app status could not be refreshed.</p> : null}
      {issues.length ? <ul>{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul> : null}
      <div className="subgrid">
        {apps.map((app) => (
          <article className="config-card" key={app.id}>
            <strong>{app.name}</strong>
            <p>
              {endpointLabels[app.endpoint.state]}
              {app.endpoint.statusCode ? ` (HTTP ${app.endpoint.statusCode})` : ''}
              {app.access ? ` · Declared access: ${app.access}` : ''}
            </p>
            <div className="actions">
              <a className="btn ff-button ff-button-secondary" href={app.url} target="_blank" rel="noreferrer">Open app</a>
              {app.manageUrl ? <a className="btn ff-button ff-button-quiet" href={app.manageUrl} target="_blank" rel="noreferrer">Manage with provider</a> : null}
            </div>
            <ul className="hosted-resources">
              {app.resources.map((resource) => (
                <li key={resource.id}>
                  <strong>{resourceLabel(resource)}</strong>
                  <p>{resource.observation.detail}</p>
                  {resource.observation.deployments?.length ? (
                    <details>
                      <summary>Latest deployment: {resource.observation.deployments[0].state}</summary>
                      <ul>
                        {resource.observation.deployments.map((item) => (
                          <li key={item.id}>
                            <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
                            {' · '}{item.state}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </section>
  );
}
