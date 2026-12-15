import {
  placeCommercialBreaks,
  type CommercialPlacement,
  type PlacerBreak,
  type PlacerCampaign,
} from './commercial-placer';

const DAY = '2026-12-12';

function campaign(
  id: number,
  overrides: Partial<PlacerCampaign> = {},
): PlacerCampaign {
  return {
    id,
    advertiserId: id,
    category: 'auto',
    enabled: true,
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    spotsPerDay: 10,
    spots: [{ id: id * 10, durationSeconds: 30 }],
    ...overrides,
  };
}

function breaks(count: number, durationSeconds = 60): PlacerBreak[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    startsAt: new Date(Date.UTC(2026, 11, 12, 8, index * 15)),
    durationSeconds,
  }));
}

function byBreak(placements: CommercialPlacement[]): Map<number, number[]> {
  const map = new Map<number, number[]>();
  for (const placement of placements) {
    const list = map.get(placement.breakId) ?? [];
    list.push(placement.campaignId);
    map.set(placement.breakId, list);
  }
  return map;
}

describe('placeCommercialBreaks (gaulatti/alcantara#922)', () => {
  it('never puts two advertisers of the same category in one break', () => {
    const campaigns = [
      campaign(1, { advertiserId: 1, category: 'auto' }),
      campaign(2, { advertiserId: 2, category: 'auto' }),
      campaign(3, { advertiserId: 3, category: 'beer' }),
      campaign(4, { advertiserId: 4, category: 'auto' }),
    ];

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(6, 120),
      campaigns,
    });

    expect(placements.length).toBeGreaterThan(0);
    const categoryOf = new Map(campaigns.map((c) => [c.id, c.category]));
    for (const [, campaignIds] of byBreak(placements)) {
      const categories = campaignIds.map((id) => categoryOf.get(id));
      const autoAdvertisers = new Set(
        campaignIds.filter((id) => categoryOf.get(id) === 'auto'),
      );
      expect(autoAdvertisers.size).toBeLessThanOrEqual(1);
      expect(categories.filter((c) => c === 'auto').length).toBeLessThanOrEqual(
        1,
      );
    }
  });

  it('does not place a campaign that has reached its daily cap', () => {
    const capped = campaign(1, { spotsPerDay: 2 });
    const open = campaign(2, { advertiserId: 2, category: 'beer' });

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(4),
      campaigns: [capped, open],
      placedToday: new Map([[1, 2]]),
    });

    expect(placements.some((p) => p.campaignId === 1)).toBe(false);
    expect(placements.some((p) => p.campaignId === 2)).toBe(true);
  });

  it('places a daypart campaign only in a matching break', () => {
    const morning = campaign(1, { daypart: 'morning' });
    const slots = breaks(2, 60).map((slot, index) => ({
      ...slot,
      daypart: index === 0 ? 'afternoon' : 'morning',
    }));

    expect(
      placeCommercialBreaks({ day: DAY, breaks: slots, campaigns: [morning] }),
    ).toEqual([{ breakId: 2, position: 0, campaignId: 1, spotId: 10 }]);
  });

  it('continues safely from existing break placements', () => {
    const competitor = campaign(1, { advertiserId: 1, category: 'auto' });
    const alternative = campaign(2, { advertiserId: 2, category: 'auto' });
    const otherCategory = campaign(3, { advertiserId: 3, category: 'travel' });
    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(1, 60),
      campaigns: [competitor, alternative, otherCategory],
      existingPlacements: [
        {
          breakId: 1,
          position: 0,
          campaignId: 1,
          advertiserId: 1,
          category: 'auto',
          durationSeconds: 30,
        },
      ],
    });

    expect(placements).toEqual([
      { breakId: 1, position: 1, campaignId: 3, spotId: 30 },
    ]);
  });

  it('adds nothing to a break whose existing placements already break separation', () => {
    const fresh = campaign(5, { advertiserId: 5, category: 'travel' });
    const existing = (
      breakId: number,
      position: number,
      campaignId: number,
      advertiserId: number,
    ) => ({
      breakId,
      position,
      campaignId,
      advertiserId,
      category: 'auto',
      durationSeconds: 15,
    });

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(2, 120),
      campaigns: [fresh],
      existingPlacements: [
        // Break 1: two auto advertisers already share it, so it stays untouched.
        existing(1, 0, 1, 1),
        existing(1, 1, 2, 2),
        // Break 2: one auto advertiser twice is no conflict, so it is still filled.
        existing(2, 0, 3, 3),
        existing(2, 1, 4, 3),
      ],
    });

    expect(placements).toEqual([
      { breakId: 2, position: 2, campaignId: 5, spotId: 50 },
    ]);
  });

  it('lets the advertiser already holding a category add another campaign', () => {
    const holder = campaign(1, { advertiserId: 7, category: 'auto' });
    const sameAdvertiser = campaign(2, { advertiserId: 7, category: 'auto' });

    expect(
      placeCommercialBreaks({
        day: DAY,
        breaks: breaks(1, 60),
        campaigns: [holder, sameAdvertiser],
      }),
    ).toEqual([
      { breakId: 1, position: 0, campaignId: 1, spotId: 10 },
      { breakId: 1, position: 1, campaignId: 2, spotId: 20 },
    ]);
  });

  it('stops a campaign at its cap across breaks in one run', () => {
    const limited = campaign(1, { spotsPerDay: 2 });

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(5),
      campaigns: [limited],
    });

    expect(placements.filter((p) => p.campaignId === 1)).toHaveLength(2);
  });

  it('skips campaigns outside their flight dates or disabled', () => {
    const ended = campaign(1, { endDate: '2026-12-10' });
    const notYet = campaign(2, { startDate: '2026-12-20' });
    const disabled = campaign(3, { enabled: false });
    const active = campaign(4, { advertiserId: 4, category: 'beer' });

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(2),
      campaigns: [ended, notYet, disabled, active],
    });

    expect(new Set(placements.map((p) => p.campaignId))).toEqual(new Set([4]));
  });

  it('places a campaign at most once per break and fills by position', () => {
    const solo = campaign(1, { spotsPerDay: 10 });

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: breaks(1, 120),
      campaigns: [solo],
    });

    expect(placements).toEqual([
      { breakId: 1, position: 0, campaignId: 1, spotId: 10 },
    ]);
  });

  it('fits spots to the remaining break time', () => {
    const long = campaign(1, {
      advertiserId: 1,
      category: 'auto',
      spots: [{ id: 11, durationSeconds: 90 }],
    });
    const short = campaign(2, {
      advertiserId: 2,
      category: 'beer',
      spots: [{ id: 21, durationSeconds: 30 }],
    });

    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: [{ id: 1, startsAt: new Date(0), durationSeconds: 60 }],
      campaigns: [long, short],
    });

    expect(placements).toEqual([
      { breakId: 1, position: 0, campaignId: 2, spotId: 21 },
    ]);
  });

  it('processes breaks with identical startsAt in ascending id order', () => {
    const placements = placeCommercialBreaks({
      day: DAY,
      breaks: [
        { id: 9, startsAt: new Date(0), durationSeconds: 60 },
        { id: 4, startsAt: new Date(0), durationSeconds: 60 },
      ],
      campaigns: [campaign(1, { spotsPerDay: 1 })],
    });

    expect(placements).toEqual([
      { breakId: 4, position: 0, campaignId: 1, spotId: 10 },
    ]);
  });

  it('places nothing without breaks or campaigns', () => {
    expect(
      placeCommercialBreaks({ day: DAY, breaks: [], campaigns: [campaign(1)] }),
    ).toEqual([]);
    expect(
      placeCommercialBreaks({ day: DAY, breaks: breaks(1), campaigns: [] }),
    ).toEqual([]);
  });
});
