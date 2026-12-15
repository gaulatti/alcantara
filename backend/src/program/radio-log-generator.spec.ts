import {
  generateRadioLog,
  parseRadioLogRules,
  radioLogLabelIds,
  type TaggedSong,
} from './radio-log-generator';

const labels = [
  { id: 'hits', name: 'Hits' },
  { id: 'gold', name: 'Gold' },
];
const song = (id: number, artist: string, tags = ['hits']): TaggedSong => ({
  id,
  artist,
  durationMs: 180000,
  asset: { labels: tags.map((labelId) => ({ labelId, position: id })) },
});

describe('tagged radio clock generation', () => {
  it('collects tags only from song-producing slots', () => {
    const parsed = parseRadioLogRules({
      slots: [
        { kind: 'instant', clockOffsetSeconds: 0, labelId: null, count: 1 },
        { labelId: 'hits', count: 1, clockOffsetSeconds: 60 },
        { kind: 'break', clockOffsetSeconds: 120, labelId: 42, count: 1 },
        {
          kind: 'hardTime',
          labelId: 'gold',
          count: 1,
          clockOffsetSeconds: 180,
        },
      ],
      artistSeparation: 0,
    });
    expect(radioLogLabelIds(parsed)).toEqual(['hits', 'gold']);
  });
  it('resolves blocks into unique catalog IDs, least recently scheduled first, with fixed starts only at block boundaries', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'hits', count: 2, clockOffsetSeconds: 0 },
        { labelId: 'gold', count: 1, clockOffsetSeconds: 1800 },
      ],
      artistSeparation: 1,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A'), song(2, 'B'), song(3, 'C', ['gold'])],
      labels,
      [1],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([2, 1, 3]);
    expect(cues.map((cue) => cue.clockOffsetSeconds)).toEqual([
      0,
      undefined,
      1800,
    ]);
    expect(new Set(cues.map((cue) => cue.id)).size).toBe(3);
    expect(cues.every((cue) => !('labelId' in cue))).toBe(true);
  });
  it('does not repeat a track across overlapping tags, and relaxes artist separation only with the broken rule recorded', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
        { labelId: 'gold', count: 1 },
      ],
      artistSeparation: 1,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, ' Artist ', ['hits', 'gold']), song(2, 'artist', ['gold'])],
      labels,
      [],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1, 2]);
    expect(cues.map((cue) => cue.brokenRule)).toEqual([
      undefined,
      'artistSeparation',
    ]);
    expect(
      generateRadioLog(
        { ...rules, artistSeparation: 0 },
        [song(1, 'A', ['hits', 'gold']), song(2, 'A', ['gold'])],
        labels,
        [],
      ).map((cue) => cue.songId),
    ).toEqual([1, 2]);
  });
  it.each([
    { slots: [], artistSeparation: 0 },
    {
      slots: [{ labelId: 'hits', count: '2', clockOffsetSeconds: 0 }],
      artistSeparation: 0,
    },
    {
      slots: [{ labelId: 'hits', count: 121, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
    },
    { slots: [{ labelId: 'hits', count: 1 }], artistSeparation: 0 },
    {
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: -1,
    },
    {
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 0,
    },
    {
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 241,
    },
    {
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 1.5,
    },
    {
      slots: [
        { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
        { labelId: 'hits', count: 1, clockOffsetSeconds: -1 },
      ],
      artistSeparation: 0,
    },
  ])('rejects invalid rules without creating a partial log: %j', (rules) => {
    expect(() => parseRadioLogRules(rules)).toThrow();
  });
  it('accepts the artist window bounds and leaves it off when unset', () => {
    const slots = [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }];
    expect(
      parseRadioLogRules({ slots, artistSeparation: 0, artistWindowMinutes: 1 })
        .artistWindowMinutes,
    ).toBe(1);
    expect(
      parseRadioLogRules({
        slots,
        artistSeparation: 0,
        artistWindowMinutes: 240,
      }).artistWindowMinutes,
    ).toBe(240);
    expect(
      parseRadioLogRules({ slots, artistSeparation: 0 }).artistWindowMinutes,
    ).toBeUndefined();
  });
  it('blocks the same artist under N minutes across the hour line and allows exactly N', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });
    const pool = [song(1, 'A'), song(2, 'B')];
    // A play 299 s before the block start is under 5 minutes: A is skipped for B.
    expect(
      generateRadioLog(
        rules,
        pool,
        labels,
        [],
        [{ artist: ' a ', startSeconds: -299 }],
      ).map((cue) => cue.songId),
    ).toEqual([2]);
    // A play exactly 300 s before is 5 minutes: A is allowed, with no broken rule.
    const exact = generateRadioLog(
      rules,
      pool,
      labels,
      [],
      [{ artist: 'a', startSeconds: -300 }],
    );
    expect(exact.map((cue) => cue.songId)).toEqual([1]);
    expect(exact[0]).not.toHaveProperty('brokenRule');
  });
  it('blocks a repeat inside the log when its start is under N minutes after the earlier play', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 2, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });
    // The first song runs 3 minutes, so the second pick starts at 180 s: A (id 2) is blocked, B (id 3) is placed.
    const cues = generateRadioLog(
      rules,
      [song(1, 'A'), song(2, 'A'), song(3, 'B')],
      labels,
      [],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1, 3]);
  });
  it('counts an earlier selected play at the same start time as an artist-window conflict', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 2, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });
    const cues = generateRadioLog(
      rules,
      [
        { ...song(1, 'A'), durationMs: 0 },
        { ...song(2, 'A'), durationMs: 0 },
      ],
      labels,
      [],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1, 2]);
    expect(cues.map((cue) => cue.brokenRule)).toEqual([
      undefined,
      'artistWindow',
    ]);
  });
  it('does not block a candidate because the same artist has a later play', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A')],
      labels,
      [],
      [{ artist: 'A', startSeconds: 1 }],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1]);
    expect(cues[0]).not.toHaveProperty('brokenRule');
  });
  it('relaxes the window before the count rule and records artistWindow', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A')],
      labels,
      [],
      [{ artist: 'A', startSeconds: -60 }],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1]);
    expect(cues[0].brokenRule).toBe('artistWindow');
  });
  it('relaxes the count rule after the window and records artistSeparation', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
        { labelId: 'gold', count: 1 },
      ],
      artistSeparation: 1,
      artistWindowMinutes: 5,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A', ['hits', 'gold']), song(2, 'A', ['gold'])],
      labels,
      [],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1, 2]);
    expect(cues[1].brokenRule).toBe('artistSeparation');
  });
  it('ignores prior plays and null durations when the window is unset', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
    });
    const cues = generateRadioLog(
      rules,
      [{ ...song(1, 'A'), durationMs: null }],
      labels,
      [],
      [{ artist: 'A', startSeconds: -60 }],
    );
    expect(cues.map((cue) => cue.songId)).toEqual([1]);
    expect(cues[0]).not.toHaveProperty('brokenRule');
  });
  it('leaves null-duration songs out when the window is set and names them in the exhaustion error', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 1, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });
    expect(() =>
      generateRadioLog(
        rules,
        [
          { ...song(1, 'A'), durationMs: null },
          { ...song(2, 'B'), durationMs: null },
        ],
        labels,
        [],
      ),
    ).toThrow('2 song(s) with no duration were excluded by the artist window');
    expect(
      generateRadioLog(
        rules,
        [{ ...song(1, 'A'), durationMs: null }, song(2, 'B')],
        labels,
        [],
      ).map((cue) => cue.songId),
    ).toEqual([2]);
  });
  it('still throws when the pool is exhausted with no relaxable rule left', () => {
    const rules = parseRadioLogRules({
      slots: [{ labelId: 'hits', count: 2, clockOffsetSeconds: 0 }],
      artistSeparation: 0,
    });
    expect(() => generateRadioLog(rules, [song(1, 'A')], labels, [])).toThrow(
      'not enough eligible songs',
    );
  });
  it('reports a deleted tag explicitly', () => {
    expect(() =>
      generateRadioLog(
        {
          slots: [{ labelId: 'gone', count: 1, clockOffsetSeconds: 0 }],
          artistSeparation: 0,
        },
        [],
        labels,
        [],
      ),
    ).toThrow('tag no longer exists');
  });
  it('emits the same full cue output for a song-only clock: the offset only on block starts', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'hits', count: 2, clockOffsetSeconds: 0 },
        { labelId: 'gold', count: 1, clockOffsetSeconds: 1800 },
      ],
      artistSeparation: 1,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A'), song(2, 'B'), song(3, 'C', ['gold'])],
      labels,
      [1],
    );
    expect(cues).toStrictEqual([
      {
        id: expect.any(String),
        kind: 'playSong',
        songId: 2,
        clockOffsetSeconds: 0,
      },
      { id: expect.any(String), kind: 'playSong', songId: 1 },
      {
        id: expect.any(String),
        kind: 'playSong',
        songId: 3,
        clockOffsetSeconds: 1800,
      },
    ]);
  });
  it('emits an instant cue at each fixed offset, with no tag lookup and instantId only when set', () => {
    const rules = parseRadioLogRules({
      slots: [
        { kind: 'instant', clockOffsetSeconds: 0 },
        { kind: 'instant', clockOffsetSeconds: 3600, instantId: 7 },
      ],
      artistSeparation: 0,
    });
    expect(generateRadioLog(rules, [], [], [])).toStrictEqual([
      { id: expect.any(String), kind: 'instant', clockOffsetSeconds: 0 },
      {
        id: expect.any(String),
        kind: 'instant',
        clockOffsetSeconds: 3600,
        instantId: 7,
      },
    ]);
  });
  it('uses a fixed instant offset as the timeline cursor for the next song', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
        { kind: 'instant', clockOffsetSeconds: 600 },
        { labelId: 'hits', count: 1 },
      ],
      artistSeparation: 0,
      artistWindowMinutes: 5,
    });

    const cues = generateRadioLog(
      rules,
      [song(1, 'A'), song(2, 'A')],
      labels,
      [],
    );

    expect(cues.map((cue) => cue.kind)).toEqual([
      'playSong',
      'instant',
      'playSong',
    ]);
    expect(cues[2]).not.toHaveProperty('brokenRule');
  });
  it('starts a hardTime block at its fixed offset and leaves its later songs unfixed', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'gold', count: 1, clockOffsetSeconds: 0 },
        {
          kind: 'hardTime',
          labelId: 'hits',
          count: 2,
          clockOffsetSeconds: 600,
        },
      ],
      artistSeparation: 0,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A'), song(2, 'B'), song(3, 'C', ['gold'])],
      labels,
      [],
    );
    expect(cues).toStrictEqual([
      {
        id: expect.any(String),
        kind: 'playSong',
        songId: 3,
        clockOffsetSeconds: 0,
      },
      {
        id: expect.any(String),
        kind: 'playSong',
        songId: 1,
        clockOffsetSeconds: 600,
      },
      { id: expect.any(String), kind: 'playSong', songId: 2 },
    ]);
    expect(() =>
      generateRadioLog(
        {
          slots: [
            {
              kind: 'hardTime',
              labelId: 'gone',
              count: 1,
              clockOffsetSeconds: 0,
            },
          ],
          artistSeparation: 0,
        },
        [],
        labels,
        [],
      ),
    ).toThrow('tag no longer exists');
  });
  it('reserves a break: it emits no cue and the next slot keeps its own offset', () => {
    const rules = parseRadioLogRules({
      slots: [
        { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
        { kind: 'break', clockOffsetSeconds: 1800, labelId: 'hits', count: 4 },
        { labelId: 'gold', count: 1, clockOffsetSeconds: 3600 },
      ],
      artistSeparation: 0,
    });
    const cues = generateRadioLog(
      rules,
      [song(1, 'A'), song(3, 'C', ['gold'])],
      labels,
      [],
    );
    expect(cues).toStrictEqual([
      {
        id: expect.any(String),
        kind: 'playSong',
        songId: 1,
        clockOffsetSeconds: 0,
      },
      {
        id: expect.any(String),
        kind: 'playSong',
        songId: 3,
        clockOffsetSeconds: 3600,
      },
    ]);
  });
  it('accepts each slot kind and keeps an absent kind as a song slot', () => {
    expect(
      parseRadioLogRules({
        slots: [
          { kind: 'song', labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
          {
            kind: 'hardTime',
            labelId: 'hits',
            count: 1,
            clockOffsetSeconds: 60,
          },
          { kind: 'instant', clockOffsetSeconds: 120, instantId: 3 },
          { kind: 'break', clockOffsetSeconds: 180 },
          { labelId: 'gold', count: 1 },
        ],
        artistSeparation: 0,
      }).slots.map((slot) => slot.kind),
    ).toEqual(['song', 'hardTime', 'instant', 'break', undefined]);
  });
  it.each<[unknown, string]>([
    [
      {
        slots: [
          { labelId: 'hits', count: 1, clockOffsetSeconds: 0, kind: null },
        ],
        artistSeparation: 0,
      },
      'Block 1: kind must be song, hardTime, instant or break',
    ],
    [
      {
        slots: [{ kind: 'bogus', clockOffsetSeconds: 0 }],
        artistSeparation: 0,
      },
      'Block 1: kind must be song, hardTime, instant or break',
    ],
    [
      { slots: [null], artistSeparation: 0 },
      'Block 1: choose a tag and 1-120 songs',
    ],
    [
      {
        slots: [{ kind: 'hardTime', labelId: 'hits', count: 1 }],
        artistSeparation: 0,
      },
      'Block 1: an instant, hardTime or break slot needs a fixed offset',
    ],
    [
      {
        slots: [
          { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
          { kind: 'instant' },
        ],
        artistSeparation: 0,
      },
      'Block 2: an instant, hardTime or break slot needs a fixed offset',
    ],
    [
      { slots: [{ kind: 'break' }], artistSeparation: 0 },
      'Block 1: an instant, hardTime or break slot needs a fixed offset',
    ],
    [
      {
        slots: [{ kind: 'hardTime', clockOffsetSeconds: 0 }],
        artistSeparation: 0,
      },
      'Block 1: choose a tag and 1-120 songs',
    ],
    [
      {
        slots: [
          {
            kind: 'hardTime',
            labelId: 'hits',
            count: 1,
            clockOffsetSeconds: '60',
          },
        ],
        artistSeparation: 0,
      },
      'Fixed starts must increase from the block start',
    ],
    [
      {
        slots: [
          { labelId: 'hits', count: 1, clockOffsetSeconds: 0 },
          { kind: 'break', clockOffsetSeconds: 1800 },
          { kind: 'instant', clockOffsetSeconds: 1200 },
        ],
        artistSeparation: 0,
      },
      'Fixed starts must increase from the block start',
    ],
    [
      {
        slots: [{ kind: 'instant', clockOffsetSeconds: 0, instantId: 0 }],
        artistSeparation: 0,
      },
      'Block 1: instantId must be a positive integer',
    ],
    [
      {
        slots: [{ kind: 'instant', clockOffsetSeconds: 0, instantId: '7' }],
        artistSeparation: 0,
      },
      'Block 1: instantId must be a positive integer',
    ],
    [
      {
        slots: [{ kind: 'instant', clockOffsetSeconds: 0, instantId: 1.5 }],
        artistSeparation: 0,
      },
      'Block 1: instantId must be a positive integer',
    ],
  ])('refuses the slot with an explicit message: %j', (rules, message) => {
    expect(() => parseRadioLogRules(rules)).toThrow(message);
  });
});
