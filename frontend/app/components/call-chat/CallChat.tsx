import { Button, Input } from '@gaulatti/bleecker';
import { Send } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';

export type ChatMessage = {
  id: number;
  thread: 'general' | 'direct';
  invitationId: string | null;
  author: 'studio' | 'guest';
  authorId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
};

/** One conversation: the program's general chat (`general`) or a one-to-one thread with a guest. */
export type ChatTab = { key: string; label: string; invitationId: string | null };

export const CHAT_BODY_MAX = 500;
export const CHAT_POLL_MS = 3000;

export const inTab = (message: ChatMessage, tab: ChatTab) =>
  tab.invitationId === null ? message.thread === 'general' : message.invitationId === tab.invitationId;

/**
 * The chat panel of the caller desk and the guest page (gaulatti/alcantara#895): tabs for the conversations, the
 * messages as plain text, and one line to write. `mine` says which messages the reader wrote; the others count as
 * unread until their tab is opened.
 */
export function CallChatPanel({
  tabs,
  messages,
  mine,
  onSend,
  sendDisabled,
  tone
}: {
  tabs: ChatTab[];
  messages: ChatMessage[];
  mine: (message: ChatMessage) => boolean;
  /** Resolves when the studio has the message; rejects with the words to show. */
  onSend: (tab: ChatTab, text: string) => Promise<void>;
  sendDisabled?: string;
  tone: 'desk' | 'guest';
}) {
  const [activeKey, setActiveKey] = useState('');
  const active = tabs.find((tab) => tab.key === activeKey) ?? tabs[0];
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const logRef = useRef<HTMLUListElement | null>(null);
  const shown = active ? messages.filter((message) => inTab(message, active)) : [];
  const newest = shown.at(-1)?.id ?? 0;

  useEffect(() => {
    if (!active) return;
    setSeen((current) => (current[active.key] >= newest ? current : { ...current, [active.key]: newest }));
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [active?.key, newest]);

  if (!active) return null;
  const draft = drafts[active.key] ?? '';
  const unread = (tab: ChatTab) =>
    tab.key === active.key
      ? 0
      : messages.filter((message) => inTab(message, tab) && !mine(message) && message.id > (seen[tab.key] ?? 0)).length;
  const muted = tone === 'guest' ? 'text-white/60' : 'text-text-secondary';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sending || sendDisabled) return;
    setSending(true);
    setError('');
    try {
      await onSend(active, text);
      setDrafts((current) => ({ ...current, [active.key]: '' }));
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : 'The message was not sent.');
    } finally {
      setSending(false);
    }
  };

  return (
    <section
      aria-label='Chat'
      className={`rounded-[var(--radius-ui)] border p-3 ${tone === 'guest' ? 'border-white/10 bg-white/[0.04] text-white' : 'border-sea/20'}`}
    >
      <div role='group' aria-label='Conversations' className='flex flex-wrap gap-1'>
        {tabs.map((tab) => (
          <Button
            key={tab.key}
            type='button'
            size='sm'
            variant={tab.key === active.key ? 'primary' : 'secondary'}
            aria-pressed={tab.key === active.key}
            onClick={() => {
              setActiveKey(tab.key);
              setError('');
            }}
          >
            {tab.label}
            {unread(tab) ? <span aria-label={`${unread(tab)} unread`}> · {unread(tab)}</span> : null}
          </Button>
        ))}
      </div>
      <ul ref={logRef} role='log' aria-label={`Messages: ${active.label}`} className='mt-2 max-h-56 space-y-1 overflow-y-auto text-sm'>
        {shown.length ? (
          shown.map((message) => (
            <li key={message.id} className='break-words'>
              <strong>{mine(message) ? 'You' : message.authorName}</strong>
              <time dateTime={message.createdAt} className={`ml-1 text-xs ${muted}`}>
                {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </time>
              <span className='ml-2'>{message.body}</span>
            </li>
          ))
        ) : (
          <li className={muted}>No messages yet.</li>
        )}
      </ul>
      <form className='mt-2 flex gap-2' onSubmit={(event) => void submit(event)}>
        <Input
          aria-label={`Message to ${active.label}`}
          placeholder={`Message ${active.label}`}
          value={draft}
          maxLength={CHAT_BODY_MAX}
          disabled={Boolean(sendDisabled)}
          onChange={(event) => setDrafts((current) => ({ ...current, [active.key]: event.target.value }))}
          className='min-w-0 flex-1'
        />
        <Button type='submit' size='sm' aria-label='Send message' disabled={Boolean(sendDisabled) || sending || !draft.trim()}>
          <Send size={14} aria-hidden='true' />
        </Button>
      </form>
      {sendDisabled ? <p className={`mt-1 text-xs ${muted}`}>{sendDisabled}</p> : null}
      {error ? (
        <p role='alert' className={`mt-1 text-xs ${tone === 'guest' ? 'text-amber-200' : 'text-terracotta'}`}>
          {error}
        </p>
      ) : null}
    </section>
  );
}
