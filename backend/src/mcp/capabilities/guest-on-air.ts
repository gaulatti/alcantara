import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { GuestOnAirService } from '../../routes/guest-on-air.service';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { actionSpec, programIdArg, readSpec } from './support';

const permissions = ALCANTARA_PERMISSIONS.program;

/** A guest's one-click "Put on air" and "Take off air" (television), as the console's guest cards use it. */
@Injectable()
@McpToolProvider()
export class GuestOnAirMcpTools {
  constructor(private readonly guests: GuestOnAirService) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_guest_on_air',
        title: 'Read which guest is on Program',
        description:
          'The guest slot the scene on air carries, if any: its slot, the scene, whether it is the built-in full-frame guest scene, the featured slot, and the shared screen put on with them.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: (args) => this.guests.get(args.program_id),
      }),
      actionSpec({
        name: 'program_set_guest_on_air',
        title: 'Put a guest on Program, or take them off',
        description:
          'on_air true takes a full-frame scene of that guest slot to Program (creating it if missing); the guest must be connected with video. With a guest already on that way, it adds this one beside them instead (up to six share the picture). on_air false takes this guest off and leaves the others; with the last one it returns to the scene that was on before, or goes off air. Audio moves only where the route of that guest has audio-follows-video on. Refused with conflict, and nothing is done, when Program changed since the plan: someone else took another scene, or the guest is no longer on Program. Television programs only.',
        permission: permissions.operate,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          slot: z.number().int().min(1).max(6),
          on_air: z.boolean(),
        },
        load: (args) => this.guests.get(args.program_id),
        id: (args) => `${args.program_id}/guest:${args.slot}`,
        label: (args) => `guest ${args.slot} on ${args.program_id}`,
        plan: (args, state) => {
          // The scene the change cuts: the full-frame guest scene it takes, or the scene carrying the guest now.
          const onAir = state.guests.find((guest) => guest.slot === args.slot);
          const scene = args.on_air
            ? {
                kind: 'scene',
                id: `built-in:guest:${args.slot}`,
                name: `full-frame guest ${args.slot}`,
              }
            : onAir
              ? {
                  kind: 'scene',
                  id: String(onAir.sceneId),
                  name: onAir.sceneName,
                }
              : null;
          return {
            summary: `${args.on_air ? 'Puts' : 'Takes'} guest ${args.slot} ${args.on_air ? 'on' : 'off'} Program on ${args.program_id}. It changes what is on air at once.`,
            affects: [
              {
                kind: 'source_route',
                id: `guest:${args.slot}`,
                name: `guest:${args.slot}`,
              },
              ...(scene ? [scene] : []),
            ],
            recoverable: true,
          };
        },
        run: (args) =>
          this.guests.set(args.program_id, args.slot, { onAir: args.on_air }),
      }),
      actionSpec({
        name: 'program_set_guest_featured',
        title: 'Feature a guest on Program, or make all the same size',
        description:
          'featured true gives a guest already on Program the large place while three or five guests are on (any other count shows everyone the same size, and the mark is kept); false makes everyone the same size again. Only one guest is featured at a time. Refused with conflict when the guest is not on Program, or is there through a composed scene. Television programs only.',
        permission: permissions.operate,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          slot: z.number().int().min(1).max(6),
          featured: z.boolean(),
        },
        load: (args) => this.guests.get(args.program_id),
        id: (args) => `${args.program_id}/guest:${args.slot}`,
        label: (args) => `guest ${args.slot} on ${args.program_id}`,
        plan: (args, state) => ({
          summary: `${args.featured ? 'Features' : 'Stops featuring'} guest ${args.slot} on ${args.program_id}. It moves the guests on air at once.`,
          affects: state.guests
            .filter((guest) => guest.slot === args.slot)
            .map((guest) => ({
              kind: 'scene' as const,
              id: String(guest.sceneId),
              name: guest.sceneName,
            })),
          recoverable: true,
        }),
        run: (args) =>
          this.guests.feature(args.program_id, args.slot, {
            featured: args.featured,
          }),
      }),
      actionSpec({
        name: 'program_set_guest_screen',
        title: 'Put the screen a guest shares on Program, or take it off',
        description:
          'on_air true shows the screen the guest is sharing now, large and uncropped, with the guests in a column beside it; the guest goes on too when they are not on yet, and a screen already on is replaced. sound true also puts the shared computer sound on air (off unless asked). on_air false goes back to the guests alone. It is that one share: when the guest stops it the picture goes back by itself, and a new share stays off air. Refused with conflict when the guest shares no screen. Television programs only.',
        permission: permissions.operate,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          slot: z.number().int().min(1).max(6),
          on_air: z.boolean(),
          sound: z.boolean().optional(),
        },
        load: (args) => this.guests.get(args.program_id),
        id: (args) => `${args.program_id}/guest-screen:${args.slot}`,
        label: (args) =>
          `the screen of guest ${args.slot} on ${args.program_id}`,
        plan: (args, state) => ({
          summary: args.on_air
            ? `Puts the screen guest ${args.slot} is sharing on ${args.program_id}, ${args.sound ? 'with' : 'without'} its sound.`
            : `Takes the screen of guest ${args.slot} off ${args.program_id}.`,
          affects: state.guests.slice(0, 1).map((guest) => ({
            kind: 'scene' as const,
            id: String(guest.sceneId),
            name: guest.sceneName,
          })),
          recoverable: true,
        }),
        run: (args) =>
          this.guests.setScreen(args.program_id, args.slot, {
            onAir: args.on_air,
            sound: args.sound ?? false,
          }),
      }),
    ];
  }
}
