import { useCallback, useEffect, useRef, useState } from 'react';
import { CHAT_POLL_MS, type ChatMessage } from './CallChat';

export type ChatList = { messages: ChatMessage[]; general?: boolean; you?: string };

/**
 * Reads the chat every few seconds and keeps the last list that arrived. A backend that has no chat yet answers 404:
 * then there is nothing to show (`absent`), and the page stays as it was without chat.
 */
export function useChatPoll(read: () => Promise<Response>, key: string) {
  const [list, setList] = useState<ChatList | null>(null);
  const [absent, setAbsent] = useState(false);
  const [stale, setStale] = useState(false);
  const readRef = useRef(read);
  readRef.current = read;
  // A late answer never replaces a newer one.
  const order = useRef({ asked: 0, applied: 0 });

  const refresh = useCallback(async () => {
    const asked = ++order.current.asked;
    try {
      const response = await readRef.current();
      if (response.status === 404) {
        setAbsent(true);
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as ChatList;
      // Anything but a list is not a chat: it is never shown as one.
      if (!Array.isArray(body?.messages)) throw new Error('not a chat list');
      if (asked < order.current.applied) return;
      order.current.applied = asked;
      setAbsent(false);
      setStale(false);
      setList(body);
    } catch {
      setStale(true);
    }
  }, []);

  // One read at a time: the next is timed from the end of the last, so a slow network is not piled up on.
  useEffect(() => {
    setList(null);
    let timer: number | undefined;
    let stopped = false;
    const next = async () => {
      await refresh();
      if (!stopped) timer = window.setTimeout(() => void next(), CHAT_POLL_MS);
    };
    void next();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [key, refresh]);

  return { list, absent, stale, refresh };
}

export async function sendFailure(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  return new Error(typeof body?.message === 'string' ? body.message : 'The message was not sent.');
}
