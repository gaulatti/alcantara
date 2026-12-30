import { TooltipButton } from "../components/BleeckerButtons";
import { Button, Checkbox, Field, Select, StatusBadge } from '@gaulatti/bleecker';
import { Camera, CameraOff, CheckCircle2, Headphones, Mic, MicOff, MonitorUp, MonitorX, PhoneOff, Radio, Volume2 } from 'lucide-react';
import { ConnectionState, DisconnectReason, Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication } from 'livekit-client';
import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router';
import { isDrop, reportJoinFailure, roomIcePath } from '../utils/callTelemetry';
import { programBrand } from '../program/programBrand';
import { isProgramFeed, preferredProgramFeed } from '../utils/programFeed';
import { apiUrl } from '../utils/apiBaseUrl';
import { GuestChat } from '../components/call-chat/GuestChat';
import { mediaErrorHelp, type MediaHelp } from '../utils/guestMediaHelp';
import { GUEST_RETURN_COPY, RETURN_STALL_MS, guestReturnState, returnFeedHealthFor } from '../components/guest/guestReturnCopy';
import { GuestOnAirState, guestOnAirBannerVisible, type GuestCue } from '../components/guest/GuestOnAirState';
import { GuestSongProgress } from '../components/guest/GuestSongProgress';
import { GuestPeers, type GuestPeer } from '../components/guest/GuestPeers';
import { GuestSharedScreen, ScreenAirBadge, type SharedScreen } from '../components/guest/GuestSharedScreen';
import { tr } from '../components/guest/guestI18n';
import { GuestReturnLevel } from '../components/guest/GuestReturnLevel';
import { createReturnLevel, levelOfAmplitude, type ReturnLevel } from '../components/guest/returnLevel';
import { GuestLevelMeter } from '../components/guest/GuestLevelMeter';
import type { Route } from './+types/guest';

type GuestStatus = 'preflight' | 'ready' | 'joining' | 'waiting' | 'live' | 'reconnecting' | 'left' | 'ended' | 'error';
type DirectorCommand = {
  id: string;
  type: 'media' | 'cue' | 'message' | 'return';
  device?: 'camera' | 'microphone';
  enabled?: boolean;
  cue?: string;
  text?: string;
  returnVideo?: string;
  returnAudioBus?: string;
};

/** A computer's browser with a screen picker. Phones have none, or one that always refuses. */
function screenShareSupported() {
  return typeof navigator.mediaDevices?.getDisplayMedia === 'function' && !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
}

export function meta({}: Route.MetaArgs) {
  return [{ title: 'Guest Call - Alcántara' }];
}

async function responseError(response: Response) {
  const body = await response.text();
  try {
    const parsed = JSON.parse(body) as { message?: string };
    return parsed.message || body;
  } catch {
    return body || `Request failed (${response.status})`;
  }
}

// How often the page asks the studio for its own on-air state while in the call.
const ON_AIR_POLL_MS = 2_500;
// The studio stores a cue just after it sends it: a read this soon after a cue message could answer the old one.
const CUE_SETTLE_MS = 2_000;
const NAME_NOT_CHANGED = 'Your name could not be changed. Try again.';
const INVITATION_CLOSED_HINT = 'Ask the studio for a new link.';
const IN_USE_ELSEWHERE = 'This invitation is already in use in another window. Try again in a minute.';
const STUDIO_NOT_READY = 'The studio is not ready for guests yet. Try again in a minute.';
const STUDIO_UNREACHABLE = 'The studio could not be reached. Check your connection and try again.';
const CONNECT_FAILED = 'Could not connect to the studio. Check your Wi-Fi or mobile data, then try again.';
const DROPPED = 'Your connection to the studio dropped. Check your Wi-Fi or mobile data, then rejoin.';
// The studio removed this guest from the room: not a network drop, and the same link can join again.
const REMOVED = 'The studio removed you from the call. You can rejoin with the same link.';
// A phone that slept or switched apps past the reconnect window: nobody ended the call, and saying so would be untrue.
const AWAY_TOO_LONG = 'You were away too long, so the studio let go of the call. Rejoin to come back.';

export default function GuestRoute() {
  // The private link carries the invitation's token (/guest/<token>); a custom link carries its slug (/join/<slug>).
  const { invitation = '', slug = '' } = useParams();
  const link = invitation || { slug };
  const previewRef = useRef<HTMLVideoElement | null>(null);
  const returnVideoRef = useRef<HTMLVideoElement | null>(null);
  const returnAudioRef = useRef<HTMLAudioElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const roomRef = useRef<Room | null>(null);
  const sessionTokenRef = useRef('');
  const heartbeatRef = useRef<number | null>(null);
  // Set while the guest waits to be admitted: the heartbeat then watches for the answer.
  const waitingRef = useRef(false);
  // The heartbeat rejoins on admission through this, so it uses the camera and microphone choices as they are then.
  const joinRef = useRef<() => Promise<void>>(async () => {});
  // Set at each join until a heartbeat has told the studio, so one join is counted once.
  const announceJoinRef = useRef(false);
  // A lost call is reported by the next heartbeat that gets through.
  const pendingDropRef = useRef(false);
  // When the studio last heard from this page, and how long it keeps a silent session.
  const lastHeardRef = useRef(0);
  const reconnectWindowRef = useRef(60_000);
  const [status, setStatus] = useState<GuestStatus>('preflight');
  const [error, setError] = useState('');
  // The plain-words help for a refused camera or microphone, and the attempt number that re-runs the preflight.
  const [mediaHelp, setMediaHelp] = useState<MediaHelp | null>(null);
  const [preflightAttempt, setPreflightAttempt] = useState(0);
  // Set when the page itself ends the call (leave, or a revoked session), so the disconnect is not reported as a drop.
  const intentionalEndRef = useRef(false);
  // Set when the page unmounts: a late heartbeat answer or disconnect must not set state or touch the timers after teardown.
  const unmountedRef = useRef(false);
  // Set when the studio removes this guest, so the disconnect that follows is reported as a removal, not a drop.
  const removedRef = useRef(false);
  // The join was refused (401/403): the invitation is closed, so a rejoin cannot succeed (gaulatti/alcantara#353).
  const [invitationClosed, setInvitationClosed] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(true);
  const [microphoneEnabled, setMicrophoneEnabled] = useState(true);
  const [headphonesConfirmed, setHeadphonesConfirmed] = useState(false);
  const [speakerChecked, setSpeakerChecked] = useState(false);
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  // Where the guest hears the call. Empty on a browser that cannot choose (Safari): the system output is used.
  const [speakers, setSpeakers] = useState<MediaDeviceInfo[]>([]);
  const [speakerId, setSpeakerId] = useState('');
  const [cameraId, setCameraId] = useState('');
  const [microphoneId, setMicrophoneId] = useState('');
  const [network, setNetwork] = useState('Checking network…');
  const [quality, setQuality] = useState('unknown');
  const [returnFeed, setReturnFeed] = useState(false);
  // How loud the studio sound (the music) is in this guest's own ears. It changes nothing on air.
  const [musicLevel, setMusicLevel] = useState(1);
  // Whether the studio sound stays in this guest's ears while they are on air. Off unless they ask: on air it carries
  // everyone's voice a few seconds late.
  const [musicOnAir, setMusicOnAir] = useState(false);
  const sendMusicLevel = (level: number, onAir = musicOnAir) => {
    const room = roomRef.current;
    if (room?.state !== ConnectionState.Connected) return;
    void room.localParticipant
      .publishData(new TextEncoder().encode(JSON.stringify({ level, onAir })), { reliable: true, topic: 'alcantara-guest-return-level' })
      .catch(() => undefined);
  };
  // A return that comes back (a rejoin, a new router) starts at full level, so the chosen level is sent again.
  useEffect(() => {
    if (returnFeed && (musicLevel !== 1 || musicOnAir)) sendMusicLevel(musicLevel);
  }, [returnFeed]);
  // The other guests' cameras, shown beside the program picture.
  const [peers, setPeers] = useState<GuestPeer[]>([]);
  // What the other callers share of their computers: seen by everyone in the call, on air or not.
  const [sharedScreens, setSharedScreens] = useState<SharedScreen[]>([]);
  // The share viewers see now, by its track, as the studio last answered; and this guest's own share's track.
  const [screenOnAir, setScreenOnAir] = useState<string | null>(null);
  const [ownShare, setOwnShare] = useState<string | null>(null);
  const [canShare, setCanShare] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [shareHelp, setShareHelp] = useState('');
  // LiveKit says whether a recorder is in the room the guest is in (gaulatti/alcantara#897).
  const [recording, setRecording] = useState(false);
  // Whether the guest has heard the studio's return on this call: it tells "connecting" from "dropped".
  const [returnEverPlayed, setReturnEverPlayed] = useState(false);
  // True once the return has been missing for RETURN_STALL_MS on air: the guest is then told it is not reaching them.
  const [returnStalled, setReturnStalled] = useState(false);
  // The return audio that is playing, read for the level meter.
  const returnLevelTrack = useRef<MediaStreamTrack | undefined>(undefined);
  const returnLevelMeter = useRef<ReturnLevel | null>(null);
  useEffect(() => () => returnLevelMeter.current?.close(), []);
  // The other callers' levels, as the room last reported its speakers: this page does not receive their sound.
  const peerLevels = useRef(new Map<string, number>());
  const peerLevel = useRef((identity: string) => peerLevels.current.get(identity) ?? 0).current;
  // The guest's own microphone as it is sent: the room's track once in the call, the preflight's before.
  const ownMicLevel = useRef(() => {
    const sent = roomRef.current?.localParticipant?.getTrackPublication?.(Track.Source.Microphone)?.audioTrack?.mediaStreamTrack;
    return returnLevelMeter.current?.read(sent ?? localStreamRef.current?.getAudioTracks()[0]) ?? 0;
  }).current;
  const [displayName, setDisplayName] = useState('Guest');
  // The studio's cue for this guest's session: live is on air. Null until the studio has said, so nothing is guessed.
  const [cue, setCue] = useState<GuestCue | null>(null);
  // The studio keeps this guest's sound off the broadcast (its mute, or the slot's Program audio off), as last answered.
  const [studioMuted, setStudioMuted] = useState(false);
  const studioOrderRef = useRef(0);
  // When the studio's last cue message arrived: the server stores a cue just after sending it.
  const cueMessageAtRef = useRef(0);
  // Orders the studio's cue messages against the heartbeat's answers (see heartbeat).
  const orderRef = useRef(0);
  const cueOrderRef = useRef(0);
  const reconnectingRef = useRef(false);
  const confirmTimerRef = useRef<number | null>(null);
  const [programId, setProgramId] = useState('');
  const [returnVideo, setReturnVideo] = useState('program');
  const [returnAudioBus, setReturnAudioBus] = useState('master');
  const [notice, setNotice] = useState<DirectorCommand | null>(null);
  // The heartbeat is scheduled once per join, so it reads the call through this ref, kept current on every
  // render: each heartbeat reports the call as it is, not as it was at join (gaulatti/alcantara#672).
  const telemetryRef = useRef({ quality, returnFeed, returnStalled: false, cameraEnabled, microphoneEnabled });
  telemetryRef.current = { quality, returnFeed, returnStalled, cameraEnabled, microphoneEnabled };

  // Tells the studio the guest ended the call, so a stopped heartbeat is not counted as a drop. `keepalive` lets
  // it go out while the page is closing.
  const sayLeft = () => {
    if (!sessionTokenRef.current) return;
    void fetch(apiUrl('/webrtc/session/heartbeat'), {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: sessionTokenRef.current, telemetry: { left: true } })
    }).catch(() => undefined);
  };

  // The guest's own name, changed from their page: null while they have typed nothing.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [nameError, setNameError] = useState('');
  const changeName = async () => {
    const name = (nameDraft ?? '').trim();
    if (!name || name === displayName || !sessionTokenRef.current) return;
    setNameError('');
    const response = await fetch(apiUrl('/webrtc/session/name'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: sessionTokenRef.current, displayName: name })
    }).catch(() => null);
    const answer = response?.ok ? ((await response.json().catch(() => null)) as { displayName?: unknown } | null) : null;
    if (typeof answer?.displayName !== 'string') return setNameError(NAME_NOT_CHANGED);
    setDisplayName(answer.displayName);
    setNameDraft(null);
  };

  // The studio's answer about this guest's own on-air state, from the join, a heartbeat or the on-air read.
  const applyOnAir = (answer: { cue?: GuestCue; studioMuted?: unknown; screen?: { track?: unknown } | null } | null, requestOrder: number) => {
    // An answer whose request began before the last studio cue was applied describes an older state: it is ignored.
    if (answer?.cue && requestOrder > cueOrderRef.current) setCue(answer.cue);
    if (typeof answer?.studioMuted === 'boolean' && requestOrder > studioOrderRef.current) {
      studioOrderRef.current = requestOrder;
      setStudioMuted(answer.studioMuted);
    }
    // Absent from an older backend: the marks then stay "Not on air".
    if (answer && 'screen' in answer) setScreenOnAir(typeof answer.screen?.track === 'string' ? answer.screen.track : null);
  };

  // Between heartbeats the page asks only for its own on-air state, so a mute, an unmute or a cue the studio gives
  // shows within a few seconds. It reads and nothing more; a refused session is the heartbeat's to handle.
  const readOnAir = async () => {
    if (!sessionTokenRef.current || waitingRef.current) return;
    // A cue message just arrived and the server may not have stored it yet: the confirming beat reads it settled.
    if (Date.now() - cueMessageAtRef.current < CUE_SETTLE_MS) return;
    const requestOrder = ++orderRef.current;
    const response = await fetch(apiUrl('/webrtc/session/on-air'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: sessionTokenRef.current })
    });
    if (!response.ok) return;
    applyOnAir((await response.json().catch(() => null)) as { cue?: GuestCue; studioMuted?: unknown; screen?: { track?: unknown } | null } | null, requestOrder);
  };
  const readOnAirRef = useRef(readOnAir);
  readOnAirRef.current = readOnAir;
  useEffect(() => {
    if (status !== 'live') return;
    const timer = window.setInterval(() => void readOnAirRef.current().catch(() => undefined), ON_AIR_POLL_MS);
    return () => window.clearInterval(timer);
  }, [status]);

  const stopHeartbeat = () => {
    if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
    heartbeatRef.current = null;
  };

  const heartbeat = async () => {
    if (!sessionTokenRef.current) return;
    // Requests and studio cues share one order: an answer may set the cue only if its request started after the last one.
    const requestOrder = ++orderRef.current;
    const telemetry = telemetryRef.current;
    const icePath = await roomIcePath(roomRef.current);
    const joined = announceJoinRef.current;
    announceJoinRef.current = false;
    const dropped = pendingDropRef.current;
    const response = await fetch(apiUrl('/webrtc/session/heartbeat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionToken: sessionTokenRef.current,
        telemetry: {
          connectionState: roomRef.current?.state ?? 'disconnected',
          quality: telemetry.quality,
          returnFeedHealth: returnFeedHealthFor({ returnFeed: telemetry.returnFeed, stalled: telemetry.returnStalled }),
          cameraEnabled: telemetry.cameraEnabled,
          microphoneEnabled: telemetry.microphoneEnabled,
          ...(icePath ? { iceTransport: icePath } : {}),
          ...(joined ? { joined: true } : {}),
          ...(dropped ? { dropped: true } : {})
        }
      })
    });
    if (response.ok && dropped) pendingDropRef.current = false;
    if (response.ok) lastHeardRef.current = Date.now();
    if (response.ok) {
      // The studio's cue for this session is kept current on every heartbeat, so a missed message never leaves the page wrong.
      const answer = (await response.json().catch(() => null)) as { admission?: string; cue?: GuestCue; studioMuted?: unknown; screen?: { track?: unknown } | null } | null;
      applyOnAir(answer, requestOrder);
      if (waitingRef.current) {
        // Another heartbeat may have seen it first.
        if (answer?.admission === 'admitted' && waitingRef.current) {
          waitingRef.current = false;
          stopHeartbeat();
          intentionalEndRef.current = true;
          roomRef.current?.disconnect();
          roomRef.current = null;
          void joinRef.current();
        }
        return;
      }
    }
    if (response.status === 401 || response.status === 403) {
      const declined = waitingRef.current;
      waitingRef.current = false;
      stopHeartbeat();
      intentionalEndRef.current = true;
      roomRef.current?.disconnect();
      setStatus('ended');
      const away = lastHeardRef.current > 0 && Date.now() - lastHeardRef.current > reconnectWindowRef.current;
      setError(away ? AWAY_TOO_LONG : declined ? 'The studio did not let you in. Ask them for a new link if this was a mistake.' : 'The studio ended or revoked this guest session.');
    }
  };

  // A phone that slept or switched apps does not wait for the next beat to learn whether the call is still there:
  // until it asks, the page would go on saying the guest hears the studio.
  const heartbeatNowRef = useRef(heartbeat);
  heartbeatNowRef.current = heartbeat;
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && heartbeatRef.current !== null) void heartbeatNowRef.current().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  const acknowledge = async (command: DirectorCommand, commandStatus: 'accepted' | 'rejected' | 'read' | 'acknowledged') => {
    // Without a session token no receipt can be sent, but the guest's own answer still clears the notice.
    if (sessionTokenRef.current) {
      await fetch(apiUrl(`/webrtc/commands/${encodeURIComponent(command.id)}/ack`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken: sessionTokenRef.current,
          status: commandStatus
        })
      });
    }
    // Only the guest's own answer clears the notice; the automatic 'read' receipt
    // leaves a director message on screen until the guest acknowledges it.
    if (commandStatus === 'acknowledged' || commandStatus === 'accepted') setNotice(null);
  };

  useEffect(() => {
    let cancelled = false;
    const prepare = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        localStreamRef.current = stream;
        if (previewRef.current) previewRef.current.srcObject = stream;
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cameraDevices = devices.filter((device) => device.kind === 'videoinput');
        const microphoneDevices = devices.filter((device) => device.kind === 'audioinput');
        setCameras(cameraDevices);
        setMicrophones(microphoneDevices);
        setSpeakers(devices.filter((device) => device.kind === 'audiooutput'));
        setCameraId(stream.getVideoTracks()[0]?.getSettings().deviceId || cameraDevices[0]?.deviceId || '');
        setMicrophoneId(stream.getAudioTracks()[0]?.getSettings().deviceId || microphoneDevices[0]?.deviceId || '');
        const connection = (
          navigator as Navigator & {
            connection?: {
              effectiveType?: string;
              downlink?: number;
              rtt?: number;
            };
          }
        ).connection;
        setNetwork(connection ? `${connection.effectiveType || 'network'} · ${connection.downlink || '?'} Mbps · ${connection.rtt || '?'} ms RTT` : 'Browser network check ready');
        setStatus('ready');
      } catch (reason) {
        if (!cancelled) void reportJoinFailure(link, reason);
        setMediaHelp(mediaErrorHelp(reason, navigator.userAgent));
        setStatus('error');
      }
    };
    void prepare();
    unmountedRef.current = false;
    window.addEventListener('pagehide', sayLeft);
    return () => {
      cancelled = true;
      unmountedRef.current = true;
      window.removeEventListener('pagehide', sayLeft);
      if (heartbeatRef.current !== null) sayLeft();
      stopHeartbeat();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      // Detach every room listener first, so the disconnect this causes reaches no handler.
      const room = roomRef.current;
      room?.removeAllListeners();
      room?.disconnect();
    };
  }, [preflightAttempt]);

  const retryPreflight = () => {
    setMediaHelp(null);
    setError('');
    setStatus('preflight');
    setPreflightAttempt((attempt) => attempt + 1);
  };

  const switchSpeaker = async (id: string) => {
    setSpeakerId(id);
    const sink = returnAudioRef.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    await sink?.setSinkId?.(id).catch(() => undefined);
    if (roomRef.current?.state === ConnectionState.Connected) await roomRef.current.switchActiveDevice('audiooutput', id).catch(() => undefined);
  };

  const deviceChoosers = (
    <>
      <Field label={tr('Camera')} className='[&_label]:text-white/70'>
        <Select
          value={cameraId}
          onChange={(value) => void switchDevice('videoinput', value)}
          options={cameras.map((device, index) => ({
            value: device.deviceId,
            label: device.label || tr('Camera {n}', { n: index + 1 })
          }))}
        />
      </Field>
      <Field label={tr('Microphone')} className='[&_label]:text-white/70'>
        <Select
          value={microphoneId}
          onChange={(value) => void switchDevice('audioinput', value)}
          options={microphones.map((device, index) => ({
            value: device.deviceId,
            label: device.label || tr('Microphone {n}', { n: index + 1 })
          }))}
        />
      </Field>
      {speakers.length ? (
        <Field label={tr('Headphones or speaker')} className='[&_label]:text-white/70'>
          <Select
            value={speakerId || speakers[0].deviceId}
            onChange={(value) => void switchSpeaker(value)}
            options={speakers.map((device, index) => ({
              value: device.deviceId,
              label: device.label || tr('Output {n}', { n: index + 1 })
            }))}
          />
        </Field>
      ) : null}
    </>
  );

  const switchDevice = async (kind: 'videoinput' | 'audioinput', id: string) => {
    if (kind === 'videoinput') setCameraId(id);
    else setMicrophoneId(id);
    if (roomRef.current?.state === ConnectionState.Connected) {
      await roomRef.current.switchActiveDevice(kind, id);
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: kind === 'videoinput' ? { deviceId: { exact: id } } : cameraId ? { deviceId: { exact: cameraId } } : true,
      audio: kind === 'audioinput' ? { deviceId: { exact: id }, echoCancellation: true } : microphoneId ? { deviceId: { exact: microphoneId }, echoCancellation: true } : true
    });
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = stream;
    stream.getVideoTracks().forEach((track) => {
      track.enabled = cameraEnabled;
    });
    stream.getAudioTracks().forEach((track) => {
      track.enabled = microphoneEnabled;
    });
    if (previewRef.current) previewRef.current.srcObject = stream;
  };

  const playSpeakerTest = async () => {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 523.25;
    gain.gain.value = 0.08;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.35);
    oscillator.addEventListener('ended', () => void context.close());
    setSpeakerChecked(true);
  };

  const join = async () => {
    // The rejoin after a drop starts from a state that is not 'ready', so the guard is the checks, not the status.
    if (!speakerChecked || !headphonesConfirmed) return;
    // Made on the guest's click, so the browser lets it run.
    returnLevelMeter.current ??= createReturnLevel();
    setStatus('joining');
    setError('');
    intentionalEndRef.current = false;
    const storageKey = `alcantara-guest-session:${invitation ? invitation.split('.')[0] || 'unknown' : `join:${slug}`}`;
    const previousSession = window.sessionStorage.getItem(storageKey);
    let response: Response;
    try {
      response = await fetch(apiUrl('/webrtc/join'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(invitation ? { invitation } : { slug }), sessionToken: previousSession })
      });
    } catch {
      setError(STUDIO_UNREACHABLE);
      setStatus('ready');
      return;
    }
    if (!response.ok) {
      // Revoked, expired or invalid: the same end as a refused heartbeat.
      if (response.status === 401 || response.status === 403) {
        // A rejoin with a revoked or expired invitation: say what to do, not the server's text (gaulatti/alcantara#353).
        setError(`${await responseError(response)} ${tr(INVITATION_CLOSED_HINT)}`);
        setInvitationClosed(true);
        setStatus('ended');
        return;
      }
      // Any other refusal can be retried while the preflight checks still hold.
      setError(response.status === 409 ? IN_USE_ELSEWHERE : response.status === 503 ? STUDIO_NOT_READY : await responseError(response));
      setStatus('ready');
      return;
    }
    try {
      const credentials = (await response.json()) as {
        serverUrl: string;
        token: string;
        sessionToken: string;
        /** Whether the studio takes a shared screen from this guest; absent from an older backend. */
        canShareScreen?: boolean;
        programMonitorToken?: string | null;
        reconnectWindowSeconds?: number;
        displayName: string;
        programId: string;
        participantIdentity: string;
        returnVideo: string;
        returnAudioBus: string;
        // Absent from a backend without screening: the guest goes straight in.
        admission?: 'waiting' | 'admitted';
        cue?: GuestCue;
        studioMuted?: boolean;
      };
      window.sessionStorage.setItem(storageKey, credentials.sessionToken);
      // A new join starts with no cue: the next answer from the studio decides.
      setCue(credentials.cue ?? null);
      studioOrderRef.current = ++orderRef.current;
      setStudioMuted(credentials.studioMuted === true);
      sessionTokenRef.current = credentials.sessionToken;
      // The join itself is the studio hearing from this page.
      lastHeardRef.current = Date.now();
      if (credentials.reconnectWindowSeconds) reconnectWindowRef.current = credentials.reconnectWindowSeconds * 1000;
      setDisplayName(credentials.displayName);
      setProgramId(credentials.programId);
      setReturnVideo(credentials.returnVideo);
      setReturnAudioBus(credentials.returnAudioBus);
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;

      if (credentials.admission === 'waiting') {
        await waitForAdmission(credentials.serverUrl, credentials.token);
        return;
      }
      waitingRef.current = false;
      const room = new Room({
        adaptiveStream: true,
        dynacast: true,
        disconnectOnPageLeave: true
      });
      roomRef.current = room;
      // A new room has no return feed and no quality reading yet: a rejoin does not report the last room's.
      setReturnFeed(false);
      setPeers([]);
      setSharedScreens([]);
      setOwnShare(null);
      setReturnEverPlayed(false);
      setSharing(false);
      setShareHelp('');
      // FifthBell's scenes have no place for a screen, and phones cannot share one.
      setCanShare(Boolean(credentials.canShareScreen) && programBrand(credentials.programId) === 'modoitaliano' && screenShareSupported());
      setQuality('unknown');
      telemetryRef.current = { ...telemetryRef.current, returnFeed: false, quality: 'unknown' };
      const programReturn = credentials.returnVideo === 'program';
      const wantedParticipant = (participant: RemoteParticipant) =>
        isProgramFeed(participant.identity, credentials.programId) ||
        participant.identity === `preview-feed-${credentials.programId}` ||
        participant.identity.startsWith('return-router-');
      // Another guest's camera: picture only, their voice already comes in the mix-minus return.
      const peerCamera = (publication: RemoteTrackPublication, participant: RemoteParticipant) =>
        participant.identity.startsWith('guest-') && publication.kind === Track.Kind.Video && publication.source === Track.Source.Camera;
      // What another guest shares of their computer: everyone in the call sees it, before and while it is on air.
      // Picture only: a shared computer's sound (ScreenShareAudio) is never subscribed to here, it comes in the
      // mix-minus return when the studio puts it on. The desktop's program feed is also published as a screen share,
      // by an identity that is not a guest's, and stays the program picture.
      const peerScreen = (publication: RemoteTrackPublication, participant: RemoteParticipant) =>
        participant.identity.startsWith('guest-') && publication.kind === Track.Kind.Video && publication.source === Track.Source.ScreenShare;
      const wantedTrack = (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (peerScreen(publication, participant)) return true;
        if (peerCamera(publication, participant)) return true;
        if (!wantedParticipant(participant)) return false;
        if (publication.kind === Track.Kind.Video) {
          if (credentials.returnVideo === 'none') return false;
          // Both program feeds are kept subscribed so the switch between them is
          // a re-attach; an unattached video track is paused (adaptive stream).
          if (programReturn) return isProgramFeed(participant.identity, credentials.programId);
          return participant.identity === `${credentials.returnVideo}-feed-${credentials.programId}`;
        }
        return publication.trackName === `mixminus:${credentials.participantIdentity}:${credentials.returnAudioBus}`;
      };
      const subscribe = (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
        void publication.setSubscribed(wantedTrack(publication, participant));
      };
      // The program video on screen, and the program feeds' video tracks by identity
      // (gaulatti/alexandria#9: the desktop's feed when present, otherwise Alana's).
      const programTracks = new Map<string, RemoteTrack>();
      let shownVideo: RemoteTrack | null = null;
      // The real picture on air, from distribution: shown when no program feed is in the call room.
      let monitorTrack: RemoteTrack | null = null;
      const show = (next: RemoteTrack | null) => {
        if (next === shownVideo) return;
        // Attach the new track before detaching the old one, so the switch shows
        // no black longer than the handover itself.
        if (next && returnVideoRef.current) next.attach(returnVideoRef.current);
        shownVideo?.detach();
        shownVideo = next;
        setReturnFeed(next !== null);
      };
      const showPreferredProgram = () => {
        if (!programReturn) return;
        const present = [...programTracks.keys()];
        const preferred = programTracks.get(preferredProgramFeed(credentials.programId, present));
        show(preferred ?? programTracks.values().next().value ?? monitorTrack ?? null);
      };
      const attach = (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (peerScreen(publication, participant)) {
          const shared = { identity: participant.identity, name: participant.name || 'Guest', track, sid: publication.trackSid };
          setSharedScreens((current) => [...current.filter((other) => other.identity !== shared.identity), shared]);
          return;
        }
        if (peerCamera(publication, participant)) {
          const peer = { identity: participant.identity, name: participant.name || 'Guest', track, muted: participant.isMicrophoneEnabled === false };
          setPeers((current) => [...current.filter((other) => other.identity !== peer.identity), peer]);
          return;
        }
        if (!wantedTrack(publication, participant)) return;
        if (track.kind === Track.Kind.Video) {
          if (programReturn && isProgramFeed(participant.identity, credentials.programId)) {
            programTracks.set(participant.identity, track);
            showPreferredProgram();
            return;
          }
          show(track);
          return;
        }
        if (track.kind === Track.Kind.Audio && returnAudioRef.current) {
          track.attach(returnAudioRef.current);
          void returnAudioRef.current.play();
          returnLevelTrack.current = track.mediaStreamTrack;
        }
        setReturnFeed(true);
      };
      room.on(RoomEvent.TrackPublished, subscribe);
      // The browser's own "Stop sharing" bar ends the share without a click here.
      const shareChanged = () => {
        setSharing(room.localParticipant.isScreenShareEnabled);
        setOwnShare(room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.trackSid ?? null);
      };
      room.on(RoomEvent.LocalTrackPublished, shareChanged);
      room.on(RoomEvent.LocalTrackUnpublished, shareChanged);
      room.on(RoomEvent.RecordingStatusChanged, (recorded: boolean) => setRecording(recorded));
      room.on(RoomEvent.TrackSubscribed, attach);
      room.on(RoomEvent.TrackUnsubscribed, (track, _publication, participant) => {
        if (participant?.identity.startsWith('guest-')) {
          // A guest's camera or their shared screen: whichever list holds this track lets go of it.
          setPeers((current) => current.filter((other) => other.track !== track));
          setSharedScreens((current) => current.filter((other) => other.track !== track));
          return;
        }
        if (track.kind === Track.Kind.Video && participant && programTracks.get(participant.identity) === track) {
          programTracks.delete(participant.identity);
          if (shownVideo === track) {
            // Fall back to the other program feed, if any, before letting go of this one.
            const fallback = programTracks.get(preferredProgramFeed(credentials.programId, programTracks.keys())) ?? monitorTrack ?? null;
            show(fallback);
          }
          return;
        }
        if (track === shownVideo) {
          show(null);
          return;
        }
        track.detach();
        if (track.kind === Track.Kind.Audio) {
          returnLevelMeter.current?.release(returnLevelTrack.current);
          returnLevelTrack.current = undefined;
        }
        setReturnFeed(false);
      });
      room.on(RoomEvent.ConnectionStateChanged, (state) => {
        // A reconnect may have taken the guest off air: the banner is cleared until the studio's next answer.
        if (state === ConnectionState.Reconnecting) {
          reconnectingRef.current = true;
          // Answers still in flight from before the reconnect may not refill the banner just cleared.
          cueOrderRef.current = ++orderRef.current;
          setStatus('reconnecting');
          setCue(null);
        }
        if (state === ConnectionState.Connected) {
          setStatus('live');
          // After a reconnect, the studio's cue for the guest is read at once, not on the next 20-second beat.
          if (reconnectingRef.current) {
            reconnectingRef.current = false;
            void heartbeatNowRef.current().catch(() => undefined);
          }
        }
        if (state === ConnectionState.Disconnected && !intentionalEndRef.current && !unmountedRef.current) {
          if (!removedRef.current) setError(DROPPED);
          setStatus('ended');
        }
      });
      // Only a call that got as far as live can drop; a failed join is reported as one.
      let wentLive = false;
      room.on(RoomEvent.Disconnected, (reason) => {
        if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
          removedRef.current = true;
          setError(REMOVED);
          setStatus('ended');
          return;
        }
        if (!wentLive || !isDrop(reason)) return;
        pendingDropRef.current = true;
        void heartbeat().catch(() => undefined);
      });
      // Who is talking, and how loud: the room says so for everyone in it, whatever this page is subscribed to.
      room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        peerLevels.current = new Map(speakers.map((speaker) => [speaker.identity, levelOfAmplitude(speaker.audioLevel)]));
      });
      // Another caller's microphone going off or on shows on their tile in words, not as a meter that stays empty.
      const peerMuted = (muted: boolean) => (publication: { kind?: unknown }, participant: { identity: string; isLocal?: boolean }) => {
        if (participant.isLocal || publication.kind !== Track.Kind.Audio) return;
        setPeers((current) => current.map((peer) => (peer.identity === participant.identity ? { ...peer, muted } : peer)));
      };
      room.on(RoomEvent.TrackMuted, peerMuted(true));
      room.on(RoomEvent.TrackUnmuted, peerMuted(false));
      // The studio (or the guest) changed a name: it shows at once, on the guest's own page and on the others' tiles.
      room.on(RoomEvent.ParticipantNameChanged, (name, participant) => {
        if (!name) return;
        if (participant.isLocal) setDisplayName(name);
        else {
          setPeers((current) => current.map((peer) => (peer.identity === participant.identity ? { ...peer, name } : peer)));
          setSharedScreens((current) => current.map((shared) => (shared.identity === participant.identity ? { ...shared, name } : shared)));
        }
      });
      room.on(RoomEvent.ConnectionQualityChanged, (next, participant) => {
        if (participant.isLocal) setQuality(String(next).toLowerCase());
      });
      room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
        if (topic !== 'alcantara-director') return;
        // The studio's directions are sent from the server, which has no participant. A packet attributed to any
        // participant did not come from the studio, so it is ignored.
        if (participant) return;
        try {
          const command = JSON.parse(new TextDecoder().decode(payload)) as DirectorCommand;
          if (!command.id) return;
          // A media command must name the device it is for; one that does not is ignored like other malformed data.
          if (command.type === 'media' && command.device !== 'camera' && command.device !== 'microphone') return;
          if (command.type === 'media' && command.enabled === false) {
            const operation = command.device === 'camera' ? room.localParticipant.setCameraEnabled(false) : room.localParticipant.setMicrophoneEnabled(false);
            void operation.then(() => {
              if (command.device === 'camera') setCameraEnabled(false);
              else setMicrophoneEnabled(false);
              void acknowledge(command, 'accepted');
            });
          } else if (command.type === 'media' && command.enabled === true) {
            setNotice(command);
          } else if (command.type === 'return') {
            if (command.returnVideo) setReturnVideo(command.returnVideo);
            if (command.returnAudioBus) setReturnAudioBus(command.returnAudioBus);
          } else {
            setNotice(command);
            // The studio's cue shows at once; the next heartbeat's cue corrects it after a reload, a reconnect or a missed message.
            if (command.type === 'cue' && (command.cue === 'live' || command.cue === 'standby' || command.cue === 'wrap')) {
              cueOrderRef.current = ++orderRef.current;
              cueMessageAtRef.current = Date.now();
              setCue(command.cue);
              // The studio stores a live cue after it sends it, so a beat about two seconds later reads it settled.
              if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
              confirmTimerRef.current = window.setTimeout(() => {
                confirmTimerRef.current = null;
                void heartbeatNowRef.current().catch(() => undefined);
              }, CUE_SETTLE_MS);
            }
            if (command.type === 'message') void acknowledge(command, 'read');
          }
        } catch {
          // Ignore malformed room data.
        }
      });
      await room.connect(credentials.serverUrl, credentials.token, {
        autoSubscribe: false
      });
      room.remoteParticipants.forEach((participant) => participant.trackPublications.forEach((publication) => subscribe(publication, participant)));
      if (programReturn && credentials.programMonitorToken) {
        // A second, subscribe-only room: its failure never touches the call.
        const monitorRoom = new Room({ adaptiveStream: true });
        monitorRoom.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
          if (track.kind !== Track.Kind.Video) return;
          monitorTrack = track;
          showPreferredProgram();
        });
        monitorRoom.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
          if (track !== monitorTrack) return;
          monitorTrack = null;
          if (shownVideo === track) {
            shownVideo = null;
            track.detach();
            showPreferredProgram();
          }
        });
        room.on(RoomEvent.Disconnected, () => void monitorRoom.disconnect());
        void monitorRoom.connect(credentials.serverUrl, credentials.programMonitorToken).catch(() => undefined);
      }
      await room.localParticipant.setCameraEnabled(cameraEnabled, cameraId ? { deviceId: cameraId } : undefined);
      await room.localParticipant.setMicrophoneEnabled(microphoneEnabled, microphoneId ? { deviceId: microphoneId } : undefined);
      const cameraPublication = room.localParticipant.getTrackPublication(Track.Source.Camera);
      if (cameraPublication?.videoTrack && previewRef.current) cameraPublication.videoTrack.attach(previewRef.current);
      setRecording(Boolean(room.isRecording));
      setStatus('live');
      announceJoinRef.current = true;
      wentLive = true;
      stopHeartbeat();
      heartbeatRef.current = window.setInterval(() => void heartbeat(), 20_000);
      void heartbeat();
    } catch (reason) {
      void reportJoinFailure(link, reason);
      // Release the half-joined room, without its listeners reporting the
      // disconnect as an ended session, so a retry starts from a clean room.
      const failedRoom = roomRef.current;
      roomRef.current = null;
      failedRoom?.removeAllListeners();
      failedRoom?.disconnect();
      setError(CONNECT_FAILED);
      setStatus('ready');
    }
  };

  // Before admission: a room of the guest's own, where only the producer can see, hear and talk to them.
  const waitForAdmission = async (serverUrl: string, token: string) => {
    const room = new Room({ disconnectOnPageLeave: true });
    roomRef.current = room;
    intentionalEndRef.current = false;
    removedRef.current = false;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind !== Track.Kind.Audio || !returnAudioRef.current) return;
      track.attach(returnAudioRef.current);
      void returnAudioRef.current.play();
    });
    room.on(RoomEvent.ParticipantNameChanged, (name, participant) => {
      if (name && participant.isLocal) setDisplayName(name);
    });
    // Admitting or declining ends this connection: ask at once which it was.
    room.on(RoomEvent.Disconnected, () => {
      if (unmountedRef.current || roomRef.current !== room || intentionalEndRef.current) return;
      void heartbeat()
        .catch(() => undefined)
        .finally(() => {
          // Neither: the connection itself is gone. Nobody can see or hear the guest, so offer to rejoin.
          if (unmountedRef.current || !waitingRef.current || roomRef.current !== room) return;
          waitingRef.current = false;
          stopHeartbeat();
          intentionalEndRef.current = true;
          setError(DROPPED);
          setStatus('ended');
        });
    });
    await room.connect(serverUrl, token);
    await room.localParticipant.setCameraEnabled(cameraEnabled, cameraId ? { deviceId: cameraId } : undefined);
    await room.localParticipant.setMicrophoneEnabled(microphoneEnabled, microphoneId ? { deviceId: microphoneId } : undefined);
    const camera = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (camera?.videoTrack && previewRef.current) camera.videoTrack.attach(previewRef.current);
    waitingRef.current = true;
    setStatus('waiting');
    stopHeartbeat();
    heartbeatRef.current = window.setInterval(() => void heartbeat().catch(() => undefined), 3_000);
    void heartbeat().catch(() => undefined);
  };

  joinRef.current = join;

  const respondToEnable = async (accepted: boolean) => {
    if (!notice || notice.type !== 'media' || !notice.device) return;
    if (accepted && roomRef.current) {
      if (notice.device === 'camera') {
        await roomRef.current.localParticipant.setCameraEnabled(true);
        setCameraEnabled(true);
      } else {
        await roomRef.current.localParticipant.setMicrophoneEnabled(true);
        setMicrophoneEnabled(true);
      }
    }
    await acknowledge(notice, accepted ? 'accepted' : 'rejected');
    setNotice(null);
  };

  const toggleMedia = async (device: 'camera' | 'microphone') => {
    const next = device === 'camera' ? !cameraEnabled : !microphoneEnabled;
    if (device === 'camera') setCameraEnabled(next);
    else setMicrophoneEnabled(next);
    if (roomRef.current?.state === ConnectionState.Connected) {
      if (device === 'camera') await roomRef.current.localParticipant.setCameraEnabled(next);
      else await roomRef.current.localParticipant.setMicrophoneEnabled(next);
    } else {
      const tracks = device === 'camera' ? localStreamRef.current?.getVideoTracks() : localStreamRef.current?.getAudioTracks();
      tracks?.forEach((track) => {
        track.enabled = next;
      });
    }
  };

  const toggleShare = async () => {
    const room = roomRef.current;
    if (!room) return;
    setShareHelp('');
    try {
      await room.localParticipant.setScreenShareEnabled(!sharing, {
        // A tab can bring its own sound. The whole computer's would carry the studio's return back as an echo.
        audio: true,
        systemAudio: 'exclude',
        // This page would show itself inside itself.
        selfBrowserSurface: 'exclude',
        // Changing what is shared starts a new share, which the studio sees before viewers do.
        surfaceSwitching: 'exclude',
        // Text stays sharp when the line is slow.
        contentHint: 'detail',
        resolution: { width: 1920, height: 1080, frameRate: 15 }
      });
      setSharing(!sharing);
      setOwnShare(sharing ? null : (room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.trackSid ?? null));
    } catch (reason) {
      const { name, message } = (reason ?? {}) as { name?: string; message?: string };
      // Closing the browser's picker is a change of mind, not a failure.
      if (name === 'NotAllowedError' && !/system/i.test(message ?? '')) return;
      setShareHelp(
        name === 'NotAllowedError'
          ? 'Your computer does not let this browser record the screen. Allow it in the privacy settings, then reopen the browser and this link.'
          : 'Your screen could not be shared. Try again, or share a browser tab instead of a window.'
      );
    }
  };

  const leave = () => {
    waitingRef.current = false;
    sayLeft();
    stopHeartbeat();
    intentionalEndRef.current = true;
    roomRef.current?.disconnect();
    setStatus('left');
  };

  useEffect(() => {
    if (returnFeed) setReturnEverPlayed(true);
  }, [returnFeed]);

  // Starts when the guest is on air (admission) and again on every drop; cleared the moment the return is back.
  useEffect(() => {
    if ((status !== 'live' && status !== 'reconnecting') || returnFeed) {
      setReturnStalled(false);
      return;
    }
    const timer = window.setTimeout(() => setReturnStalled(true), RETURN_STALL_MS);
    return () => window.clearTimeout(timer);
  }, [status, returnFeed]);

  // The join needs the speaker test and the headphones confirmation. The page says which one is still missing.
  const readyToJoin = status === 'ready' && speakerChecked && headphonesConfirmed;
  const joinBlockedBy = !speakerChecked ? 'Play the test tone first.' : !headphonesConfirmed ? 'Confirm you are wearing headphones.' : '';
  return (
    // Guests are mostly on phones: every control is at least 44 px, and a phone on its side (a short screen) gets a
    // tighter header and a shorter picture so the call controls stay on screen.
    <main className='min-h-screen bg-zinc-950 px-4 py-8 text-white [@media(max-height:900px)]:py-4 [&_button]:min-h-11 [&_[role=combobox]]:min-h-11 [@media(max-height:500px)]:py-3'>
      <div className='mx-auto max-w-5xl'>
        <header className='mb-7 flex items-center gap-4 [@media(max-height:900px)]:mb-3 [@media(max-height:500px)]:mb-3'>
          <span className='flex h-11 w-11 items-center justify-center rounded-xl bg-sky-400/10 text-sky-300'>
            <Radio size={20} />
          </span>
          <div>
            <p className='text-xs font-semibold uppercase tracking-widest text-amber-300'>{tr('Remote contribution')}</p>
            <h1 className='mt-1 text-2xl font-semibold'>{tr('Alcántara guest call')}</h1>
            <p className='mt-1 text-sm text-white/50'>
              {status === 'live'
                ? tr('{name} · {program} · {video} video · {bus} mix-minus', { name: displayName, program: programId, video: returnVideo, bus: returnAudioBus })
                : status === 'waiting'
                  ? tr('{name} · {program} · not on air', { name: displayName, program: programId })
                  : tr('Complete every preflight check, then join explicitly.')}
            </p>
          </div>
          <StatusBadge className='ml-auto' label={tr(status)} variant={status === 'live' ? 'live' : status === 'reconnecting' ? 'offline' : 'default'} />
        </header>
        {guestOnAirBannerVisible(status, cue) ? <GuestOnAirState cue={cue} studioMuted={studioMuted} microphoneEnabled={microphoneEnabled} /> : null}
        {(status === 'live' || status === 'reconnecting') && programId ? <GuestSongProgress programId={programId} /> : null}
        {recording && (status === 'live' || status === 'reconnecting') ? (
          <p role='status' data-testid='guest-recording' className='mb-3 border-l-4 border-red-500 bg-red-500/10 px-3 py-2 text-sm'>
            <strong className='font-semibold'>{tr('This call is being recorded:')}</strong> {tr(canShare ? 'your camera, your microphone and any screen you share' : 'your camera and microphone')}{tr(' are saved while you are in the studio.')}
          </p>
        ) : null}
        <div className='relative mx-auto aspect-video overflow-hidden rounded-2xl border border-white/10 bg-black [@media(min-height:501px)]:max-w-[max(20rem,calc((100dvh_-_15rem)_*_16_/_9))] [@media(max-height:500px)]:aspect-auto [@media(max-height:500px)]:h-[calc(100dvh-11.5rem)] [@media(max-height:500px)]:min-h-40'>
          {status === 'live' || status === 'reconnecting' ? <video ref={returnVideoRef} autoPlay playsInline className='h-full w-full object-contain' /> : null}
          <audio ref={returnAudioRef} autoPlay playsInline />
          <video
            ref={previewRef}
            autoPlay
            playsInline
            muted
            className={
              status === 'live' || status === 'reconnecting'
                ? 'absolute right-3 top-3 z-10 aspect-video w-1/4 rounded-lg border-2 border-white/40 bg-black object-cover'
                : 'h-full w-full object-cover'
            }
          />
          {(status === 'live' || status === 'reconnecting') && !returnFeed ? (
            <div className='absolute inset-0 flex items-center justify-center bg-zinc-950/80 px-6 text-center'>
              <div>
                <Radio className='mx-auto animate-pulse text-sky-300' />
                <p role='status' className='mt-3 max-w-sm font-semibold'>
                  {tr(GUEST_RETURN_COPY[guestReturnState({ returnFeed, everPlayed: returnEverPlayed, stalled: returnStalled })])}
                </p>
              </div>
            </div>
          ) : null}
          {(status === 'live' || status === 'reconnecting') && returnFeed ? (
            <div className='absolute bottom-4 left-4 z-10 flex items-center gap-3 rounded-lg bg-zinc-950/70 px-3 py-2 text-sm'>
              <span role='status'>{tr(GUEST_RETURN_COPY.playing)}</span>
              <GuestReturnLevel
                read={() => returnLevelMeter.current?.read(returnLevelTrack.current) ?? 0}
              />
              <label className='flex items-center gap-2 border-l border-white/20 pl-3'>
                <span>{tr('Music in your ears')}</span>
                <input
                  type='range'
                  min={0}
                  max={100}
                  step={5}
                  value={Math.round(musicLevel * 100)}
                  aria-label={tr('Music level in your ears. It does not change what goes on air.')}
                  onChange={(event) => {
                    const level = Number(event.target.value) / 100;
                    setMusicLevel(level);
                    sendMusicLevel(level);
                  }}
                />
              </label>
              <label className='flex items-center gap-2 border-l border-white/20 pl-3' title={tr('On air the studio sound repeats every voice a few seconds late.')}>
                <input
                  type='checkbox'
                  checked={musicOnAir}
                  onChange={(event) => {
                    setMusicOnAir(event.target.checked);
                    sendMusicLevel(musicLevel, event.target.checked);
                  }}
                />
                <span>{tr('Hear the studio while on air')}</span>
              </label>
            </div>
          ) : null}
          {status === 'waiting' ? (
            <div role='status' className='absolute inset-x-0 bottom-0 bg-zinc-950/85 px-4 py-3 text-center'>
              <p className='font-semibold'>{tr('Waiting for the producer to let you in')}</p>
              <p className='mt-1 text-xs text-white/60'>{tr('You are not on air. The producer can see and hear you, and you will hear them here.')}</p>
            </div>
          ) : null}
          {status === 'ended' || status === 'left' ? (
            <div className='absolute inset-0 flex flex-col items-center justify-center gap-4 bg-zinc-950/95 px-6 text-center text-xl'>
              <p>{tr(status === 'left' ? 'You left the studio.' : 'The studio session ended.')}</p>
              {error ? <p role='alert' className='max-w-md text-base text-amber-200'>{tr(error)}</p> : null}
              {/* A rejoin asks the studio again while the invitation is still open; once the join itself was refused,
                  the message above says to ask for a new link and no rejoin is offered. */}
              {invitationClosed ? null : <Button onClick={() => void join()}>{tr('Rejoin the studio')}</Button>}
            </div>
          ) : null}
        </div>
        {/* Under the main picture and above the others' cameras: the whole shared screen, no taller than part of the window. */}
        {status === 'live' || status === 'reconnecting' ? <GuestSharedScreen screens={sharedScreens} onAirTrack={screenOnAir} /> : null}
        {status === 'live' || status === 'reconnecting' ? <GuestPeers peers={peers} level={peerLevel} /> : null}
        {/* Under the picture, never over it; pinned to the top on a phone held sideways. Nothing is asked of a guest
          who has left. */}
        {notice && status !== 'left' && status !== 'ended' ? (
          <div className='mx-auto mt-3 max-w-xl rounded-xl border border-amber-300/50 bg-zinc-950 p-4 text-center shadow-2xl [@media(max-height:500px)]:fixed [@media(max-height:500px)]:inset-x-4 [@media(max-height:500px)]:top-2 [@media(max-height:500px)]:z-30 [@media(max-height:500px)]:mt-0'>
            <strong className={notice.type === 'cue' ? 'text-xl uppercase tracking-widest text-amber-300' : ''}>
              {notice.type === 'cue' ? notice.cue : notice.type === 'message' ? notice.text : tr('Studio requests your {device}.', { device: tr(notice.device ?? '') })}
            </strong>
            <div className='mt-4 flex justify-center gap-2'>
              {notice.type === 'media' ? (
                <>
                  <Button onClick={() => void respondToEnable(true)}>{tr('Accept')}</Button>
                  <Button variant='secondary' onClick={() => void respondToEnable(false)}>
                    {tr('Decline')}
                  </Button>
                </>
              ) : (
                <Button onClick={() => void acknowledge(notice, 'acknowledged')}>
                  <CheckCircle2 size={15} /> {tr('Acknowledge')}
                </Button>
              )}
            </div>
          </div>
        ) : null}
        {(status === 'waiting' || status === 'live' || status === 'reconnecting') && sessionTokenRef.current ? (
          <GuestChat sessionToken={sessionTokenRef.current} />
        ) : null}
        {mediaHelp && status === 'error' ? (
          <div role='alert' className='mt-4 rounded-xl border border-amber-300/40 bg-amber-300/10 p-4 text-sm text-amber-100'>
            <p className='font-semibold'>{tr(mediaHelp.title)}</p>
            <ol className='mt-2 list-decimal space-y-1 pl-5 text-white/80'>
              {mediaHelp.steps.map((step) => (
                <li key={step}>{tr(step)}</li>
              ))}
            </ol>
            <Button className='mt-4 w-full' onClick={retryPreflight}>
              {tr('Try again')}
            </Button>
          </div>
        ) : null}
        {/* The ended/left panel already shows the message; the banner is for every other state. */}
        {error && status !== 'ended' && status !== 'left' ? (
          <div role='alert' className='mt-4 rounded-xl border border-red-400/30 bg-red-400/10 p-4 text-sm text-red-200'>
            {tr(error)}
          </div>
        ) : null}
        {status === 'live' && (sharing || shareHelp) ? (
          <p role={shareHelp ? 'alert' : 'status'} className={`mt-4 flex flex-wrap items-center justify-center gap-2 text-center text-sm ${shareHelp ? 'text-amber-200' : 'text-white/70'}`}>
            <span>{tr(shareHelp || 'Everyone in the call can see your screen. The studio decides when viewers see it.')}</span>
            {sharing && !shareHelp ? <ScreenAirBadge onAir={ownShare !== null && ownShare === screenOnAir} /> : null}
          </p>
        ) : null}
        {/* Phones get two equal columns the thumb can reach; the join and leave controls take a full row. */}
        <div className='mt-6 grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-center sm:justify-center [@media(max-height:500px)]:mt-3'>
          <Button variant='secondary' onClick={() => void toggleMedia('camera')}>
            {cameraEnabled ? <Camera size={18} /> : <CameraOff size={18} />} {tr(cameraEnabled ? 'Camera on' : 'Camera off')}
          </Button>
          {/* The guest's own level lies along the bottom of the microphone control, so it takes no room of its own. */}
          <div className='relative grid'>
            <Button variant='secondary' onClick={() => void toggleMedia('microphone')}>
              {microphoneEnabled ? <Mic size={18} /> : <MicOff size={18} />} {tr(microphoneEnabled ? 'Mic on' : 'Mic off')}
            </Button>
            <div className='pointer-events-none absolute inset-x-3 bottom-1'>
              <GuestLevelMeter read={ownMicLevel} muted={!microphoneEnabled} showMuted={false} label={tr('Your microphone level')} className='w-full' />
            </div>
          </div>
          {status === 'ready' || status === 'error' ? (
            <div className='col-span-2 flex flex-col items-stretch gap-2 sm:col-span-1 sm:items-center'>
              <Button
                className='w-full'
                disabled={!readyToJoin}
                aria-describedby={!readyToJoin && joinBlockedBy ? 'join-blocked-reason' : undefined}
                onClick={() => void join()}
              >
                <Radio size={18} /> {tr('Join studio')}
              </Button>
              {!readyToJoin && joinBlockedBy ? (
                <p id='join-blocked-reason' className='text-center text-sm text-amber-200'>
                  {tr(joinBlockedBy)}
                </p>
              ) : null}
            </div>
          ) : null}
          {status === 'live' && canShare ? (
            // One share at a time: while another caller shares, this one waits its turn.
            <Button className='col-span-2 sm:col-span-1' variant={sharing ? 'primary' : 'secondary'} disabled={!sharing && sharedScreens.length > 0} onClick={() => void toggleShare()}>
              {sharing ? <MonitorX size={18} /> : <MonitorUp size={18} />}{' '}
              {sharing ? tr('Stop sharing') : sharedScreens.length > 0 ? tr('{name} is sharing', { name: sharedScreens[0].name }) : tr('Share screen')}
            </Button>
          ) : null}
          {status === 'joining' ? <Button loading>{tr('Joining')}</Button> : null}
          {status === 'waiting' || status === 'live' || status === 'reconnecting' ? (
            <Button className='col-span-2 sm:col-span-1' variant='destructive' onClick={leave}>
              <PhoneOff size={18} /> {tr('Leave')}
            </Button>
          ) : null}
        </div>
        {status === 'waiting' || status === 'live' || status === 'reconnecting' ? (
          <details className='mx-auto mt-4 max-w-3xl rounded-2xl border border-white/10 bg-white/[0.04] p-4'>
            <summary className='cursor-pointer text-sm font-semibold'>{tr('Camera, microphone and headphones')}</summary>
            <div className='mt-4 grid gap-5 sm:grid-cols-3'>{deviceChoosers}</div>
            <form
              className='mt-4 flex flex-wrap items-end gap-3'
              onSubmit={(event) => {
                event.preventDefault();
                void changeName();
              }}
            >
              <label className='flex min-w-0 flex-1 flex-col gap-1 text-sm'>
                <span>{tr('Your name in the call')}</span>
                <input
                  className='min-h-11 rounded-lg border border-white/20 bg-zinc-900 px-3 text-white'
                  value={nameDraft ?? displayName}
                  maxLength={80}
                  onChange={(event) => setNameDraft(event.target.value)}
                />
              </label>
              <Button type='submit' variant='secondary' disabled={!(nameDraft ?? '').trim() || (nameDraft ?? '').trim() === displayName}>
                {tr('Change name')}
              </Button>
              {nameError ? (
                <p role='alert' className='w-full text-sm text-amber-200'>
                  {tr(nameError)}
                </p>
              ) : null}
            </form>
          </details>
        ) : null}
        {status === 'ready' || status === 'error' ? (
          <>
          <ol aria-label={tr('Steps to join')} className='mx-auto mt-8 flex max-w-3xl flex-wrap justify-center gap-2 text-sm text-white/70'>
            <li className={speakerChecked ? 'text-emerald-300' : 'font-semibold text-sky-200'}>
              1. {tr(speakerChecked ? 'Speaker tested' : 'Play the test tone')}
            </li>
            <li aria-hidden='true' className='text-white/30'>›</li>
            <li className={headphonesConfirmed ? 'text-emerald-300' : speakerChecked ? 'font-semibold text-sky-200' : ''}>
              2. {tr(headphonesConfirmed ? 'Headphones confirmed' : 'Confirm headphones')}
            </li>
            <li aria-hidden='true' className='text-white/30'>›</li>
            <li className={readyToJoin ? 'font-semibold text-sky-200' : ''}>3. {tr('Join studio')}</li>
          </ol>
          <div className='mx-auto mt-4 grid max-w-3xl gap-5 rounded-2xl border border-white/10 bg-white/[0.04] p-6 sm:grid-cols-2'>
            {deviceChoosers}
            <TooltipButton
              type='button'
              onClick={() => void playSpeakerTest()}
              aria-current={!speakerChecked ? 'step' : undefined}
              className={`flex items-center gap-3 rounded-xl border p-4 text-left hover:bg-white/[0.05] ${
                !speakerChecked ? 'border-sky-300 bg-sky-300/10 ring-2 ring-sky-300' : 'border-white/10'
              }`}
            >
              <Volume2 className={speakerChecked ? 'text-emerald-300' : 'text-sky-300'} />
              <span>
                <strong className='block'>{tr('Speaker test')}</strong>
                <small className='text-white/50'>{tr(speakerChecked ? 'Completed' : 'Play test tone')}</small>
              </span>
            </TooltipButton>
            <div className='rounded-xl border border-white/10 p-4'>
              <strong className='block'>{tr('Network')}</strong>
              <small className='text-white/50'>{tr(network)}</small>
            </div>
            <Checkbox
              containerClassName={`rounded-xl border p-4 ${
                speakerChecked && !headphonesConfirmed ? 'border-sky-300 bg-sky-300/10 ring-2 ring-sky-300' : 'border-white/10'
              }`}
              checked={headphonesConfirmed}
              onChange={(event) => setHeadphonesConfirmed(event.target.checked)}
              label={<span className='flex items-center gap-3'><Headphones className='text-sky-300' /><strong>{tr('I am wearing headphones')}</strong></span>}
              description={tr('Required to prevent echo.')}
            />
          </div>
          </>
        ) : null}
      </div>
    </main>
  );
}
