import { useEffect, useMemo, useRef, useState } from 'react';

import {
  executeServiceAction,
  executePm2WorkspaceAction,
  applyPrivateEdge,
  applyPrivateEdgeRoutes,
  applyIdentity,
  applyObservability,
  reconcilePrivateEdgeRoutes,
  cancelVersionUpdate,
  inspectProcess,
  normalizeLog,
  normalizeState,
  persistTemporaryRuntime,
  planPrivateEdge,
  planIdentity,
  planObservability,
  queueVersionUpdate,
  readDashboardState,
  readHostedApps,
  readWorkspaceState,
  requestPort,
  reviewProcessTermination,
  terminateProcess,
} from './api';
import type {
  DashboardState,
  ExtensionInstallPlan,
  IdentityInstallPlan,
  ObservabilityInstallPlan,
  LogEntry,
  ProcessInspection,
  ProcessTerminationReview,
  Pm2WorkspaceAction,
  ResourceProcess,
  ResourceScope,
  ServiceRecord,
  TaskAction,
} from './types';
import type { HostedAppsReport } from '../../src/shared/contracts';
import { filterHostedApps, HostedApps } from './HostedApps';
import {
  filterServices,
  matchesWorkspaceQuery,
  selectVisibleService,
  serviceLaunchUrl,
  serviceMatchReason,
  serviceNeedsAttention,
  type ServiceHealthFilter,
} from './view-model';

type View = 'current' | 'launchpad' | 'extensions' | 'resources';
type Theme = 'dark' | 'light';
type Source = 'api' | 'mock';
type KillTarget = { type: 'service'; service: ServiceRecord } | { type: 'process'; process: ResourceProcess | ProcessInspection };

const THEME_KEY = 'locallink-theme';
const VIEW_LABELS: Record<View, string> = {
  current: 'Services',
  launchpad: 'Launchpad',
  extensions: 'Connections',
  resources: 'System',
};
const VIEW_PATHS: Record<View, string> = {
  current: '/current',
  launchpad: '/launchpad',
  extensions: '/extensions',
  resources: '/resources',
};
const PATH_VIEWS: Record<string, View> = {
  '/current': 'current',
  '/launchpad': 'launchpad',
  '/external': 'extensions',
  '/extensions': 'extensions',
  '/resources': 'resources',
};

const INITIAL_STATE = normalizeState();

function toneClass(tone: string | undefined): string {
  if (tone === 'healthy' || tone === 'ok' || tone === 'pass' || tone === 'available') return 'ok';
  if (tone === 'off' || tone === 'disabled') return 'muted';
  if (tone === 'error') return 'bad';
  return 'warn';
}

function statusTone(tone: string | undefined): 'success' | 'neutral' | 'danger' | 'warning' {
  const status = toneClass(tone);
  return status === 'ok' ? 'success' : status === 'muted' ? 'neutral' : status === 'bad' ? 'danger' : 'warning';
}

function actionLevel(action: TaskAction): LogEntry['level'] {
  return action === 'stop' || action === 'restart' || action === 'reload' ? 'warn' : 'info';
}

function formatPort(port: string | undefined): string {
  if (!port || port === '-') return '-';
  return port.startsWith(':') ? port : `:${port}`;
}

function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

function formatMemoryMb(value: number): string {
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GB`;
  return `${Math.round(value)} MB`;
}

function formatSampleWindow(sampleCount: number, intervalSeconds: number): string {
  const seconds = Math.max(0, sampleCount - 1) * intervalSeconds;
  if (seconds < 60) return `${seconds}s`;
  return `${Math.round(seconds / 60)}m`;
}

function documentationHost(url: string): string {
  if (url.startsWith('/')) return 'LocalLink documentation';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function viewFromPath(): View {
  const hash = window.location.hash.replace('#', '');
  if (hash === 'extensions' || hash === 'resources' || hash === 'current' || hash === 'launchpad') return hash;
  const pathView = PATH_VIEWS[window.location.pathname.replace(/\/$/, '') || '/'];
  if (pathView) return pathView;
  return 'current';
}

function syncWorkspacePath(view: View, mode: 'push' | 'replace' = 'push') {
  const path = VIEW_PATHS[view];
  const nextUrl = `${path}${window.location.search}`;
  if (window.location.pathname === path && !window.location.hash) return;
  window.history[mode === 'replace' ? 'replaceState' : 'pushState']({ view }, '', nextUrl);
}

export function App() {
  const [state, setState] = useState<DashboardState>(INITIAL_STATE);
  const [source, setSource] = useState<Source>('mock');
  const [view, setView] = useState<View>(() => viewFromPath());
  const [theme, setTheme] = useState<Theme>(() => document.documentElement.dataset.ffTheme === 'light' ? 'light' : 'dark');
  const [queries, setQueries] = useState<Record<View, string>>({ current: '', launchpad: '', extensions: '', resources: '' });
  const networkEdgeEnabled = state.extensions.some((extension) => extension.kind === 'network-edge' && extension.enabled && extension.status !== 'disabled');
  const [healthFilter, setHealthFilter] = useState<ServiceHealthFilter>('all');
  const [selectedServiceId, setSelectedServiceId] = useState('');
  const [mobileServiceDetail, setMobileServiceDetail] = useState(false);
  const [pendingServices, setPendingServices] = useState<Set<string>>(() => new Set());
  const [liveLogs, setLiveLogs] = useState<LogEntry[]>([]);
  const [status, setStatus] = useState('Loading workspace snapshot...');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [hostedReport, setHostedReport] = useState<HostedAppsReport>();
  const [hostedUnavailable, setHostedUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [addTempOpen, setAddTempOpen] = useState(false);
  const [tempServices, setTempServices] = useState<ServiceRecord[]>([]);
  const [killTarget, setKillTarget] = useState<KillTarget | null>(null);
  const [killReview, setKillReview] = useState<ProcessTerminationReview | null>(null);
  const [killReason, setKillReason] = useState('');
  const [pauseLogs, setPauseLogs] = useState(false);
  const [selectedProcess, setSelectedProcess] = useState<ProcessInspection | null>(null);
  const [updateQueued, setUpdateQueued] = useState(false);
  const [queuedVersionId, setQueuedVersionId] = useState('');
  const [extensionPlan, setExtensionPlan] = useState<ExtensionInstallPlan | null>(null);
  const [identityPlan, setIdentityPlan] = useState<IdentityInstallPlan | null>(null);
  const [observabilityPlan, setObservabilityPlan] = useState<ObservabilityInstallPlan | null>(null);
  const [extensionApplying, setExtensionApplying] = useState(false);
  const [edgeServiceSelection, setEdgeServiceSelection] = useState<string[]>([]);
  const [edgeSelectionTouched, setEdgeSelectionTouched] = useState(false);

  const services = useMemo(() => [...state.services, ...tempServices], [state.services, tempServices]);
  const logs = useMemo(() => [...liveLogs, ...state.logs].slice(0, 180), [liveLogs, state.logs]);
  const query = queries[view];
  const showHostedApps = view === 'current' || view === 'extensions';
  const hostedMatches = filterHostedApps(hostedReport, query);
  const hostedApps = showHostedApps && source === 'api'
    && (hostedMatches.apps.length || hostedMatches.issues.length || hostedUnavailable)
    ? <HostedApps {...hostedMatches} unavailable={hostedUnavailable} />
    : null;

  function setActiveQuery(value: string) {
    setQueries((current) => ({ ...current, [view]: value }));
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.ffTheme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#101e19' : '#f3f4ec');
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* Keep the session theme when storage is unavailable. */ }
  }, [theme]);

  useEffect(() => {
    if (!loading && view === 'launchpad' && !networkEdgeEnabled) {
      setView('current');
      syncWorkspacePath('current', 'replace');
    }
  }, [loading, networkEdgeEnabled, view]);

  useEffect(() => {
    void refreshState();
  }, []);

  useEffect(() => {
    if (source !== 'api' || !showHostedApps) return;
    const controller = new AbortController();
    void readHostedApps(controller.signal)
      .then((report) => {
        if (controller.signal.aborted) return;
        setHostedReport(report);
        setHostedUnavailable(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setHostedUnavailable(true);
      });
    return () => controller.abort();
  }, [source, showHostedApps, lastUpdatedAt]);

  useEffect(() => {
    if (view !== 'resources' || source !== 'api') return undefined;

    const interval = window.setInterval(() => {
      if (document.hidden) return;
      void readDashboardState()
        .then((result) => {
          setState(result.state);
          setSource(result.source);
          setLastUpdatedAt(new Date());
        })
        .catch(() => {
          setStatus('Resource sampling is retrying.');
        });
    }, Math.max(1, state.resources.system.sampleIntervalSeconds) * 1000);

    return () => window.clearInterval(interval);
  }, [source, state.resources.system.sampleIntervalSeconds, view]);

  useEffect(() => {
    const syncViewFromHistory = () => setView(viewFromPath());
    window.addEventListener('popstate', syncViewFromHistory);
    return () => window.removeEventListener('popstate', syncViewFromHistory);
  }, []);

  function changeView(nextView: View) {
    setView(nextView);
    syncWorkspacePath(nextView);
  }

  function openService(serviceId: string) {
    setQueries((current) => ({ ...current, current: '' }));
    setHealthFilter('all');
    setSelectedServiceId(serviceId);
    setMobileServiceDetail(true);
    changeView('current');
  }

  useEffect(() => {
    if (selectedServiceId && services.some((service) => service.id === selectedServiceId)) return;
    setSelectedServiceId(services[0]?.id || '');
  }, [selectedServiceId, services]);

  useEffect(() => {
    if (view !== 'resources' || source !== 'api' || pauseLogs || !('EventSource' in window)) return undefined;

    const eventSource = new EventSource('./api/logs/stream');
    eventSource.onmessage = (event) => {
      try {
        const entry = normalizeLog(JSON.parse(event.data) as Partial<LogEntry>);
        setLiveLogs((current) => [entry, ...current].slice(0, 120));
      } catch {
        setLiveLogs((current) => [normalizeLog({ message: event.data }), ...current].slice(0, 120));
      }
    };
    eventSource.onerror = () => {
      setStatus('Live log stream is reconnecting.');
    };

    return () => eventSource.close();
  }, [source, pauseLogs, view]);

  async function refreshState() {
    setLoading(true);
    try {
      const result = await readDashboardState();
      setSource(result.source);
      if (result.source === 'api') {
        const persisted = await readWorkspaceState();
        const activeReservations = persisted.portReservations
          .filter((reservation) => reservation.status === 'reserved')
          .map((reservation) => ({ service: reservation.service, port: String(reservation.port), status: 'reserved' }));
        setState(normalizeState({
          ...result.state,
          ports: {
            ...result.state.ports,
            recent: [...activeReservations, ...result.state.ports.recent.filter((entry) => !activeReservations.some((reservation) => reservation.port === entry.port))],
          },
        }));
        setUpdateQueued(persisted.versionUpdates.some((update) => update.status === 'queued'));
        setQueuedVersionId(persisted.versionUpdates.find((update) => update.status === 'queued')?.id || '');
        setTempServices(persisted.temporaryRuntimes.map((runtime) => ({
          id: runtime.id,
          name: runtime.name,
          kind: runtime.type,
          group: runtime.type.toLowerCase().includes('docker') ? 'docker' : 'pm2',
          runtime: runtime.type.toLowerCase().includes('docker') ? 'docker' : 'pm2',
          port: String(runtime.port),
          notes: 'Persisted temporary runtime plan.',
          detail: runtime.command,
          tags: `temporary / ${runtime.type.toLowerCase()}`,
          status: runtime.status === 'running' ? 'running' : runtime.status === 'stopped' ? 'stopped' : 'unknown',
          statusLabel: runtime.status === 'running' ? 'Up' : runtime.status === 'stopped' ? 'Down' : 'Unknown',
          statusTone: runtime.status === 'running' ? 'healthy' : runtime.status === 'stopped' ? 'off' : 'warn',
          cpu: '-', memory: '-', uptime: '-', envVars: [], dependsOn: [], downstream: [],
        })));
      } else {
        setState(result.state);
      }
      setLastUpdatedAt(new Date());
      setStatus(result.source === 'mock' ? 'Live API unavailable; showing sample workspace data.' : 'Snapshot refreshed.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to read dashboard state.');
    } finally {
      setLoading(false);
    }
  }

  function pushLocalLog(message: string, stream = 'Lifecycle', level: LogEntry['level'] = 'info') {
    setLiveLogs((current) => [normalizeLog({ message, stream, level }), ...current].slice(0, 120));
  }

  function updateServiceLocal(serviceName: string, patch: Partial<ServiceRecord>) {
    setState((current) =>
      normalizeState({
        ...current,
        services: current.services.map((service) => (service.name === serviceName ? { ...service, ...patch } : service)),
      }),
    );
    setTempServices((current) => current.map((service) => (service.name === serviceName ? { ...service, ...patch } : service)));
  }

  async function runServiceAction(service: ServiceRecord, action: TaskAction) {
    if (service.id.startsWith('temp-')) {
      setStatus(`${service.name} is a persisted runtime plan. Configure a launcher before running lifecycle actions.`);
      return;
    }
    if (!service.runtime) {
      setStatus(`${service.name} has no runtime action configured.`);
      return;
    }

    setPendingServices((current) => new Set(current).add(service.name));
    pushLocalLog(`${service.name} ${action} requested.`, 'Lifecycle', actionLevel(action));

    try {
      if (source === 'api' && !service.id.startsWith('temp-')) {
        const response = await executeServiceAction(service.name, service.runtime, action);
        if (response.snapshot) {
          setState(normalizeState(response.snapshot));
        } else {
          await refreshState();
        }
        setStatus(response.result?.ok ? `${service.name} ${action} completed.` : `${service.name} ${action} returned a warning.`);
        return;
      }

      updateServiceLocal(service.name, {
        status: action === 'stop' ? 'stopped' : 'running',
        statusLabel: action === 'stop' ? 'Down' : 'Up',
        statusTone: action === 'stop' ? 'off' : 'healthy',
        uptime: action === 'stop' ? '-' : service.uptime === '-' ? '<1m' : service.uptime,
      });
      setStatus(`${service.name} ${action} applied to this dashboard session.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `${service.name} ${action} failed.`);
      pushLocalLog(`${service.name} ${action} failed.`, 'Alerts', 'error');
    } finally {
      setPendingServices((current) => {
        const next = new Set(current);
        next.delete(service.name);
        return next;
      });
    }
  }

  async function runPm2WorkspaceAction(action: Pm2WorkspaceAction) {
    if (source !== 'api') {
      setStatus(`PM2 ${action} requires the live LocalLink API.`);
      return;
    }
    setLoading(true);
    pushLocalLog(`PM2 workspace ${action} requested.`, 'Lifecycle', action === 'resurrect' ? 'warn' : 'info');
    try {
      const response = await executePm2WorkspaceAction(action);
      if (response.snapshot) {
        setState(normalizeState(response.snapshot));
      } else {
        await refreshState();
      }
      setStatus(response.result?.ok ? `PM2 workspace ${action} completed.` : `PM2 workspace ${action} failed.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `PM2 workspace ${action} failed.`);
      pushLocalLog(`PM2 workspace ${action} failed.`, 'Alerts', 'error');
    } finally {
      setLoading(false);
    }
  }

  async function allocatePort(startFrom = state.ports.startFrom) {
    try {
      if (source === 'api') {
        const ports = await requestPort(startFrom);
        setState((current) => normalizeState({ ...current, ports }));
        setStatus(`Next free port: ${ports.nextFree}.`);
        return;
      }

      setStatus('Port allocation needs the live API. Sample workspace data cannot reserve a port.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Port allocation failed.');
    }
  }

  async function inspect(process: ResourceProcess) {
    setSelectedProcess({
      ...process,
      parentPid: 0,
      started: 'Inspecting live process...',
      identityToken: `${process.pid}:pending`,
    });

    try {
      if (source === 'api') {
        setSelectedProcess(await inspectProcess(process.pid));
      } else {
        setSelectedProcess((current) => (current ? { ...current, started: 'Sample process snapshot' } : current));
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `Unable to inspect process ${process.pid}.`);
    }
  }

  async function confirmSafeStop() {
    if (!killTarget) return;

    try {
      if (killTarget.type === 'service') {
        await runServiceAction(killTarget.service, 'stop');
      } else if (source === 'api') {
        if (!killReview) {
          setStatus('Termination review is still loading.');
          return;
        }
        const response = await terminateProcess(killTarget.process.pid, killReview.identityToken, killReason);
        if (response.snapshot) setState(normalizeState(response.snapshot));
        setSelectedProcess(null);
        setStatus(response.result?.message || `Process ${killTarget.process.pid} was asked to terminate.`);
      } else {
        setStatus('Process termination needs the live API.');
      }
    } finally {
      setKillTarget(null);
      setKillReview(null);
      setKillReason('');
    }
  }

  async function openSafeStop(target: KillTarget) {
    setKillTarget(target);
    setKillReview(null);
    if (target.type === 'process' && source === 'api') {
      try {
        setKillReview(await reviewProcessTermination(target.process.pid));
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Unable to review this process.');
      }
    }
  }

  function addTemporaryRuntime(input: { type: string; port: string; command: string }) {
    const service: ServiceRecord = {
      id: `temp-${Date.now()}`,
      name: `Temp ${input.type} ${input.port || 'runtime'}`,
      kind: input.type,
      group: input.type.toLowerCase().includes('docker') ? 'docker' : 'pm2',
      runtime: input.type.toLowerCase().includes('docker') ? 'docker' : 'pm2',
      port: input.port || '-',
      notes: 'Temporary runtime staged from the dashboard.',
      detail: input.command || 'Command pending.',
      tags: `temporary / ${input.type.toLowerCase()}`,
      status: 'unknown',
      statusLabel: 'Unknown',
      statusTone: 'warn',
      cpu: '-',
      memory: '-',
      uptime: '-',
      envVars: [],
      dependsOn: [],
      downstream: [],
    };

    setTempServices((current) => [service, ...current]);
    setSelectedServiceId(service.id);
    setAddTempOpen(false);
    if (source === 'api') {
      void persistTemporaryRuntime({ name: service.name, type: input.type, port: Number(input.port), command: input.command })
        .then(() => setStatus('Temporary runtime plan persisted. Lifecycle actions remain disabled until a launcher is configured.'))
        .catch((error) => setStatus(error instanceof Error ? error.message : 'Temporary runtime could not be persisted.'));
    } else {
      setStatus('Temporary runtime added to this dashboard session.');
    }
  }

  async function queueUpdate() {
    const next = !updateQueued;
    setUpdateQueued(next);
    if (source === 'api' && next) {
      try {
        const workspace = await queueVersionUpdate('0.12.4', '0.13.0');
        setQueuedVersionId(workspace.versionUpdates.find((update) => update.status === 'queued')?.id || '');
        setStatus('Version update plan queued in the workspace.');
      } catch (error) {
        setUpdateQueued(false);
        setStatus(error instanceof Error ? error.message : 'Version update could not be queued.');
      }
    } else if (source === 'api' && queuedVersionId) {
      try {
        await cancelVersionUpdate(queuedVersionId);
        setQueuedVersionId('');
        setStatus('Version update plan cancelled in the workspace.');
      } catch (error) {
        setUpdateQueued(true);
        setStatus(error instanceof Error ? error.message : 'Version update could not be cancelled.');
      }
    } else {
      setStatus(next ? 'Version update plan queued for this session.' : 'Version update removed from the local queue.');
    }
  }

  async function managePrivateEdge(action: 'plan' | 'apply' | 'routes' | 'reconcile') {
    if (source !== 'api') {
      setStatus('Private Edge planning needs the live LocalLink API.');
      return;
    }
    setExtensionApplying(true);
    try {
      if (action === 'plan') {
        const plan = await planPrivateEdge(edgeSelectionTouched ? edgeServiceSelection : undefined);
        setExtensionPlan(plan);
        if (edgeServiceSelection.length === 0 && plan.selection.selected.length > 0) {
          setEdgeServiceSelection(plan.selection.selected.map((service) => service.id));
        }
        setStatus(plan.summary);
      } else if (action === 'apply') {
        const result = await applyPrivateEdge(edgeSelectionTouched ? edgeServiceSelection : undefined);
        setExtensionPlan(result.plan);
        setStatus(result.applied
          ? `Private Edge workspace setup updated ${result.changedFiles.join(', ')}.`
          : 'Private Edge workspace files already match the plan.');
        await refreshState();
      } else if (action === 'routes') {
        const token = extensionPlan?.routePlan.confirmationToken;
        if (!token) throw new Error('Preview a fresh conflict-free route plan before applying host routes.');
        const routeSummary = extensionPlan.routePlan.routes
          .filter((route) => route.status === 'missing')
          .map((route) => `${route.url || `HTTPS :${route.httpsPort}`} → 127.0.0.1:${route.targetPort}`)
          .join('\n');
        if (!window.confirm(`Apply these private Tailscale Serve routes?\n\n${routeSummary}\n\nLocalLink will verify them and roll back routes created by this attempt if verification fails.`)) return;
        const result = await applyPrivateEdgeRoutes(token);
        setExtensionPlan(result.plan);
        setStatus(result.applied
          ? `${result.appliedRoutes.length} Private Edge route${result.appliedRoutes.length === 1 ? '' : 's'} applied and verified.`
          : 'Private Edge routes already match the generated plan.');
        await refreshState();
      } else {
        const token = extensionPlan?.reconciliation.confirmationToken;
        if (!token) throw new Error('Preview a fresh owned-route reconciliation plan before removing routes.');
        const summary = extensionPlan.reconciliation.removals
          .map((item) => `${item.action === 'remove' ? 'Remove' : 'Forget'} ${item.serviceName} · HTTPS :${item.httpsPort} · ${item.liveStatus}`)
          .join('\n');
        if (!window.confirm(`Reconcile these LocalLink-owned Private Edge routes?\n\n${summary}\n\nChanged listeners will never be removed. LocalLink will restore routes removed by this attempt if later verification fails.`)) return;
        const result = await reconcilePrivateEdgeRoutes(token);
        setExtensionPlan(result.plan);
        setStatus(result.reconciled
          ? `${result.removedRoutes.length} owned route${result.removedRoutes.length === 1 ? '' : 's'} removed; ${result.forgottenRoutes.length} stale record${result.forgottenRoutes.length === 1 ? '' : 's'} forgotten.`
          : 'Private Edge owned routes already match the workspace selection.');
        await refreshState();
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Private Edge planning failed.');
    } finally {
      setExtensionApplying(false);
    }
  }

  async function manageIdentity(action: 'plan' | 'apply' | 'routes') {
    if (source !== 'api') {
      setStatus('Pocket ID planning needs the live LocalLink API.');
      return;
    }
    setExtensionApplying(true);
    try {
      if (action === 'plan') {
        const plan = await planIdentity();
        setIdentityPlan(plan);
        setStatus(plan.summary);
      } else if (action === 'apply') {
        const result = await applyIdentity();
        setIdentityPlan(result.plan);
        setStatus(result.applied
          ? `Pocket ID setup updated ${result.changedFiles.join(', ')}${result.started ? ' and started the service' : ''}.`
          : result.plan.summary);
        await refreshState();
      } else {
        const token = identityPlan?.privateEdge.confirmationToken;
        if (!token) throw new Error('Preview Pocket ID again to obtain a fresh Private Edge confirmation token.');
        const route = identityPlan.privateEdge.url || 'the generated private Pocket ID URL';
        if (!window.confirm(`Publish Pocket ID through Private Edge?\n\n${route}\n\nThis route remains tailnet-only; LocalLink will verify it and roll it back if the attempt fails.`)) return;
        const result = await applyPrivateEdgeRoutes(token);
        setExtensionPlan(result.plan);
        setIdentityPlan(await planIdentity());
        setStatus(result.applied ? 'Pocket ID’s private HTTPS route was applied and verified.' : 'Pocket ID’s private route already matched the plan.');
        await refreshState();
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Pocket ID planning failed.');
    } finally {
      setExtensionApplying(false);
    }
  }

  async function manageObservability(action: 'plan' | 'apply' | 'routes') {
    if (source !== 'api') {
      setStatus('Observability planning needs the live LocalLink API.');
      return;
    }
    setExtensionApplying(true);
    try {
      if (action === 'plan') {
        const plan = await planObservability();
        setObservabilityPlan(plan);
        setStatus(plan.summary);
      } else if (action === 'apply') {
        const result = await applyObservability();
        setObservabilityPlan(result.plan);
        setStatus(result.applied
          ? `Observability setup updated ${result.changedFiles.join(', ')}${result.started ? ' and started/recreated its Docker services' : ''}.`
          : result.plan.summary);
        await refreshState();
      } else {
        const token = observabilityPlan?.privateEdge.confirmationToken;
        if (!token) throw new Error('Preview OpenObserve again to obtain a fresh Private Edge confirmation token.');
        const route = observabilityPlan.privateEdge.url || 'the generated private OpenObserve URL';
        if (!window.confirm(`Publish the OpenObserve UI through Private Edge?\n\n${route}\n\nLocal OTLP ingestion remains loopback-only. LocalLink will verify the private route and roll it back if the attempt fails.`)) return;
        const result = await applyPrivateEdgeRoutes(token);
        setExtensionPlan(result.plan);
        setObservabilityPlan(await planObservability());
        setStatus(result.applied ? 'OpenObserve’s private HTTPS route was applied and verified.' : 'OpenObserve’s private route already matched the plan.');
        await refreshState();
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Observability planning failed.');
    } finally {
      setExtensionApplying(false);
    }
  }

  async function copyVisibleLogs() {
    const text = logs.map((log) => `${log.time} ${log.stream} ${log.level}: ${log.message}`).join('\n');
    await navigator.clipboard?.writeText(text);
    setStatus('Visible logs copied.');
  }

  const attentionItems = useMemo(() => services.filter(serviceNeedsAttention), [services]);
  const filteredServices = useMemo(() => filterServices(services, healthFilter, queries.current), [healthFilter, queries.current, services]);
  const selectedService = selectVisibleService(filteredServices, selectedServiceId);
  const queryText = queries.resources.trim().toLowerCase();
  const visibleLogs = useMemo(() => logs.filter((log) => {
    if (!queryText) return true;
    return `${log.time} ${log.stream} ${log.level} ${log.message}`.toLowerCase().includes(queryText);
  }), [logs, queryText]);

  return (
    <div className="app-shell ff-theme" data-ff-density="compact" data-ff-motion="subtle">
      <a className="skip-link ff-button" href="#workspace-content">Skip to workspace</a>
      <Sidebar view={view} setView={changeView} networkEdgeEnabled={networkEdgeEnabled} source={source} serviceCount={services.length} />
      <div id="workspace-content" className="workspace-content" tabIndex={-1}>
      <Topbar
        view={view}
        theme={theme}
        query={query}
        setQuery={setActiveQuery}
        setView={changeView}
        setTheme={setTheme}
        refreshState={refreshState}
        openTemp={() => setAddTempOpen(true)}
        copyLogs={copyVisibleLogs}
        hasPm2Services={services.some((service) => service.runtime === 'pm2')}
        pm2Pending={loading}
        runPm2WorkspaceAction={runPm2WorkspaceAction}
        networkEdgeEnabled={networkEdgeEnabled}
      />

      {status ? (
        <output className="status-banner ff-alert" data-ff-tone={source === 'api' ? 'info' : 'warning'} aria-live="polite">
          <span>{status}</span>
          <span className="status-meta mono">
            {source === 'api' ? 'Live API' : 'Sample data'}
            {lastUpdatedAt ? (
              <> / <time dateTime={lastUpdatedAt.toISOString()}>{lastUpdatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time></>
            ) : null}
          </span>
        </output>
      ) : null}

      {view === 'current' ? (
        <CurrentWorkspace
          hostedApps={hostedApps}
          services={services}
          filteredServices={filteredServices}
          selectedService={selectedService}
          query={queries.current}
          loading={loading}
          healthFilter={healthFilter}
          attentionCount={attentionItems.length}
          portsHeld={state.ports.recent.length || state.ports.busy.length}
          pendingServices={pendingServices}
          networkEdgeEnabled={networkEdgeEnabled}
          setHealthFilter={setHealthFilter}
          selectService={(id) => {
            setSelectedServiceId(id);
            setMobileServiceDetail(true);
          }}
          mobileServiceDetail={mobileServiceDetail}
          showServiceList={() => setMobileServiceDetail(false)}
          setResourceQuery={(value) => setQueries((current) => ({ ...current, resources: value }))}
          runServiceAction={runServiceAction}
          openSafeStop={(service) => void openSafeStop({ type: 'service', service })}
          setView={changeView}
        />
      ) : null}

      {view === 'launchpad' && networkEdgeEnabled ? <LaunchpadWorkspace services={services} query={queries.launchpad} /> : null}

      {view === 'extensions' ? (
        <ExtensionsWorkspace
          hostedApps={hostedApps}
          state={state}
          services={services}
          updateQueued={updateQueued}
          extensionPlan={extensionPlan}
          identityPlan={identityPlan}
          observabilityPlan={observabilityPlan}
          extensionApplying={extensionApplying}
          edgeServiceSelection={edgeServiceSelection}
          query={queries.extensions}
          managePrivateEdge={managePrivateEdge}
          manageIdentity={manageIdentity}
          manageObservability={manageObservability}
          setEdgeServiceSelection={setEdgeServiceSelection}
          setEdgeSelectionTouched={setEdgeSelectionTouched}
          queueUpdate={queueUpdate}
          openService={openService}
        />
      ) : null}

      {view === 'resources' ? (
        <ResourcesWorkspace
          state={state}
          source={source}
          loading={loading}
          logs={visibleLogs}
          selectedProcess={selectedProcess}
          pauseLogs={pauseLogs}
          setPauseLogs={setPauseLogs}
          allocatePort={allocatePort}
          inspectProcess={inspect}
          openSafeStop={(process) => void openSafeStop({ type: 'process', process })}
          copyLogs={copyVisibleLogs}
          openService={openService}
        />
      ) : null}

      </div>
      <MobileNav view={view} setView={changeView} networkEdgeEnabled={networkEdgeEnabled} />

      {addTempOpen ? <TempRuntimeModal close={() => setAddTempOpen(false)} submit={addTemporaryRuntime} /> : null}

      {killTarget ? (
        <SafeStopModal
          target={killTarget}
          reason={killReason}
          review={killReview}
          setReason={setKillReason}
          close={() => setKillTarget(null)}
          confirm={confirmSafeStop}
        />
      ) : null}
    </div>
  );
}

function Sidebar({ view, setView, networkEdgeEnabled, source, serviceCount }: {
  view: View;
  setView: (view: View) => void;
  networkEdgeEnabled: boolean;
  source: Source;
  serviceCount: number;
}) {
  const descriptions: Record<View, string> = {
    current: 'Health & lifecycle', launchpad: 'Your private apps', extensions: 'Edge, identity & telemetry', resources: 'Processes, ports & logs',
  };
  return (
    <aside className="workspace-sidebar ff-wave-surface" data-ff-wave="soft">
      <a className="brand" href="/current" aria-label="LocalLink services" onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); setView('current');
      }}>
        <img src="/assets/icons/icon.svg" width="38" height="38" alt="" />
        <span><strong>LocalLink</strong><span className="brand-caption">Local runtime workspace</span></span>
      </a>
      <div className="label sidebar-label">Workspace</div>
      <nav className="ff-sidebar-nav" aria-label="Workspace navigation">
        {(['current', ...(networkEdgeEnabled ? ['launchpad' as View] : []), 'extensions', 'resources'] as View[]).map((item) => (
          <a key={item} className="ff-nav-link workspace-link" href={VIEW_PATHS[item]} aria-current={view === item ? 'page' : undefined} onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault(); setView(item);
          }}>
            <span><strong>{VIEW_LABELS[item]}</strong><span className="nav-description">{descriptions[item]}</span></span>
            {item === 'current' ? <span className="ff-pill nav-count">{serviceCount}</span> : null}
          </a>
        ))}
      </nav>
      <div className="sidebar-footer">
        <span className="ff-pill" data-ff-tone={source === 'api' ? 'success' : 'warning'}>{source === 'api' ? 'Live workspace' : 'Sample workspace'}</span>
        <p>{source === 'api' ? 'Local services. One calm place.' : 'Connect the LocalLink API to manage your services.'}</p>
      </div>
    </aside>
  );
}

interface TopbarProps {
  view: View;
  theme: Theme;
  query: string;
  setQuery: (value: string) => void;
  setView: (view: View) => void;
  setTheme: (theme: Theme) => void;
  refreshState: () => Promise<void>;
  openTemp: () => void;
  copyLogs: () => Promise<void>;
  hasPm2Services: boolean;
  pm2Pending: boolean;
  runPm2WorkspaceAction: (action: Pm2WorkspaceAction) => Promise<void>;
  networkEdgeEnabled: boolean;
}

function Topbar({
  view,
  theme,
  query,
  setQuery,
  setView,
  setTheme,
  refreshState,
  openTemp,
  copyLogs,
  hasPm2Services,
  pm2Pending,
  runPm2WorkspaceAction,
  networkEdgeEnabled,
}: TopbarProps) {
  const placeholder =
    view === 'current'
      ? 'Search services, docs, ports...'
      : view === 'launchpad'
        ? 'Filter exported apps and links...'
        : view === 'extensions'
        ? 'Filter connections, config, ports...'
        : 'Filter activity logs...';

  return (
    <header className="topbar">
      <div className="page-heading">
        <div className="label">Your workspace</div>
        <h1>{VIEW_LABELS[view]}</h1>
        <p>{view === 'current' ? 'Keep your local services running smoothly.' : view === 'launchpad' ? 'Open the apps connected to your private network.' : view === 'extensions' ? 'Connect your workspace to the tools it needs.' : 'Understand resource usage and inspect live activity.'}</p>
      </div>
      <div className="search">
        <input className="input ff-input" type="search" enterKeyHint="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={placeholder} aria-label={placeholder} />
        {view === 'current' ? (
          <>
            <button className="btn ff-button" type="button" onClick={openTemp}>
              Create runtime plan
            </button>
            {hasPm2Services ? (
              <details className="pm2-tools">
                <summary>PM2 workspace</summary>
                <div className="actions">
                  <button className="btn ff-button ff-button-secondary" type="button" disabled={pm2Pending} onClick={() => void runPm2WorkspaceAction('save')}>
                    Save PM2
                  </button>
                  <button className="btn ff-button ff-button-secondary" type="button" disabled={pm2Pending} onClick={() => void runPm2WorkspaceAction('resurrect')}>
                    Resurrect PM2
                  </button>
                </div>
              </details>
            ) : null}
          </>
        ) : null}
        {view === 'extensions' ? (
          <button className="btn ff-button" type="button" onClick={() => setView('current')}>
            Back to services
          </button>
        ) : null}
        {view === 'launchpad' ? (
          <button className="btn ff-button ff-button-secondary" type="button" onClick={() => setView('current')}>Back to services</button>
        ) : null}
        {view === 'resources' ? (
          <button className="btn ff-button ff-button-secondary" type="button" onClick={() => void copyLogs()}>
            Copy logs
          </button>
        ) : null}
      </div>
      <div className="workspace-tools actions" role="group" aria-label="Workspace tools">
        <button className="btn ff-button ff-button-secondary" type="button" onClick={() => void refreshState()}>
          Refresh
        </button>
        <button className="btn ff-button ff-button-secondary" type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? 'Light theme' : 'Dark theme'}
        </button>
      </div>
    </header>
  );
}

interface CurrentWorkspaceProps {
  hostedApps: React.ReactNode;
  services: ServiceRecord[];
  filteredServices: ServiceRecord[];
  selectedService?: ServiceRecord;
  query: string;
  loading: boolean;
  healthFilter: ServiceHealthFilter;
  attentionCount: number;
  portsHeld: number;
  pendingServices: Set<string>;
  networkEdgeEnabled: boolean;
  setHealthFilter: (filter: ServiceHealthFilter) => void;
  selectService: (id: string) => void;
  mobileServiceDetail: boolean;
  showServiceList: () => void;
  setResourceQuery: (value: string) => void;
  runServiceAction: (service: ServiceRecord, action: TaskAction) => Promise<void>;
  openSafeStop: (service: ServiceRecord) => void;
  setView: (view: View) => void;
}

function CurrentWorkspace({
  hostedApps,
  services,
  filteredServices,
  selectedService,
  query,
  loading,
  healthFilter,
  attentionCount,
  portsHeld,
  pendingServices,
  networkEdgeEnabled,
  setHealthFilter,
  selectService,
  mobileServiceDetail,
  showServiceList,
  setResourceQuery,
  runServiceAction,
  openSafeStop,
  setView,
}: CurrentWorkspaceProps) {
  return (
    <main className="pane ff-wave-surface" data-ff-wave="soft">
      <div className="pane-head">
        <div>
          <div className="label">Health</div>
          <h2>Service overview</h2>
        </div>
        <div className="actions" aria-label="Filter services by health">
          {(['all', 'attention', 'running', 'stopped'] as const).map((filter) => (
            <button key={filter} className={`btn ff-button ff-button-secondary ${healthFilter === filter ? 'active' : ''}`} type="button" aria-pressed={healthFilter === filter} onClick={() => setHealthFilter(filter)}>
              {filter === 'attention' ? 'Needs attention' : filter === 'all' ? 'All services' : filter === 'running' ? 'Running' : 'Stopped'}
            </button>
          ))}
        </div>
      </div>
      <div className="pane-body">
        <section className="summary" aria-label="Current workspace summary">
          <Metric value={loading && services.length === 0 ? '...' : String(services.length)} label="services" tone="ok" />
          <Metric value={loading && services.length === 0 ? '...' : String(attentionCount)} label="need attention" tone={attentionCount > 0 ? 'warn' : 'ok'} />
          <Metric value={loading && services.length === 0 ? '...' : String(services.filter((service) => service.status === 'running').length)} label="running" tone="ok" />
          <Metric value={loading && services.length === 0 ? '...' : String(portsHeld)} label="ports held" tone="info" />
        </section>

        <section className={`screen-grid ${mobileServiceDetail ? 'mobile-detail' : ''}`}>
          <aside className="service-stack" aria-label="Services">
            {loading && filteredServices.length === 0 ? (
              <div className="service loading-card" role="status">
                <strong>Loading services</strong>
                <span className="mono">reading local snapshot</span>
                <span className="pill ff-pill" data-ff-tone="warning">pending</span>
              </div>
            ) : null}
            {filteredServices.map((service) => {
              const matchReason = query ? serviceMatchReason(service, query) : null;
              return (
                <button
                  key={service.id}
                  className={`service ff-selectable ${selectedService?.id === service.id ? 'active' : ''}`}
                  type="button"
                  aria-pressed={selectedService?.id === service.id}
                  onClick={() => selectService(service.id)}
                >
                  <strong>{service.name}</strong>
                  <span className="mono">
                    {service.kind} / {formatPort(service.port)}
                  </span>
                  <span className="pill ff-pill" data-ff-tone={statusTone(service.statusTone)}>{service.statusLabel.toLowerCase()}</span>
                  {service.edgeUrls?.length ? <span className="pill ff-pill mono">edge</span> : null}
                  {serviceNeedsAttention(service) ? <span className="service-reason">{service.reviewReasons?.[0] || 'Operational state needs attention'}</span> : null}
                  {matchReason && matchReason !== 'name' ? <span className="match-reason">Matched in {matchReason}</span> : null}
                </button>
              );
            })}
            {!loading && filteredServices.length === 0 ? (
              <div className="service empty-service ff-empty-state">
                <strong>No matching local services</strong>
                <span>Clear search or choose another health filter.</span>
              </div>
            ) : null}
          </aside>

          {selectedService ? (
            <ServiceDetail
              service={selectedService}
              services={services}
              pending={pendingServices.has(selectedService.name)}
              networkEdgeEnabled={networkEdgeEnabled}
              selectService={selectService}
              runServiceAction={runServiceAction}
              openSafeStop={openSafeStop}
              setView={setView}
              showServiceList={showServiceList}
              setResourceQuery={setResourceQuery}
            />
          ) : (
            <article className="detail-grid empty-panel">{loading ? 'Loading workspace snapshot...' : 'No service selected.'}</article>
          )}
        </section>
        {hostedApps}
      </div>
    </main>
  );
}

function LaunchpadWorkspace({ services, query }: { services: ServiceRecord[]; query: string }) {
  return (
    <main className="pane ff-wave-surface" data-ff-wave="soft">
      <div className="pane-body">
        <TailscaleLaunchpad services={services} query={query} />
      </div>
    </main>
  );
}

function TailscaleLaunchpad({ services, query }: { services: ServiceRecord[]; query: string }) {
  const hosts = services.filter(service => service.launchHost && service.launchClient
    && matchesWorkspaceQuery(query, service.name, service.launchHost, service.launchClient));
  const exported = Array.from(
    new Map(
      services.flatMap((service) => (service.edgeUrls || []).map((url) => {
        const launchUrl = serviceLaunchUrl(service, url);
        return [`${service.id}\u0000${launchUrl}`, { service, url, launchUrl }] as const;
      })),
    ).values(),
  ).filter(({ service, url }) => matchesWorkspaceQuery(query, service.name, service.detail, service.tags, url));

  const count = hosts.length + exported.length;
  return (
    <section className="launchpad" aria-labelledby="tailscale-launchpad-title">
      <div className="launchpad-head">
        <div>
          <div className="label">Tailscale private edge</div>
          <h2 id="tailscale-launchpad-title">Private apps</h2>
          <p>Open apps exported to your tailnet.</p>
        </div>
        <span className="pill ff-pill" data-ff-tone="info">{count} {count === 1 ? 'entry' : 'entries'}</span>
      </div>
      {count > 0 ? (
        <div className="launchpad-grid">
          {hosts.map(service => {
            const address = service.launchHost!;
            const label = <span className="launchpad-copy">
              <strong>{service.name}</strong><span className="mono">{address}</span>
            </span>;
            if (service.launchClient === 'HTTPS') {
              const port = /^\d+$/.test(service.port || '') ? ':' + service.port : '';
              return <a key={service.id} className="launchpad-item" href={`https://${address}${port}/`} target="_blank" rel="noreferrer">
                {label}<span className="launchpad-open">Open</span>
              </a>;
            }
            return <div key={service.id} className="launchpad-item">
              {label}<span className="launchpad-open">{service.launchClient}</span>
            </div>;
          })}
          {exported.map(({ service, launchUrl }, index) => {
            return (
              <a className="launchpad-item" href={launchUrl} target="_blank" rel="noreferrer" key={`${service.id}-${launchUrl}-${index}`}>
                <span className="launchpad-icon" aria-hidden="true">↗</span>
                <span className="launchpad-copy">
                  <strong>{service.name}</strong>
                  <span className="mono">{documentationHost(launchUrl)}</span>
                </span>
                <span className="launchpad-open">Open</span>
              </a>
            );
          })}
        </div>
      ) : (
        <div className="launchpad-empty">No apps are currently exported. Apply a Private Edge route to add one here.</div>
      )}
    </section>
  );
}

function ServiceDetail({
  service,
  services,
  pending,
  networkEdgeEnabled,
  selectService,
  runServiceAction,
  openSafeStop,
  setView,
  showServiceList,
  setResourceQuery,
}: {
  service: ServiceRecord;
  services: ServiceRecord[];
  pending: boolean;
  networkEdgeEnabled: boolean;
  selectService: (id: string) => void;
  runServiceAction: (service: ServiceRecord, action: TaskAction) => Promise<void>;
  openSafeStop: (service: ServiceRecord) => void;
  setView: (view: View) => void;
  showServiceList: () => void;
  setResourceQuery: (value: string) => void;
}) {
  const plannedRuntime = service.id.startsWith('temp-');
  const runtimeIdentity = service.runtimeName || service.taskName || service.windowsProcessName || service.kind;
  const runtimeLabel = service.runtime ? `${service.runtime.toUpperCase()} / ${runtimeIdentity}` : runtimeIdentity;
  const compliance = service.compliance?.summary || (service.blueprint ? 'Blueprint parsed' : 'No blueprint check');
  const attentionReasons = (service.reviewReasons || []).filter((reason) => !/^No service documentation/i.test(reason));
  const mainPageUrl = networkEdgeEnabled && service.edgeUrls?.[0]
    ? serviceLaunchUrl(service, service.edgeUrls[0])
    : undefined;

  function serviceLink(name: string) {
    const target = services.find((candidate) => candidate.name === name);
    if (!target) return <span className="dependency-tag" key={name}>{name}</span>;
    return (
      <button className="dependency-tag link" type="button" key={name} onClick={() => selectService(target.id)}>
        {name}
      </button>
    );
  }

  return (
    <article className="detail-grid" aria-busy={pending}>
      <div className="detail-top">
        <div>
          <button className="mobile-back btn ff-button ff-button-quiet" type="button" onClick={showServiceList}>Back to services</button>
          <div className="label">Detail</div>
          <h2>{service.name}</h2>
          <p>{service.detail}</p>
        </div>
        <div className="status-row">
          {mainPageUrl ? (
            <a className="btn ff-button" href={mainPageUrl} target="_blank" rel="noreferrer" title={`Open ${service.name} through the Network Edge`}>
              Open main page
            </a>
          ) : null}
          <span className="pill ff-pill" data-ff-tone={statusTone(service.statusTone)}>{pending ? 'updating' : service.statusLabel.toLowerCase()}</span>
          <span className="pill ff-pill mono">{formatPort(service.port)}</span>
        </div>
      </div>

      <div className="action-row" aria-label={`${service.name} lifecycle actions`}>
        <button className="btn ff-button" type="button" disabled={pending || plannedRuntime} onClick={() => void runServiceAction(service, 'start')}>
          Start
        </button>
        <button className="btn ff-button ff-button-secondary" type="button" disabled={pending || plannedRuntime} onClick={() => void runServiceAction(service, 'restart')}>
          Restart
        </button>
        {service.runtime === 'pm2' ? (
          <button className="btn ff-button ff-button-secondary" type="button" disabled={pending || plannedRuntime} onClick={() => void runServiceAction(service, 'reload')}>
            Reload
          </button>
        ) : null}
        <button className="btn ff-button ff-button-secondary" type="button" onClick={() => { setResourceQuery(service.name); setView('resources'); }}>
          Logs
        </button>
        <button className="btn ff-button ff-button-danger" type="button" disabled={pending || plannedRuntime} onClick={() => openSafeStop(service)}>
          Stop service
        </button>
      </div>
      {plannedRuntime ? <p className="scope-note">This temporary runtime is a persisted plan only. Lifecycle execution is disabled until a runtime launcher is configured.</p> : null}

      <div className="service-facts" aria-label={`${service.name} runtime facts`}>
        <Fact label="Runtime" value={service.runtime?.toUpperCase() || service.group.toUpperCase()} mono />
        <Fact label="CPU" value={service.cpu} mono />
        <Fact label="Memory" value={service.memory} mono />
        <Fact label="Uptime" value={service.uptime} mono />
        <Fact label="Health" value={pending ? 'Updating' : service.statusLabel} />
        <Fact label="Compliance" value={service.compliance?.status || 'Not checked'} />
      </div>

      {attentionReasons.length > 0 ? (
        <div className="cardlet review-card">
          <strong>Needs attention</strong>
          <div className="review-list">
            {attentionReasons.map((reason) => <span className="review-warning" key={reason}>{reason}</span>)}
          </div>
        </div>
      ) : null}

      <div className="subgrid essential-details">
        <InfoCard
          title="Port binding"
          value={service.portEnv ? `${service.portEnv} = ${service.port || 'not resolved'}` : formatPort(service.port)}
          mono
        />
        <div className="cardlet docs-card">
          <strong>Documentation</strong>
          {service.docsUrl ? (
            <a className="docs-link" href={service.docsUrl} target="_blank" rel="noreferrer" title={`Open ${service.name} documentation`}>
              <span>Service reference</span>
              <strong>{documentationHost(service.docsUrl)}</strong>
              <span className="mono">{service.docsUrl}</span>
            </a>
          ) : (
            <p>No documentation URL is linked in workspace metadata.</p>
          )}
        </div>
        <div className="cardlet dependency-card">
          <strong>Service relationships</strong>
          <div className="relationship-row">
            <span className="label">Depends on</span>
            <div className="dependency-list">
              {(service.dependsOn || []).length > 0 ? service.dependsOn?.map(serviceLink) : <span className="muted">None declared</span>}
            </div>
          </div>
          <div className="relationship-row">
            <span className="label">Used by</span>
            <div className="dependency-list">
              {(service.downstream || []).length > 0 ? service.downstream?.map(serviceLink) : <span className="muted">None declared</span>}
            </div>
          </div>
        </div>
      </div>

      <details className="advanced-details">
        <summary>Advanced runtime details</summary>
        <div className="subgrid">
          <InfoCard title="Entry" value={service.blueprint?.command || service.script || service.runtimeName || service.runtime || 'Runtime command pending'} mono />
          <InfoCard title="Runtime identity" value={runtimeLabel} mono />
          <InfoCard title="Working directory" value={service.cwd || service.dockerfilePath || 'Workspace root'} mono />
          <InfoCard title="Environment" value={(service.envVars || []).join(' / ') || service.portEnv || 'No variables declared'} mono />
          <InfoCard title="Blueprint" value={compliance} />
        </div>
      </details>
    </article>
  );
}

function ExtensionsWorkspace({
  hostedApps,
  state,
  services,
  updateQueued,
  extensionPlan,
  identityPlan,
  observabilityPlan,
  extensionApplying,
  edgeServiceSelection,
  query,
  managePrivateEdge,
  manageIdentity,
  manageObservability,
  setEdgeServiceSelection,
  setEdgeSelectionTouched,
  queueUpdate,
  openService,
}: {
  hostedApps: React.ReactNode;
  state: DashboardState;
  services: ServiceRecord[];
  updateQueued: boolean;
  extensionPlan: ExtensionInstallPlan | null;
  identityPlan: IdentityInstallPlan | null;
  observabilityPlan: ObservabilityInstallPlan | null;
  extensionApplying: boolean;
  edgeServiceSelection: string[];
  query: string;
  managePrivateEdge: (action: 'plan' | 'apply' | 'routes' | 'reconcile') => Promise<void>;
  manageIdentity: (action: 'plan' | 'apply' | 'routes') => Promise<void>;
  manageObservability: (action: 'plan' | 'apply' | 'routes') => Promise<void>;
  setEdgeServiceSelection: React.Dispatch<React.SetStateAction<string[]>>;
  setEdgeSelectionTouched: React.Dispatch<React.SetStateAction<boolean>>;
  queueUpdate: () => Promise<void>;
  openService: (id: string) => void;
}) {
  const pocketIdOption = state.phase2.options.find((option) => option.id === 'pocket-id');
  const extensions = state.extensionLifecycle.map((extension) => {
    const detail = `${extension.summary}${extension.nextStep ? ` Next: ${extension.nextStep}` : ''}`;
    return {
      id: extension.id,
      title: extension.name,
      detail,
      state: extension.state,
      healthy: extension.state === 'healthy',
      warn: extension.state.startsWith('waiting') || extension.state === 'error',
    };
  });
  const visibleExtensions = extensions.filter((extension) => matchesWorkspaceQuery(query, extension.title, extension.detail, extension.state));
  const ports = state.ports.recent
    .filter((entry) => matchesWorkspaceQuery(query, entry.service, entry.port, entry.status, 'port'))
    .slice(0, 5);
  const showConfig = matchesWorkspaceQuery(query, 'extension config', 'dashboard', 'proxy', 'pocket id', 'identity provider', 'tailscale serve', 'network edge', 'openobserve', 'observability', 'otel', state.phase2.summary);
  const showPorts = ports.length > 0 || matchesWorkspaceQuery(query, 'port list', 'configured ports', 'next open port');
  const showVersion = matchesWorkspaceQuery(query, 'version workflow', 'CLI 0.12.4 0.13.0', 'schedule update', 'cancel update');
  const hasResults = visibleExtensions.length > 0 || showConfig || showPorts || showVersion || Boolean(hostedApps);
  const edgeCandidates = extensionPlan?.selection.available
    || services.filter((service) => Boolean(service.port && service.port !== '—')).map((service) => ({ id: service.id, name: service.name, port: service.port }));

  return (
    <main className="pane ff-wave-surface" data-ff-wave="soft">
      <div className="pane-head">
        <div>
          <div className="label">Connections workspace</div>
          <h2>Connections and configuration</h2>
        </div>
        <span className="pill ff-pill" data-ff-tone="success">declared per workspace</span>
      </div>
      <div className="pane-body stack">
        {hostedApps}
        {visibleExtensions.length > 0 ? (
          <section className="extension-row" aria-label="Connections">
            {visibleExtensions.map((extension) => (
              <ExtensionButton key={extension.id} title={extension.title} detail={extension.detail} status={extension.state} healthy={extension.healthy} warn={extension.warn} />
            ))}
          </section>
        ) : null}

        {showConfig || showPorts ? <section className="config-stack">
          {showConfig ? <article className="config-card">
            <strong>Extension config</strong>
            <p>
              Available capabilities are built into LocalLink. Workspace declarations come from <span className="mono">locallink.extensions.yml</span>; runtime probes separately report what is installed, waiting for a person, or healthy.
            </p>
            <div className="config-lines">
              {state.extensionLifecycle.map((extension) => (
                <ConfigLine
                  key={extension.id}
                  label={extension.name}
                  value={`${extension.state} / ${extension.declared ? `declared as ${extension.declarationId}` : 'not declared'} / ${extension.automation}`}
                />
              ))}
              <ConfigLine label="Pocket ID issuer" value={pocketIdOption?.detectedValue || 'Set POCKET_ID_APP_URL to the private Tailscale Serve HTTPS URL.'} />
            </div>
            <div className="actions">
              <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void managePrivateEdge('plan')}>Preview Private Edge setup</button>
              {extensionPlan?.canApply ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void managePrivateEdge('apply')}>Apply workspace setup</button>
              ) : null}
              {!extensionPlan?.canApply && extensionPlan?.reconciliation.state === 'clean' && extensionPlan?.routePlan.state === 'ready' && extensionPlan.routePlan.confirmationToken ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void managePrivateEdge('routes')}>Apply private routes</button>
              ) : null}
              {!extensionPlan?.canApply && extensionPlan?.reconciliation.state === 'ready' && extensionPlan.reconciliation.confirmationToken ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void managePrivateEdge('reconcile')}>Reconcile owned routes</button>
              ) : null}
              <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void manageIdentity('plan')}>Preview Pocket ID setup</button>
              {identityPlan?.canApply ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void manageIdentity('apply')}>Install/configure Pocket ID</button>
              ) : null}
              {!identityPlan?.canApply && identityPlan?.privateEdge.confirmationToken && identityPlan.privateEdge.state === 'ready' ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void manageIdentity('routes')}>Publish Pocket ID privately</button>
              ) : null}
              <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void manageObservability('plan')}>Preview observability setup</button>
              {observabilityPlan?.canApply ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void manageObservability('apply')}>Install/configure observability</button>
              ) : null}
              {!observabilityPlan?.canApply && observabilityPlan?.privateEdge.confirmationToken && observabilityPlan.privateEdge.state === 'ready' ? (
                <button className="btn ff-button ff-button-secondary" type="button" disabled={extensionApplying} onClick={() => void manageObservability('routes')}>Publish OpenObserve privately</button>
              ) : null}
              <a className="btn ff-button ff-button-secondary" href="./docs/pocket-id-tailscale.html" target="_blank" rel="noreferrer">Private SSO setup</a>
              <a className="btn ff-button ff-button-quiet" href="./docs/extensions.html" target="_blank" rel="noreferrer">Extension guide</a>
              <a className="btn ff-button ff-button-quiet" href="https://tailscale.com/docs/features/tailscale-serve" target="_blank" rel="noreferrer">Tailscale Serve docs</a>
            </div>
            <div className="config-lines" aria-label="Private Edge service selection">
              {edgeCandidates.length > 0 ? edgeCandidates.map((service) => (
                <label key={service.id} className="config-line">
                  <span>
                    <input
                      type="checkbox"
                      checked={edgeServiceSelection.includes(service.id)}
                      onChange={() => {
                        setEdgeSelectionTouched(true);
                        setEdgeServiceSelection((current) => current.includes(service.id)
                          ? current.filter((id) => id !== service.id)
                          : [...current, service.id]);
                      }}
                    />{' '}
                    {service.name}
                  </span>
                  <strong className="mono">:{service.port}</strong>
                </label>
              )) : <p>Declare a service port before selecting Private Edge routes.</p>}
            </div>
          </article> : null}

          {showConfig && extensionPlan ? <article className="config-card">
            <strong>Private Edge onboarding plan</strong>
            <p>{extensionPlan.summary}</p>
            <div className="config-lines">
              <ConfigLine label="Route adapter" value={extensionPlan.routePlan.adapter} />
              {extensionPlan.routePlan.prerequisites.map((prerequisite) => (
                <ConfigLine
                  key={`prerequisite-${prerequisite.id}`}
                  label={`${prerequisite.label} · prerequisite`}
                  value={`${prerequisite.status} / ${prerequisite.detail}`}
                />
              ))}
              {extensionPlan.routePlan.generatedFiles.map((file) => (
                <ConfigLine
                  key={`generated-${file.path}`}
                  label="Generated adapter config"
                  value={`${file.path} / validate: ${file.validate.command} ${file.validate.args.join(' ')}`}
                />
              ))}
              {extensionPlan.steps.map((step) => (
                <ConfigLine
                  key={step.id}
                  label={`${step.label} · ${step.owner}`}
                  value={`${step.status} / ${step.automatic ? 'automatic' : 'manual'}${step.targetFile ? ` / ${step.targetFile}` : ''}`}
                />
              ))}
            </div>
            {extensionPlan.routePlan.routes.length > 0 ? (
              <div className="config-lines" aria-label="Generated Tailscale Serve route plan">
                {extensionPlan.routePlan.routes.map((route) => (
                  <ConfigLine
                    key={route.serviceId}
                    label={`${route.serviceName} · ${route.status}`}
                    value={`${route.url || `HTTPS :${route.httpsPort}`} → ${route.proxyPort ? `Caddy :${route.proxyPort} → ` : ''}127.0.0.1:${route.targetPort}`}
                  />
                ))}
              </div>
            ) : null}
            {extensionPlan.reconciliation.removals.length > 0 ? (
              <div className="config-lines" aria-label="Private Edge owned route reconciliation plan">
                {extensionPlan.reconciliation.removals.map((item) => (
                  <ConfigLine
                    key={`remove-${item.serviceId}`}
                    label={`${item.serviceName} · ${item.action}`}
                    value={`HTTPS :${item.httpsPort} · ${item.liveStatus}`}
                  />
                ))}
              </div>
            ) : null}
          </article> : null}

          {showConfig && identityPlan ? <article className="config-card">
            <strong>Pocket ID onboarding plan</strong>
            <p>{identityPlan.summary}</p>
            <div className="config-lines">
              <ConfigLine label="Provider" value="Pocket ID · generic OIDC contract" />
              <ConfigLine label="Docker runtime" value={`${identityPlan.service.installed ? 'installed' : 'missing'} / ${identityPlan.service.running ? 'running' : 'stopped'} / ${identityPlan.service.healthy ? 'healthy' : 'not healthy'}`} />
              <ConfigLine label="Persistent state" value={identityPlan.service.persistent ? 'Configured at /app/data' : 'Not configured'} />
              <ConfigLine label="Private issuer" value={identityPlan.service.issuer || identityPlan.privateEdge.url || 'Waiting for a Private Edge route'} />
              <ConfigLine label="First administrator" value={identityPlan.service.setupUrl || 'Available after the private issuer is configured'} />
              {identityPlan.steps.map((step) => (
                <ConfigLine
                  key={`identity-${step.id}`}
                  label={`${step.label} · ${step.owner}`}
                  value={`${step.status} / ${step.automatic ? 'automatic' : 'manual'} / ${step.detail}`}
                />
              ))}
            </div>
            <div className="actions">
              {identityPlan.service.issuer ? (
                <a className="btn ff-button ff-button-secondary" href={identityPlan.service.issuer} target="_blank" rel="noreferrer">Open Pocket ID</a>
              ) : null}
              {identityPlan.service.setupUrl ? (
                <a className="btn ff-button ff-button-quiet" href={identityPlan.service.setupUrl} target="_blank" rel="noreferrer">Open first-admin setup</a>
              ) : null}
            </div>
          </article> : null}

          {showConfig && observabilityPlan ? <article className="config-card">
            <strong>Observability onboarding plan</strong>
            <p>{observabilityPlan.summary}</p>
            <div className="config-lines">
              <ConfigLine label="Provider" value="OpenObserve · generic OpenTelemetry contract" />
              <ConfigLine label="Docker runtime" value={`${observabilityPlan.service.installed ? 'installed' : 'missing'} / ${observabilityPlan.service.running ? 'running' : 'stopped'} / ${observabilityPlan.service.healthy ? 'healthy' : 'not healthy'}`} />
              <ConfigLine label="Persistent state" value={observabilityPlan.service.persistent ? 'Configured' : 'Not configured'} />
              <ConfigLine label="Host binding" value={observabilityPlan.service.loopbackOnly ? `Loopback-only on :${observabilityPlan.service.port}` : `Port :${observabilityPlan.service.port} needs loopback restriction`} />
              <ConfigLine label="Credential verification" value={observabilityPlan.service.credentialState} />
              <ConfigLine label="Telemetry gateway" value={`${observabilityPlan.collector.installed ? 'installed' : 'missing'} / ${observabilityPlan.collector.running ? 'running' : 'stopped'} / ${observabilityPlan.collector.healthy ? 'healthy' : 'not healthy'}`} />
              <ConfigLine label="Collector configuration" value={`${observabilityPlan.collector.configurationState} / ${observabilityPlan.collector.credentialInjectionConfigured ? 'backend authorization injected' : 'authorization incomplete'} / ${observabilityPlan.collector.loopbackOnly ? 'loopback-only' : 'binding needs attention'}`} />
              <ConfigLine label="End-to-end delivery" value={observabilityPlan.collector.deliveryVerified ? `Verified ${observabilityPlan.collector.lastDeliveryVerifiedAt || ''}` : 'Not yet verified'} />
              <ConfigLine label="Application OTLP/HTTP" value={`${observabilityPlan.telemetry.receiverHttpEndpoint} · ${observabilityPlan.telemetry.protocol}`} />
              <ConfigLine label="Docker OTLP/HTTP" value={observabilityPlan.telemetry.dockerReceiverHttpEndpoint} />
              <ConfigLine label="Application OTLP/gRPC" value={observabilityPlan.telemetry.receiverGrpcEndpoint} />
              <ConfigLine label="Backend OTLP base" value={observabilityPlan.telemetry.otlpBaseUrl} />
              <ConfigLine label="Organization / stream" value={`${observabilityPlan.telemetry.organization} / ${observabilityPlan.telemetry.stream}`} />
              <ConfigLine label="Private UI" value={observabilityPlan.service.privateUrl || observabilityPlan.privateEdge.url || 'Waiting for a Private Edge route'} />
              {observabilityPlan.steps.map((step) => (
                <ConfigLine
                  key={`observability-${step.id}`}
                  label={`${step.label} · ${step.owner}`}
                  value={`${step.status} / ${step.automatic ? 'automatic' : 'manual'} / ${step.detail}`}
                />
              ))}
            </div>
            <div className="actions">
              <a className="btn ff-button ff-button-quiet" href={observabilityPlan.service.localUrl} target="_blank" rel="noreferrer">Open local OpenObserve</a>
              {observabilityPlan.service.privateUrl ? (
                <a className="btn ff-button ff-button-secondary" href={observabilityPlan.service.privateUrl} target="_blank" rel="noreferrer">Open private OpenObserve</a>
              ) : null}
            </div>
          </article> : null}

          {showPorts ? <article className="config-card">
            <strong>Port list</strong>
            <div className="port-list table-like">
              {ports.length > 0 ? (
                ports.map((entry) => {
                  const service = services.find((candidate) => candidate.name === entry.service);
                  return (
                    <div className="port-row" key={`${entry.service}-${entry.port}`}>
                      <span className="mono">{entry.port}</span>
                      <button
                        className="link-button"
                        type="button"
                        onClick={() => {
                          if (service) {
                            openService(service.id);
                          }
                        }}
                      >
                        {entry.service}
                      </button>
                      <span className="pill ff-pill" data-ff-tone={entry.status === 'suggested' ? 'warning' : 'success'}>{entry.status}</span>
                    </div>
                  );
                })
              ) : (
                <p>No ports are listed in the current snapshot.</p>
              )}
            </div>
          </article> : null}
        </section> : null}

        {showVersion ? <section className="subgrid single">
          <article className="cardlet">
            <strong>Version workflow</strong>
            <p className="mono">CLI 0.12.4 -&gt; 0.13.0</p>
            <p>Schedules a workspace update plan only. Nothing is installed until the plan is explicitly applied.</p>
            <button
              className="btn ff-button ff-button-secondary"
              type="button"
              onClick={() => {
                void queueUpdate();
              }}
            >
              {updateQueued ? 'Cancel scheduled update' : 'Schedule update'}
            </button>
          </article>
        </section> : null}

        {!hasResults ? (
          <section className="empty-search ff-empty-state" aria-live="polite">
            <strong>No matching connections or configuration</strong>
            <p>Clear the search to see all connection settings, ports, and update plans.</p>
          </section>
        ) : null}
      </div>
    </main>
  );
}

function ResourcesWorkspace({
  state,
  source,
  loading,
  logs,
  selectedProcess,
  pauseLogs,
  setPauseLogs,
  allocatePort,
  inspectProcess,
  openSafeStop,
  copyLogs,
  openService,
}: {
  state: DashboardState;
  source: Source;
  loading: boolean;
  logs: LogEntry[];
  selectedProcess: ProcessInspection | null;
  pauseLogs: boolean;
  setPauseLogs: (value: boolean) => void;
  allocatePort: () => Promise<void>;
  inspectProcess: (process: ResourceProcess) => Promise<void>;
  openSafeStop: (process: ResourceProcess | ProcessInspection) => void;
  copyLogs: () => Promise<void>;
  openService: (id: string) => void;
}) {
  const [resourceScope, setResourceScope] = useState<ResourceScope>('workspace');
  const { system, history } = state.resources;
  const scopedProcesses = resourceScope === 'workspace' ? state.resources.workspaceProcesses : state.resources.hostProcesses;
  const topCpu = [...scopedProcesses].sort((left, right) => right.cpuPercent - left.cpuPercent).slice(0, 5);
  const topMemory = [...scopedProcesses].sort((left, right) => right.memoryMb - left.memoryMb).slice(0, 5);
  const processCount = scopedProcesses.length;
  const scopedCpu = resourceScope === 'workspace'
    ? scopedProcesses.reduce((total, process) => total + process.cpuPercent, 0)
    : system.cpuPercent;
  const scopedMemoryMb = resourceScope === 'workspace'
    ? scopedProcesses.reduce((total, process) => total + process.memoryMb, 0)
    : system.memoryUsedMb;
  const scopedMemoryPercent = (scopedMemoryMb / Math.max(1, system.memoryTotalMb)) * 100;
  const scopedAttention = scopedProcesses.filter((process) => process.tone === 'warn').length;
  const visibleSelectedProcess = selectedProcess && scopedProcesses.some((process) => process.pid === selectedProcess.pid) ? selectedProcess : null;
  const sampledAt = Date.parse(system.updatedAt) > 0
    ? new Date(system.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'waiting';

  return (
    <main className="two-col">
      <section className="pane resource-pane ff-wave-surface" data-ff-wave="soft">
        <div className="pane-head">
          <div>
            <div className="label">System workspace</div>
            <h2>{resourceScope === 'workspace' ? 'Workspace resources' : 'Host resources'}</h2>
          </div>
          <div className="resource-head-actions">
            <div className="actions resource-scope-toggle" aria-label="Resource scope">
              {(['workspace', 'host'] as ResourceScope[]).map((scope) => (
                <button className={`btn ff-button ff-button-secondary ${resourceScope === scope ? 'active' : ''}`} type="button" key={scope} aria-pressed={resourceScope === scope} onClick={() => setResourceScope(scope)}>
                  {scope === 'workspace' ? 'Workspace' : 'Host'}
                </button>
              ))}
            </div>
            <div className="sample-status">
              <span className={`live-dot ${source === 'api' ? '' : 'sample'}`} aria-hidden="true" />
              <span>{source === 'api' ? `Live / ${system.sampleIntervalSeconds}s` : 'Sample data'}</span>
            </div>
          </div>
        </div>
        <div className="pane-body resource-dashboard">
          <p className="scope-note">
            {resourceScope === 'workspace'
              ? 'Showing processes attributed to services in this workspace. Switch to Host for every visible process.'
              : state.resources.scopeNote}
          </p>
          <section className="pressure-summary" aria-label={`${resourceScope} resource summary`}>
            <PressureMetric
              label="CPU"
              value={loading && history.length === 0 ? '...' : formatPercent(scopedCpu)}
              detail={resourceScope === 'workspace' ? `${processCount} attributed processes` : `${system.cpuCores} logical cores`}
              tone={scopedCpu >= 80 ? 'bad' : scopedCpu >= 60 ? 'warn' : 'ok'}
            />
            <PressureMetric
              label="Memory"
              value={loading && history.length === 0 ? '...' : formatMemoryMb(scopedMemoryMb)}
              detail={`${formatPercent(scopedMemoryPercent)} of host memory`}
              tone={scopedMemoryPercent >= 90 ? 'bad' : scopedMemoryPercent >= 75 ? 'warn' : 'info'}
            />
            <PressureMetric label="Processes" value={String(processCount)} detail={resourceScope === 'workspace' ? 'attributed to workspace' : 'visible on host'} />
            <PressureMetric
              label="Attention"
              value={String(scopedAttention)}
              detail="above pressure thresholds"
              tone={scopedAttention > 0 ? 'warn' : 'ok'}
            />
          </section>

          {resourceScope === 'host' ? <section className="trend-grid" aria-label="Host resource usage trends">
            <TrendCard
              title="CPU usage"
              value={system.cpuPercent}
              detail={`Load ${system.loadAverage[0]?.toFixed(1) || '0.0'} / ${system.cpuCores} cores`}
              samples={history}
              metric="cpuPercent"
              intervalSeconds={system.sampleIntervalSeconds}
              tone="cpu"
            />
            <TrendCard
              title="Memory usage"
              value={system.memoryPercent}
              detail={`${formatMemoryMb(system.memoryUsedMb)} used`}
              samples={history}
              metric="memoryPercent"
              intervalSeconds={system.sampleIntervalSeconds}
              tone="memory"
            />
          </section> : null}

          <section className="process-rankings" aria-label="Highest resource consumers">
            <ProcessRanking
              title="Top CPU"
              processes={topCpu}
              mode="cpu"
              totalMemoryMb={system.memoryTotalMb}
              selectedPid={visibleSelectedProcess?.pid}
              inspectProcess={inspectProcess}
            />
            <ProcessRanking
              title="Top memory"
              processes={topMemory}
              mode="memory"
              totalMemoryMb={system.memoryTotalMb}
              selectedPid={visibleSelectedProcess?.pid}
              inspectProcess={inspectProcess}
            />
          </section>

          {visibleSelectedProcess ? (
            <article className="process-inspector">
              <div className="process-inspector-head">
                <div>
                  <div className="label">Process inspector</div>
                  <h3>{visibleSelectedProcess.name}</h3>
                </div>
                <div className="actions">
                  {visibleSelectedProcess.serviceId ? (
                    <button className="btn ff-button ff-button-secondary" type="button" onClick={() => openService(visibleSelectedProcess.serviceId || '')}>
                      Open service
                    </button>
                  ) : null}
                  <button className="btn ff-button ff-button-danger" type="button" onClick={() => openSafeStop(visibleSelectedProcess)}>
                    Review termination
                  </button>
                </div>
              </div>
              <div className="process-facts">
                <Fact label="PID" value={String(visibleSelectedProcess.pid)} mono />
                <Fact label="Parent PID" value={String(visibleSelectedProcess.parentPid || '-')} mono />
                <Fact label="CPU" value={visibleSelectedProcess.cpu} mono />
                <Fact label="Memory" value={visibleSelectedProcess.memory} mono />
                <Fact label="Uptime" value={visibleSelectedProcess.uptime} mono />
                <Fact label="Started" value={visibleSelectedProcess.started} />
              </div>
              <div className="command-block">
                <span className="label">Command</span>
                <code>{visibleSelectedProcess.command}</code>
              </div>
            </article>
          ) : null}
          <p className="sample-note">
            Sample captured at {sampledAt}. Select any ranked process for its parent, start time, service attribution, and full command.
          </p>
        </div>
      </section>

      <section className="pane ff-wave-surface" data-ff-wave="soft">
        <div className="pane-head">
          <div>
            <div className="label">Operations</div>
            <h2>Ports and activity</h2>
          </div>
          <button className="btn ff-button ff-button-secondary" type="button" onClick={() => setPauseLogs(!pauseLogs)}>
            {pauseLogs ? 'Resume' : 'Pause'}
          </button>
        </div>
        <div className="pane-body operations-stack">
          <div className="summary compact-summary">
            <Metric value={String(state.ports.recent.length || state.ports.busy.length)} label="ports held" tone="info" />
            <Metric value={String(state.ports.nextFree)} label="next free" tone="ok" />
            <Metric value={String(system.flaggedCount)} label="host attention" tone={system.flaggedCount > 0 ? 'warn' : 'ok'} />
            <Metric value={String(logs.length)} label="events visible" />
          </div>

          <section className="ops-section">
            <div className="section-head">
              <div>
                <strong>Port allocation</strong>
                <p>{state.ports.rule}</p>
              </div>
              <button className="btn ff-button" type="button" onClick={() => void allocatePort()}>
                Allocate
              </button>
            </div>
            <div className="port-list">
              {state.ports.recent.slice(0, 6).map((entry) => (
                <div className="port-row" key={`${entry.service}-${entry.port}`}>
                  <span className="mono">{entry.port}</span>
                  <span>{entry.service}</span>
                  <span className="pill ff-pill" data-ff-tone={entry.status === 'suggested' ? 'warning' : 'success'}>{entry.status}</span>
                </div>
              ))}
              {state.ports.recent.length === 0 ? <p className="empty-copy">No service port bindings were detected.</p> : null}
            </div>
          </section>

          <section className="ops-section activity-section">
            <div className="section-head">
              <div>
                <strong>Runtime activity</strong>
                <p>{pauseLogs ? 'Feed paused at the current position.' : 'Docker, PM2, and lifecycle events.'}</p>
              </div>
              <button className="btn ff-button ff-button-quiet" type="button" onClick={() => void copyLogs()}>
                Copy
              </button>
            </div>
            <div className="logs" role="log" aria-live={pauseLogs ? 'off' : 'polite'}>
              {logs.slice(0, 80).map((log) => (
                <div className="log-line" key={`${log.timestamp}-${log.stream}-${log.message}`}>
                  <span>{log.time}</span>
                  <span className={log.level === 'error' ? 'bad' : log.level === 'warn' ? 'warn' : ''}>{log.level}</span>
                  <span>
                    {log.stream}: {log.message}
                  </span>
                </div>
              ))}
              {logs.length === 0 ? <p className="empty-copy">No runtime events have been captured yet.</p> : null}
            </div>
          </section>
        </div>
      </section>
    </main>
  );
}

function PressureMetric({
  label,
  value,
  detail,
  tone,
}: {
  label: string;
  value: string;
  detail: string;
  tone?: 'ok' | 'warn' | 'bad' | 'info';
}) {
  return (
    <div className="pressure-metric">
      <span className="label">{label}</span>
      <strong className={tone}>{value}</strong>
      <span>{detail}</span>
    </div>
  );
}

function TrendCard({
  title,
  value,
  detail,
  samples,
  metric,
  intervalSeconds,
  tone,
}: {
  title: string;
  value: number;
  detail: string;
  samples: DashboardState['resources']['history'];
  metric: 'cpuPercent' | 'memoryPercent';
  intervalSeconds: number;
  tone: 'cpu' | 'memory';
}) {
  const values = samples.length > 0 ? samples.map((sample) => sample[metric]) : [value];
  const chartValues = values.length === 1 ? [values[0], values[0]] : values;
  const average = values.reduce((sum, current) => sum + current, 0) / values.length;
  const peak = Math.max(...values);
  const points = chartValues
    .map((current, index) => {
      const x = (index / Math.max(1, chartValues.length - 1)) * 320;
      const y = 104 - Math.min(100, Math.max(0, current));
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <article className={`trend-card ${tone}`}>
      <div className="trend-head">
        <div>
          <strong>{title}</strong>
          <p>{detail}</p>
        </div>
        <span className="trend-value mono">{formatPercent(value)}</span>
      </div>
      <svg
        className="trend-chart"
        viewBox="0 0 320 112"
        preserveAspectRatio="none"
        role="img"
        aria-label={`${title} over ${formatSampleWindow(values.length, intervalSeconds)}`}
      >
        <line x1="0" y1="4" x2="320" y2="4" />
        <line x1="0" y1="54" x2="320" y2="54" />
        <line x1="0" y1="104" x2="320" y2="104" />
        <polygon points={`0,104 ${points} 320,104`} />
        <polyline points={points} />
      </svg>
      <div className="trend-meta mono">
        <span>avg {formatPercent(average)}</span>
        <span>peak {formatPercent(peak)}</span>
        <span>{values.length} samples / {formatSampleWindow(values.length, intervalSeconds)}</span>
      </div>
    </article>
  );
}

function ProcessRanking({
  title,
  processes,
  mode,
  totalMemoryMb,
  selectedPid,
  inspectProcess,
}: {
  title: string;
  processes: ResourceProcess[];
  mode: 'cpu' | 'memory';
  totalMemoryMb: number;
  selectedPid?: number;
  inspectProcess: (process: ResourceProcess) => Promise<void>;
}) {
  return (
    <article className="process-ranking">
      <div className="ranking-head">
        <div>
          <strong>{title}</strong>
          <p>{mode === 'cpu' ? 'Process CPU share in this view' : 'Resident memory footprint'}</p>
        </div>
        <span className="label">Top 5</span>
      </div>
      <div className="ranking-list">
        {processes.slice(0, 5).map((process, index, ranked) => {
          const percent = mode === 'cpu'
            ? (process.cpuPercent / Math.max(1, ranked[0]?.cpuPercent || process.cpuPercent)) * 100
            : (process.memoryMb / Math.max(1, ranked[0]?.memoryMb || totalMemoryMb)) * 100;
          const value = mode === 'cpu' ? process.cpu : process.memory;

          return (
            <button
              className={`process-row-button ${selectedPid === process.pid ? 'active' : ''}`}
              type="button"
              key={`${mode}-${process.pid}`}
              onClick={() => void inspectProcess(process)}
              title={`Inspect PID ${process.pid}: ${process.command}`}
            >
              <span className="rank mono">{index + 1}</span>
              <span className="process-copy">
                <strong>{process.name}</strong>
                <span className="mono">PID {process.pid} / {process.uptime}</span>
                <span className="process-command">{process.command}</span>
              </span>
              <span className="process-usage">
                <strong className="mono">{value}</strong>
                <meter className="usage-meter" min="0" max="100" value={Math.max(0, percent)} aria-label={`${title}: ${value}`} />
              </span>
            </button>
          );
        })}
        {processes.length === 0 ? <p className="empty-copy">No process data is available.</p> : null}
      </div>
    </article>
  );
}

function Metric({ value, label, tone }: { value: string; label: string; tone?: 'ok' | 'warn' | 'bad' | 'info' }) {
  return (
    <div className="metric">
      <strong className={tone}>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="fact">
      <span className="label">{label}</span>
      <strong className={mono ? 'mono' : ''}>{value}</strong>
    </div>
  );
}

function InfoCard({ title, value, mono, action }: { title: string; value: string; mono?: boolean; action?: React.ReactNode }) {
  return (
    <div className="cardlet">
      <strong>{title}</strong>
      <p className={mono ? 'mono' : ''}>{value}</p>
      {action}
    </div>
  );
}

function ExtensionButton({
  title,
  detail,
  status,
  healthy,
  warn,
}: {
  title: string;
  detail: string;
  status: string;
  healthy: boolean;
  warn?: boolean;
}) {
  return (
    <div className="extension">
      <span className="extension-copy">
        <strong>{title}</strong>
        <span>{detail}</span>
      </span>
      <span className="pill ff-pill" data-ff-tone={healthy ? 'success' : warn ? 'warning' : 'neutral'}>{status}</span>
    </div>
  );
}

function ConfigLine({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span className="label">{label}</span>
      <p className="mono">{value}</p>
    </div>
  );
}

function MobileNav({ view, setView, networkEdgeEnabled }: { view: View; setView: (view: View) => void; networkEdgeEnabled: boolean }) {
  return (
    <nav className="mobile-nav" aria-label="Mobile screen navigation">
      {(['current', ...(networkEdgeEnabled ? ['launchpad' as View] : []), 'extensions', 'resources'] as View[]).map((item) => (
        <a key={item} className="ff-nav-link" href={VIEW_PATHS[item]} aria-current={view === item ? 'page' : undefined} onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); setView(item);
          window.scrollTo({ top: 0, behavior: 'instant' });
        }}>
          {VIEW_LABELS[item]}
        </a>
      ))}
    </nav>
  );
}

function useNativeDialog(onClose: () => void) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    }
  }, []);

  function closeDialog() {
    dialogRef.current?.close();
  }

  function handleClose() {
    onClose();
    window.requestAnimationFrame(() => returnFocusRef.current?.focus());
  }

  return { dialogRef, closeDialog, handleClose };
}

function TempRuntimeModal({ close, submit }: { close: () => void; submit: (input: { type: string; port: string; command: string }) => void }) {
  const [type, setType] = useState('Docker');
  const [port, setPort] = useState('6080');
  const [command, setCommand] = useState('docker run --rm -p 6080:80 local/test-api');
  const { dialogRef, closeDialog, handleClose } = useNativeDialog(close);

  return (
    <dialog ref={dialogRef} className="modal-card ff-dialog ff-wave-surface" data-ff-wave="soft" aria-labelledby="runtime-plan-title" onClose={handleClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit({ type, port, command });
        }}
      >
        <div className="pane-head">
          <div>
            <div className="label">Temporary runtime</div>
            <h2 id="runtime-plan-title">Create runtime plan</h2>
          </div>
          <button className="btn ff-button ff-button-quiet" type="button" onClick={closeDialog}>
            Close
          </button>
        </div>
        <div className="modal-body">
          <p>This saves a plan to the workspace. Lifecycle controls stay disabled until a launcher is configured.</p>
          <div className="form-grid">
            <label>
              <span className="label">Type</span>
              <select className="select ff-select" value={type} onChange={(event) => setType(event.target.value)} data-initial-focus>
                <option>Docker</option>
                <option>PM2</option>
                <option>MCP server</option>
                <option>Dev server</option>
              </select>
            </label>
            <label>
              <span className="label">Port</span>
              <input className="input ff-input" value={port} onChange={(event) => setPort(event.target.value)} />
            </label>
          </div>
          <label>
            <span className="label">Command</span>
            <textarea className="ff-input" rows={3} value={command} onChange={(event) => setCommand(event.target.value)} />
          </label>
          <button className="btn ff-button" type="submit">
            Save runtime plan
          </button>
        </div>
      </form>
    </dialog>
  );
}

function SafeStopModal({
  target,
  reason,
  review,
  setReason,
  close,
  confirm,
}: {
  target: KillTarget;
  reason: string;
  review: ProcessTerminationReview | null;
  setReason: (value: string) => void;
  close: () => void;
  confirm: () => Promise<void>;
}) {
  const title = target.type === 'service' ? target.service.name : `${target.process.name} (${target.process.pid})`;
  const heading = target.type === 'service' ? 'Review service stop' : 'Review process termination';
  const { dialogRef, closeDialog, handleClose } = useNativeDialog(close);

  return (
    <dialog ref={dialogRef} className="modal-card ff-dialog ff-wave-surface" data-ff-wave="soft" aria-labelledby="safe-stop-title" onClose={handleClose}>
        <div className="pane-head">
          <div>
            <div className="label">Safe termination</div>
            <h2 id="safe-stop-title">{heading}</h2>
          </div>
          <button className="btn ff-button ff-button-quiet" type="button" onClick={closeDialog}>
            Close
          </button>
        </div>
        <div className="modal-body">
          {target.type === 'process' ? (
            <>
              <p>
                {review ? `${review.name} was reviewed at ${new Date(review.reviewedAt).toLocaleTimeString()}.` : 'Reviewing process identity, parent state, children, and open ports...'}
              </p>
              {review?.warnings.length ? (
                <div className="review-list">
                  {review.warnings.map((warning) => <div className="review-warning" key={warning}>{warning}</div>)}
                </div>
              ) : null}
              {review?.dependents.length ? <p className="mono">Children: {review.dependents.join(', ')}</p> : null}
              {review?.ports.length ? <p className="mono">Bindings: {review.ports.join(', ')}</p> : null}
            </>
          ) : (
            <p>Stopping {title} will use the configured runtime action and refresh the service snapshot.</p>
          )}
          <label>
            <span className="label">Reason (optional)</span>
            <textarea className="ff-input"
              rows={3}
              placeholder="For example: orphan process after closing the dev server"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              data-initial-focus
            />
          </label>
          <button className="btn ff-button ff-button-danger" type="button" disabled={target.type === 'process' && (!review || !review.canTerminate)} onClick={() => void confirm()}>
            {target.type === 'service' ? 'Stop service' : review ? 'Terminate reviewed process' : 'Reviewing process...'}
          </button>
        </div>
    </dialog>
  );
}
