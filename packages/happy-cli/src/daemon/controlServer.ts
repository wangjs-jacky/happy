/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import fastify, { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { decodeBase64 } from '@/api/encryption';
import { TrackedSession, SessionEncryptionData } from './types';
import type { CodexEffort, SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';

import { independentTaskSchema, delegationContextSchema, type DelegationContext, type IndependentTask, type IndependentTaskResult } from './independentSessions';
import { DelegationRequestSchema, type DelegationRequest, type DelegationResponse } from '@slopus/happy-wire';
import type { createMotionContextControlHandler, createMotionActivityControlHandler } from '@/modules/motionWorkbench/contextTools';
import type { createProjectCanvasControlHandler } from './projectCanvasLocal';

const codexEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export function startDaemonControlServer({
  getChildren,
  launchIndependentSession,
  delegation,
  projectCanvas,
  motionProjectContext,
  motionProjectActivity,
  workerResourceRetire,
  workerWakeReady,
  onWorkerCheckpoint,
  stopSession,
  spawnSession,
  requestShutdown,
  onHappySessionWebhook
}: {
  getChildren: () => TrackedSession[];
  launchIndependentSession?: (parentSessionId: string, task: IndependentTask, context?: DelegationContext) => Promise<IndependentTaskResult>;
  delegation?: (request: DelegationRequest, context?: DelegationContext) => Promise<DelegationResponse>;
  projectCanvas?: ReturnType<typeof createProjectCanvasControlHandler>;
  motionProjectContext?: ReturnType<typeof createMotionContextControlHandler>;
  motionProjectActivity?: ReturnType<typeof createMotionActivityControlHandler>;
  workerResourceRetire?: (request: { protocol: number; sessionId: string; pid: number; startedAt: string; commandDigest: string; quietSince: number; observedAt: number }) => Promise<boolean>;
  workerWakeReady?: () => boolean;
  onWorkerCheckpoint?: (sessionId: string, metadata: Metadata, encryption: SessionEncryptionData) => boolean;
  stopSession: (sessionId: string) => boolean;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData) => void;
}): Promise<{ port: number; stop: () => Promise<void> }> {
  return new Promise((resolve) => {
    const app = fastify({
      logger: false // We use our own logger
    });

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    typed.post('/worker-wake-ready', async () => ({ protocol: 1, ready: workerWakeReady?.() === true }));
    typed.post('/worker-checkpoint', { schema: { body: z.object({ sessionId: z.string().min(1), metadata: z.any(),
      encryption: z.object({ encryptionKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/), encryptionVariant: z.enum(['legacy', 'dataKey']),
        seq: z.number().int().nonnegative(), metadataVersion: z.number().int().nonnegative(), agentStateVersion: z.number().int().nonnegative() }),
    }) } }, async request => ({ accepted: onWorkerCheckpoint?.(request.body.sessionId, request.body.metadata, {
      ...request.body.encryption, encryptionKey: decodeBase64(request.body.encryption.encryptionKey),
    }) === true }));
    typed.post('/worker-resource-retire', {
      schema: { body: z.object({ protocol: z.literal(1), sessionId: z.string().min(1), pid: z.number().int().positive(),
        startedAt: z.string().min(1), commandDigest: z.string().regex(/^[a-f0-9]{64}$/),
        quietSince: z.number().finite(), observedAt: z.number().finite() }) },
    }, async request => ({ protocol: 1, pid: request.body.pid, sessionId: request.body.sessionId,
      accepted: await workerResourceRetire?.(request.body) === true }));

    if (projectCanvas) app.post('/project-canvas', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
      const { status, result } = await projectCanvas(request.headers.authorization, request.body);
      return reply.code(status).send(result);
    });

    if (motionProjectContext) app.post('/motion-project-context', { bodyLimit: 64 * 1024 }, async (request, reply) => {
      const { status, result } = await motionProjectContext(request.headers.authorization, request.body);
      return reply.code(status).send(result);
    });

    if (motionProjectActivity) app.post('/motion-project-activity', { bodyLimit: 16 * 1024 }, async (request, reply) => {
      const { status, result } = await motionProjectActivity(request.headers.authorization, request.body);
      return reply.code(status).send(result);
    });

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any(),
          encryption: z.object({
            encryptionKey: z.string(),
            encryptionVariant: z.enum(['legacy', 'dataKey']),
            seq: z.number(),
            metadataVersion: z.number(),
            agentStateVersion: z.number(),
          }).optional()
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          })
        }
      }
    }, async (request) => {
      const { sessionId, metadata, encryption } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);

      let encryptionData: SessionEncryptionData | undefined;
      if (encryption) {
        encryptionData = {
          encryptionKey: decodeBase64(encryption.encryptionKey),
          encryptionVariant: encryption.encryptionVariant,
          seq: encryption.seq,
          metadataVersion: encryption.metadataVersion,
          agentStateVersion: encryption.agentStateVersion,
        };
      }

      onHappySessionWebhook(sessionId, metadata, encryptionData);

      return { status: 'ok' as const };
    });

    // Do not filter idle or initializing workers: either can write on its next input.
    typed.post('/artifact-worker-inventory', async () => ({
      protocol: 1,
      workers: getChildren().map(child => ({
        pid: child.pid,
        directory: child.happySessionMetadataFromLocalWebhook?.path,
        protocol: child.happySessionMetadataFromLocalWebhook?.capabilities?.artifactLeases,
        sessionId: child.happySessionId,
      })),
    }));

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return { 
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const success = stopSession(sessionId);
      return { success };
    });

    typed.post('/independent-session', {
      schema: { body: independentTaskSchema.extend({ parentSessionId: z.string().min(1), context: delegationContextSchema.optional() }) }
    }, async (request) => {
      if (!launchIndependentSession) return { success: false, error: 'Independent sessions unavailable' };
      const { parentSessionId, context, ...task } = request.body;
      return launchIndependentSession(parentSessionId, task, context);
    });

    // Spawn new session
    typed.post('/delegation', async (request, reply) => {
      if (!delegation) return reply.code(503).send({ success: false, error: 'Delegation is unavailable in this daemon' });
      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reply.code(400).send({ success: false, error: 'Invalid delegation request' });
      const { delegationContext, ...input } = body as Record<string, unknown>;
      const parsed = DelegationRequestSchema.safeParse(input);
      const context = delegationContextSchema.safeParse(delegationContext);
      if (!parsed.success || (delegationContext !== undefined && !context.success)) return reply.code(400).send({ success: false, error: 'Invalid delegation request' });
      return delegation(parsed.data, context.success ? context.data : undefined);
    });

    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          agent: z.enum(['claude', 'codex', 'gemini', 'opencode', 'antigravity', 'openclaw']).optional(),
          model: z.string().min(1).optional(),
          effort: codexEffortSchema.optional(),
          environmentVariables: z.record(z.string(), z.string()).optional(),
          resumeClaudeSessionId: z.string().optional(),
          resumeCodexThreadId: z.string().optional(),
          codexSessionGrant: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
        }).superRefine((input, context) => {
          if ((input.model !== undefined || input.effort !== undefined) && input.agent !== 'codex') {
            context.addIssue({
              code: 'custom',
              message: 'model and effort are supported only for Codex sessions',
              path: ['agent'],
            });
          }
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, agent, environmentVariables, model, effort, resumeClaudeSessionId, resumeCodexThreadId, codexSessionGrant } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}, agent=${agent || 'default'}`);
      const result = await spawnSession({
        directory,
        sessionId,
        agent,
        environmentVariables,
        model,
        effort,
        resumeClaudeSessionId,
        resumeCodexThreadId,
        codexSessionGrant,
      });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true
          };
        
        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            error: result.errorMessage
          };
      }
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

    app.listen({ port: 0, host: '127.0.0.1' }, (err, address) => {
      if (err) {
        logger.debug('[CONTROL SERVER] Failed to start:', err);
        throw err;
      }

      const port = parseInt(address.split(':').pop()!);
      logger.debug(`[CONTROL SERVER] Started on port ${port}`);

      resolve({
        port,
        stop: async () => {
          logger.debug('[CONTROL SERVER] Stopping server');
          await app.close();
          logger.debug('[CONTROL SERVER] Server stopped');
        }
      });
    });
  });
}
