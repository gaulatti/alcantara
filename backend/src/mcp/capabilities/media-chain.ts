import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { PompeiiService } from '../../auth/pompeii.service';
import { MediaChainService } from '../../program/media-chain.service';
import {
  MEDIA_CHAIN_LEASE_DEFAULT,
  configuredRoles,
  parseMediaChainInput,
  type MediaChainConfig,
} from '../../program/media-chain';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { actionSpec, programIdArg, readSpec, refusal } from './support';

const permissions = ALCANTARA_PERMISSIONS.program;

const urlArg = z.string().trim().max(2048).nullable().optional();
const externalTargetArg = z.object({
  id: z.string().trim().min(1).max(64),
  url: z.string().trim().min(1).max(2048),
  secret_id: z.string().trim().min(1).max(512),
  field: z.string().trim().min(1).max(128),
});

/**
 * alcantara#946-2: the media chain of a program, as a read (references only, never a key) and as a write that
 * replaces the whole chain after a dry run. The external target's credential is a Secrets Manager reference
 * (`secret_id`, `field`); this tool has no argument that takes a key.
 */
@Injectable()
@McpToolProvider()
export class MediaChainMcpTools {
  constructor(
    private readonly mediaChain: MediaChainService,
    private readonly pompeii: PompeiiService,
  ) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_media_chain',
        title: 'Read the media chain of a program',
        description:
          'Reads a program media chain: the render, distribute and deliver endpoints, the external targets as Secrets Manager references (secret id and field, never a key), and the lease in seconds. An unset chain reads as no roles and the default lease.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: async (args) => ({
          programId: args.program_id,
          mediaChain: await this.mediaChain.get(args.program_id),
        }),
      }),
      actionSpec({
        name: 'program_set_media_chain',
        title: 'Replace the media chain of a program',
        description:
          'Replaces the whole media chain of a program. Allowed role subsets: deliver; distribute + deliver; render + distribute + deliver; render + deliver. External targets take a Secrets Manager reference (secret_id and field), never a key, and need distribute. Plan with dry_run, then confirm.',
        permission: permissions.manage,
        tier: 'W',
        shape: {
          program_id: programIdArg,
          render_service: z.enum(['alana', 'palazzo']).nullable().optional(),
          render_url: urlArg,
          distribute_url: urlArg,
          deliver_url: urlArg,
          external_targets: z.array(externalTargetArg).max(20).optional(),
          lease_seconds: z.number().int().min(30).max(3600).optional(),
        },
        id: (args) => args.program_id,
        load: (args) => this.mediaChain.get(args.program_id),
        plan: (args, current: MediaChainConfig) => {
          const next = toChain(args);
          const roles = configuredRoles(next).join(' + ') || 'none';
          return {
            summary: `Replaces the media chain of program ${args.program_id}: roles ${roles}, lease ${next.leaseSeconds} s, ${next.externalTargets.length} external target(s) by secret reference. The previous chain (roles ${configuredRoles(current).join(' + ') || 'none'}) is not kept: read it first to restore it.`,
            affects: [
              { kind: 'program', id: args.program_id, name: args.program_id },
            ],
            recoverable: true,
          };
        },
        run: async (args) => {
          // The dry run already validated the chain; the service validates again before it writes.
          toChain(args);
          return {
            programId: args.program_id,
            mediaChain: await this.mediaChain.put(
              args.program_id,
              toDocument(args),
            ),
          };
        },
      }),
      readSpec({
        name: 'program_get_broadcast',
        title: 'Read whether a program broadcasts',
        description:
          'The Broadcast switch of a program (program settings): whether its television chain (render, distribute, deliver) is run while it has a scene on air. False when it was never switched on.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: async (args) => ({
          programId: args.program_id,
          enabled: await this.mediaChain.getBroadcast(args.program_id),
        }),
      }),
      actionSpec({
        name: 'program_set_broadcast',
        title: 'Switch the broadcast of a program on or off',
        description:
          'The Broadcast switch of a program (program settings). On: the television chain renders the program and delivers its public feed within about 15 seconds, while it has a scene on air; it takes one of the renderer slots. Off: its chain is released and its public feed ends. Plan with dry_run, then confirm.',
        permission: permissions.manage,
        tier: 'A',
        shape: { program_id: programIdArg, enabled: z.boolean() },
        id: (args) => args.program_id,
        load: (args) => this.mediaChain.getBroadcast(args.program_id),
        // The confirm names the state the plan was made from, so a stale plan is refused.
        label: (args, current: boolean) =>
          `${args.program_id} broadcast:${current ? 'on' : 'off'}`,
        plan: (args, current: boolean) => ({
          summary: args.enabled
            ? `Switches the broadcast of program ${args.program_id} on (it is ${current ? 'on' : 'off'} now): its television chain starts and its public feed goes out while it has a scene on air.`
            : `Switches the broadcast of program ${args.program_id} off (it is ${current ? 'on' : 'off'} now): its television chain is released and its public feed ends.`,
          affects: [
            { kind: 'program', id: args.program_id, name: args.program_id },
          ],
          recoverable: true,
        }),
        run: async (args) => ({
          programId: args.program_id,
          enabled: await this.mediaChain.setBroadcast(args.program_id, {
            enabled: args.enabled,
          }),
        }),
      }),
      readSpec({
        name: 'program_list_stream_targets',
        title: 'List where a program streams to',
        description:
          'The saved broadcast destinations (YouTube, Twitch, Facebook, TikTok, custom) and whether this program streams to each, as the switches under Broadcast in program settings show. Never a stream key or a secret reference.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: async (args) => ({
          programId: args.program_id,
          targets: await this.mediaChain.listStreamTargets(
            args.program_id,
            this.pompeii.teamId,
          ),
        }),
      }),
      actionSpec({
        name: 'program_set_stream_target',
        title: 'Start or stop streaming a program to a destination',
        description:
          'Switches one saved destination on or off for a program. On: while the program broadcasts, its feed is also relayed to that destination (the stream goes public there as that service is set up to show it), within about 15 seconds. Off: the relay to it stops. The Broadcast switch must be on for anything to be sent. Plan with dry_run, then confirm.',
        permission: permissions.manage,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          destination_id: z.string().min(1).max(64),
          enabled: z.boolean(),
        },
        id: (args) => `${args.program_id}/${args.destination_id}`,
        load: async (args) =>
          (
            await this.mediaChain.listStreamTargets(
              args.program_id,
              this.pompeii.teamId,
            )
          ).find((target) => target.id === args.destination_id) ?? null,
        // The confirm names the state the plan was made from, so a stale plan is refused.
        label: (args, current: { enabled: boolean } | null) =>
          `${args.program_id} to ${args.destination_id}:${current?.enabled ? 'on' : 'off'}`,
        plan: (args, current: { enabled: boolean } | null) => ({
          summary: args.enabled
            ? `Starts streaming program ${args.program_id} to ${args.destination_id} (it is ${current?.enabled ? 'on' : 'off'} now): the feed goes out there while the program broadcasts.`
            : `Stops streaming program ${args.program_id} to ${args.destination_id} (it is ${current?.enabled ? 'on' : 'off'} now).`,
          affects: [
            { kind: 'program', id: args.program_id, name: args.program_id },
            {
              kind: 'destination',
              id: args.destination_id,
              name: args.destination_id,
            },
          ],
          recoverable: true,
        }),
        run: async (args) => ({
          programId: args.program_id,
          targets: await this.mediaChain.setStreamTarget(
            args.program_id,
            args.destination_id,
            { enabled: args.enabled },
            this.pompeii.teamId,
          ),
        }),
      }),
    ];
  }
}

interface ChainArgs {
  program_id: string;
  render_service?: 'alana' | 'palazzo' | null;
  render_url?: string | null;
  distribute_url?: string | null;
  deliver_url?: string | null;
  external_targets?: z.infer<typeof externalTargetArg>[];
  lease_seconds?: number;
}

/** The service's document: a write replaces the chain, so an absent argument is an unset role. */
function toDocument(args: ChainArgs) {
  return {
    renderService: args.render_service ?? null,
    renderUrl: args.render_url ?? null,
    distributeUrl: args.distribute_url ?? null,
    deliverUrl: args.deliver_url ?? null,
    externalTargets: (args.external_targets ?? []).map((target) => ({
      id: target.id,
      url: target.url,
      keyRef: { secretId: target.secret_id, field: target.field },
    })),
    leaseSeconds: args.lease_seconds ?? MEDIA_CHAIN_LEASE_DEFAULT,
  };
}

/** The chain a write would store, for the plan; a refused chain is refused by the dry run itself. */
function toChain(args: ChainArgs): MediaChainConfig {
  try {
    return parseMediaChainInput(toDocument(args));
  } catch (error) {
    return refusal(error);
  }
}
