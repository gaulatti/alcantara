import { authFetch } from '../../services/api';
import { CallChatPanel, type ChatTab } from './CallChat';
import { sendFailure, useChatPoll } from './useChatPoll';

/** The caller desk's side of the chat: the program's general chat and one thread per guest. */
export function StudioChat({
  programId,
  guests,
  canOperate
}: {
  programId: string;
  guests: { id: string; displayName: string }[];
  canOperate: boolean;
}) {
  const chat = useChatPoll(() => authFetch(`/webrtc/chat?programId=${encodeURIComponent(programId)}`), programId);
  if (chat.absent || !chat.list) return null;
  const tabs: ChatTab[] = [
    { key: 'general', label: 'Everyone', invitationId: null },
    ...guests.map((guest) => ({ key: guest.id, label: guest.displayName, invitationId: guest.id }))
  ];
  return (
    <div>
      <h2 className='text-sm font-semibold'>Chat</h2>
      <CallChatPanel
        tone='desk'
        tabs={tabs}
        messages={chat.list.messages}
        mine={(message) => message.author === 'studio'}
        sendDisabled={canOperate ? undefined : 'Your account can read the chat but not write in it.'}
        onSend={async (tab, body) => {
          const response = await authFetch('/webrtc/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ programId, invitationId: tab.invitationId, body })
          });
          if (!response.ok) throw await sendFailure(response);
          await chat.refresh();
        }}
      />
      {chat.stale ? <p className='mt-1 text-xs text-terracotta'>The chat is not updating.</p> : null}
    </div>
  );
}
