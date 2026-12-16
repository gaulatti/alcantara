/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
import { FlightService } from './flight.service';
import { RadioMetricsService } from '../radio/radio-metrics.service';
import { noRecorder } from '../operator-change/operator-change-recorder.testing';

// The rundown stages its next scene when that scene plays a video, so the video is loaded before the take.

function harness(
  scenes: Record<number, string>,
  state: { activeSceneId?: number | null; stagedSceneId?: number | null } = {},
) {
  const prisma = {
    scene: {
      findUnique: jest.fn(({ where }: { where: { id: number } }) =>
        Promise.resolve(
          where.id in scenes
            ? { id: where.id, layout: { componentType: scenes[where.id] } }
            : null,
        ),
      ),
    },
  };
  const program = {
    getState: jest.fn().mockResolvedValue({
      activeSceneId: null,
      stagedSceneId: null,
      ...state,
    }),
    stageScene: jest.fn().mockResolvedValue(undefined),
  };
  const service = new FlightService(
    prisma as any,
    program as any,
    new RadioMetricsService(),
    noRecorder(),
    { teamId: 0 } as never,
  );
  const stage = (items: Record<string, unknown>[], index: number) =>
    (service as any).stageUpcomingVideoScene('tv', items, index);
  return { prisma, program, stage };
}

const scene = (id: string, sceneId?: number) => ({
  id,
  kind: 'scene',
  sceneId,
});
const wait = (id: string) => ({ id, kind: 'wait', durationMs: 1000 });

describe('stageUpcomingVideoScene', () => {
  it('stages the next scene cue when its layout has a video stream', async () => {
    const { program, stage } = harness({
      90: 'video-stream, modoitaliano-giorgia-clock',
    });
    await stage([scene('a', 80), wait('w'), scene('b', 90)], 0);
    expect(program.stageScene).toHaveBeenCalledWith(90, 'tv');
  });

  it('leaves a scene with no video, or no next scene, alone', async () => {
    const { program, stage } = harness({ 39: 'slideshow' });
    await stage([scene('a', 80), scene('b', 39)], 0);
    await stage([scene('a', 80), wait('w')], 0);
    await stage([scene('a', 80), scene('back')], 0);
    await stage([scene('a', 80), scene('gone', 404)], 0);
    expect(program.stageScene).not.toHaveBeenCalled();
  });

  it('only looks at the next scene cue, not one after it', async () => {
    const { program, stage } = harness({ 39: 'slideshow', 90: 'video-stream' });
    await stage([scene('a', 80), scene('b', 39), scene('c', 90)], 0);
    expect(program.stageScene).not.toHaveBeenCalled();
  });

  it('does not stage a scene already on air or staged', async () => {
    const onAir = harness({ 90: 'video-stream' }, { activeSceneId: 90 });
    await onAir.stage([wait('w'), scene('b', 90)], 0);
    expect(onAir.program.stageScene).not.toHaveBeenCalled();
    const staged = harness({ 90: 'video-stream' }, { stagedSceneId: 90 });
    await staged.stage([wait('w'), scene('b', 90)], 0);
    expect(staged.program.stageScene).not.toHaveBeenCalled();
  });

  it('never stops the rundown when staging fails', async () => {
    const { program, stage } = harness({ 90: 'video-stream' });
    program.stageScene.mockRejectedValue(
      new Error('Scene is not assigned to this program'),
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      stage([wait('w'), scene('b', 90)], 0),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
