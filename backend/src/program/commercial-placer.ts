/**
 * Fills commercial breaks from active campaigns (gaulatti/alcantara#922). Pure: the caller reads the breaks, campaigns
 * and the day's placements from the database and writes the returned placements back.
 *
 * Rules:
 * - Separation: two advertisers of the same category never share a break. An advertiser may place several spots in one.
 * - Daily cap: a campaign that has reached its `spotsPerDay` (counting `placedToday` and what this run places) is skipped.
 * - A campaign is placed at most once per break, and only on a day inside its flight dates.
 */

export interface PlacerSpot {
  id: number;
  durationSeconds: number;
}

export interface PlacerCampaign {
  id: number;
  advertiserId: number;
  /** The advertiser's competitive category: the separation key. */
  category: string;
  enabled: boolean;
  /** Flight dates as `YYYY-MM-DD` calendar days, inclusive. */
  startDate: string;
  endDate: string;
  /** Campaign.daypart label; null means any break. */
  daypart?: string | null;
  spotsPerDay: number;
  spots: PlacerSpot[];
}

export interface PlacerBreak {
  id: number;
  startsAt: Date;
  durationSeconds: number;
  /** Daypart label assigned to this break; omitted when the break is not daypart-bound. */
  daypart?: string | null;
}

/** A placement already persisted in a break being filled. */
export interface ExistingCommercialPlacement {
  breakId: number;
  position: number;
  campaignId: number;
  advertiserId: number;
  category: string;
  durationSeconds: number;
}

export interface CommercialPlacement {
  breakId: number;
  position: number;
  campaignId: number;
  spotId: number;
}

export interface PlaceCommercialBreaksInput {
  /** The day being scheduled, as `YYYY-MM-DD`. */
  day: string;
  breaks: PlacerBreak[];
  campaigns: PlacerCampaign[];
  /** Spots already placed on `day`, per campaign id (counted against the daily cap). */
  placedToday?: ReadonlyMap<number, number>;
  /** Placements already in the supplied breaks. They also count toward the day's campaign caps. */
  existingPlacements?: readonly ExistingCommercialPlacement[];
}

function isActiveOn(campaign: PlacerCampaign, day: string): boolean {
  return (
    campaign.enabled &&
    campaign.startDate <= day &&
    day <= campaign.endDate &&
    campaign.spots.length > 0
  );
}

function isEligibleForBreak(
  campaign: PlacerCampaign,
  day: string,
  breakDaypart: string | null | undefined,
): boolean {
  return (
    isActiveOn(campaign, day) &&
    (campaign.daypart == null || campaign.daypart === breakDaypart)
  );
}

/**
 * The placements for the given breaks, in break order (by start time, then id). Deterministic: among eligible campaigns
 * the one with the fewest spots placed so far today goes first, then the lower campaign id; a campaign's first spot that
 * fits the remaining break time is used.
 */
export function placeCommercialBreaks(
  input: PlaceCommercialBreaksInput,
): CommercialPlacement[] {
  const placedCount = new Map<number, number>(input.placedToday ?? []);
  const existingByBreak = new Map<number, ExistingCommercialPlacement[]>();
  const existingCampaignCounts = new Map<number, number>();
  for (const existing of input.existingPlacements ?? []) {
    const list = existingByBreak.get(existing.breakId) ?? [];
    list.push(existing);
    existingByBreak.set(existing.breakId, list);
    existingCampaignCounts.set(
      existing.campaignId,
      (existingCampaignCounts.get(existing.campaignId) ?? 0) + 1,
    );
  }
  for (const [campaignId, count] of existingCampaignCounts) {
    placedCount.set(
      campaignId,
      Math.max(placedCount.get(campaignId) ?? 0, count),
    );
  }
  const placed = (campaignId: number): number =>
    placedCount.get(campaignId) ?? 0;

  const breaks = [...input.breaks].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.id - b.id,
  );

  const placements: CommercialPlacement[] = [];

  for (const slot of breaks) {
    const prior = [...(existingByBreak.get(slot.id) ?? [])].sort(
      (a, b) => a.position - b.position,
    );
    let remaining =
      slot.durationSeconds -
      prior.reduce((sum, item) => sum + item.durationSeconds, 0);
    let position = prior.reduce(
      (max, item) => Math.max(max, item.position + 1),
      0,
    );
    const categoryAdvertiser = new Map<string, number>();
    const inBreak = new Set<number>();
    for (const item of prior) {
      const advertiser = categoryAdvertiser.get(item.category);
      if (advertiser !== undefined && advertiser !== item.advertiserId) {
        // Existing conflict means no new placements can safely be added to this break.
        remaining = 0;
      }
      categoryAdvertiser.set(item.category, item.advertiserId);
      inBreak.add(item.campaignId);
    }
    if (remaining <= 0) continue;
    const eligible = input.campaigns.filter((campaign) =>
      isEligibleForBreak(campaign, input.day, slot.daypart),
    );

    for (;;) {
      const candidates = eligible
        .filter((campaign) => {
          if (inBreak.has(campaign.id)) return false;
          if (placed(campaign.id) >= campaign.spotsPerDay) return false;
          const holder = categoryAdvertiser.get(campaign.category);
          return holder === undefined || holder === campaign.advertiserId;
        })
        .sort((a, b) => placed(a.id) - placed(b.id) || a.id - b.id);

      let chosen: { campaign: PlacerCampaign; spot: PlacerSpot } | null = null;
      for (const campaign of candidates) {
        const spot = campaign.spots.find(
          (candidate) => candidate.durationSeconds <= remaining,
        );
        if (spot) {
          chosen = { campaign, spot };
          break;
        }
      }
      if (!chosen) break;

      const { campaign, spot } = chosen;
      placements.push({
        breakId: slot.id,
        position,
        campaignId: campaign.id,
        spotId: spot.id,
      });
      position += 1;
      remaining -= spot.durationSeconds;
      placedCount.set(campaign.id, placed(campaign.id) + 1);
      inBreak.add(campaign.id);
      categoryAdvertiser.set(campaign.category, campaign.advertiserId);
    }
  }

  return placements;
}
