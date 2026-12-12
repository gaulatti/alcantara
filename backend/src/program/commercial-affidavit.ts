/**
 * Per-campaign affidavit rows for commercial spots (gaulatti/alcantara#922). Pure: the caller loads the placements and the
 * as-run records; rendering and transport are not here.
 */

export interface AffidavitPlacement {
  placementId: number;
  campaignId: number;
  spotName: string;
  durationSeconds: number;
  /** When the break the spot was scheduled in starts. */
  scheduledAt: Date;
}

/**
 * An as-run record of a commercial spot: a spot of kind `spot` that started on air (`instant.started`) at `at`.
 */
export interface CommercialAsRunRecord {
  state: 'instant.started';
  kind: 'spot';
  placementId: number;
  at: Date;
}

export interface AffidavitRow {
  /** Calendar day (UTC, `YYYY-MM-DD`) of `time`. */
  date: string;
  /** `HH:MM:SS` (UTC): the as-run time when aired; the scheduled break start when missed. */
  time: string;
  spot: string;
  durationSeconds: number;
  status: 'aired' | 'missed';
  /** The as-run time of an aired spot; null when missed. */
  airedAt: Date | null;
  scheduledAt: Date;
}

export interface CampaignAffidavit {
  campaignId: number;
  rows: AffidavitRow[];
}

function formatDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function formatTime(at: Date): string {
  return at.toISOString().slice(11, 19);
}

/**
 * One row per placement: `aired` with its earliest as-run time when a matching spot record exists, otherwise `missed`.
 * Rows are grouped by campaign (campaigns in ascending id) and ordered by time within each campaign.
 */
export function buildCommercialAffidavit(
  placements: readonly AffidavitPlacement[],
  asRun: readonly CommercialAsRunRecord[],
): CampaignAffidavit[] {
  const airedAt = new Map<number, Date>();
  for (const record of asRun) {
    if (record.kind !== 'spot' || record.state !== 'instant.started') continue;
    const earlier = airedAt.get(record.placementId);
    if (!earlier || record.at.getTime() < earlier.getTime()) {
      airedAt.set(record.placementId, record.at);
    }
  }

  const byCampaign = new Map<number, AffidavitRow[]>();
  for (const placement of placements) {
    const aired = airedAt.get(placement.placementId) ?? null;
    const time = aired ?? placement.scheduledAt;
    const row: AffidavitRow = {
      date: formatDate(time),
      time: formatTime(time),
      spot: placement.spotName,
      durationSeconds: placement.durationSeconds,
      status: aired ? 'aired' : 'missed',
      airedAt: aired,
      scheduledAt: placement.scheduledAt,
    };
    const rows = byCampaign.get(placement.campaignId) ?? [];
    rows.push(row);
    byCampaign.set(placement.campaignId, rows);
  }

  return [...byCampaign.keys()]
    .sort((a, b) => a - b)
    .map((campaignId) => ({
      campaignId,
      rows: (byCampaign.get(campaignId) ?? []).sort((a, b) =>
        (a.date + a.time).localeCompare(b.date + b.time),
      ),
    }));
}
