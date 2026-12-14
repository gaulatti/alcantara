import {
  buildCommercialAffidavit,
  type AffidavitPlacement,
  type CommercialAsRunRecord,
} from './commercial-affidavit';

const at = (iso: string) => new Date(iso);

// An as-run fixture: campaign 1 has three spots, one missed; campaign 2 has one spot that aired.
const placements: AffidavitPlacement[] = [
  {
    placementId: 101,
    campaignId: 1,
    spotName: 'Spring sale 30s',
    durationSeconds: 30,
    scheduledAt: at('2026-12-12T08:00:00.000Z'),
  },
  {
    placementId: 102,
    campaignId: 1,
    spotName: 'Spring sale 30s',
    durationSeconds: 30,
    scheduledAt: at('2026-12-12T08:15:00.000Z'),
  },
  {
    placementId: 103,
    campaignId: 1,
    spotName: 'Spring sale 15s',
    durationSeconds: 15,
    scheduledAt: at('2026-12-12T09:00:00.000Z'),
  },
  {
    placementId: 201,
    campaignId: 2,
    spotName: 'Bakery 30s',
    durationSeconds: 30,
    scheduledAt: at('2026-12-12T08:15:00.000Z'),
  },
];

const asRun: CommercialAsRunRecord[] = [
  {
    state: 'instant.started',
    kind: 'spot',
    placementId: 101,
    at: at('2026-12-12T08:00:04.250Z'),
  },
  // 102 never started on air: no record, so it is missed.
  {
    state: 'instant.started',
    kind: 'spot',
    placementId: 103,
    at: at('2026-12-12T09:00:11.000Z'),
  },
  {
    state: 'instant.started',
    kind: 'spot',
    placementId: 201,
    at: at('2026-12-12T08:15:02.000Z'),
  },
];

describe('buildCommercialAffidavit (gaulatti/alcantara#922)', () => {
  it('lists every aired spot with its as-run time', () => {
    const affidavits = buildCommercialAffidavit(placements, asRun);

    const campaign1 = affidavits.find((a) => a.campaignId === 1);
    const aired1 = campaign1?.rows.filter((row) => row.status === 'aired');
    expect(aired1).toEqual([
      {
        date: '2026-12-12',
        time: '08:00:04',
        spot: 'Spring sale 30s',
        durationSeconds: 30,
        status: 'aired',
        airedAt: at('2026-12-12T08:00:04.250Z'),
        scheduledAt: at('2026-12-12T08:00:00.000Z'),
      },
      {
        date: '2026-12-12',
        time: '09:00:11',
        spot: 'Spring sale 15s',
        durationSeconds: 15,
        status: 'aired',
        airedAt: at('2026-12-12T09:00:11.000Z'),
        scheduledAt: at('2026-12-12T09:00:00.000Z'),
      },
    ]);

    const campaign2 = affidavits.find((a) => a.campaignId === 2);
    expect(campaign2?.rows).toEqual([
      expect.objectContaining({
        date: '2026-12-12',
        time: '08:15:02',
        spot: 'Bakery 30s',
        status: 'aired',
        airedAt: at('2026-12-12T08:15:02.000Z'),
      }),
    ]);
  });

  it('lists a missed spot with missed status and no as-run time', () => {
    const affidavits = buildCommercialAffidavit(placements, asRun);
    const missed = affidavits
      .find((a) => a.campaignId === 1)
      ?.rows.filter((row) => row.status === 'missed');

    expect(missed).toEqual([
      {
        date: '2026-12-12',
        time: '08:15:00',
        spot: 'Spring sale 30s',
        durationSeconds: 30,
        status: 'missed',
        airedAt: null,
        scheduledAt: at('2026-12-12T08:15:00.000Z'),
      },
    ]);
  });

  it('returns one row per placement, grouped by campaign in time order', () => {
    const affidavits = buildCommercialAffidavit(placements, asRun);

    expect(affidavits.map((a) => a.campaignId)).toEqual([1, 2]);
    expect(affidavits[0].rows).toHaveLength(3);
    expect(affidavits[0].rows.map((row) => row.time)).toEqual([
      '08:00:04',
      '08:15:00',
      '09:00:11',
    ]);
  });

  it('uses the earliest as-run time when a spot has several started records', () => {
    const affidavits = buildCommercialAffidavit(placements, [
      ...asRun,
      {
        state: 'instant.started',
        kind: 'spot',
        placementId: 101,
        at: at('2026-12-12T08:00:30.000Z'),
      },
    ]);

    const row = affidavits[0].rows.find(
      (r) => r.spot === 'Spring sale 30s' && r.status === 'aired',
    );
    expect(row?.time).toBe('08:00:04');
  });

  it('ignores as-run records that are not spot starts', () => {
    const records = [
      {
        state: 'instant.started',
        kind: 'song',
        placementId: 102,
        at: at('2026-12-12T08:15:01.000Z'),
      },
    ] as unknown as CommercialAsRunRecord[];

    // Only the `song` record exists, so 102 (which it names) is not aired: every campaign-1 spot is missed.
    const rows = buildCommercialAffidavit(placements, records).find(
      (a) => a.campaignId === 1,
    )?.rows;

    expect(rows).toHaveLength(3);
    expect(rows?.every((row) => row.status === 'missed')).toBe(true);
  });

  it('returns no campaigns for no placements', () => {
    expect(buildCommercialAffidavit([], asRun)).toEqual([]);
  });

  it('keeps campaign groups and their rows ordered regardless of placement order', () => {
    expect(buildCommercialAffidavit([...placements].reverse(), asRun)).toEqual(
      buildCommercialAffidavit(placements, asRun),
    );
  });
});
