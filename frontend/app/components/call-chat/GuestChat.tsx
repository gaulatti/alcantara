import { tr } from '../guest/guestI18n';
import { apiUrl } from '../../utils/apiBaseUrl';
import { CallChatPanel, type ChatTab } from './CallChat';
import { sendFailure, useChatPoll } from './useChatPoll';

const post = (path: string, body: object) =>
  fetch(apiUrl(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/**
 * The guest page's side of the chat, on the call session alone: the studio one-to-one, and the general chat once the
 * studio has let the guest in.
 */
export function GuestChat({ sessionToken }: { sessionToken: string }) {
  const chat = useChatPoll(() => post('/webrtc/session/chat', { sessionToken }), sessionToken);
  if (chat.absent || !chat.list?.you) return null;
  const you = chat.list.you;
  const studio: ChatTab = { key: 'studio', label: tr('Studio'), invitationId: you };
  const tabs = chat.list.general ? [{ key: 'general', label: tr('Everyone'), invitationId: null }, studio] : [studio];
  return (
    <div className='mx-auto mt-4 max-w-xl'>
      <CallChatPanel
        tone='guest'
        tabs={tabs}
        messages={chat.list.messages}
        mine={(message) => message.authorId === you}
        onSend={async (tab, body) => {
          const response = await post('/webrtc/session/chat/send', {
            sessionToken,
            thread: tab.invitationId === null ? 'general' : 'studio',
            body
          });
          if (!response.ok) throw await sendFailure(response);
          await chat.refresh();
        }}
      />
      {chat.stale ? <p className='mt-1 text-xs text-amber-200'>{tr('The chat is not updating.')}</p> : null}
    </div>
  );
}
