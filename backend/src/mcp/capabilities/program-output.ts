import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { PrismaService } from '../../prisma.service';
import {
  publicOutputSlots,
  sceneGuestSlots,
  type PublicOutputSlot,
} from '../../webrtc/public-output';
import { guestCueState, WebrtcService } from '../../webrtc/webrtc.service';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { programIdArg, readSpec } from './support';

const permissions = ALCANTARA_PERMISSIONS.program;

export type TrackState = 'live' | 'muted' | 'none';

/** Why the scene's guest slot shows no picture, first reason first. */
export type NotRenderingReason =
  | 'fade_to_black'
  | 'no_guest_in_slot'
  | 'not_cued_live'
  | 'route_held_off'
  | 'not_connected'
  | 'no_live_video';

interface Track {
  source: string;
  muted: boolean;
  width?: number;
  height?: number;
}

interface RoomGuest {
  invitationId: string;
  identity: string;
  connectionState: string;
  tracks: Track[];
}

type Invitation = Parameters<typeof guestCueState>[0] & {
  id: string;
  displayName: string;
  slotNumber: number | null;
  sourceMuted: boolean;
};

export interface ProgramOutput {
  programId: string;
  fadeToBlack: boolean;
  /** The scene on air; guestSlot is the slot it draws, read as the renderer reads it (anything but 1 to 6 is 1). */
  scene: {
    id: number;
    name: string;
    components: string[];
    guestSlot: number | null;
    /** Every guest slot the scene draws, in the order they share the picture; one entry unless it shows guests together. */
    guestSlots: number[];
  } | null;
  /**
   * What may be forwarded to Program now, from the same rule as the public output (publicOutputSlots): the scene's
   * guest when cued live, with its route and the studio mute, and each external source by its own Program route.
   */
  onProgram: Array<{ sourceKey: string; video: boolean; audio: boolean }>;
  /** The guest of the scene's slot, when the scene draws one. */
  guest: {
    slot: number;
    invitationId: string | null;
    name: string | null;
    connectionState: string;
    cueState: 'live' | 'standby' | 'wrap' | null;
    video: TrackState;
    videoSize: string | null;
    audio: TrackState;
    /** True when Program shows this guest's picture now: allowed on Program, connected, video live. */
    rendering: boolean;
    reason: NotRenderingReason | null;
  } | null;
  /** Each guest the scene draws, in the order they share the picture; `guest` is the first. */
  guests: NonNullable<ProgramOutput['guest']>[];
  /** ok, or unavailable when the calls server did not answer (connection and tracks are then unknown). */
  calls: 'ok' | 'unavailable';
}

function trackState(tracks: Track[], sources: string[]): TrackState {
  const matching = tracks.filter((track) => sources.includes(track.source));
  if (matching.length === 0) return 'none';
  return matching.some((track) => !track.muted) ? 'live' : 'muted';
}

// The guest themself: a screen they share is not their picture, nor its sound their voice.
const VIDEO = ['camera'];
const AUDIO = ['microphone'];

/**
 * gaulatti/alcantara#908: what a television program's Program output carries now, read-only. Whether a source is on
 * Program is decided by publicOutputSlots, the function the public output itself forwards by, fed exactly as
 * WebrtcService.getPublicOutputState feeds it; this tool adds the scene, the call room's live tracks for the scene's
 * guest, and why that guest shows no picture when they do not.
 */
@Injectable()
@McpToolProvider()
export class ProgramOutputMcpTools {
  constructor(
    private readonly prisma: PrismaService,
    private readonly webrtc: WebrtcService,
  ) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'program_get_output',
        title: 'Read what Program is rendering',
        description:
          "For a television program: fade to black; the scene on air (id, name, components, the guest slots it draws: guestSlots, several when it shows guests together, and guestSlot, the first); onProgram, every source that may be forwarded to Program now (the scene's guest when cued live, by its route and the studio mute; each external source by its own Program route), by the same rule as the public output; and guests, each guest of the scene (guest is the first) with connection, cue, whether video and audio are live, rendering (true when Program shows their picture now) and, when not, the first reason why. calls is unavailable when the calls server did not answer. Read-only.",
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
    const fadeToBlack = Boolean(state.fadeToBlack);
    const [invitations, routes] = (await Promise.all([
      this.prisma.guestInvitation.findMany({
        where: { programId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { slotNumber: 'asc' },
      }),
      this.prisma.sourceRoute.findMany({
        where: { programId },
        select: { sourceKey: true, programVideo: true, programAudio: true },
      }),
    ])) as [
      Invitation[],
      Array<{
        sourceKey: string;
        programVideo: boolean;
        programAudio: boolean;
      }>,
    ];

    let calls: ProgramOutput['calls'] = 'ok';
    let room: RoomGuest[] = [];
    try {
      room = (await this.webrtc.listParticipants(programId))
        .participants as RoomGuest[];
    } catch {
      calls = 'unavailable';
    }
    const inRoom = (invitationId: string) =>
      room.find((guest) => guest.invitationId === invitationId);
    const identityOf = (invitationId: string) =>
      inRoom(invitationId)?.identity ?? `guest-${invitationId}`;

    const slots: PublicOutputSlot[] = publicOutputSlots(
      { fadeToBlack, activeScene: active },
      invitations.flatMap((invitation) =>
        invitation.slotNumber === null
          ? []
          : [
              {
                participantIdentity: identityOf(invitation.id),
                slotNumber: invitation.slotNumber,
                onAir: guestCueState(invitation) === 'live',
                sourceMuted: invitation.sourceMuted,
              },
            ],
      ),
      routes,
    );

    const guestSlots = active ? sceneGuestSlots(active) : [];
    const guestSlot = guestSlots[0] ?? null;
    const components = active
      ? active.layout.componentType
          .split(',')
          .map((component) => component.trim())
          .filter(Boolean)
      : [];

    return {
      programId,
      fadeToBlack,
      scene: active
        ? {
            id: active.id,
            name: active.name,
            components,
            guestSlot,
            guestSlots,
          }
        : null,
      onProgram: slots.map((slot) => ({
        sourceKey:
          slot.slotNumber === null
            ? `external:${slot.participantIdentity.replace(/^source-/, '')}`
            : `guest:${slot.slotNumber}`,
        video: slot.video,
        audio: slot.audio,
      })),
      guest:
        guestSlot === null
          ? null
          : this.sceneGuest(guestSlot, invitations, slots, routes, {
              calls,
              fadeToBlack,
              inRoom,
            }),
      guests: guestSlots.map((slot) =>
        this.sceneGuest(slot, invitations, slots, routes, {
          calls,
          fadeToBlack,
          inRoom,
        }),
      ),
      calls,
    };
  }

  private sceneGuest(
    slot: number,
    invitations: Invitation[],
    slots: PublicOutputSlot[],
    routes: Array<{ sourceKey: string; programVideo: boolean }>,
    context: {
      calls: ProgramOutput['calls'];
      fadeToBlack: boolean;
      inRoom: (invitationId: string) => RoomGuest | undefined;
    },
  ): NonNullable<ProgramOutput['guest']> {
    const inSlot = invitations.filter((i) => i.slotNumber === slot);
    // The one the output would carry (cued live) first, then one in the room, then any.
    const invitation =
      inSlot.find((i) => guestCueState(i) === 'live') ??
      inSlot.find((i) => context.inRoom(i.id)) ??
      inSlot[0] ??
      null;
    const live = invitation ? context.inRoom(invitation.id) : undefined;
    const tracks = live?.tracks ?? [];
    const video = trackState(tracks, VIDEO);
    const camera = tracks.find((t) => VIDEO.includes(t.source) && !t.muted);
    const connectionState =
      context.calls === 'unavailable'
        ? 'unknown'
        : (live?.connectionState ?? (invitation ? 'offline' : 'none'));
    const cueState = invitation ? guestCueState(invitation) : null;
    const allowed = slots.find((s) => s.slotNumber === slot);
    const routeHeldOff =
      routes.find((r) => r.sourceKey === `guest:${slot}`)?.programVideo ===
      false;

    const reason: NotRenderingReason | null = context.fadeToBlack
      ? 'fade_to_black'
      : !invitation
        ? 'no_guest_in_slot'
        : cueState !== 'live'
          ? 'not_cued_live'
          : routeHeldOff || !allowed?.video
            ? 'route_held_off'
            : connectionState !== 'connected'
              ? 'not_connected'
              : video !== 'live'
                ? 'no_live_video'
                : null;

    return {
      slot,
      invitationId: invitation?.id ?? null,
      name: invitation?.displayName ?? null,
      connectionState,
      cueState,
      video,
      videoSize:
        camera?.width && camera?.height
          ? `${camera.width}x${camera.height}`
          : null,
      audio: trackState(tracks, AUDIO),
      rendering: reason === null,
      reason,
    };
  }
}
