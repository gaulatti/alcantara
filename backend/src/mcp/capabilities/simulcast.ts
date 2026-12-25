import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import {
  SimulcastService,
  type SimulcastConfig,
} from '../../program/simulcast.service';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { actionSpec, programIdArg, readSpec } from './support';

const permissions = ALCANTARA_PERMISSIONS.program;

const describe = (config: SimulcastConfig) =>
  config.enabled ? `on, from ${config.radioProgramId}` : 'off';

/** A television program attached to a radio, as a read and as a confirmed write. */
@Injectable()
@McpToolProvider()
export class SimulcastMcpTools {
  constructor(private readonly simulcast: SimulcastService) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_simulcast',
        title: 'Read the simulcast of a program',
        description:
          'The simulcast of a television program: the radio it is attached to, the recipe whose bumper and slideshow each radio song cues, and whether it is on.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: async (args) => ({
          programId: args.program_id,
          simulcast: await this.simulcast.get(args.program_id),
        }),
      }),
      actionSpec({
        name: 'program_set_simulcast',
        title: 'Attach a program to a radio and switch its simulcast',
        description:
          'Attaches a television program to a radio and switches its simulcast on or off. On: the radio commands. Each song it plays cues the bumper and then the slideshow of the recipe until the song is over, and the television page plays the audio of the radio, bumpers included, in place of its own. The program cannot run a rundown meanwhile. Off: the program is its own again. Plan with dry_run, then confirm.',
        permission: permissions.manage,
        tier: 'A',
        shape: {
          program_id: programIdArg,
          enabled: z.boolean(),
          radio_program_id: programIdArg,
          recipe_id: z.number().int().positive().nullable().optional(),
        },
        id: (args) => args.program_id,
        load: (args) => this.simulcast.get(args.program_id),
        label: (args, current: SimulcastConfig) =>
          `${args.program_id} simulcast:${current.enabled ? 'on' : 'off'}`,
        plan: (args, current: SimulcastConfig) => ({
          summary: args.enabled
            ? `Switches the simulcast of ${args.program_id} on (it is ${describe(current)} now): ${args.radio_program_id} decides what it plays and shows, with recipe ${args.recipe_id ?? 'none'}.`
            : `Switches the simulcast of ${args.program_id} off (it is ${describe(current)} now): the program is its own again.`,
          affects: [
            { kind: 'program', id: args.program_id, name: args.program_id },
          ],
          recoverable: true,
        }),
        run: async (args) => ({
          programId: args.program_id,
          simulcast: await this.simulcast.put(args.program_id, {
            enabled: args.enabled,
            radioProgramId: args.radio_program_id,
            recipeId: args.recipe_id ?? null,
          }),
        }),
      }),
    ];
  }
}
