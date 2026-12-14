import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod/v4';

import type { AppContext } from '../app-context';
import { TARGET_FILES } from '../shared/contracts';

export const privateEdgeApplyConfirmationTokenSchema = z.union([
  z.string().startsWith('private-edge:'),
  z.string().startsWith('private-edge-caddy:'),
]);

function textResponse(text: string) {
  return {
    content: [
      {
        type: 'text' as const,
        text,
      },
    ],
  };
}

export async function startMcpServer(context: AppContext): Promise<McpServer> {
  const server = new McpServer(
    {
      name: 'locallink',
      version: '0.1.0',
    },
    {
      instructions:
        'LocalLink exposes workspace blueprints, port allocation, lifecycle controls for docker-compose, PM2, systemd, and taskfile-backed workflows, and read-only hosted app status.',
    },
  );

  const readWorkspaceBlueprint = async () => textResponse(JSON.stringify(await context.readInfraConfig(), null, 2));

  server.registerTool(
    'read_workspace_blueprint',
    {
      description: 'Return a structural view of workspace environment, service, extension, runtime, and MCP declarations.',
    },
    readWorkspaceBlueprint,
  );
  server.registerTool(
    'read_infra_config',
    {
      description: 'Backward-compatible alias for read_workspace_blueprint.',
    },
    readWorkspaceBlueprint,
  );

  const patchWorkspaceBlueprint = async ({
    target_file,
    content,
    patch,
  }: {
    target_file: (typeof TARGET_FILES)[number];
    content?: string;
    patch?: Record<string, unknown>;
  }) =>
    textResponse(
      JSON.stringify(
        await context.writeInfraConfig({
          targetFile: target_file,
          content,
          patch: patch as any,
        }),
        null,
        2,
      ),
    );

  server.registerTool(
    'patch_workspace_blueprint',
    {
      description: 'Safely update a supported workspace environment, service, extension, runtime, or MCP declaration with raw content or a structured patch.',
      inputSchema: z
        .object({
          target_file: z.enum(TARGET_FILES),
          content: z.string().optional(),
          patch_payload: z.record(z.string(), z.any()).optional(),
        })
        .refine((value) => value.content !== undefined || value.patch_payload !== undefined, {
          message: 'content or patch is required',
        }),
    },
    async ({ target_file, content, patch_payload }) =>
      patchWorkspaceBlueprint({
        target_file,
        content,
        patch: patch_payload,
      }),
  );
  server.registerTool(
    'write_infra_config',
    {
      description: 'Backward-compatible alias for patch_workspace_blueprint.',
      inputSchema: z
        .object({
          target_file: z.enum(TARGET_FILES),
          content: z.string().optional(),
          patch: z.record(z.string(), z.any()).optional(),
        })
        .refine((value) => value.content !== undefined || value.patch !== undefined, {
          message: 'content or patch is required',
        }),
    },
    async ({ target_file, content, patch }) =>
      patchWorkspaceBlueprint({
        target_file,
        content,
        patch,
      }),
  );

  const allocateSystemPort = async ({ start_from }: { start_from?: number }) =>
    textResponse(JSON.stringify(await context.getAvailablePort(start_from), null, 2));

  server.registerTool(
    'allocate_system_port',
    {
      description: 'Scan the local network stack and return the next sequentially free port.',
      inputSchema: z.object({
        preferred_start: z.number().int().min(1024).max(65535).optional(),
      }),
    },
    async ({ preferred_start }) =>
      allocateSystemPort({
        start_from: preferred_start,
      }),
  );
  server.registerTool(
    'get_available_port',
    {
      description: 'Backward-compatible alias for allocate_system_port.',
      inputSchema: z.object({
        start_from: z.number().int().min(1024).max(65535).optional(),
      }),
    },
    allocateSystemPort,
  );

  server.registerTool(
    'plan_extension_onboarding',
    {
      description: 'Preview workspace-owned extension changes and explicit user-owned onboarding checkpoints without mutating files.',
      inputSchema: z.object({
        capability: z.enum(['private-edge', 'identity', 'observability']),
        services: z.array(z.string()).optional(),
      }),
    },
    async ({ capability, services }) => textResponse(JSON.stringify(await context.planExtension(capability, services), null, 2)),
  );

  server.registerTool(
    'read_application_contract',
    {
      description: 'Return a read-only, secret-free Private Edge, generic OIDC, and OpenTelemetry contract for one declared service.',
      inputSchema: z.object({
        service: z.string().min(1),
      }),
    },
    async ({ service }) => textResponse(JSON.stringify(await context.readApplicationContract(service), null, 2)),
  );

  server.registerTool(
    'check_service_oidc',
    {
      description: 'Return a secret-free OIDC readiness check with the canonical issuer, public callback URI, reverse-proxy mismatch guidance, and openid-client redirect rules for one service.',
      inputSchema: z.object({
        service: z.string().min(1),
      }),
    },
    async ({ service }) => textResponse(JSON.stringify(await context.readOidcCheck(service), null, 2)),
  );

  server.registerTool(
    'plan_service_access_profiles',
    {
      description: 'Plan the declared Tailscale, Tailscale custom-domain, and LAN mDNS access profiles for one service without changing DNS or Caddy.',
      inputSchema: z.object({ service: z.string().min(1) }),
    },
    async ({ service }) => textResponse(JSON.stringify(await context.readAccessProfilePlan(service), null, 2)),
  );

  server.registerTool(
    'apply_access_profile_caddy',
    { description: 'Validate and apply all ready Caddy-backed custom-domain and LAN mDNS routes through the shared managed Caddyfile.' },
    async () => textResponse(JSON.stringify(await context.applyAccessProfileCaddy(), null, 2)),
  );

  server.registerTool(
    'read_hosted_apps',
    {
      description: 'Read the workspace hosted app inventory, endpoint observations, and read-only provider status.',
      annotations: { readOnlyHint: true },
    },
    async () => textResponse(JSON.stringify(await context.readHostedApps(), null, 2)),
  );

  server.registerTool(
    'read_onboarding_report',
    {
      description: 'Return the workspace core readiness and every automatic, manual, blocked, or optional foundation onboarding step without changing state.',
    },
    async () => textResponse(JSON.stringify(await context.readOnboardingReport(), null, 2)),
  );

  server.registerTool(
    'apply_extension_workspace_plan',
    {
      description: 'Apply only the workspace declaration and local environment portion of a previously reviewable extension plan.',
      inputSchema: z.object({
        capability: z.enum(['private-edge', 'identity', 'observability']),
        services: z.array(z.string()).optional(),
      }),
    },
    async ({ capability, services }) => textResponse(JSON.stringify(await context.applyExtension(capability, services), null, 2)),
  );

  server.registerTool(
    'reload_private_edge',
    {
      description: 'Refresh the selected Private Edge services, regenerate workspace Caddy/Tailscale configuration, and apply the current route plan when the runtime is ready.',
      inputSchema: z.object({
        services: z.array(z.string()).optional(),
      }),
    },
    async ({ services }) => textResponse(JSON.stringify(await context.reloadExtension('private-edge', services), null, 2)),
  );

  server.registerTool(
    'apply_private_edge_routes',
    {
      description: 'Apply and verify the exact live Tailscale Serve route plan represented by a fresh confirmation token; rolls back routes created by a failed attempt.',
      inputSchema: z.object({
        capability: z.literal('private-edge'),
        confirmation_token: privateEdgeApplyConfirmationTokenSchema,
      }),
    },
    async ({ capability, confirmation_token }) => textResponse(JSON.stringify(
      await context.applyExtensionRoutes(capability, confirmation_token),
      null,
      2,
    )),
  );

  server.registerTool(
    'reconcile_private_edge_routes',
    {
      description: 'Remove only stale routes still matching LocalLink ownership, forget already absent or externally changed ownership records, verify the result, and restore removals if the attempt fails.',
      inputSchema: z.object({
        capability: z.literal('private-edge'),
        confirmation_token: z.string().startsWith('private-edge-removal:').min(85),
      }),
    },
    async ({ capability, confirmation_token }) => textResponse(JSON.stringify(
      await context.reconcileExtensionRoutes(capability, confirmation_token),
      null,
      2,
    )),
  );

  const orchestrateService = async ({
    runtime,
    service_name,
    action,
  }: {
    runtime: 'docker' | 'pm2' | 'taskfile' | 'systemd';
    service_name: string;
    action: 'start' | 'stop' | 'restart' | 'reload' | 'up';
  }) =>
    textResponse(
      JSON.stringify(
        await context.executeTask({
          runtime,
          serviceName: service_name,
          action,
        }),
        null,
        2,
      ),
    );

  server.registerTool(
    'orchestrate_service',
    {
      description: 'Run docker-compose, PM2, systemd, or taskfile lifecycle commands for a declared service and return the output.',
      inputSchema: z.object({
        runtime: z.enum(['docker', 'pm2', 'taskfile', 'systemd']),
        service_name: z.string().min(1),
        action: z.enum(['start', 'stop', 'restart', 'reload', 'up']),
      }),
    },
    orchestrateService,
  );
  server.registerTool(
    'execute_task',
    {
      description: 'Backward-compatible alias for orchestrate_service.',
      inputSchema: z.object({
        runtime: z.enum(['docker', 'pm2', 'taskfile', 'systemd']),
        service_name: z.string().min(1),
        action: z.enum(['start', 'stop', 'restart', 'reload', 'up']),
      }),
    },
    orchestrateService,
  );

  server.registerTool(
    'orchestrate_pm2_workspace',
    {
      description: 'Save the current workspace PM2 process list or resurrect its saved process list using the isolated canonical PM2 home.',
      inputSchema: z.object({
        action: z.enum(['save', 'resurrect']),
      }),
    },
    async ({ action }) => textResponse(JSON.stringify(
      await context.executePm2WorkspaceAction(action),
      null,
      2,
    )),
  );

  const verifyBlueprintCompliance = async ({ service_name }: { service_name: string }) =>
    textResponse(JSON.stringify(await context.verifyServiceCompliance(service_name), null, 2));

  server.registerTool(
    'verify_blueprint_compliance',
    {
      description: 'Check whether a declared local service has a readable Dockerfile blueprint.',
      inputSchema: z.object({
        service_name: z.string().min(1),
      }),
    },
    verifyBlueprintCompliance,
  );
  server.registerTool(
    'verify_lego_compliance',
    {
      description: 'Backward-compatible alias for verify_blueprint_compliance.',
      inputSchema: z.object({
        service_name: z.string().min(1),
      }),
    },
    verifyBlueprintCompliance,
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
