import { Button, Input, Select } from "@gaulatti/bleecker";
import {
  Headphones,
  Mic,
  MicOff,
  RefreshCw,
  Send,
  Trash2,
  Video,
  VideoOff,
} from "lucide-react";
import { useRef, useState } from "react";
import {
  STRIP_LABEL,
  currentCue,
  stripState,
  type Cue,
  type CueState,
  type DeskCommand,
} from "../utils/callerDesk";
import type { CallFailure, IcePath } from "../utils/callTelemetry";
import { CallPathLine } from "./CallPathLine";
import { GuestCueButtons, useGuestCue } from "./GuestCueControls";

export type ReturnField =
  | "returnVideo"
  | "returnAudioBus"
  | "sourceGain"
  | "sourceMuted"
  | "sourceDelayMs";

export interface StripParticipant {
  identity: string;
  name: string;
  slotNumber: number;
  connectionState: "connected" | "reconnecting" | "offline";
  returnVideo: "program" | "preview" | "none";
  returnAudioBus: string;
  sourceGain: number;
  sourceMuted: boolean;
  sourceDelayMs: number;
  tracks: Array<{ sid: string; source: string; muted: boolean }>;
  commands: Array<DeskCommand & { status: string }>;
  // The cue that holds now; absent from a backend that does not send it.
  cueState?: CueState | null;
  icePath?: IcePath | null;
  joinFailure?: CallFailure | null;
  // The guest's own report of the studio's return, from its latest telemetry. Null until it reports.
  returnReaching?: 'healthy' | 'stalled' | 'missing' | null;
}

/**
 * One guest as a channel strip (alcantara#301): state, return, cue and talk in
 * one place. Talk is hold-to-talk (press and hold, or hold T while the strip
 * has focus) and always closes on release. The live cue is armed, then sent;
 * the wrap cue needs a hold. Mic meters are not built yet and say
 * so.
 */
/**
 * Where a guest cued live goes out. On a radio leg the station mixes them onto the air (alcantara#875); on
 * television they appear only through a scene that carries them.
 */
export function cuedNote(programType: "tv" | "radio" | "both" | null): string {
  if (programType === "radio") return "Cued live: they go out on the radio until you wrap or stand them by.";
  if (programType === "both")
    return "Cued live: they go out on the radio. For television, press Put on air.";
  if (programType === "tv") return "Sent the live cue. Press Put on air to show them on Program.";
  return "Sent the live cue.";
}

export function GuestStrip({
  participant,
  expiresAt,
  neverJoined = false,
  programType = null,
  canOperate,
  busy,
  talking,
  draft,
  onDraftChange,
  onReturn,
  onCommand,
  onTalkStart,
  onTalkStop,
  onReplace,
  onRemove,
  onRevoke,
  soloed = false,
  onSolo,
  pan = 0,
  onPan,
  air,
  returnRunning,
}: {
  participant: StripParticipant;
  expiresAt: string;
  /** The invitation was never used: an offline participant is then invited, not dropped. */
  neverJoined?: boolean;
  /** The show's kind, which says where a cued guest goes out; null until it is known. */
  programType?: "tv" | "radio" | "both" | null;
  canOperate: boolean;
  busy: boolean;
  talking: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  onReturn: (field: ReturnField, value: string | number | boolean) => void;
  onCommand: (payload: Record<string, unknown>) => void;
  onTalkStart: () => void;
  onTalkStop: () => void;
  onReplace: () => void;
  onRemove: () => void;
  onRevoke: () => void;
  /** Whether this guest is soloed in the operator's own monitor (never on air). */
  soloed?: boolean;
  /** Toggles this guest's solo; omitted where solo is not offered. */
  onSolo?: () => void;
  /** This guest's stereo position in [-1, 1] (gaulatti/alcantara#902); centre is 0. */
  pan?: number;
  /** Saves a new position; omitted where pan is not offered. */
  onPan?: (value: number) => void;
  /** The one-click Program control (television); omitted where the show has no picture. */
  air?: {
    /** Set while this guest is on Program: `scene` names a composed scene, which this control cannot take down. */
    on: { scene: string | null } | null;
    pending: boolean;
    error: string | null;
    onToggle: (onAir: boolean) => void;
  };
  /** Whether anything is sending the studio's return to the call; undefined while unknown. */
  returnRunning?: boolean;
}) {
  const cue = currentCue(participant);
  const state = stripState(participant.connectionState, cue);
  const connected = participant.connectionState === "connected";
  const microphone = participant.tracks.find((track) => track.source.includes("microphone"));
  const camera = participant.tracks.find((track) => track.source.includes("camera"));
  const latest = participant.commands[0];
  const [talkOnAir, setTalkOnAir] = useState(false);
  // Mute and remove are confirmed in plain words before they are sent; a request to turn a device back on is not.
  const [confirming, setConfirming] = useState<'mic' | 'camera' | 'remove' | null>(null);
  const talkHeld = useRef(false);

  // Talking to a guest who was cued live needs a second, explicit confirmation.
  const canTalk = canOperate && connected && !busy && (cue !== "live" || talkOnAir);

  const startTalk = () => {
    if (!canTalk || talkHeld.current) return;
    talkHeld.current = true;
    onTalkStart();
  };
  const stopTalk = () => {
    if (!talkHeld.current) return;
    talkHeld.current = false;
    onTalkStop();
  };
  const cueControls = useGuestCue((next: Cue) => onCommand({ type: "cue", cue: next }));
  const cueDisabled = !canOperate || !connected || busy;

  return (
    <article
      className="guest-strip"
      data-state={state}
      aria-label={`Slot ${participant.slotNumber}: ${participant.name}`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
        if ((event.key === "t" || event.key === "T") && !event.repeat) startTalk();
        cueControls.spaceWhileArmed(event);
      }}
      onKeyUp={(event) => {
        if (event.key === "t" || event.key === "T") stopTalk();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) stopTalk();
      }}
    >
      <header className="guest-strip-head">
        <span className="guest-strip-slot">{String(participant.slotNumber).padStart(2, "0")}</span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-medium">{participant.name}</h3>
          <p className="text-xs text-text-secondary">
            Expires {new Date(expiresAt).toLocaleString()}
          </p>
        </div>
        <span className="guest-strip-state" data-state={state}>
          {neverJoined && state === "offline" ? "Invited, not joined" : STRIP_LABEL[state]}
        </span>
      </header>
      {air ? (
        <div className="guest-strip-air" data-on-air={air.on ? "true" : "false"}>
          <Button
            size="sm"
            variant={air.on ? "destructive" : "primary"}
            aria-pressed={Boolean(air.on)}
            disabled={!canOperate || air.pending || (air.on ? air.on.scene !== null : !connected)}
            onClick={() => air.onToggle(!air.on)}
          >
            {air.on ? "Take off air" : "Put on air"}
          </Button>
          {air.on ? (
            <span role="status" className="guest-strip-air-state">
              {air.on.scene === null ? "On Program now" : `On Program in “${air.on.scene}”: take another scene to remove them`}
            </span>
          ) : null}
          {air.error ? (
            <p role="alert" className="guest-strip-note font-semibold text-amber-300">
              {air.error}
            </p>
          ) : null}
        </div>
      ) : null}
      {/* The cue row sits above everything that appears and disappears, so a button never moves under a finger
          between the two presses of Cue live. */}
      <GuestCueButtons cue={cue} disabled={cueDisabled} controls={cueControls} />
      <CallPathLine participant={participant} />
      {/* What the producer needs to see: the guest hears the studio, or it has not reached them for 15 s. Nothing
          extra while the guest is still connecting. */}
      {/* Its line is kept whether or not there is anything to say, so the cards below do not jump. */}
      <div className="guest-strip-status">
        {connected && participant.returnReaching === 'healthy' ? (
          <p className="guest-strip-note text-emerald-300" data-return-reaching="healthy">
            Hears the studio
          </p>
        ) : null}
        {connected && participant.returnReaching === 'stalled' ? (
          <p role="status" className="guest-strip-note font-semibold text-amber-300" data-return-reaching="stalled">
            Studio sound not reaching guest
          </p>
        ) : null}
        {connected && participant.returnReaching !== 'healthy' && returnRunning === false ? (
          <p className="guest-strip-note" data-return-running="false">
            The studio return is not running for this show
          </p>
        ) : null}
      </div>
      {/* On a television show the note says what is left to do, so it goes once they are on Program. */}
      {state === "cued-live" && !(programType === "tv" && air?.on) ? (
        <p className="guest-strip-note">{cuedNote(programType)}</p>
      ) : null}
      {confirming ? (
        <div role="group" aria-label="Confirm" className="guest-strip-row">
          <p className="text-sm">
            {confirming === 'remove'
              ? `Remove ${participant.name} from the call? They drop off now. Their link still works until it expires, so they can rejoin.`
              : confirming === 'mic'
                ? `Mute ${participant.name}'s microphone now? It is switched off at once.`
                : `Turn off ${participant.name}'s camera now? It is switched off at once.`}
          </p>
          <Button
            size="xs"
            variant="destructive"
            disabled={busy}
            onClick={() => {
              if (confirming === 'remove') onRemove();
              else onCommand({ type: 'media', device: confirming === 'mic' ? 'microphone' : 'camera', enabled: false });
              setConfirming(null);
            }}
          >
            {confirming === 'remove' ? 'Remove from call' : confirming === 'mic' ? 'Mute microphone' : 'Turn off camera'}
          </Button>
          <Button size="xs" variant="secondary" onClick={() => setConfirming(null)}>
            Keep
          </Button>
        </div>
      ) : null}
      <div className="guest-strip-av" aria-label="Audio and video">
        <span data-av={microphone ? (microphone.muted ? 'muted' : 'on') : 'none'}>
          {microphone ? (microphone.muted ? 'Audio muted' : 'Audio on') : 'Audio not sent'}
        </span>
        <span data-av={camera ? (camera.muted ? 'off' : 'on') : 'none'}>
          {camera ? (camera.muted ? 'Video off' : 'Video on') : 'Video not sent'}
        </span>
      </div>
      <div className="guest-strip-meter" aria-label="Mic level">
        <span>Mic</span>
        <span className="text-text-secondary">Meter not measured yet</span>
      </div>
      <div className="guest-strip-grid">
        <label>
          Return video
          <Select
            value={participant.returnVideo}
            disabled={!canOperate}
            onChange={(value) => onReturn("returnVideo", value)}
            options={[
              { value: "program", label: "Program" },
              { value: "preview", label: "Preview" },
              { value: "none", label: "None" },
            ]}
          />
        </label>
        <label>
          Return audio
          <Select
            value={participant.returnAudioBus}
            disabled={!canOperate}
            onChange={(value) => onReturn("returnAudioBus", value)}
            options={[
              { value: "master", label: "Program / Master" },
              { value: "monitor", label: "Operator monitor" },
              ...Array.from({ length: 8 }, (_, index) => ({
                value: `aux-${index + 1}`,
                label: `Aux / IFB ${index + 1}`,
              })),
            ]}
          />
        </label>
        <label>
          Level in returns
          <Select
            value={String(participant.sourceGain)}
            disabled={!canOperate}
            onChange={(value) => onReturn("sourceGain", Number(value))}
            options={[0, 0.25, 0.5, 0.75, 1].map((value) => ({
              value: String(value),
              label: `${Math.round(value * 100)}%`,
            }))}
          />
        </label>
        <label>
          Sync delay
          <Select
            value={String(participant.sourceDelayMs)}
            disabled={!canOperate}
            onChange={(value) => onReturn("sourceDelayMs", Number(value))}
            options={[0, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000].map((value) => ({
              value: String(value),
              label: `${value} ms`,
            }))}
          />
        </label>
      </div>
      <div className="guest-strip-row">
        {onSolo ? (
          <Button
            size="xs"
            variant={soloed ? "destructive" : "secondary"}
            disabled={!canOperate || !connected}
            aria-pressed={soloed}
            aria-label={`Solo ${participant.name} in your monitor`}
            title="Hear only this guest in your monitor. Never sent to air or to the guest."
            onClick={onSolo}
          >
            <Headphones size={13} /> {soloed ? "Soloed" : "Solo"}
          </Button>
        ) : null}
        {onPan ? (
          <label className="guest-strip-pan" title="Stereo position in the stereo program and your monitor. Radio air stays mono.">
            <span className="text-xs">Pan</span>
            <input
              type="range"
              min={-1}
              max={1}
              step={0.05}
              value={pan}
              disabled={!canOperate}
              aria-label={`Pan ${participant.name}`}
              aria-valuetext={pan === 0 ? "centre" : pan < 0 ? `${Math.round(-pan * 100)}% left` : `${Math.round(pan * 100)}% right`}
              onChange={(event) => onPan(Number(event.target.value))}
            />
          </label>
        ) : null}
      </div>
      <div className="guest-strip-row">
        <Button
          size="xs"
          variant={participant.sourceMuted ? "destructive" : "secondary"}
          disabled={!canOperate}
          onClick={() => onReturn("sourceMuted", !participant.sourceMuted)}
        >
          {participant.sourceMuted ? <MicOff size={13} /> : <Mic size={13} />}
          {participant.sourceMuted ? "Muted in returns" : "Routed to returns"}
        </Button>
        <Button
          size="xs"
          variant="secondary"
          disabled={!canOperate || !microphone || busy}
          onClick={() => (microphone?.muted ? onCommand({ type: "media", device: "microphone", enabled: true }) : setConfirming("mic"))}
        >
          {microphone?.muted ? <MicOff size={13} /> : <Mic size={13} />}
          {microphone?.muted ? "Request mic" : "Mute mic"}
        </Button>
        <Button
          size="xs"
          variant="secondary"
          disabled={!canOperate || !camera || busy}
          onClick={() => (camera?.muted ? onCommand({ type: "media", device: "camera", enabled: true }) : setConfirming("camera"))}
        >
          {camera?.muted ? <VideoOff size={13} /> : <Video size={13} />}
          {camera?.muted ? "Request camera" : "Mute camera"}
        </Button>
      </div>
      <div className="guest-strip-row">
        <Button
          size="xs"
          variant={talking ? "destructive" : "secondary"}
          disabled={!canTalk && !talking}
          aria-pressed={talking}
          onPointerDown={startTalk}
          onPointerUp={stopTalk}
          onPointerLeave={stopTalk}
          title={
            cue === "live" && !talkOnAir
              ? "This guest was cued live: confirm talk on air first"
              : "Hold to talk privately, or hold T"
          }
        >
          <Headphones size={13} /> {talking ? "Talking… release to stop" : "Hold · talk (T)"}
        </Button>
        {cue === "live" ? (
          <label className="guest-strip-confirm" title="Talkback reaches only this guest. It never goes to air.">
            <input
              type="checkbox"
              checked={talkOnAir}
              disabled={!canOperate}
              onChange={(event) => setTalkOnAir(event.target.checked)}
            />
            Allow private talk while live (never on air)
          </label>
        ) : null}
      </div>
      <div className="guest-strip-row">
        <Input
          aria-label={`Message ${participant.name}`}
          value={draft}
          maxLength={500}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder="Private studio message"
        />
        <Button
          size="xs"
          aria-label={`Send message to ${participant.name}`}
          disabled={!canOperate || !draft.trim() || busy}
          onClick={() => onCommand({ type: "message", text: draft })}
        >
          <Send size={13} />
        </Button>
      </div>
      {latest ? (
        <p className="text-xs text-text-secondary">
          Latest {latest.type}: <strong>{latest.status}</strong>
        </p>
      ) : null}
      <footer className="guest-strip-row guest-strip-foot">
        <Button size="xs" variant="ghost" disabled={!canOperate || busy} onClick={onReplace}>
          <RefreshCw size={13} /> Replace link
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={!canOperate || participant.connectionState === "offline" || busy}
          onClick={() => setConfirming("remove")}
        >
          Remove session
        </Button>
        <Button size="xs" variant="destructive" disabled={!canOperate || busy} onClick={onRevoke}>
          <Trash2 size={13} /> Revoke
        </Button>
      </footer>
    </article>
  );
}
