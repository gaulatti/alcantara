import { LocalAudioTrack, ConnectionState, Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication } from 'livekit-client';
import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { apiUrl } from '../utils/apiBaseUrl';
import { isProgramFeed, preferredProgramFeed } from '../utils/programFeed';
import { startPublicForwarder } from '../utils/publicForwarder';
import type { GuestScreen } from '../utils/guestSlots';
import { AUDIO_BUSES, BUS_TRACK_NAMES, busLevel, busRoutesOf, type AudioBus, type BusRoute } from '../components/routes/audioBuses';

type RouteState = {
  participantIdentity: string;
  slotNumber: number;
  returnVideo: 'program' | 'preview' | 'none';
  returnAudioBus: string;
  sourceGain: number;
  sourceMuted: boolean;
  sourceDelayMs: number;
  /** Cued live in the guest's current session (absent from an older backend: off air). */
  onAir?: boolean;
};

type InputTrack = {
  key: string;
  participantIdentity: string;
  trackName: string;
  /** The sound of a guest's shared screen, not their microphone. */
  screenSound: boolean;
  source: MediaStreamAudioSourceNode;
  /** Chromium leaves a remote WebRTC track silent in Web Audio unless a media element also plays it (muted is enough). */
  keepAlive: HTMLAudioElement;
};

function releaseInput(input: InputTrack) {
  input.source.disconnect();
  input.keepAlive.pause();
  input.keepAlive.srcObject = null;
}

/** The data topic a guest page uses to set the studio sound level of its own return. */
export const GUEST_RETURN_LEVEL_TOPIC = 'alcantara-guest-return-level';

type PublishedMix = {
  /** The published track's name, `mixminus:<guest>:<bus>`: a mix is kept while the guest stays on that bus. */
  name: string;
  /** Level and delay stages built for this mix at the last rebuild, let go at the next. */
  stages: AudioNode[];
  track: LocalAudioTrack;
  destination: MediaStreamAudioDestinationNode;
  /** The studio sound (the bus) on its way into this mix, at the level the guest chose for their own ears. */
  program: GainNode;
  /** Listens to the published track itself, for the levels line. */
  meter: AnalyserNode;
  metered: MediaStreamAudioSourceNode;
};

export function meta() {
  return [{ title: 'Return Router - Alcántara' }];
}

type HostMicInput = { participantIdentity: string; trackName: string };

/** The host's microphone on air: `onair:host` from the program's one host-mic identity (gaulatti/alcantara#879). */
export function isHostMic(input: HostMicInput, programId: string): boolean {
  return input.participantIdentity === `operator-host-mic-${programId}` && input.trackName === 'onair:host';
}

function readRendererKey() {
  const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const key = fragment.get('key') || window.sessionStorage.getItem('alcantara-renderer-key') || '';
  if (key) window.sessionStorage.setItem('alcantara-renderer-key', key);
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return key;
}

/** Retry delays for the program-audio fallback: a dropped stream is asked for again, then less often. */
const PROGRAM_AUDIO_RETRY_MS = [5_000, 15_000, 60_000];

/** How often the page reports its levels for the runner's log. */
const LEVELS_EVERY_MS = 10_000;

/**
 * One bounded line for the runner's log: a fixed prefix, then codes and numbers only (never a key, a URL or a
 * token). The runner forwards these lines, and only these, to its stdout.
 */
function diagnose(message: string) {
  console.info(`[return-router] ${message}`);
}

/** The peak of what an analyser hears right now, 0 to 1. */
function peakOf(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let peak = 0;
  for (const sample of buffer) peak = Math.max(peak, Math.abs(sample));
  return Math.round(peak * 1000) / 1000;
}

/** Tells a supervising runner how the page is doing: `starting`, `connected` or `failed`, plus the live mix count. */
function reportState(state: 'starting' | 'connected' | 'failed', mixCount?: number) {
  const root = document.documentElement;
  root.dataset.returnRouter = state;
  if (mixCount !== undefined) root.dataset.mixCount = String(mixCount);
}

/** A short, fixed message with a code. The raw error text is never shown (gaulatti/alcantara#353). */
function boundedProblem(code: string, message: string): string {
  return `${message} (${code})`;
}

export default function ReturnRouterRoute() {
  const { programId = 'main' } = useParams();
  const [status, setStatus] = useState('Starting isolated return router…');
  // A failure is shown beside the last good status, never in its place (gaulatti/alcantara#353).
  const [problem, setProblem] = useState<string | null>(null);
  const [mixCount, setMixCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const rendererKey = readRendererKey();
    const room = new Room({ adaptiveStream: false, dynacast: false });
    const context = new AudioContext({ latencyHint: 'interactive' });
    const inputs = new Map<string, InputTrack>();
    const mixes = new Map<string, PublishedMix>();
    // gaulatti/alcantara#903: the Program and Preview buses, one track each for the program (`bus:program`,
    // `bus:preview`), heard by the operator's monitor. Never part of a guest's return.
    const buses = new Map<AudioBus, PublishedMix>();
    let routes: RouteState[] = [];
    let screenOnAir: GuestScreen | null = null;
    let busRoutes: Map<string, BusRoute> = new Map();
    let programRoutesJson = '[]';
    let events: EventSource | null = null;
    let rebuildTimer = 0;
    let stateTimer = 0;
    let programAudioTimer = 0;
    let programAudioFailures = 0;
    // The program's own audio (Palazzo's output, through the backend's grant), mixed in as the program bus when no
    // program feed is in the room. Without it a guest hears nothing unless the desktop Feed or Alana is publishing.
    // `voiceFree`: the sound of a simulcast radio, with no guest's voice in it, so it stays in the returns on air.
    let programAudio: { element: HTMLAudioElement; source: MediaElementAudioSourceNode; meter: AnalyserNode; voiceFree: boolean } | null = null;
    let levelsTimer = 0;
    let stopPublicForwarder: (() => void) | null = null;
    let lastContextState = '';
    const meterBuffer = new Float32Array(2048);
    // An AudioContext created without a gesture can start suspended, and a suspended context makes every mix
    // silent, so it is asked to run on every rebuild and on every levels tick.
    const keepContextRunning = () => {
      if (context.state !== lastContextState) {
        lastContextState = context.state;
        diagnose(`context ${context.state}`);
      }
      if (context.state === 'suspended') void context.resume().catch(() => undefined);
    };
    // The server-run router (opened by the return runner with `?runner=1`) takes the program's one fixed identity.
    const runner = new URLSearchParams(window.location.search).get('runner') === '1';
    reportState('starting', 0);

    // What each guest set for the studio sound in their own ears (0 to 1). It changes their return only: never the
    // broadcast, never what another guest hears. Forgotten when the guest leaves the room.
    const musicLevels = new Map<string, number>();
    const musicOnAir = new Map<string, boolean>();
    const onGuestLevel = (payload: Uint8Array, participant?: { identity: string }, _kind?: unknown, topic?: string) => {
      if (topic !== GUEST_RETURN_LEVEL_TOPIC || !participant?.identity.startsWith('guest-')) return;
      try {
        const sent = JSON.parse(new TextDecoder().decode(payload)) as { level?: unknown; onAir?: unknown };
        // Whether this guest keeps the studio sound while on air: their own choice, off until they ask.
        if (typeof sent.onAir === 'boolean' && (musicOnAir.get(participant.identity) ?? false) !== sent.onAir) {
          musicOnAir.set(participant.identity, sent.onAir);
          scheduleRebuild();
        }
        const level = Number(sent.level);
        if (!Number.isFinite(level)) return;
        const bounded = Math.min(1, Math.max(0, level));
        musicLevels.set(participant.identity, bounded);
        mixes.get(participant.identity)?.program.gain.setTargetAtTime(bounded, context.currentTime, 0.05);
      } catch {
        // Malformed data from a guest page is ignored.
      }
    };

    const releaseMix = async (key: string, mix: PublishedMix) => {
      mixes.delete(key);
      await releaseTrack(mix);
    };

    const releaseTrack = async (mix: PublishedMix) => {
      mix.stages.forEach((stage) => stage.disconnect());
      await room.localParticipant.unpublishTrack(mix.track);
      mix.track.stop();
      mix.program.disconnect();
      mix.destination.disconnect();
      mix.metered.disconnect();
    };

    const unpublishMixes = async () => {
      await Promise.all([
        ...Array.from(mixes.entries()).map(([key, mix]) => releaseMix(key, mix)),
        ...Array.from(buses.values()).map((bus) => releaseTrack(bus))
      ]);
      buses.clear();
    };

    /** A new published mix: a destination, the meter on it, and its track under `name`. */
    const publishMix = async (name: string): Promise<PublishedMix> => {
      const created = context.createMediaStreamDestination();
      const meter = context.createAnalyser();
      meter.fftSize = 2048;
      const metered = context.createMediaStreamSource(created.stream);
      metered.connect(meter);
      const program = context.createGain();
      program.connect(created);
      const track = new LocalAudioTrack(created.stream.getAudioTracks()[0]);
      try {
        await room.localParticipant.publishTrack(track, { name, source: Track.Source.Microphone });
      } catch (error) {
        // Not kept: the next rebuild publishes it again.
        track.stop();
        metered.disconnect();
        program.disconnect();
        created.disconnect();
        throw error;
      }
      return { name, stages: [], track, destination: created, program, meter, metered };
    };

    const rebuild = async () => {
      if (cancelled || room.state !== ConnectionState.Connected) return;
      keepContextRunning();
      // Each guest keeps one published track for as long as they stay on the same bus: a rebuild rewires the audio
      // graph behind it and never replaces the track, so the guest's return plays on without a gap.
      inputs.forEach((input) => input.source.disconnect());
      if (songBed) songBed.source.disconnect();
      instantBus.disconnect();
      if (programAudio) {
        programAudio.source.disconnect();
        programAudio.source.connect(programAudio.meter);
      }
      for (const mix of [...mixes.values(), ...buses.values()]) {
        mix.stages.forEach((stage) => stage.disconnect());
        mix.stages = [];
      }
      // A shared computer is heard only while that very share is on air with its sound; otherwise by nobody.
      const heard = Array.from(inputs.values()).filter((input) => {
        if (!input.screenSound) return true;
        const sharer = routes.find((route) => route.slotNumber === screenOnAir?.slot)?.participantIdentity;
        const publications = room.remoteParticipants.get(input.participantIdentity)?.trackPublications;
        return screenOnAir?.sound === true && sharer === input.participantIdentity && Boolean(publications?.has(screenOnAir.track));
      });
      const connectedGuests = new Set(
        Array.from(room.remoteParticipants.values())
          .filter((participant) => participant.identity.startsWith('guest-'))
          .map((participant) => participant.identity)
      );
      const programFeedsWithAudio = new Set(
        Array.from(inputs.values())
          .map((input) => input.participantIdentity)
          .filter((identity) => isProgramFeed(identity, programId))
      );
      // While anyone is on air (a connected guest cued live, or the host's `onair:host` mic) the program bed carries
      // their voices a few seconds late, so it leaves every return: guests hear each other and the host in real
      // time through the room instead (mix-minus by muting the late program bed).
      const hostOnAir = Array.from(inputs.values()).some((input) => isHostMic(input, programId));
      const anyoneOnAir = hostOnAir || routes.some((route) => route.onAir === true && connectedGuests.has(route.participantIdentity));
      const wanted = routes.filter((item) => connectedGuests.has(item.participantIdentity));
      const wantedNames = new Map(wanted.map((route) => [route.participantIdentity, `mixminus:${route.participantIdentity}:${route.returnAudioBus}`]));
      await Promise.all(
        Array.from(mixes.entries())
          .filter(([key, mix]) => wantedNames.get(key) !== mix.name)
          .map(([key, mix]) => releaseMix(key, mix))
      );
      for (const route of wanted) {
        const name = wantedNames.get(route.participantIdentity)!;
        let mix = mixes.get(route.participantIdentity);
        if (!mix) {
          mix = await publishMix(name);
          mixes.set(route.participantIdentity, mix);
        }
        const { destination } = mix;
        mix.program.gain.value = musicLevels.get(route.participantIdentity) ?? 1;
        const keepsProgram = musicOnAir.get(route.participantIdentity) === true;
        const voiceFreeBed = programAudio?.voiceFree === true;
        for (const input of heard) {
          const isOwnGuest = input.participantIdentity === route.participantIdentity;
          const isOtherGuest = input.participantIdentity.startsWith('guest-') && !isOwnGuest;
          // The program bus comes from one feed only: the desktop's when it is in the
          // room, otherwise Alana's (gaulatti/alexandria#9), never both at once.
          const programBus = route.returnAudioBus === 'master' || route.returnAudioBus === 'program';
          const isSelectedBus = programBus
            ? input.participantIdentity === preferredProgramFeed(programId, programFeedsWithAudio)
            : input.participantIdentity === `${route.returnAudioBus}-feed-${programId}`;
          const isHost = isHostMic(input, programId);
          const isTargetedTalkback =
            input.participantIdentity.startsWith('operator-') &&
            (input.trackName === `talkback:${route.participantIdentity.replace(/^guest-/, '')}` || input.trackName === 'talkback:all');
          if (isTargetedTalkback || isHost) {
            input.source.connect(destination);
          } else if (isSelectedBus && !(programBus && (voiceFreeBed || (anyoneOnAir && !keepsProgram)))) {
            // The studio sound goes through the guest's own level; voices spoken to them never do.
            input.source.connect(mix.program);
          } else if (isOtherGuest) {
            const sourceRoute = routes.find((candidate) => candidate.participantIdentity === input.participantIdentity);
            if (sourceRoute?.sourceMuted) continue;
            const gain = context.createGain();
            gain.gain.value = sourceRoute?.sourceGain ?? 1;
            const delay = context.createDelay(2);
            delay.delayTime.value = (sourceRoute?.sourceDelayMs ?? 0) / 1000;
            input.source.connect(gain).connect(delay).connect(destination);
            mix.stages.push(gain, delay);
          }
        }
        // No program feed carries audio: the program bus is the program's own audio, when the program has it.
        const programBus = route.returnAudioBus === 'master' || route.returnAudioBus === 'program';
        // A voice-free bed (the simulcast radio) is the studio sound whoever is on air, in place of the program feed.
        // The song the show itself plays (a rundown song): the same file, with no guest's voice in it, on air too.
        if (programBus && songBed) songBed.source.connect(mix.program);
        // Instants the show fires (an opening theme, an effect), at the level of the show's Instants fader.
        if (programBus) instantBus.connect(mix.program);
        if (programBus && programAudio && (voiceFreeBed || ((!anyoneOnAir || keepsProgram) && programFeedsWithAudio.size === 0))) programAudio.source.connect(mix.program);
      }
      // Each bus: every source its route puts on it, at its gain (the same per-source gain and mute as the returns).
      for (const name of AUDIO_BUSES) {
        let bus = buses.get(name);
        if (!bus) {
          bus = await publishMix(BUS_TRACK_NAMES[name]);
          buses.set(name, bus);
        }
        for (const input of heard) {
          const level = busLevel(name, input, routes, busRoutes);
          if (level === null) continue;
          const gain = context.createGain();
          gain.gain.value = level;
          input.source.connect(gain).connect(bus.destination);
          bus.stages.push(gain);
        }
      }
      if (!cancelled) {
        setMixCount(mixes.size);
        reportState('connected', mixes.size);
        setProblem(null);
        setStatus(`${mixes.size} synchronized N-1 return mix${mixes.size === 1 ? '' : 'es'} active`);
      }
    };

    const scheduleRebuild = () => {
      window.clearTimeout(rebuildTimer);
      rebuildTimer = window.setTimeout(() => void rebuild().catch(() => setProblem(boundedProblem('mix_rebuild', 'The mix could not be rebuilt. It retries when the room changes.'))), 100);
    };

    const addTrack = (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
      if (track.kind !== Track.Kind.Audio || !track.mediaStreamTrack) return;
      const key = publication.trackSid;
      const stream = new MediaStream([track.mediaStreamTrack]);
      const source = context.createMediaStreamSource(stream);
      const keepAlive = new Audio();
      keepAlive.muted = true;
      keepAlive.srcObject = stream;
      void Promise.resolve(keepAlive.play()).catch(() => undefined);
      inputs.get(key)?.keepAlive.pause();
      inputs.set(key, {
        key,
        participantIdentity: participant.identity,
        trackName: publication.trackName,
        screenSound: String(publication.source ?? '') === 'screen_share_audio',
        source,
        keepAlive
      });
      scheduleRebuild();
    };

    const removeTrack = (_track: RemoteTrack, publication: RemoteTrackPublication) => {
      const input = inputs.get(publication.trackSid);
      if (input) releaseInput(input);
      inputs.delete(publication.trackSid);
      scheduleRebuild();
    };

    const retryProgramAudio = () => {
      if (cancelled) return;
      const delay = PROGRAM_AUDIO_RETRY_MS[Math.min(programAudioFailures, PROGRAM_AUDIO_RETRY_MS.length - 1)];
      programAudioFailures += 1;
      window.clearTimeout(programAudioTimer);
      programAudioTimer = window.setTimeout(() => void startProgramAudio(), delay);
    };

    // The song the program page has on air, played here from the same file and kept in step with the page's own
    // position. Alana sends no sound into the room, so this is how a rundown song reaches the guests' ears.
    let songBed: { url: string; element: HTMLAudioElement; source: MediaElementAudioSourceNode } | null = null;
    let songTimer = 0;
    const stopSong = () => {
      if (!songBed) return;
      songBed.source.disconnect();
      songBed.element.pause();
      songBed.element.removeAttribute('src');
      songBed.element.load();
      songBed = null;
      diagnose('song-bed stopped');
      scheduleRebuild();
    };
    // Instants the show fires, played here from the same files: Alana sends no sound into the room.
    const instantBus = context.createGain();
    const instantsPlaying = new Map<string, HTMLAudioElement>();
    const stopInstants = () => {
      instantsPlaying.forEach((element) => {
        element.pause();
        element.removeAttribute('src');
      });
      instantsPlaying.clear();
    };
    let routerStartedAt = Date.now();
    const followInstants = async () => {
      if (cancelled) return;
      try {
        const [fired, bus] = await Promise.all([
          fetch(apiUrl(`/program/${encodeURIComponent(programId)}/instant-playback`)).then((r) => (r.ok ? r.json() : null)),
          fetch(apiUrl(`/program/${encodeURIComponent(programId)}/audio-bus`)).then((r) => (r.ok ? r.json() : null))
        ]);
        const mixer = (bus as { mixerSettings?: { instantMasterVolume?: unknown; instantMuted?: unknown; mainMasterVolume?: unknown } } | null)?.mixerSettings;
        if (mixer) {
          const level = mixer.instantMuted === true ? 0 : Number(mixer.instantMasterVolume ?? 1) * Number(mixer.mainMasterVolume ?? 1);
          if (Number.isFinite(level)) instantBus.gain.setTargetAtTime(Math.min(1, Math.max(0, level)), context.currentTime, 0.1);
        }
        if (!fired) return;
        const { instants, stoppedAt } = fired as { instants: { id: number; audioUrl: string; volume: number; triggeredAt: string }[]; stoppedAt: string | null };
        const stopped = stoppedAt ? Date.parse(stoppedAt) : 0;
        for (const [key] of instantsPlaying) if (Date.parse(key.split('|')[1]) <= stopped) { instantsPlaying.get(key)?.pause(); instantsPlaying.delete(key); }
        for (const instant of instants) {
          const key = `${instant.id}|${instant.triggeredAt}`;
          const at = Date.parse(instant.triggeredAt);
          // Only what was fired while this router runs: a restart never replays an old instant from its start.
          if (instantsPlaying.has(key) || at <= stopped || !instant.audioUrl.startsWith('https://')) continue;
          const element = new Audio();
          element.crossOrigin = 'anonymous';
          element.src = instant.audioUrl;
          instantsPlaying.set(key, element);
          const gain = context.createGain();
          gain.gain.value = Math.min(1, Math.max(0, Number(instant.volume) || 1));
          context.createMediaElementSource(element).connect(gain).connect(instantBus);
          element.addEventListener('ended', () => element.removeAttribute('src'));
          const offset = Math.max(0, (Date.now() - at) / 1000);
          if (at < routerStartedAt && offset > 600) continue;
          element.currentTime = offset;
          void element.play().then(() => diagnose('instant playing')).catch(() => diagnose('instant failed'));
        }
      } catch {
        diagnose('instants failed');
      }
    };

    const followSong = async () => {
      if (cancelled) return;
      try {
        const response = await fetch(apiUrl(`/program/${encodeURIComponent(programId)}/song-playback`));
        if (!response.ok) return;
        const playback = (await response.json()) as { audioUrl?: unknown; isPlaying?: unknown; currentTimeMs?: unknown; durationMs?: unknown; updatedAt?: unknown };
        const url = typeof playback.audioUrl === 'string' ? playback.audioUrl : '';
        const age = Date.now() - Date.parse(String(playback.updatedAt));
        const position = (Number(playback.currentTimeMs) + (Number.isFinite(age) && age > 0 ? age : 0)) / 1000;
        const duration = Number(playback.durationMs) / 1000;
        if (playback.isPlaying !== true || !url.startsWith('https://') || !Number.isFinite(position) || (Number.isFinite(duration) && duration > 0 && position >= duration)) {
          stopSong();
          return;
        }
        if (songBed?.url !== url) {
          stopSong();
          const element = new Audio();
          element.crossOrigin = 'anonymous';
          element.src = url;
          const source = context.createMediaElementSource(element);
          songBed = { url, element, source };
          element.currentTime = position;
          await element.play();
          diagnose('song-bed playing');
          scheduleRebuild();
          return;
        }
        // Kept in step with the page: a drift past a second is corrected with one seek.
        if (Math.abs(songBed.element.currentTime - position) > 1) songBed.element.currentTime = position;
        if (songBed.element.paused) await songBed.element.play();
      } catch {
        diagnose('song-bed failed');
      }
    };

    // The simulcast radio stays in the returns only while the simulcast is on: asked again every few seconds.
    let simulcastCheck = 0;
    const stopProgramAudio = () => {
      window.clearInterval(simulcastCheck);
      if (!programAudio) return;
      programAudio.source.disconnect();
      programAudio.meter.disconnect();
      programAudio.element.pause();
      programAudio.element.removeAttribute('src');
      programAudio.element.load();
      programAudio = null;
    };

    const startProgramAudio = async () => {
      if (cancelled) return;
      diagnose('program-audio requested');
      try {
        const response = await fetch(apiUrl('/webrtc/return-audio-ticket'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Renderer-Key': rendererKey },
          body: JSON.stringify({ programId })
        });
        if (!response.ok) throw new Error(`ticket_${response.status}`);
        const grant = (await response.json()) as { streamPath?: unknown; voiceFree?: unknown };
        if (typeof grant.streamPath !== 'string' || !grant.streamPath.startsWith('/radio/')) throw new Error('grant_malformed');
        if (cancelled) return;
        stopProgramAudio();
        const element = new Audio();
        element.crossOrigin = 'anonymous';
        element.preload = 'none';
        const source = context.createMediaElementSource(element);
        const meter = context.createAnalyser();
        meter.fftSize = 2048;
        source.connect(meter);
        programAudio = { element, source, meter, voiceFree: grant.voiceFree === true };
        if (grant.voiceFree === true) {
          simulcastCheck = window.setInterval(() => {
            void fetch(apiUrl('/webrtc/return-audio-ticket'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Renderer-Key': rendererKey },
              body: JSON.stringify({ programId })
            })
              .then(async (check) => (check.ok ? ((await check.json()) as { voiceFree?: unknown }).voiceFree === true : check.status < 500 || check.status === 502 ? false : true))
              .then((still) => {
                if (still || programAudio?.element !== element) return;
                diagnose('program-audio simulcast ended');
                stopProgramAudio();
                scheduleRebuild();
                retryProgramAudio();
              })
              .catch(() => undefined);
          }, 4000);
        }
        element.addEventListener('playing', () => {
          programAudioFailures = 0;
          diagnose('program-audio playing');
        });
        const dropped = (event: Event) => {
          if (programAudio?.element !== element) return;
          diagnose(`program-audio failed code=${event.type === 'ended' ? 'ended' : `media_${element.error?.code ?? 0}`}`);
          stopProgramAudio();
          scheduleRebuild();
          retryProgramAudio();
        };
        element.addEventListener('error', dropped);
        element.addEventListener('ended', dropped);
        element.src = apiUrl(grant.streamPath);
        await element.play().catch(() => {
          throw new Error('play_refused');
        });
        scheduleRebuild();
      } catch (error) {
        const code = error instanceof Error && /^(ticket_\d+|grant_malformed|play_refused)$/.test(error.message) ? error.message : 'unavailable';
        diagnose(`program-audio failed code=${code}`);
        // No radio connection, or the stream dropped: the program feeds still apply, and it is asked for again.
        stopProgramAudio();
        retryProgramAudio();
      }
    };

    const loadRoutes = async () => {
      const response = await fetch(apiUrl('/webrtc/renderer-state'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Renderer-Key': rendererKey
        },
        body: JSON.stringify({ programId })
      });
      if (!response.ok) throw new Error(`Return routing state failed (${response.status}).`);
      const payload = (await response.json()) as { routes: RouteState[]; programRoutes?: unknown; screen?: GuestScreen | null };
      const nextProgramRoutes = JSON.stringify(payload.programRoutes ?? []);
      const changed =
        JSON.stringify(routes) !== JSON.stringify(payload.routes) || JSON.stringify(screenOnAir) !== JSON.stringify(payload.screen ?? null) || nextProgramRoutes !== programRoutesJson;
      routes = payload.routes;
      screenOnAir = payload.screen ?? null;
      programRoutesJson = nextProgramRoutes;
      busRoutes = busRoutesOf(payload.programRoutes);
      if (changed) scheduleRebuild();
    };

    const start = async () => {
      if (!rendererKey) throw new Error('Renderer bootstrap key is required in the URL fragment.');
      const response = await fetch(apiUrl('/webrtc/renderer-token'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Renderer-Key': rendererKey
        },
        body: JSON.stringify(runner ? { programId, role: 'return-router' } : { programId })
      });
      if (!response.ok) throw new Error(`Renderer authorization failed (${response.status}).`);
      const credentials = (await response.json()) as {
        serverUrl: string;
        token: string;
      };
      // A page unmounted before it connected (React's development double mount) must not join: with the fixed
      // identity the two copies would replace each other in LiveKit.
      if (cancelled) return;
      room.on(RoomEvent.TrackSubscribed, addTrack);
      room.on(RoomEvent.TrackUnsubscribed, removeTrack);
      room.on(RoomEvent.ParticipantConnected, scheduleRebuild);
      room.on(RoomEvent.ParticipantDisconnected, (participant) => {
        if (participant) {
          musicLevels.delete(participant.identity);
          musicOnAir.delete(participant.identity);
        }
        scheduleRebuild();
      });
      room.on(RoomEvent.DataReceived, onGuestLevel);
      room.on(RoomEvent.Reconnecting, () => {
        setProblem(null);
        setStatus('Reconnecting return router…');
      });
      room.on(RoomEvent.Reconnected, scheduleRebuild);
      // Replaced by another router with the same identity, or the server ended the session: the runner reopens it.
      room.on(RoomEvent.Disconnected, () => {
        if (!cancelled) reportState('failed');
      });
      await room.connect(credentials.serverUrl, credentials.token, {
        autoSubscribe: true
      });
      await context.resume();
      // Only the one server-run router fills the public output (gaulatti/alcantara#905).
      if (runner && !cancelled) stopPublicForwarder = startPublicForwarder({ programId, rendererKey, programRoom: room, report: diagnose });
      await loadRoutes();
      void startProgramAudio();
      routerStartedAt = Date.now();
      songTimer = window.setInterval(() => {
        void followSong();
        void followInstants();
      }, 1000);
      keepContextRunning();
      levelsTimer = window.setInterval(() => {
        keepContextRunning();
        const program = programAudio ? String(peakOf(programAudio.meter, meterBuffer)) : 'none';
        const mixPeak = Array.from(mixes.values()).reduce((peak, mix) => Math.max(peak, peakOf(mix.meter, meterBuffer)), 0);
        const busPeak = (name: AudioBus) => {
          const bus = buses.get(name);
          return bus ? String(peakOf(bus.meter, meterBuffer)) : 'none';
        };
        diagnose(`levels program=${program} mixes=${mixes.size} mixpeak=${mixPeak} busprogram=${busPeak('program')} buspreview=${busPeak('preview')}`);
      }, LEVELS_EVERY_MS);
      stateTimer = window.setInterval(() => void loadRoutes().catch(() => setProblem(boundedProblem('route_refresh', 'Route refresh failed; the last routes still apply.'))), 3000);
      // A routes change (a TAKE, Off Program, a Preview change) is read at once from the program's public stream, so
      // the buses follow it within about a second; the poll above still catches anything the stream misses.
      if (typeof EventSource !== 'undefined') {
        events = new EventSource(apiUrl(`/program/${encodeURIComponent(programId)}/events`));
        events.onmessage = (event: MessageEvent<string>) => {
          let type: unknown = null;
          try {
            type = (JSON.parse(event.data) as { type?: unknown }).type;
          } catch {
            return;
          }
          if (type === 'routes_changed' || type === 'scene_update') void loadRoutes().catch(() => setProblem(boundedProblem('route_refresh', 'Route refresh failed; the last routes still apply.')));
        };
      }
      scheduleRebuild();
    };

    void start().catch(() => {
      reportState('failed');
      setStatus(boundedProblem('start', 'The return router could not start. Reload this page to try again.'));
    });
    return () => {
      cancelled = true;
      window.clearTimeout(rebuildTimer);
      window.clearInterval(stateTimer);
      window.clearTimeout(programAudioTimer);
      window.clearInterval(songTimer);
      stopInstants();
      songBed?.element.pause();
      window.clearInterval(levelsTimer);
      events?.close();
      stopProgramAudio();
      stopPublicForwarder?.();
      void unpublishMixes();
      inputs.forEach(releaseInput);
      room.disconnect();
      void context.close();
    };
  }, [programId]);

  return (
    <main className='flex min-h-screen items-center justify-center bg-zinc-950 p-8 text-white'>
      <div className='max-w-xl text-center'>
        <div className={`mx-auto h-4 w-4 rounded-full ${mixCount ? 'bg-emerald-400' : 'animate-pulse bg-amber-300'}`} />
        <h1 className='mt-5 text-2xl font-semibold'>Alcántara return router</h1>
        <p role='status' aria-live='polite' className='mt-3 text-white/60'>{status}</p>
        {problem ? (
          <p role='alert' className='mt-2 text-sm text-amber-200'>
            {problem}
          </p>
        ) : null}
        <p className='mt-6 text-xs text-white/35'>
          This machine-only page produces a distinct Program/Monitor/Aux N-1 mix for every connected guest, and the program's Program and Preview buses for the operator's monitor. The return runner opens it for every program with a guest on a call; nobody needs to open it by hand.
        </p>
      </div>
    </main>
  );
}
