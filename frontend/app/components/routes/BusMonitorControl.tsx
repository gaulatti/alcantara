import { Room } from 'livekit-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '../../services/api';
import { audioElementPlayer, createBusMonitor, MONITOR_CHOICES, type BusMonitor, type MonitorChoice, type MonitorRoom } from './busMonitor';

const LABEL: Record<MonitorChoice, string> = { off: 'Off', program: 'Program', preview: 'Preview', both: 'Both' };

/**
 * Listen to the Program bus, the Preview bus or both, in this browser (gaulatti/alcantara#903). The first choice other
 * than Off joins the call room receive-only; Off leaves it.
 */
export function BusMonitorControl({ programId }: { programId: string }) {
  const [choice, setChoice] = useState<MonitorChoice>('off');
  const [error, setError] = useState<string | null>(null);
  const linkRef = useRef<{ room: Room; monitor: BusMonitor } | null>(null);
  const joining = useRef<Promise<{ room: Room; monitor: BusMonitor }> | null>(null);
  const live = useRef(true);

  const leave = useCallback(() => {
    const link = linkRef.current;
    linkRef.current = null;
    joining.current = null;
    link?.monitor.dispose();
    link?.room.disconnect();
  }, []);

  const join = useCallback(async () => {
    if (linkRef.current) return linkRef.current;
    joining.current ??= (async () => {
      const response = await authFetch('/webrtc/operator-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ programId })
      });
      if (!response.ok) throw new Error('The studio room is not available for the monitor.');
      const credentials = (await response.json()) as { serverUrl: string; token: string };
      const room = new Room();
      await room.connect(credentials.serverUrl, credentials.token, { autoSubscribe: false });
      if (!live.current) {
        room.disconnect();
        throw new Error('The desk closed before the monitor could start.');
      }
      const link = { room, monitor: createBusMonitor(room as unknown as MonitorRoom, programId, audioElementPlayer()) };
      linkRef.current = link;
      return link;
    })();
    try {
      return await joining.current;
    } catch (failure) {
      joining.current = null;
      throw failure;
    }
  }, [programId]);

  const choose = useCallback(
    async (next: MonitorChoice) => {
      setChoice(next);
      if (next === 'off') {
        leave();
        setError(null);
        return;
      }
      try {
        (await join()).monitor.set(next);
        setError(null);
      } catch (failure) {
        setChoice('off');
        setError(failure instanceof Error ? failure.message : 'The monitor could not start here.');
      }
    },
    [join, leave]
  );

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      leave();
    };
  }, [leave]);

  return (
    <div className='flex flex-wrap items-center gap-2 text-sm' role='group' aria-label='Bus monitor'>
      <span className='text-text-secondary'>Monitor</span>
      {MONITOR_CHOICES.map((option) => (
        <button
          key={option}
          type='button'
          aria-pressed={choice === option}
          onClick={() => void choose(option)}
          className={`rounded-md border px-2 py-1 ${choice === option ? 'border-sea bg-sea text-white' : 'border-border text-text-primary'}`}
        >
          {LABEL[option]}
        </button>
      ))}
      {error ? (
        <span role='alert' className='text-terracotta'>
          {error}
        </span>
      ) : null}
    </div>
  );
}
