export type TaskRuntime = 'docker' | 'pm2' | 'taskfile' | 'systemd';
export type TaskAction = 'start' | 'stop' | 'restart' | 'reload' | 'up';
export type Pm2WorkspaceAction = 'save' | 'resurrect';
export type StatusTone = 'healthy' | 'warn' | 'off';
export type LogLevel = 'info' | 'warn' | 'error';
export type ResourceScope = 'workspace' | 'host';
export type AttributionConfidence = 'exact' | 'heuristic' | 'unknown';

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

export interface ServiceRecord {
  id: string;
  name: string;
  kind: string;
  group: 'docker' | 'pm2' | 'windows' | 'linux' | 'pwa';
  runtime?: TaskRuntime;
  runtimeName?: string;
  taskName?: string;
  cwd?: string;
  script?: string;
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
  edgeUrls?: string[];
  blueprint?: ServiceBlueprint;
  compliance?: ServiceCompliance;
  systemdScope?: 'system' | 'user';
  launchHost?: string;
  launchClient?: 'Moonlight' | 'RDP' | 'HTTPS';
  windowsProcessName?: string;
  status: 'running' | 'stopped' | 'degraded' | 'unknown';
  statusLabel: 'Up · enabled' | 'Failed' | 'Changing' | 'Up' | 'Down' | 'Restarting' | 'Unknown';
  statusTone: StatusTone;
  cpu: string;
  memory: string;
  uptime: string;
  reviewReasons?: string[];
}

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  summary: string;
  detail: string;
}

export interface StartupDiagnostics {
  status: 'ok' | 'warn' | 'error';
  summary: string;
  checks: DiagnosticCheck[];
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

export interface WorkspaceExtension {
  id: string;
  name: string;
  kind: 'dashboard' | 'reverse-proxy' | 'network-edge' | 'identity-provider' | 'observability' | 'hosted-provider' | 'custom';
  enabled: boolean;
  detail: string;
  status: 'ready' | 'setup' | 'disabled';
  command?: string;
  adapter?: string;
  exposedPorts: string[];
  requiredEnv: string[];
  missingEnv: string[];
  dependsOn: string[];
  docsUrl?: string;
}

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

export interface ExtensionLifecycleCheck {
  id: string;
  label: string;
  status: 'ok' | 'warning' | 'missing';
  detail: string;
  owner: 'locallink' | 'user' | 'system';
}

export interface ExtensionLifecycleRecord {
  id: string;
  declarationId?: string;
  name: string;
  kind: WorkspaceExtension['kind'];
  declared: boolean;
  enabled: boolean;
  state: ExtensionLifecycleState;
  automation: 'automatic' | 'guided' | 'manual';
  summary: string;
  nextStep?: string;
  docsUrl?: string;
  checks: ExtensionLifecycleCheck[];
}

export interface ExtensionPlanStep {
  id: string;
  label: string;
  owner: 'locallink' | 'user' | 'system';
  status: 'complete' | 'pending' | 'blocked';
  automatic: boolean;
  detail: string;
  targetFile?: string;
}

export interface ExtensionInstallPlan {
  capability: 'private-edge';
  state: 'ready-to-apply' | 'ready-to-route' | 'ready-to-reconcile' | 'waiting-user' | 'complete';
  summary: string;
  canApply: boolean;
  selection: {
    requested: boolean;
    selected: Array<{ id: string; name: string; port: string }>;
    available: Array<{ id: string; name: string; port: string }>;
  };
  routePlan: {
    adapter: string;
    state: 'waiting-tailscale' | 'waiting-adapter' | 'waiting-selection' | 'blocked-runtime' | 'ready' | 'in-sync' | 'conflict';
    summary: string;
    mutatesHost: false;
    requiresConfirmation: true;
    applySupported: boolean;
    confirmationToken?: string;
    prerequisites: Array<{
      id: string;
      label: string;
      status: 'available' | 'missing' | 'blocked';
      detail: string;
    }>;
    generatedFiles: Array<{
      path: string;
      content: string;
      validate: { command: string; args: string[] };
    }>;
    routes: Array<{
      serviceId: string;
      serviceName: string;
      targetPort: string;
      proxyPort?: string;
      httpsPort: string;
      url?: string;
      status: 'active' | 'missing' | 'conflict';
      detail: string;
      apply: { command: string; args: string[] };
      rollback: { command: string; args: string[] };
    }>;
  };
  reconciliation: {
    adapter: string;
    state: 'clean' | 'ready' | 'waiting-tailscale' | 'blocked-runtime';
    summary: string;
    requiresConfirmation: true;
    confirmationToken?: string;
    removals: Array<{
      adapter: string;
      serviceId: string;
      serviceName: string;
      targetPort: string;
      httpsPort: string;
      url?: string;
      command: string;
      applyArgs: string[];
      rollbackArgs: string[];
      appliedAt: string;
      status: 'active' | 'rollback-failed';
      liveStatus: 'active' | 'absent' | 'changed';
      action: 'remove' | 'forget';
      detail: string;
    }>;
  };
  steps: ExtensionPlanStep[];
}

export interface ExtensionApplyResult {
  capability: 'private-edge';
  applied: boolean;
  changedFiles: string[];
  plan: ExtensionInstallPlan;
}

export interface IdentityInstallPlan {
  capability: 'identity';
  provider: 'pocket-id';
  state: 'ready-to-apply' | 'ready-to-route' | 'waiting-user' | 'healthy' | 'error';
  summary: string;
  canApply: boolean;
  service: {
    name: string;
    installed: boolean;
    running: boolean;
    healthy: boolean;
    persistent: boolean;
    port: string;
    issuer?: string;
    setupUrl?: string;
  };
  privateEdge: {
    declared: boolean;
    selected: boolean;
    state: string;
    url?: string;
    confirmationToken?: string;
  };
  steps: ExtensionPlanStep[];
}

export interface IdentityApplyResult {
  capability: 'identity';
  provider: 'pocket-id';
  applied: boolean;
  changedFiles: string[];
  started: boolean;
  plan: IdentityInstallPlan;
}

export interface ObservabilityInstallPlan {
  capability: 'observability';
  provider: 'openobserve';
  state: 'ready-to-apply' | 'ready-to-route' | 'waiting-user' | 'healthy' | 'error';
  summary: string;
  canApply: boolean;
  service: {
    name: string;
    installed: boolean;
    running: boolean;
    healthy: boolean;
    persistent: boolean;
    loopbackOnly: boolean;
    credentialState: 'valid' | 'invalid' | 'unverified' | 'missing';
    port: string;
    localUrl: string;
    privateUrl?: string;
  };
  collector: {
    name: string;
    installed: boolean;
    running: boolean;
    healthy: boolean;
    configured: boolean;
    managedByLocalLink: boolean;
    configurationState: 'valid' | 'missing' | 'custom' | 'unreadable';
    credentialInjectionConfigured: boolean;
    loopbackOnly: boolean;
    grpcPort: string;
    httpPort: string;
    healthPort: string;
    grpcEndpoint: string;
    httpEndpoint: string;
    healthUrl: string;
    configPath: string;
    deliveryVerified: boolean;
    lastDeliveryVerifiedAt?: string;
  };
  telemetry: {
    organization: string;
    stream: string;
    otlpBaseUrl: string;
    receiverGrpcEndpoint: string;
    receiverHttpEndpoint: string;
    dockerReceiverHttpEndpoint: string;
    protocol: 'http/protobuf';
    credentialsConfigured: boolean;
  };
  privateEdge: {
    declared: boolean;
    selected: boolean;
    state: string;
    url?: string;
    confirmationToken?: string;
  };
  steps: ExtensionPlanStep[];
}

export interface ObservabilityApplyResult {
  capability: 'observability';
  provider: 'openobserve';
  applied: boolean;
  changedFiles: string[];
  started: boolean;
  verification?: {
    ok: boolean;
    receiverAccepted: boolean;
    backendConfirmed: boolean;
    verifiedAt?: string;
    detail: string;
  };
  plan: ObservabilityInstallPlan;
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
  services: ServiceRecord[];
  logs: LogEntry[];
  ports: PortResolution;
  resources: ResourceDashboard;
}

export interface TaskExecutionResponse {
  result?: {
    ok: boolean;
    runtime: TaskRuntime;
    serviceName: string;
    action: TaskAction;
    command: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  };
  snapshot?: DashboardState;
}

export interface Pm2WorkspaceExecutionResponse {
  result?: {
    ok: boolean;
    action: Pm2WorkspaceAction;
    command: string;
    pm2Home: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  };
  snapshot?: DashboardState;
}

export interface ProcessTerminationResponse {
  result?: {
    pid: number;
    signal: string;
    ok: boolean;
    message: string;
    identityToken: string;
    reviewedAt: string;
  };
  snapshot?: DashboardState;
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
  privateEdgeRoutes: Array<{
    adapter: string;
    serviceId: string;
    serviceName: string;
    targetPort: string;
    httpsPort: string;
    url?: string;
    command: string;
    applyArgs: string[];
    rollbackArgs: string[];
    appliedAt: string;
    status: 'active' | 'rollback-failed';
  }>;
}
