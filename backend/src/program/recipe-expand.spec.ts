import {
  RECIPE_STEPS,
  cueIdFor,
  expandRecipe,
  findRecipeUses,
  firstComponent,
  isUseId,
  newUseId,
  normalizeRecipeSteps,
  readArtist,
  stepsUsingLabel,
  type RecipeDefinition,
} from './recipe-expand';

const recipe = (over: Partial<RecipeDefinition> = {}): RecipeDefinition => ({
  id: 7,
  revision: 3,
  bumperSceneId: 11,
  slideshowSceneId: 12,
  returnSceneId: 13,
  transitionId: 'cut',
  holdMs: 3000,
  steps: [...RECIPE_STEPS],
  ...over,
});
const song = { id: 42, artist: 'Fictional Artist', title: 'Fictional Song' };
const USE = 'use_0123456789ab';

describe('expandRecipe (gaulatti/alcantara#424)', () => {
  it('writes the eight steps of the song recipe as ordinary cues, tagged and with stable ids', () => {
    const cues = expandRecipe(recipe(), song, 'label-1', USE, 'artist-bumper');
    expect(cues.map((cue) => [cue.id, cue.kind])).toEqual([
      [`${USE}.bumperPoint`, 'sceneUpdate'],
      [`${USE}.bumper`, 'scene'],
      [`${USE}.hold`, 'wait'],
      [`${USE}.song`, 'playSong'],
      [`${USE}.slideshowPoint`, 'sceneUpdate'],
      [`${USE}.slideshow`, 'scene'],
      [`${USE}.songEnd`, 'waitForSongEnd'],
      [`${USE}.back`, 'scene'],
    ]);
    expect(cues[0]).toMatchObject({
      sceneId: 11,
      metadataPatch: {
        'artist-bumper': {
          artist: 'Fictional Artist',
          songTitle: 'Fictional Song',
          labelId: 'label-1',
          labelIds: ['label-1'],
          artistOnly: false,
        },
      },
    });
    expect(cues[1]).toMatchObject({ sceneId: 11, transitionId: 'cut' });
    expect(cues[2]).toMatchObject({ durationMs: 3000 });
    expect(cues[3]).toMatchObject({ songId: 42 });
    expect(cues[4]).toMatchObject({
      sceneId: 12,
      metadataPatch: {
        slideshow: { labelId: 'label-1', labelIds: ['label-1'] },
      },
    });
    expect(cues[7]).toMatchObject({ sceneId: 13, transitionId: 'cut' });
    for (const cue of cues)
      expect(cue.recipeUse).toEqual({
        useId: USE,
        recipeId: 7,
        recipeRevision: 3,
        step: cue.id.split('.')[1],
        params: { songId: 42, labelId: 'label-1' },
      });
  });

  it('leaves out the steps whose scene is not set, and a hold of 0', () => {
    const cues = expandRecipe(
      recipe({
        bumperSceneId: null,
        slideshowSceneId: null,
        returnSceneId: null,
        holdMs: 0,
      }),
      song,
      null,
      USE,
    );
    expect(cues.map((cue) => cue.recipeUse.step)).toEqual(['song', 'songEnd']);
  });

  it('skips the bumper step when the bumper scene has no component to point', () => {
    const cues = expandRecipe(recipe(), song, null, USE);
    expect(cues.map((cue) => cue.recipeUse.step)).not.toContain('bumperPoint');
    expect(cues.map((cue) => cue.recipeUse.step)).toContain('bumper');
  });

  it('reads the first component of a layout', () => {
    expect(firstComponent(' artist-bumper , logo')).toBe('artist-bumper');
    expect(firstComponent('')).toBeNull();
    expect(firstComponent(null)).toBeNull();
  });

  it('builds only the enabled steps', () => {
    const cues = expandRecipe(
      recipe({ steps: ['song', 'songEnd'] }),
      song,
      null,
      USE,
    );
    expect(cues.map((cue) => cue.kind)).toEqual(['playSong', 'waitForSongEnd']);
  });

  it('points the scenes at no label when there is none, so a previous use does not linger', () => {
    const cues = expandRecipe(recipe(), song, null, USE, 'artist-bumper');
    expect(cues[0].metadataPatch).toEqual({
      'artist-bumper': {
        artist: 'Fictional Artist',
        songTitle: 'Fictional Song',
        labelId: null,
        labelIds: [],
        artistOnly: false,
      },
    });
    expect(cues[4].metadataPatch).toEqual({
      slideshow: { labelId: null, labelIds: [] },
    });
  });
});

describe('recipe steps', () => {
  it('keeps the enabled steps in airing order, each once', () => {
    expect(normalizeRecipeSteps(['back', 'song', 'song', 'bumper'])).toEqual([
      'bumper',
      'song',
      'back',
    ]);
  });
  it('defaults to all eight', () => {
    expect(normalizeRecipeSteps(undefined)).toEqual([...RECIPE_STEPS]);
    expect(normalizeRecipeSteps(null)).toEqual([...RECIPE_STEPS]);
  });
  it('refuses an unknown step or a non-list', () => {
    expect(() => normalizeRecipeSteps(['song', 'dance'])).toThrow(
      'unknown recipe step dance',
    );
    expect(() => normalizeRecipeSteps('song')).toThrow('steps must be a list');
  });
  it('knows which steps need a label', () => {
    expect(stepsUsingLabel(['song', 'songEnd'])).toBe(false);
    expect(stepsUsingLabel(['slideshowPoint'])).toBe(true);
    expect(stepsUsingLabel(['bumperPoint'])).toBe(true);
  });
});

describe('use ids', () => {
  it('are use_ and 12 hex characters', () => {
    const id = newUseId(() => Buffer.from('0123456789ab', 'hex'));
    expect(id).toBe('use_0123456789ab');
    expect(isUseId(newUseId())).toBe(true);
    expect(isUseId('use_xyz')).toBe(false);
    expect(isUseId(5)).toBe(false);
    expect(cueIdFor(USE, 'song')).toBe(`${USE}.song`);
  });
});

describe('findRecipeUses', () => {
  const use = (useId: string, revision = 3) =>
    expandRecipe(
      recipe({ revision, steps: ['song', 'songEnd'] }),
      song,
      null,
      useId,
    );
  const plain = (id: string) => ({ id, kind: 'wait', durationMs: 1 });

  it('finds each contiguous use with where it is and what it was built from', () => {
    const items = [
      plain('a'),
      ...use('use_aaaaaaaaaaaa', 2),
      plain('b'),
      ...use('use_bbbbbbbbbbbb'),
    ];
    expect(findRecipeUses(items)).toEqual([
      {
        useId: 'use_aaaaaaaaaaaa',
        recipeId: 7,
        recipeRevision: 2,
        params: { songId: 42, labelId: null },
        start: 1,
        end: 3,
      },
      {
        useId: 'use_bbbbbbbbbbbb',
        recipeId: 7,
        recipeRevision: 3,
        params: { songId: 42, labelId: null },
        start: 4,
        end: 6,
      },
    ]);
  });

  it('ignores a use split by hand-placed cues, and malformed tags', () => {
    const [first, second] = use('use_cccccccccccc');
    const items = [
      first,
      plain('x'),
      second,
      {
        id: 'bad',
        kind: 'wait',
        recipeUse: {
          useId: 'nope',
          recipeId: 7,
          recipeRevision: 1,
          step: 'song',
          params: { songId: 1 },
        },
      },
      { id: 'bad2', kind: 'wait', recipeUse: 'text' },
      {
        id: 'bad3',
        kind: 'wait',
        recipeUse: {
          useId: 'use_eeeeeeeeeeee',
          recipeId: 7,
          recipeRevision: 1,
          step: 'song',
        },
      },
      null,
    ];
    expect(findRecipeUses(items)).toEqual([]);
  });

  it('reads a string label from a tag', () => {
    const items = expandRecipe(
      recipe({ steps: ['song'] }),
      song,
      'label-9',
      'use_dddddddddddd',
    );
    expect(findRecipeUses(items)[0].params).toEqual({
      songId: 42,
      labelId: 'label-9',
    });
  });
});

describe('artist uses (an announcement, no song yet)', () => {
  it('leaves out the song steps and points the bumper at the artist alone', () => {
    const cues = expandRecipe(
      recipe(),
      { artist: 'Nuova Artista' },
      'label-1',
      USE,
      'artist-bumper',
    );
    expect(cues.map((cue) => cue.recipeUse.step)).toEqual([
      'bumperPoint',
      'bumper',
      'hold',
      'slideshowPoint',
      'slideshow',
      'back',
    ]);
    expect(cues[0].metadataPatch).toEqual({
      'artist-bumper': {
        artist: 'Nuova Artista',
        songTitle: '',
        labelId: 'label-1',
        labelIds: ['label-1'],
        artistOnly: true,
      },
    });
    expect(cues[0].recipeUse.params).toEqual({
      artist: 'Nuova Artista',
      labelId: 'label-1',
    });
  });

  it('reads an artist only when it is a usable name', () => {
    expect(readArtist('  Nuova  ')).toBe('Nuova');
    expect(readArtist('   ')).toBeNull();
    expect(readArtist('x'.repeat(201))).toBeNull();
    expect(readArtist(3)).toBeNull();
  });

  it('finds artist uses in a rundown, and ignores a tag with neither a song nor an artist', () => {
    const artistUse = expandRecipe(recipe(), { artist: 'A' }, null, USE);
    const broken = {
      id: 'x',
      kind: 'wait',
      recipeUse: {
        useId: 'use_ffffffffffff',
        recipeId: 7,
        recipeRevision: 3,
        step: 'hold',
        params: { artist: '  ' },
      },
    };
    expect(findRecipeUses([...artistUse, broken])).toEqual([
      {
        useId: USE,
        recipeId: 7,
        recipeRevision: 3,
        params: { artist: 'A', labelId: null },
        start: 0,
        end: artistUse.length,
      },
    ]);
  });
});

describe('backToPrevious: back to the scene on air before the use', () => {
  it('is a scene cue with no scene id, after the return step, and is valid only where enabled', () => {
    const cues = expandRecipe(
      recipe({
        steps: normalizeRecipeSteps(['backToPrevious', 'bumper', 'hold']),
      }),
      { artist: 'A' },
      null,
      USE,
    );
    expect(cues.map((cue) => cue.recipeUse.step)).toEqual([
      'bumper',
      'hold',
      'backToPrevious',
    ]);
    expect(cues[2]).toMatchObject({
      kind: 'scene',
      returnToPrevious: true,
      transitionId: 'cut',
    });
    expect(cues[2].sceneId).toBeUndefined();
    expect(normalizeRecipeSteps(undefined)).not.toContain('backToPrevious');
  });
});

describe('fakePlay: the song shown as now playing, with no audio', () => {
  const steps = ['bumper', 'slideshowPoint', 'fakePlay', 'slideshow'] as const;
  it('sets the slideshow clock to the song, after pointing the slideshow and before showing it', () => {
    const cues = expandRecipe(
      recipe({ steps: [...steps] }),
      { ...song, coverUrl: 'https://cdn/cover.jpg' },
      'label-1',
      USE,
      'artist-bumper',
    );
    expect(cues.map((cue) => cue.id)).toEqual([
      `${USE}.bumper`,
      `${USE}.slideshowPoint`,
      `${USE}.fakePlay`,
      `${USE}.slideshow`,
    ]);
    expect(cues.some((cue) => cue.kind === 'playSong')).toBe(false);
    expect(cues[2]).toMatchObject({
      kind: 'sceneUpdate',
      sceneId: 12,
      metadataPatch: {
        fakePlay: {
          artist: 'Fictional Artist',
          title: 'Fictional Song',
          coverUrl: 'https://cdn/cover.jpg',
        },
      },
    });
  });

  it('writes an empty cover when the song has none', () => {
    const cues = expandRecipe(recipe({ steps: ['fakePlay'] }), song, null, USE);
    expect(cues[0].metadataPatch).toEqual({
      fakePlay: {
        artist: 'Fictional Artist',
        title: 'Fictional Song',
        coverUrl: '',
      },
    });
  });

  it('is left out for an artist use and without a slideshow scene', () => {
    expect(
      expandRecipe(
        recipe({ steps: ['fakePlay'] }),
        { artist: 'Solo' },
        null,
        USE,
      ),
    ).toEqual([]);
    expect(
      expandRecipe(
        recipe({ steps: ['fakePlay'], slideshowSceneId: null }),
        song,
        null,
        USE,
      ),
    ).toEqual([]);
  });

  it('is a known step, kept in airing order', () => {
    expect(
      normalizeRecipeSteps(['slideshow', 'fakePlay', 'slideshowPoint']),
    ).toEqual(['slideshowPoint', 'fakePlay', 'slideshow']);
  });
});
