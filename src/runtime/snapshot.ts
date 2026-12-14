import fs from 'node:fs/promises';
import path from 'node:path';

import { ConfigRepository } from '../config/files';
import { LogBroker } from '../logs/broker';
import { enrichServiceDefinition } from './lego';
import { PortAllocator } from '../ports/allocator';
import { buildPhase2Advisor } from './phase2';
import { discoverServiceEdgeUrls } from './network-edge';
import { collectLocalRuntimeStates, unknownRuntimeState } from './local-state';
import { buildResourceDashboard } from './resources';
import { normalizeLoopbackBindHost } from '../shared/network';
import type {
  DashboardState,
  ServiceRecord,
  StartupDiagnostics,
} from '../shared/contracts';
import { formatFatalError } from '../shared/errors';
import { type CommandRunner, runCommand } from '../shared/utils';
import { logDebug, logWarn } from '../shared/logger';
import { deriveWorkspaceIdentity } from '../workspace/identity';
import { buildExtensionLifecycles } from '../extensions/lifecycle';

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export class RuntimeResolver {
  constructor(
    private readonly root: string,
    private readonly publicDir: string,
    private readonly configRepository: ConfigRepository,
    private readonly portAllocator: PortAllocator,
    private readonly logs: LogBroker,
    private readonly commandRunner: CommandRunner = runCommand,
  ) {}

  async buildDashboardState(diagnostics: StartupDiagnostics): Promise<DashboardState> {
    await this.configRepository.hydrateProcessEnv();
    const model = await this.configRepository.loadProjectModel();
    const identity = deriveWorkspaceIdentity(this.root, model.env.LOCALLINK_WORKSPACE_ID);
    const definitions = await Promise.all(model.definitions.map((definition) => enrichServiceDefinition(definition)));
    const [runtimeStates, phase2, resources, edgeUrlsByService, extensionLifecycle] = await Promise.all([
      collectLocalRuntimeStates(this.root, definitions, model.env, this.commandRunner),
      buildPhase2Advisor(model.env, this.commandRunner, this.root),
      buildResourceDashboard(this.commandRunner, definitions, { root: this.root, env: model.env }),
      discoverServiceEdgeUrls(model.extensions, definitions, this.commandRunner, model.env, this.root),
      buildExtensionLifecycles(model.extensions, this.commandRunner, this.root),
    ]);

    const services = definitions.map<ServiceRecord>((definition) => {
      const runtimeState = runtimeStates.get(definition.id) ?? unknownRuntimeState();

      const reviewReasons = [
        runtimeState.status === 'unknown' ? 'Runtime status could not be verified' : null,
        runtimeState.status === 'degraded' ? 'Runtime is restarting or degraded' : null,
        definition.compliance?.status === 'warn' ? definition.compliance.summary : null,
        !definition.docsUrl ? 'No service documentation link' : null,
      ].filter((reason): reason is string => Boolean(reason));

      return {
        ...definition,
        port: definition.port || '—',
        edgeUrls: runtimeState.status === 'running' ? edgeUrlsByService.get(definition.id) : undefined,
        ...runtimeState,
        reviewReasons,
      };
    });

    logDebug('Resolved runtime states for services.', {
      workspaceRoot: this.root,
      totalServices: services.length,
      running: services.filter((service) => service.status === 'running').length,
      stopped: services.filter((service) => service.status === 'stopped').length,
      degraded: services.filter((service) => service.status === 'degraded').length,
      unknown: services.filter((service) => service.status === 'unknown').length,
    });

    const startFrom = Number(model.env.LOCALLINK_DEFAULT_PORT_START || '5000');
    let portScanUnavailable = false;
    let portScanError = '';
    let scan;
    try {
      scan = await this.portAllocator.findNextAvailablePort(startFrom);
    } catch (error) {
      portScanUnavailable = true;
      portScanError = formatFatalError(error);
      scan = { startFrom, nextFree: startFrom, busy: [] };
      logWarn('Port scan failed; continuing with degraded port allocation data.', {
        workspaceRoot: this.root,
        error: portScanError,
      });
      this.logs.append(`Port scan unavailable: ${portScanError}`, 'Alerts', 'warn');
    }
    const recent = this.portAllocator.buildRecentEntries(services, scan, !portScanUnavailable);
    const busyText = portScanUnavailable ? 'Unavailable' : scan.busy.length > 0 ? scan.busy.join(', ') : 'None';
    const manifestExists = await fileExists(path.join(this.publicDir, 'manifest.webmanifest'));
    const serviceWorkerExists = await fileExists(path.join(this.publicDir, 'sw.js'));
    const logs = this.logs.list();
    const trackedServices = services.length;
    const healthyServices = services.filter((service) => service.status === 'running').length;
    const alerts = services.filter((service) => service.status !== 'running').length;
    const bindHost = normalizeLoopbackBindHost(model.env.LOCALLINK_BIND_HOST);

    if (logs.length === 0) {
      this.logs.seed([
        { stream: 'Runtime', level: 'info', message: 'LocalLink runtime initialized.' },
        { stream: 'Runtime', level: 'info', message: 'Snapshot captured for the current local workspace state.' },
      ]);
    }

    return {
      app: {
        name: 'LocalLink',
        subtitle: `Local-first orchestration for ${identity.name}`,
        scope: `${bindHost} only · ${identity.id}`,
      },
      hero: {
        eyebrow: 'Phase 1 control plane',
        title: 'One dashboard for local runtimes, ports, and logs.',
        body: 'Monitor hybrid services, trigger lifecycle actions, and hand the whole workspace to AI through the same compact surface.',
      },
      snapshot: {
        value: `${trackedServices} services`,
        detail: `workspace ${identity.id}, rehydrated from Docker, PM2, PWA dev servers, and Windows process probes`,
      },
      stats: [
        {
          label: 'Tracked services',
          value: String(trackedServices),
          detail: 'Docker + PM2 + Windows',
        },
        {
          label: 'Healthy',
          value: String(healthyServices),
          detail: 'Up right now',
        },
        {
          label: 'Alerts',
          value: String(alerts),
          detail: 'Needs attention',
        },
        {
          label: 'Next free port',
          value: portScanUnavailable ? 'Unavailable' : String(scan.nextFree),
          detail: portScanUnavailable ? 'Port scan failed' : `Start above ${startFrom}`,
        },
      ],
      pwa: {
        manifest: manifestExists ? 'Valid' : 'Missing',
        serviceWorker: serviceWorkerExists ? 'Registered' : 'Missing',
        offline: serviceWorkerExists ? 'Shell cached' : 'Not cached yet',
        install: 'Desktop install ready',
        scope: bindHost === '127.0.0.1' ? 'localhost' : bindHost,
      },
      diagnostics,
      phase2,
      extensions: model.extensions,
      extensionLifecycle,
      filters: [
        { label: 'All', value: 'all' },
        { label: 'Docker', value: 'docker' },
        { label: 'PM2', value: 'pm2' },
        { label: 'Linux', value: 'linux' },
        { label: 'Windows', value: 'windows' },
      ],
      services,
      tools: [
        {
          name: 'read_workspace_blueprint',
          input: 'None',
          detail: 'Reads environment, service, extension, runtime, and MCP declarations as a structural snapshot.',
        },
        {
          name: 'patch_workspace_blueprint',
          input: 'target_file + content or patch_payload',
          detail: 'Safely mutates the selected workspace blueprint without flattening comments or formatting.',
        },
        {
          name: 'allocate_system_port',
          input: 'preferred_start optional',
          detail: 'Scans sequentially for the next completely open local port.',
        },
        {
          name: 'plan_extension_onboarding',
          input: 'capability',
          detail: 'Previews LocalLink-owned changes and user-owned security checkpoints without writing workspace files.',
        },
        {
          name: 'apply_extension_workspace_plan',
          input: 'capability',
          detail: 'Applies only the reviewed workspace declaration and local environment changes for an extension.',
        },
        {
          name: 'orchestrate_service',
          input: 'runtime + service_name + action',
          detail: 'Runs docker, pm2, systemd, or taskfile lifecycle commands and streams the terminal output.',
        },
        {
          name: 'verify_blueprint_compliance',
          input: 'service_name',
          detail: 'Checks whether a declared local service has a readable Dockerfile blueprint.',
        },
      ],
      logs: this.logs.list(),
      ports: {
        startFrom,
        nextFree: scan.nextFree,
        busy: scan.busy,
        busyText,
        rule: portScanUnavailable ? `Port scan unavailable: ${portScanError}` : `First free port above ${startFrom}`,
        recent,
      },
      resources,
      constraints: [
        {
          title: 'Loopback only',
          detail: 'Phase 1 binds the local UI and the control plane to 127.0.0.1.',
        },
        {
          title: 'External runtime truth',
          detail: 'Each snapshot re-queries Docker, PM2, and Windows process probes instead of trusting in-memory state.',
        },
        {
          title: 'Unknown when unverifiable',
          detail: 'Services fall back to Unknown when a runtime manager is unavailable or LocalLink lacks a trustworthy probe.',
        },
      ],
      timeline: [
        {
          title: 'Service matrix',
          detail: 'One glance tells you which containers, PM2 workers, and host processes are live.',
        },
        {
          title: 'Log tailing',
          detail: 'Lifecycle, runtime, and alert events remain readable in a terminal-style pane.',
        },
        {
          title: 'Port allocation',
          detail: 'New services get a deterministic open port before the config is written.',
        },
      ],
    };
  }
}
