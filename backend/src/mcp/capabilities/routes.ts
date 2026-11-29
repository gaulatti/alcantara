import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { RoutesService } from '../../routes/routes.service';
import type { ProgramRoutes } from '../../routes/routes.contract';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { actionSpec, present, programIdArg, readSpec } from './support';

const permissions = ALCANTARA_PERMISSIONS.program;
const sourceKeyArg = z.string().trim().min(1).max(64);

const previewOf = (routes: ProgramRoutes, keys: readonly string[]) =>
  keys
    .map((key) => {
      const route = routes.sources.find(
        (source) => source.sourceKey === key,
      )?.route;
      return `${key} (Preview ${route?.previewVideo ? 'V' : '-'}${route?.previewAudio ? 'A' : '-'})`;
    })
    .join(', ');

/**
 * gaulatti/alcantara#899: a program's per-source Preview and Program routes, outside scenes. Reading lists every known
 * source; a change confirms against the routes version as it is now, so a stale plan is refused rather than applied.
 * Both changes can alter what is on air, so they are A: a dry run first, then the confirm.
 */
@Injectable()
@McpToolProvider()
export class RoutesMcpTools {
  constructor(private readonly routes: RoutesService) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_routes',
        title: "Read a program's source routes",
        description:
          "Lists every known source of a program (its guest slots as guest:<slot>, its external sources as external:<id>), each source's connection (connected, reconnecting, offline or unknown) and its route: Preview video and audio, Program video and audio, and audio-follow-video, or null when it has never been routed (it then behaves as before routing). Also gives the routes version a change must start from.",
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: (args) => this.routes.get(args.program_id),
      }),
      actionSpec({
        name: 'program_update_route',
        title: "Change a source's Preview route, or take it off Program",
        description:
          "Sets a source's Preview video or audio, or audio-follow-video, freely; or takes it off Program (program_video and program_audio may only be set to false here: only program_take_routes puts a source on Program). Fields not given are left as they are.",
        permission: permissions.operate,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          source_key: sourceKeyArg,
          preview_video: z.boolean().optional(),
          preview_audio: z.boolean().optional(),
          program_video: z.literal(false).optional(),
          program_audio: z.literal(false).optional(),
          audio_follows_video: z.boolean().optional(),
        },
        load: (args) => this.routes.get(args.program_id),
        id: (args) => `${args.program_id}/${args.source_key}`,
        label: (args, routes) =>
          `${args.source_key} at routes v${routes.version}`,
        plan: (args, routes) => {
          const off =
            args.program_video === false || args.program_audio === false;
          return {
            summary: `Changes ${args.source_key} on ${args.program_id} (routes v${routes.version}): ${JSON.stringify(
              present({
                previewVideo: args.preview_video,
                previewAudio: args.preview_audio,
                programVideo: args.program_video,
                programAudio: args.program_audio,
                audioFollowsVideo: args.audio_follows_video,
              }),
            )}.${off ? ' Taking it off Program changes what is on air at once.' : ''}`,
            affects: [
              {
                kind: 'source_route',
                id: args.source_key,
                name: args.source_key,
              },
            ],
            recoverable: true,
          };
        },
        run: (args, routes) =>
          this.routes.update(args.program_id, args.source_key, {
            version: routes.version,
            ...present({
              previewVideo: args.preview_video,
              previewAudio: args.preview_audio,
              programVideo: args.program_video,
              programAudio: args.program_audio,
              audioFollowsVideo: args.audio_follows_video,
            }),
          }),
      }),
      actionSpec({
        name: 'program_take_routes',
        title: 'TAKE the routes: put Preview on Program',
        description:
          "Copies each source's Preview video and audio into its Program video and audio: the listed sources, or every source with a Preview field on. Changes every source or none: the TAKE gate is asked first, and one source not ready refuses the whole TAKE. The scene TAKE (program_activate_scene_by_id) is separate.",
        permission: permissions.operate,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          source_keys: z.array(sourceKeyArg).min(1).max(16).optional(),
        },
        load: (args) => this.routes.get(args.program_id),
        id: (args) => args.program_id,
        label: (args, routes) => `${args.program_id} routes v${routes.version}`,
        plan: (args, routes) => {
          const keys =
            args.source_keys ??
            routes.sources
              .filter(
                ({ route }) =>
                  route && (route.previewVideo || route.previewAudio),
              )
              .map(({ sourceKey }) => sourceKey);
          return {
            summary: keys.length
              ? `Puts on Program, from Preview, on ${args.program_id} (routes v${routes.version}): ${previewOf(routes, keys)}. It changes what is on air at once.`
              : `Nothing on Preview to take on ${args.program_id}: the TAKE will be refused.`,
            affects: keys.map((key) => ({
              kind: 'source_route',
              id: key,
              name: key,
            })),
            recoverable: true,
          };
        },
        run: (args, routes) =>
          this.routes.take(args.program_id, {
            version: routes.version,
            ...present({ sourceKeys: args.source_keys }),
          }),
      }),
    ];
  }
}
