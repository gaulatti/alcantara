import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { PrismaService } from '../../prisma.service';
import { RoutesService } from '../../routes/routes.service';
import type { ProgramRoutes } from '../../routes/routes.contract';
import { WebrtcService } from '../../webrtc/webrtc.service';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { programIdArg, readSpec } from './support';

const permissions = ALCANTARA_PERMISSIONS.program;

/** The component a guest scene draws. */
const GUEST_COMPONENT = 'webrtc-guest';
const MAX_SLOT = 6;

export type TrackState = 'live' | 'muted' | 'none';

interface Track {
  source: string;
  muted: boolean;
  width?: number;
  height?: number;
}

interface Participant {
  invitationId: string;
  name: string;
  slotNumber: number | null;
  connectionState: string;
  tracks: Track[];
}

export interface OutputGuestSlot {
  slot: number;
  /** How the slot reaches Program: the scene on air draws it, a source route puts it there, or both. */
  via: Array<'scene' | 'route'>;
  guest: {
    invitationId: string;
    name: string;
    connectionState: string;
    video: TrackState;
    videoSize: string | null;
    audio: TrackState;
  } | null;
  /** True when Program shows a picture for this slot now: not faded to black, the guest connected, video live. */
  rendering: boolean;
}

export interface ProgramOutput {
  programId: string;
  fadeToBlack: boolean;
  scene: { id: number; name: string; components: string[] } | null;
  guestSlots: OutputGuestSlot[];
  /** Sources whose Program video or audio route is on. */
  routedToProgram: Array<{
    sourceKey: string;
    online: string;
    programVideo: boolean;
    programAudio: boolean;
  }>;
  /** ok, or unavailable when the calls server did not answer (guest connection states are then unknown). */
  calls: 'ok' | 'unavailable';
}

function metadataOf(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const validSlot = (value: unknown): number | null => {
  const slot = Number(value);
  return Number.isInteger(slot) && slot >= 1 && slot <= MAX_SLOT ? slot : null;
};

function trackState(tracks: Track[], sources: string[]): TrackState {
  const matching = tracks.filter((track) => sources.includes(track.source));
  if (matching.length === 0) return 'none';
  return matching.some((track) => !track.muted) ? 'live' : 'muted';
}

/** The guest of a slot: the connected one first, then one reconnecting, then any. */
function guestOf(
  participants: Participant[],
  slot: number,
): Participant | null {
  const inSlot = participants.filter((p) => p.slotNumber === slot);
  const rank = (state: string) =>
    state === 'connected' ? 0 : state === 'reconnecting' ? 1 : 2;
  return (
    [...inSlot].sort(
      (a, b) => rank(a.connectionState) - rank(b.connectionState),
    )[0] ?? null
  );
}

/**
 * gaulatti/alcantara#908: what a television program's Program output is rendering now, read-only. The scene on air
 * and its components, each guest slot that reaches Program (through the scene or a source route) with the guest in it
 * and whether their video and audio are live, and every source routed to Program. It joins three reads the console
 * already makes (program state, the call room, the routes); it changes nothing.
 */
@Injectable()
@McpToolProvider()
export class ProgramOutputMcpTools {
  constructor(
    private readonly prisma: PrismaService,
    private readonly routes: RoutesService,
    private readonly webrtc: WebrtcService,
  ) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_output',
        title: 'Read what Program is rendering',
        description:
          'For a television program: whether it is faded to black; the scene on air (id, name, components); each guest slot that reaches Program, through the scene on air or a source route, with the guest in it (connection, whether video and audio are live, video size) and rendering, true when Program shows that guest now; and every source routed to Program. calls is unavailable when the calls server did not answer. Read-only.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: (args) => this.output(args.program_id),
      }),
    ];
  }

  async output(programIdValue: unknown): Promise<ProgramOutput> {
    const programId =
      typeof programIdValue === 'string' ? programIdValue.trim() : '';
    if (!programId) throw new BadRequestException('programId is required');
    const state = await this.prisma.programState.findUnique({
      where: { programId },
      include: { activeScene: { include: { layout: true } } },
    });
    if (!state) throw new NotFoundException('Program not found');
    if (state.type === 'radio')
      throw new BadRequestException('A radio program has no picture');

    const active = state.activeScene as {
      id: number;
      name: string;
      metadata: string | null;
      layout: { componentType: string };
    } | null;
    const components = active
      ? active.layout.componentType
          .split(',')
          .map((component) => component.trim())
          .filter(Boolean)
      : [];
    const sceneSlot =
      active && components.includes(GUEST_COMPONENT)
        ? validSlot(
            (
              metadataOf(active.metadata)[GUEST_COMPONENT] as
                | { slotNumber?: unknown }
                | undefined
            )?.slotNumber,
          )
        : null;

    const routes: ProgramRoutes = await this.routes.get(programId);
    const routed = routes.sources.filter(
      (source) => source.route?.programVideo || source.route?.programAudio,
    );

    let calls: ProgramOutput['calls'] = 'ok';
    let participants: Participant[] = [];
    try {
      participants = (await this.webrtc.listParticipants(programId))
        .participants as Participant[];
    } catch {
      calls = 'unavailable';
    }

    const slots = new Map<number, Set<'scene' | 'route'>>();
    if (sceneSlot) slots.set(sceneSlot, new Set(['scene']));
    for (const source of routed) {
      const match = /^guest:(\d+)$/.exec(source.sourceKey);
      const slot = match ? validSlot(match[1]) : null;
      if (slot && source.route?.programVideo)
        slots.set(slot, (slots.get(slot) ?? new Set()).add('route'));
    }

    const fadeToBlack = Boolean(state.fadeToBlack);
    const guestSlots: OutputGuestSlot[] = [...slots.entries()]
      .sort(([a], [b]) => a - b)
      .map(([slot, via]) => {
        const found = guestOf(participants, slot);
        const video = found
          ? trackState(found.tracks, ['camera', 'screen_share'])
          : 'none';
        const camera = found?.tracks.find(
          (track) =>
            ['camera', 'screen_share'].includes(track.source) && !track.muted,
        );
        const guest = found
          ? {
              invitationId: found.invitationId,
              name: found.name,
              connectionState:
                calls === 'ok' ? found.connectionState : 'unknown',
              video,
              videoSize:
                camera?.width && camera?.height
                  ? `${camera.width}x${camera.height}`
                  : null,
              audio: trackState(found.tracks, [
                'microphone',
                'screen_share_audio',
              ]),
            }
          : null;
        return {
          slot,
          via: (['scene', 'route'] as const).filter((kind) => via.has(kind)),
          guest,
          rendering:
            !fadeToBlack &&
            guest?.connectionState === 'connected' &&
            video === 'live',
        };
      });

    return {
      programId,
      fadeToBlack,
      scene: active ? { id: active.id, name: active.name, components } : null,
      guestSlots,
      routedToProgram: routed.map((source) => ({
        sourceKey: source.sourceKey,
        online: source.online,
        programVideo: Boolean(source.route?.programVideo),
        programAudio: Boolean(source.route?.programAudio),
      })),
      calls,
    };
  }
}
