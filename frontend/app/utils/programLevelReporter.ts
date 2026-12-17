import { ConnectionState, Room } from 'livekit-client';

export interface ProgramReportedLevel {
  vu: number;
  peak: number;
  peakHold: number;
}

export interface ProgramReportedLevels {
  song: ProgramReportedLevel;
  instants: ProgramReportedLevel;
  sceneInstant: ProgramReportedLevel;
  stream: ProgramReportedLevel;
  main: ProgramReportedLevel;
}

export interface ProgramLevelReporterOptions {
  read: () => ProgramReportedLevels;
  send: (levels: ProgramReportedLevels) => void | Promise<void>;
  now?: () => number;
  setInterval?: (callback: () => void, delay: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}

export const PROGRAM_LEVEL_READ_INTERVAL_MS = 60;
export const PROGRAM_LEVEL_SEND_INTERVAL_MS = 100;
export const PROGRAM_LEVEL_SILENT_HEARTBEAT_MS = 5000;

export function createProgramLevelReporter(options: ProgramLevelReporterOptions) {
  const now = options.now ?? Date.now;
  const schedule = options.setInterval ?? setInterval;
  const cancel = options.clearInterval ?? clearInterval;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let lastSentSilent = false;
  let hasSent = false;

  const tick = () => {
    const levels = options.read();
    const silent = Object.values(levels).every((level) => level.vu <= 0.001 && level.peak <= 0.001);
    const current = now();
    if (current - lastSentAt < PROGRAM_LEVEL_SEND_INTERVAL_MS) {
      return;
    }
    if (silent && hasSent && lastSentSilent && current - lastSentAt < PROGRAM_LEVEL_SILENT_HEARTBEAT_MS) {
      return;
    }
    lastSentAt = current;
    lastSentSilent = silent;
    hasSent = true;
    try {
      void Promise.resolve(options.send(levels)).catch(() => undefined);
    } catch {
      // A transient report failure must not stop future readings.
    }
  };

  const timer = schedule(tick, PROGRAM_LEVEL_READ_INTERVAL_MS);
  return { tick, stop: () => cancel(timer) };
}

/** Speaker telemetry only: never subscribe to, attach, or inspect a media track. */
export function createProgramStreamTelemetry(
  getCredentials: () => Promise<{ serverUrl: string; token: string }>,
) {
  const room = new Room();
  let stopped = false;
  void (async () => {
    try {
      const credentials = await getCredentials();
      if (stopped) return;
      await room.connect(credentials.serverUrl, credentials.token, { autoSubscribe: false });
      if (stopped) await room.disconnect();
    } catch {
      // Unavailable source telemetry reports silence; song/instant reports continue.
    }
  })();
  return {
    read: (sourceId: string | number) => {
      if (stopped || room.state !== ConnectionState.Connected) return 0;
      const level = room.remoteParticipants.get(`source-${sourceId}`)?.audioLevel;
      return typeof level === 'number' && Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    },
    stop: () => { stopped = true; void room.disconnect(); },
  };
}
