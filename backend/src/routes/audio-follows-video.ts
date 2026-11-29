/**
 * Audio follows video (gaulatti/alcantara#904, calls #7). While a source's `audioFollowsVideo` is on, its audio fields
 * move with its video fields: Preview audio follows Preview video, and Program audio follows Program video. Turning the
 * flag on brings both in line at once. Turning it off leaves the fields as they are. The rule is applied in the routes
 * service, so the API, MCP and the UI all get it.
 */

export interface AudioRoute {
  previewVideo: boolean;
  previewAudio: boolean;
  programVideo: boolean;
  programAudio: boolean;
  audioFollowsVideo: boolean;
}

/** The fields to write for a PATCH: the requested changes, plus any audio the flag moves with them. */
export function withAudioFollowsVideo(
  current: AudioRoute,
  changes: Partial<AudioRoute>,
): Partial<AudioRoute> {
  const merged = { ...current, ...changes };
  const out: Partial<AudioRoute> = { ...changes };
  if (!merged.audioFollowsVideo) return out;
  const turnedOn = changes.audioFollowsVideo === true;
  if (turnedOn || 'previewVideo' in changes)
    out.previewAudio = merged.previewVideo;
  if (turnedOn || 'programVideo' in changes)
    out.programAudio = merged.programVideo;
  return out;
}

/**
 * What a TAKE puts on Program for one source: its Preview video, and its audio. While audio follows video, the audio is
 * the Preview video, so a picture taken to Program brings its sound with it. A source with no row takes nothing.
 */
export function programOnTake(row: AudioRoute | undefined): {
  programVideo: boolean;
  programAudio: boolean;
} {
  const programVideo = row?.previewVideo ?? false;
  const programAudio = row?.audioFollowsVideo
    ? programVideo
    : (row?.previewAudio ?? false);
  return { programVideo, programAudio };
}
