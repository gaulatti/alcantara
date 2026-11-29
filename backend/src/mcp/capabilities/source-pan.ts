import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { SourcePanService } from '../../source-pan/source-pan.service';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { actionSpec, programIdArg, readSpec } from './support';

// gaulatti/alcantara#902: MCP parity for per-source stereo pan (GET and PUT /program/:programId/pan/:sourceKey). Pan
// changes the operator's monitor and, when they exist, the stereo program and recordings; it never touches the mono radio
// feed. It is tier W: no change goes on air at once.

const sourceKeyArg = z
  .string()
  .trim()
  .regex(/^(guest:[1-6]|external:[0-9a-f-]{36})$/);

@Injectable()
@McpToolProvider()
export class SourcePanMcpTools {
  constructor(private readonly pans: SourcePanService) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_pan',
        title: "List the stereo pan of a program's sources",
        description:
          'Lists the stored stereo pan of each source of a program, from -1 (left) to 1 (right). A source with no stored pan is centred (0).',
        permission: ALCANTARA_PERMISSIONS.program.read,
        shape: { program_id: programIdArg },
        run: (args) => this.pans.list(args.program_id),
      }),
      actionSpec({
        name: 'program_set_pan',
        title: 'Set the stereo pan of a source',
        description:
          "Sets one source's stereo pan, from -1 (left) to 1 (right). Out of range is refused. Radio air stays mono; this changes only stereo outputs.",
        permission: ALCANTARA_PERMISSIONS.program.operate,
        tier: 'W',
        shape: {
          program_id: programIdArg,
          source_key: sourceKeyArg,
          pan: z.number().min(-1).max(1),
        },
        id: (args) => `${args.program_id}/${args.source_key}`,
        plan: (args) => ({
          summary: `Sets the stereo pan of ${args.source_key} in ${args.program_id} to ${args.pan}. Radio air stays mono.`,
          affects: [
            {
              kind: 'pan',
              id: `${args.program_id}/${args.source_key}`,
              name: args.source_key,
            },
          ],
          recoverable: true,
        }),
        run: (args) =>
          this.pans.set(args.program_id, args.source_key, args.pan),
      }),
    ];
  }
}
