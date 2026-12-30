import { useProgramWidgets, type WebrtcCredentials } from '../program/sceneLibrary';
import { apiUrl } from '../utils/apiBaseUrl';
import { noteRendererKeyAnswer, pageRendererKey } from '../utils/rendererKey';

/**
 * Reads the renderer key from the URL fragment (or the session) and asks the API for a room token
 * for this program. The brand package's component only joins the room with what this returns.
 */
async function requestRoomCredentials(programId: string): Promise<WebrtcCredentials> {
  const rendererKey = pageRendererKey();
  if (!rendererKey) throw new Error('Renderer source credential is missing.');
  const response = await fetch(apiUrl('/webrtc/renderer-source-token'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Renderer-Key': rendererKey,
    },
    body: JSON.stringify({ programId }),
  });
  noteRendererKeyAnswer(response.status);
  if (!response.ok) throw new Error(`Guest source authorization failed (${response.status}).`);
  return (await response.json()) as WebrtcCredentials;
}

const credentialsByProgram = new Map<string, () => Promise<WebrtcCredentials>>();
/** The program's room credentials, as one stable function per program. */
export function roomCredentialsOf(programId: string): () => Promise<WebrtcCredentials> {
  let known = credentialsByProgram.get(programId);
  if (!known) {
    known = () => requestRoomCredentials(programId);
    credentialsByProgram.set(programId, known);
  }
  return known;
}

/** One guest slot, or one external source, of the program's WebRTC room, authorized through the API. */
export function WebrtcGuestSource({
  programId,
  ...display
}: {
  programId: string;
  slotNumber?: unknown;
  participantIdentity?: string;
  objectFit?: unknown;
  channelGain?: unknown;
  pan?: unknown;
  showStatus?: unknown;
  suppressAudio?: boolean;
  /** Shows this one share of the slot's guest instead of the guest. Giorgia's own; Brokaw shows no screens. */
  screenTrack?: string;
  onScreenLive?: (live: boolean) => void;
}) {
  const { WebrtcGuestSource: BrandWebrtcGuestSource } = useProgramWidgets();
  // One reference per program for the whole page: the brand package keeps one room open per reference, so every
  // scene's guests come from the same connection, already received when the scene goes on air.
  const getCredentials = roomCredentialsOf(programId);
  return <BrandWebrtcGuestSource getCredentials={getCredentials} {...display} />;
}
