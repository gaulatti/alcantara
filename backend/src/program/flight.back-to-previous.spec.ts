/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
import { FlightService } from './flight.service';
import { RadioMetricsService } from '../radio/radio-metrics.service';
import { noRecorder } from '../operator-change/operator-change-recorder.testing';

// The recipe step backToPrevious: a scene cue with no scene that goes back to the scene that was on air
// when its use's first scene cue ran; with none remembered, to the staged scene (the one the last take replaced).

function harness(state: {
  activeSceneId?: number | null;
  stagedSceneId?: number | null;
}) {
  const program = {
    activateScene: jest.fn().mockResolvedValue(undefined),
    getState: jest.fn().mockResolvedValue({
      activeSceneId: null,
      stagedSceneId: null,
      ...state,
    }),
  };
  const service = new FlightService(
    {} as any,
    program as any,
    new RadioMetricsService(),
    noRecorder(),
    { teamId: 0 } as never,
  );
  const run = (cue: Record<string, unknown>) =>
    (service as any).executeCue('tv', cue);
  return { program, run, internals: service as any };
}

const tag = (useId: string, step: string) => ({
  useId,
  recipeId: 7,
  recipeRevision: 1,
  step,
  params: { artist: 'A' },
});

describe('backToPrevious', () => {
  it('goes back to the scene on air when the use began, once', async () => {
    const { program, run } = harness({ activeSceneId: 40, stagedSceneId: 99 });
    await run({
      id: 'u.bumper',
      kind: 'scene',
      sceneId: 81,
      transitionId: 'cut',
      recipeUse: tag('use_aaaaaaaaaaaa', 'bumper'),
    });
    program.getState.mockResolvedValue({
      activeSceneId: 81,
      stagedSceneId: 40,
    });
    // A second scene of the same use does not overwrite what was on air before it.
    await run({
      id: 'u.slideshow',
      kind: 'scene',
      sceneId: 39,
      recipeUse: tag('use_aaaaaaaaaaaa', 'slideshow'),
    });
    await run({
      id: 'u.back',
      kind: 'scene',
      returnToPrevious: true,
      transitionId: 'fade',
      recipeUse: tag('use_aaaaaaaaaaaa', 'backToPrevious'),
    });
    expect(program.activateScene.mock.calls).toEqual([
      [81, 'tv', 'cut'],
      [39, 'tv', null],
      [40, 'tv', 'fade'],
    ]);
  });

  it('falls back to the staged scene when nothing was remembered, and does nothing without one', async () => {
    const { program, run } = harness({ activeSceneId: 81, stagedSceneId: 40 });
    await run({
      id: 'b',
      kind: 'scene',
      returnToPrevious: true,
      recipeUse: tag('use_bbbbbbbbbbbb', 'backToPrevious'),
    });
    await run({ id: 'c', kind: 'scene', returnToPrevious: true });
    expect(program.activateScene.mock.calls).toEqual([
      [40, 'tv', null],
      [40, 'tv', null],
    ]);
    program.getState.mockResolvedValue({ activeSceneId: 81 });
    await run({ id: 'd', kind: 'scene', returnToPrevious: true });
    await run({ id: 'e', kind: 'scene' });
    expect(program.activateScene).toHaveBeenCalledTimes(2);
  });

  it('remembers off air as no scene, and so falls back to the staged one', async () => {
    const { program, run } = harness({});
    await run({
      id: 'u.bumper',
      kind: 'scene',
      sceneId: 81,
      recipeUse: tag('use_cccccccccccc', 'bumper'),
    });
    program.getState.mockResolvedValue({
      activeSceneId: 81,
      stagedSceneId: 12,
    });
    await run({
      id: 'u.back',
      kind: 'scene',
      returnToPrevious: true,
      recipeUse: tag('use_cccccccccccc', 'backToPrevious'),
    });
    expect(program.activateScene).toHaveBeenLastCalledWith(12, 'tv', null);
  });

  it('keeps one way back per program: a use fired over another goes back to the scene before both', async () => {
    const { program, run, internals } = harness({ activeSceneId: 40 });
    await run({
      id: 'a.bumper',
      kind: 'scene',
      sceneId: 85,
      recipeUse: tag('use_aaaaaaaaaaaa', 'bumper'),
    });
    // A's card is up when B is fired: B must not go back to A's bumper.
    program.getState.mockResolvedValue({ activeSceneId: 85 });
    await run({
      id: 'b.bumper',
      kind: 'scene',
      sceneId: 85,
      recipeUse: tag('use_bbbbbbbbbbbb', 'bumper'),
    });
    expect([...internals.scenesBeforeUse]).toEqual([
      ['tv\u0000use_bbbbbbbbbbbb', 40],
    ]);
    await run({
      id: 'b.back',
      kind: 'scene',
      returnToPrevious: true,
      recipeUse: tag('use_bbbbbbbbbbbb', 'backToPrevious'),
    });
    expect(program.activateScene).toHaveBeenLastCalledWith(40, 'tv', null);
    expect(internals.scenesBeforeUse.size).toBe(0);
  });

  it('a use with no way back (a song) ends the chain: what it puts on air stays', async () => {
    const { program, run, internals } = harness({ activeSceneId: 40 });
    internals.runtimes.set('tv', {
      items: [
        {
          id: 'a.bumper',
          kind: 'scene',
          sceneId: 85,
          recipeUse: tag('use_aaaaaaaaaaaa', 'bumper'),
        },
        {
          id: 'a.back',
          kind: 'scene',
          returnToPrevious: true,
          recipeUse: tag('use_aaaaaaaaaaaa', 'backToPrevious'),
        },
        {
          id: 's.bumper',
          kind: 'scene',
          sceneId: 87,
          recipeUse: tag('use_ssssssssssss', 'bumper'),
        },
        {
          id: 'c.bumper',
          kind: 'scene',
          sceneId: 85,
          recipeUse: tag('use_cccccccccccc', 'bumper'),
        },
        {
          id: 'c.back',
          kind: 'scene',
          returnToPrevious: true,
          recipeUse: tag('use_cccccccccccc', 'backToPrevious'),
        },
      ],
    });
    await run({
      id: 'a.bumper',
      kind: 'scene',
      sceneId: 85,
      recipeUse: tag('use_aaaaaaaaaaaa', 'bumper'),
    });
    expect(internals.scenesBeforeUse.size).toBe(1);
    // The song use interrupts A: it keeps no way back and drops A's.
    program.getState.mockResolvedValue({ activeSceneId: 85 });
    await run({
      id: 's.bumper',
      kind: 'scene',
      sceneId: 87,
      recipeUse: tag('use_ssssssssssss', 'bumper'),
    });
    expect(internals.scenesBeforeUse.size).toBe(0);
    // Later, over the song's slideshow, C goes back to the slideshow.
    program.getState.mockResolvedValue({ activeSceneId: 88 });
    await run({
      id: 'c.bumper',
      kind: 'scene',
      sceneId: 85,
      recipeUse: tag('use_cccccccccccc', 'bumper'),
    });
    await run({
      id: 'c.back',
      kind: 'scene',
      returnToPrevious: true,
      recipeUse: tag('use_cccccccccccc', 'backToPrevious'),
    });
    expect(program.activateScene).toHaveBeenLastCalledWith(88, 'tv', null);
  });

  it('keeps each program apart', async () => {
    const { run, internals } = harness({ activeSceneId: 1 });
    await run({
      id: 'a',
      kind: 'scene',
      sceneId: 2,
      recipeUse: tag('use_aaaaaaaaaaaa', 'bumper'),
    });
    await internals.executeCue('radio', {
      id: 'b',
      kind: 'scene',
      sceneId: 2,
      recipeUse: tag('use_bbbbbbbbbbbb', 'bumper'),
    });
    expect(internals.scenesBeforeUse.size).toBe(2);
  });
});
