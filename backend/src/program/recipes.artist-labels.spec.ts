import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ArtistLabelsService } from '../artist-labels/artist-labels.service';
import { PompeiiService } from '../auth/pompeii.service';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { RadioService } from '../radio/radio.service';
import { RadioMonitorService } from '../radio/radio-monitor.service';
import { SongExecutionEngine } from '../radio/song-execution.engine';
import { RealtimeTicketService } from '../auth/realtime-ticket.service';
import {
  ARTIST_LABEL_LOOKUP,
  type ArtistLabelLookup,
} from './artist-label-lookup';
import { FlightService } from './flight.service';
import { ProgramModule } from './program.module';
import { ProgramService } from './program.service';
import { RecipesService } from './recipes.service';
import { RadioDaypartPlanner } from './radio-daypart-planner.service';

// gaulatti/alcantara#427: the integrator. In the real program module, the song recipe finds the
// artist's label through #423's ArtistLabelsService, so a use of a labelled artist needs no label of
// its own and reports no artist_label_missing.

@Global()
@Module({
  providers: [
    {
      provide: ManagedMetricsService,
      useValue: { recordRecipeExpansion: jest.fn() },
    },
    { provide: PompeiiService, useValue: { teamId: 7 } },
    // Global in the application; the flight MCP tools judge playout on it.
    { provide: RadioService, useValue: {} },
    { provide: RadioMonitorService, useValue: {} },
    { provide: SongExecutionEngine, useValue: {} },
    RealtimeTicketService,
  ],
  exports: [
    ManagedMetricsService,
    PompeiiService,
    RadioService,
    RadioMonitorService,
    SongExecutionEngine,
    RealtimeTicketService,
  ],
})
class GlobalStubs {}

const RECIPE = {
  id: 7,
  programStateId: 1,
  name: 'Song',
  revision: 1,
  bumperSceneId: 11,
  slideshowSceneId: 12,
  returnSceneId: null,
  transitionId: 'cut',
  holdMs: 0,
  steps: ['bumperPoint', 'song', 'slideshowPoint'],
};

// gaulatti/alcantara#464, the production shape: a catalog song has no team (null), the link was
// written under the caller's team, and the program row carries that team. The lookup must resolve
// under the program's team, never the song's.
function prismaWith(
  songTeamId: number | null,
  programTeamId: number | null = songTeamId,
  linkTeamId: number | null = programTeamId,
) {
  return {
    // The team-scoped client (gaulatti/alcantara#122) as a pass-through: its scoping is proven in scoped-prisma.spec,
    // and the artist link lookup still filters by team, which this stand-in honours.
    $extends(this: unknown) {
      return this;
    },
    program: {
      findUnique: jest.fn(() => Promise.resolve({ teamId: programTeamId })),
    },
    programState: {
      findUnique: jest.fn(() =>
        Promise.resolve({ id: 1, programId: 'tv', type: 'tv' }),
      ),
    },
    rundownRecipe: { findFirst: jest.fn(() => Promise.resolve(RECIPE)) },
    song: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: 42,
          artist: ' Fictional Artist ',
          title: 'Fictional Song',
          enabled: true,
          audioUrl: 'https://media.example.test/a.mp3',
          teamId: songTeamId,
        }),
      ),
    },
    songLabel: { findMany: jest.fn(() => Promise.resolve([])) },
    artistLabel: {
      findFirst: jest.fn(({ where }: { where: { teamId: number | null } }) =>
        Promise.resolve(
          where.teamId === linkTeamId ? { labelId: 'artist-label' } : null,
        ),
      ),
    },
    mediaAssetLabel: { count: jest.fn(() => Promise.resolve(3)) },
    scene: {
      findUnique: jest.fn(({ where }: { where: { id: number } }) =>
        Promise.resolve({
          name: 'scene',
          layout: {
            componentType: where.id === 12 ? 'slideshow' : 'artist-bumper',
          },
          programScenes: [{ programStateId: 1 }],
        }),
      ),
    },
  };
}

async function compile(prisma: ReturnType<typeof prismaWith>) {
  return Test.createTestingModule({ imports: [GlobalStubs, ProgramModule] })
    .overrideProvider(ProgramService)
    .useValue({ addEventListener: jest.fn(() => jest.fn()) })
    .overrideProvider(FlightService)
    .useValue({ programSongDb: jest.fn(() => Promise.resolve(prisma)) })
    .overrideProvider(RadioDaypartPlanner)
    .useValue({})
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .compile();
}

describe('the song recipe reads artist labels (gaulatti/alcantara#427)', () => {
  it("points the bumper and the slideshow at the artist's label, with no issue", async () => {
    const prisma = prismaWith(5);
    const moduleRef = await compile(prisma);
    const { items, issues } = await moduleRef
      .get(RecipesService)
      .expand('tv', 7, { params: { songId: 42 } });
    expect(issues).toEqual([]);
    expect(items[0].metadataPatch).toEqual({
      'artist-bumper': {
        artist: ' Fictional Artist ',
        songTitle: 'Fictional Song',
        labelId: 'artist-label',
        labelIds: ['artist-label'],
        artistOnly: false,
      },
    });
    expect(items[2].metadataPatch).toEqual({
      slideshow: { labelId: 'artist-label', labelIds: ['artist-label'] },
    });
    expect(prisma.artistLabel.findFirst).toHaveBeenCalledWith({
      where: { teamId: 5, artistKey: 'fictional artist' },
      select: { labelId: true },
    });
    expect(moduleRef.get(ARTIST_LABEL_LOOKUP)).not.toBe(
      moduleRef.get(ArtistLabelsService),
    );
    await moduleRef.close();
  });

  it("finds the label of a song with no team under the program's team, where the link was written", async () => {
    const prisma = prismaWith(null, 5, 5);
    const moduleRef = await compile(prisma);
    const { items, issues } = await moduleRef
      .get(RecipesService)
      .expand('tv', 7, { params: { songId: 42 } });
    expect(issues).toEqual([]);
    expect(items[2].metadataPatch).toEqual({
      slideshow: { labelId: 'artist-label', labelIds: ['artist-label'] },
    });
    expect(prisma.artistLabel.findFirst).toHaveBeenCalledWith({
      where: { teamId: 5, artistKey: 'fictional artist' },
      select: { labelId: true },
    });
    await moduleRef.close();
  });

  it('finds the label of a program with no Program row (made before #335) under the asking team, and none without one', async () => {
    const prisma = prismaWith(null, 5, 5);
    prisma.program.findUnique.mockResolvedValue(null as never);
    const moduleRef = await compile(prisma);
    const service = moduleRef.get(RecipesService);
    const asked = await service.expand('tv', 7, { params: { songId: 42 } }, 5);
    expect(asked.issues).toEqual([]);
    const alone = await service.expand('tv', 7, { params: { songId: 42 } });
    expect(alone.issues.map((issue) => issue.code)).toContain(
      'artist_label_missing',
    );
    const foreign = await service.expand(
      'tv',
      7,
      { params: { songId: 42 } },
      9,
    );
    expect(foreign.issues.map((issue) => issue.code)).toContain(
      'artist_label_missing',
    );
    await moduleRef.close();
  });

  it("does not use another team's link for the program", async () => {
    const prisma = prismaWith(null, 5, 9);
    const moduleRef = await compile(prisma);
    const { issues } = await moduleRef
      .get(RecipesService)
      .expand('tv', 7, { params: { songId: 42 } });
    expect(issues.map((issue) => issue.code)).toContain('artist_label_missing');
    await moduleRef.close();
  });

  it("looks a song with no team up as the deployment's own (team 0 in the labels service)", async () => {
    const prisma = prismaWith(null);
    const moduleRef = await compile(prisma);
    const lookup = moduleRef.get<ArtistLabelLookup>(ARTIST_LABEL_LOOKUP);
    await expect(lookup.artistLabelFor(null, 'Fictional Artist')).resolves.toBe(
      'artist-label',
    );
    expect(prisma.artistLabel.findFirst).toHaveBeenCalledWith({
      where: { teamId: null, artistKey: 'fictional artist' },
      select: { labelId: true },
    });
    await moduleRef.close();
  });
});
