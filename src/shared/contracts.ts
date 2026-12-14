export const TARGET_FILES = [
  '.env',
  '.env.example',
  'docker-compose.yml',
  'locallink.services.yml',
  'locallink.extensions.yml',
  'ecosystem.config.js',
  'mcp-registry.json',
] as const;

export type TargetFile = (typeof TARGET_FILES)[number];
export type ServiceGroup = 'docker' | 'pm2' | 'windows' | 'linux' | 'pwa';
export type TaskRuntime = 'docker' | 'pm2' | 'taskfile' | 'systemd';
export type TaskAction = 'start' | 'stop' | 'restart' | 'reload' | 'up';
export type Pm2WorkspaceAction = 'save' | 'resurrect';
export type StatusTone = 'healthy' | 'warn' | 'off';
export type LogLevel = 'info' | 'warn' | 'error';
export type DiagnosticStatus = 'ok' | 'warn' | 'error';
export type ResourceScope = 'workspace' | 'host';
export type AttributionConfidence = 'exact' | 'heuristic' | 'unknown';
export type ExtensionKind = 'dashboard' | 'reverse-proxy' | 'network-edge' | 'identity-provider' | 'observability' | 'hosted-provider' | 'custom';
export type ExtensionStatus = 'ready' | 'setup' | 'disabled';
export type ExtensionLifecycleState =
  | 'available'
  | 'declared'
  | 'disabled'
  | 'waiting-external'
  | 'waiting-user'
  | 'waiting-configuration'
  | 'installed'
  | 'healthy'
  | 'error';
export type ExtensionAutomation = 'automatic' | 'guided' | 'manual';
export type ExtensionCheckStatus = 'ok' | 'warning' | 'missing';

export interface FilterOption {
  label: string;
  value: string;
}

export interface StatCard {
  label: string;
  value: string;
  detail: string;
}

export interface LogEntry {
  timestamp: string;
  time: string;
  stream: string;
  level: LogLevel;
  message: string;
  serviceId?: string;
  serviceName?: string;
}

export interface PortAllocationEntry {
  service: string;
  port: string;
  status: string;
}

export interface PortResolution {
  startFrom: number;
  nextFree: number;
  busy: number[];
  busyText: string;
  rule: string;
  recent: PortAllocationEntry[];
}

export interface ToolSummary {
  name: string;
  input: string;
  detail: string;
}

export interface InfoCard {
  title: string;
  detail: string;
}

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: DiagnosticStatus;
  summary: string;
  detail: string;
}

export interface StartupDiagnostics {
  status: DiagnosticStatus;
  summary: string;
  checks: DiagnosticCheck[];
}

export interface ServiceDefinition {
  id: string;
  name: string;
  kind: string;
  group: ServiceGroup;
  definitionSource?: 'compose' | 'services' | 'ecosystem';
  runtime?: TaskRuntime;
  runtimeName?: string;
  taskName?: string;
  cwd?: string;
  script?: string;
  args?: string | string[];
  dockerfilePath?: string;
  portEnv?: string;
  port?: string;
  notes: string;
  detail: string;
  tags: string;
  dependsOn?: string[];
  downstream?: string[];
  envVars?: string[];
  docsUrl?: string;
  integrations?: ServiceIntegrations;
  blueprint?: ServiceBlueprint;
  compliance?: ServiceCompliance;
  startOnBoot?: boolean;
  systemdScope?: 'system' | 'user';
  launchHost?: string;
  launchClient?: 'Moonlight' | 'RDP' | 'HTTPS';
  windowsProcessName?: string;
}

export interface ServiceIdentityIntegration {
  callbackPath: string;
  postLogoutPath: string;
  scopes: string[];
  envPrefix: string;
}

export interface ServiceObservabilityIntegration {
  serviceName: string;
}

export interface ServicePrivateEdgeIntegration {
  localOrigin?: boolean;
  anonymousCors?: boolean;
  /** Environment variable containing the configured public HTTPS listener port. */
  publicPortEnv?: string;
  /** Environment variable containing the configured public HTTPS origin. */
  publicOriginEnv?: string;
}

export const SERVICE_ACCESS_PROFILES = [
  'tailscale',
  'tailscale-custom-domain',
  'lan-mdns',
] as const;

export type ServiceAccessProfile = (typeof SERVICE_ACCESS_PROFILES)[number];
export type ServiceAccessEndpointAdapter = 'direct' | 'caddy' | 'tailscale-serve';
export type ServiceAccessProtocol = 'http' | 'https';

/**
 * A provider-neutral access declaration. Runtime planners resolve the selected
 * profile to a concrete edge or discovery implementation.
 */
export interface ServiceAccessEndpoint {
  id: string;
  profile: ServiceAccessProfile;
  /** Omit for a derived Tailscale hostname; LAN discovery expects a .local name. */
  hostname?: string;
  /** DNS-SD service type, for example _http._tcp or _locallink._tcp. */
  serviceType?: string;
  /** Optional advertised/listener port; otherwise the service port is used. */
  port?: string;
  protocol?: ServiceAccessProtocol;
  /** Optional implementation hint; profile planners may choose a default. */
  adapter?: ServiceAccessEndpointAdapter;
  path?: string;
  listenerPort?: string;
  instanceName?: string;
  targetHost?: string;
  /** Public, non-secret DNS-SD metadata. */
  txt?: Record<string, string>;
  /** User-attested external DNS readiness for a custom-domain profile. */
  dnsReady?: boolean;
}

export interface ServiceAccessIntegration {
  endpoints: ServiceAccessEndpoint[];
}

export interface ServiceIntegrations {
  identity?: ServiceIdentityIntegration;
  observability?: ServiceObservabilityIntegration;
  privateEdge?: ServicePrivateEdgeIntegration;
  access?: ServiceAccessIntegration;
}

export interface ServiceRecord extends ServiceDefinition {
  edgeUrls?: string[];
  status: 'running' | 'stopped' | 'degraded' | 'unknown';
  statusLabel: 'Up · enabled' | 'Failed' | 'Changing' | 'Up' | 'Down' | 'Restarting' | 'Unknown';
  statusTone: StatusTone;
  cpu: string;
  memory: string;
  uptime: string;
  reviewReasons?: string[];
}

export interface DashboardState {
  app: {
    name: string;
    subtitle: string;
    scope: string;
  };
  hero: {
    eyebrow: string;
    title: string;
    body: string;
  };
  snapshot: {
    value: string;
    detail: string;
  };
  stats: StatCard[];
  pwa: {
    manifest: string;
    serviceWorker: string;
    offline: string;
    install: string;
    scope: string;
  };
  diagnostics: StartupDiagnostics;
  phase2: Phase2Advisor;
  extensions: WorkspaceExtension[];
  extensionLifecycle: ExtensionLifecycleRecord[];
  filters: FilterOption[];
  services: ServiceRecord[];
  tools: ToolSummary[];
  logs: LogEntry[];
  ports: PortResolution;
  resources: ResourceDashboard;
  constraints: InfoCard[];
  timeline: InfoCard[];
}

export interface WorkspaceExtension {
  id: string;
  name: string;
  kind: ExtensionKind;
  enabled: boolean;
  detail: string;
  status: ExtensionStatus;
  command?: string;
  adapter?: string;
  tokenEnv?: string;
  exposedPorts: string[];
  requiredEnv: string[];
  missingEnv: string[];
  dependsOn: string[];
  docsUrl?: string;
}

export type HostedResource =
  | { id: string; extension: string; kind: 'worker'; accountId: string; script: string; environment: string }
  | { id: string; extension: string; kind: 'pages'; accountId: string; project: string; environment: 'production' | 'preview' }
  | { id: string; extension: string; kind: 'dns'; zoneId: string; recordName: string }
  | { id: string; extension: string; kind: 'site'; projectId: string };

export interface HostedApp {
  id: string;
  name: string;
  url: string;
  manageUrl?: string;
  access?: 'public' | 'restricted';
  probe: boolean;
  resources: HostedResource[];
}

export interface HostedEndpointObservation {
  state: 'unchecked' | 'reachable' | 'restricted' | 'redirected' | 'unhealthy' | 'unavailable';
  statusCode?: number;
}

export interface HostedResourceObservation {
  state: 'disabled' | 'configuration-required' | 'provider-managed' | 'unknown' | 'absent' | 'observed';
  detail: string;
  deployments?: { id: string; createdAt: string; state: string }[];
}

export interface HostedAppsReport {
  checkedAt: string;
  issues: string[];
  apps: (Omit<HostedApp, 'probe' | 'resources'> & {
    endpoint: HostedEndpointObservation;
    resources: (HostedResource & { observation: HostedResourceObservation })[];
  })[];
}

export interface ExtensionLifecycleCheck {
  id: string;
  label: string;
  status: ExtensionCheckStatus;
  detail: string;
  owner: 'locallink' | 'user' | 'system';
}

export interface ExtensionLifecycleRecord {
  id: string;
  declarationId?: string;
  name: string;
  kind: ExtensionKind;
  declared: boolean;
  enabled: boolean;
  state: ExtensionLifecycleState;
  automation: ExtensionAutomation;
  summary: string;
  nextStep?: string;
  docsUrl?: string;
  checks: ExtensionLifecycleCheck[];
}

export interface ServiceBlueprint {
  dockerfilePath: string;
  expose: string[];
  envVars: string[];
  command: string;
}

export interface ServiceCompliance {
  status: 'pass' | 'warn' | 'skipped';
  summary: string;
  issues: string[];
}

export interface Phase2Option {
  id: string;
  title: string;
  detail: string;
  status: 'available' | 'optional' | 'unavailable' | 'disabled';
  recommended?: boolean;
  docsUrl?: string;
  detectedValue?: string;
}

export interface Phase2Advisor {
  enabled: boolean;
  summary: string;
  options: Phase2Option[];
}

export interface ResourceProcess {
  pid: number;
  name: string;
  command: string;
  cpu: string;
  cpuPercent: number;
  memory: string;
  memoryMb: number;
  uptime: string;
  tone: StatusTone;
  reason: string;
  serviceId?: string;
  serviceName?: string;
  runtime?: TaskRuntime | 'system';
  workspaceOwned?: boolean;
  attributionConfidence?: AttributionConfidence;
}

export interface ResourceSample {
  timestamp: string;
  cpuPercent: number;
  memoryPercent: number;
}

export interface SystemPressure {
  cpuPercent: number;
  cpuCores: number;
  loadAverage: number[];
  memoryUsedMb: number;
  memoryTotalMb: number;
  memoryPercent: number;
  processCount: number;
  flaggedCount: number;
  updatedAt: string;
  sampleIntervalSeconds: number;
}

export interface ResourceDashboard {
  scope: ResourceScope;
  scopeNote: string;
  summary: StatCard[];
  system: SystemPressure;
  history: ResourceSample[];
  topCpu: ResourceProcess[];
  topMemory: ResourceProcess[];
  processes: ResourceProcess[];
  workspaceProcesses: ResourceProcess[];
  hostProcesses: ResourceProcess[];
}

export interface ProcessInspection {
  pid: number;
  parentPid: number;
  name: string;
  command: string;
  cpu: string;
  cpuPercent: number;
  memory: string;
  memoryMb: number;
  uptime: string;
  started: string;
  identityToken: string;
  workspaceOwned?: boolean;
  serviceId?: string;
  serviceName?: string;
}

export interface ProcessTerminationReview {
  pid: number;
  identityToken: string;
  name: string;
  command: string;
  parentPid: number;
  started: string;
  workspaceOwned: boolean;
  protected: boolean;
  canTerminate: boolean;
  requiresConfirmation: boolean;
  warnings: string[];
  dependents: string[];
  ports: string[];
  reviewedAt: string;
}

export interface ProcessTerminationResult {
  pid: number;
  signal: string;
  ok: boolean;
  message: string;
  identityToken: string;
  reviewedAt: string;
}

export interface TemporaryRuntimeRecord {
  id: string;
  name: string;
  type: string;
  port: number;
  command: string;
  createdAt: string;
  status: 'planned' | 'running' | 'stopped';
}

export interface VersionUpdateRecord {
  id: string;
  from: string;
  to: string;
  status: 'queued' | 'cancelled' | 'applied';
  createdAt: string;
}

export interface PortReservation {
  id: string;
  service: string;
  port: number;
  status: 'reserved' | 'released' | 'conflict';
  createdAt: string;
}

export interface PrivateEdgeRouteOwnership {
  adapter: string;
  adopted?: boolean;
  serviceId: string;
  serviceName: string;
  targetPort: string;
  proxyPort?: string;
  httpsPort: string;
  url?: string;
  command: string;
  applyArgs: string[];
  rollbackArgs: string[];
  appliedAt: string;
  status: 'active' | 'rollback-failed';
}

export interface PrivateEdgeRuntimeOwnership {
  adapter: 'tailscale-caddy';
  serviceName: string;
  configPath: string;
  configTarget: string;
  backupPath: string;
  configExisted: boolean;
  startedByLocalLink: boolean;
  tailscale?: {
    serviceName: string;
    configPath: string;
    configTarget: string;
    backupPath: string;
    configExisted: boolean;
    startedByLocalLink: boolean;
  };
  status: 'applying' | 'active' | 'rollback-failed';
  updatedAt: string;
}

export interface WorkspacePreferences {
  dashboardEnabled: boolean;
  proxyEnabled: boolean;
  pocketIdEnabled: boolean;
  edgeEnabled: boolean;
}

export interface WorkspaceState {
  preferences: WorkspacePreferences;
  temporaryRuntimes: TemporaryRuntimeRecord[];
  versionUpdates: VersionUpdateRecord[];
  portReservations: PortReservation[];
  privateEdgeRoutes: PrivateEdgeRouteOwnership[];
  privateEdgeRuntime?: PrivateEdgeRuntimeOwnership;
}

export interface InfraConfigFileView {
  targetFile: TargetFile;
  path: string;
  exists: boolean;
  content: string;
}

export interface InfraConfigView {
  root: string;
  files: InfraConfigFileView[];
  services: ServiceDefinition[];
}

export type EnvPatchValue = string | { sourceEnv: string } | null;

export interface EnvPatch {
  kind: 'env';
  set?: Record<string, string>;
  unset?: string[];
}

export interface ComposePatch {
  kind: 'compose';
  serviceName: string;
  updates: {
    image?: string;
    restart?: string;
    profiles?: string[];
    ports?: string[];
    environment?: Record<string, string>;
    volumes?: string[];
    dependsOn?: string[];
    healthcheck?: {
      test: string[];
      interval?: string;
      timeout?: string;
      retries?: number;
      start_period?: string;
    };
    labels?: Record<string, string>;
  };
  topLevelVolumes?: Record<string, Record<string, unknown>>;
}

export interface EcosystemPatch {
  kind: 'ecosystem';
  appName: string;
  updates: {
    script?: string;
    cwd?: string;
    args?: string | string[];
    env?: Record<string, EnvPatchValue>;
    locallink?: Record<string, unknown>;
  };
}

export interface ExtensionPatch {
  kind: 'extension';
  extensionId: string;
  updates: {
    name?: string;
    kind?: ExtensionKind;
    enabled?: boolean;
    detail?: string;
    command?: string;
    adapter?: string;
    exposedPorts?: string[];
    requiredEnv?: string[];
    dependsOn?: string[];
    docsUrl?: string;
  };
}

export type InfraPatch = EnvPatch | ComposePatch | EcosystemPatch | ExtensionPatch;

export interface WriteInfraConfigInput {
  targetFile: TargetFile;
  content?: string;
  patch?: InfraPatch;
}

export interface WriteInfraConfigResult {
  targetFile: TargetFile;
  path: string;
  content: string;
}

export interface ExecuteTaskInput {
  runtime: TaskRuntime;
  serviceName: string;
  action: TaskAction;
}

export interface TaskExecutionResult {
  ok: boolean;
  runtime: TaskRuntime;
  serviceName: string;
  action: TaskAction;
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface Pm2WorkspaceExecutionResult {
  ok: boolean;
  action: Pm2WorkspaceAction;
  command: string;
  pm2Home: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface ProjectModel {
  env: Record<string, string>;
  definitions: ServiceDefinition[];
  extensions: WorkspaceExtension[];
  hostedApps?: { apps: HostedApp[]; issues: string[] };
}
