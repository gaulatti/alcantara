import { Room, RoomEvent, Track, type RemoteTrack } from "livekit-client";
import { useEffect, useRef, useState } from "react";
import { authFetch } from "../services/api";

/** How long to wait before joining again after the room is lost or the token is refused. */
export const ON_AIR_RETRY_MS = 5000;

export type OnAirState = "connecting" | "live" | "off-air";

/**
 * The real program on air (owner, 2026-12-24): Croccante feeds what it distributes into LiveKit room
 * `program-<stream id>`, and this plays it over WebRTC with a subscribe-only token. With no picture in the room
 * (Croccante or LiveKit down, or the program not distributed) it says so: "Off air". Silent: the monitor is visual.
 */
export function OnAirMonitor({
  programId,
  onStateChange,
}: {
  programId: string;
  onStateChange?: (state: OnAirState) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [state, setState] = useState<OnAirState>("connecting");
  const report = useRef(onStateChange);
  report.current = onStateChange;

  useEffect(() => {
    report.current?.(state);
  }, [state]);

  useEffect(() => {
    let closed = false;
    let room: Room | null = null;
    let retry: number | undefined;
    let video: RemoteTrack | null = null;

    const showVideo = (track: RemoteTrack | null) => {
      video?.detach();
      video = track;
      if (track && videoRef.current) track.attach(videoRef.current);
      setState(track ? "live" : "off-air");
    };

    const scheduleJoin = () => {
      if (closed) return;
      window.clearTimeout(retry);
      retry = window.setTimeout(() => void join(), ON_AIR_RETRY_MS);
    };

    const join = async () => {
      if (closed) return;
      room?.disconnect();
      const current = new Room({ adaptiveStream: true });
      room = current;
      current
        .on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
          if (track.kind === Track.Kind.Video) showVideo(track);
        })
        .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
          if (track === video) showVideo(null);
        })
        .on(RoomEvent.Disconnected, () => {
          if (room !== current) return;
          showVideo(null);
          scheduleJoin();
        });
      try {
        const response = await authFetch("/webrtc/program-monitor-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ programId }),
        });
        if (!response.ok) throw new Error(`token ${response.status}`);
        const { serverUrl, token } = (await response.json()) as {
          serverUrl: string;
          token: string;
        };
        if (closed || room !== current) return;
        await current.connect(serverUrl, token);
        if (closed || room !== current) {
          current.disconnect();
          return;
        }
        // Joined: live once the feed's picture is subscribed, off air until then.
        if (!video) setState("off-air");
      } catch {
        if (closed || room !== current) return;
        showVideo(null);
        scheduleJoin();
      }
    };

    void join();
    return () => {
      closed = true;
      window.clearTimeout(retry);
      video?.detach();
      room?.disconnect();
    };
  }, [programId]);

  return (
    <div className="absolute inset-0" data-on-air-state={state}>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        aria-label="Program on air"
        className="h-full w-full bg-black object-contain"
        style={{ visibility: state === "live" ? "visible" : "hidden" }}
      />
      {state !== "live" ? (
        <div
          className="switcher-monitor-empty absolute inset-0 flex flex-col items-center justify-center text-zinc-500"
        >
          <span className="text-xs font-black uppercase tracking-[0.2em]">
            {state === "connecting" ? "Connecting…" : "Off air"}
          </span>
          {state === "off-air" ? (
            <span className="mt-1 text-[10px] uppercase tracking-widest text-zinc-600">
              No program feed from distribution
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
