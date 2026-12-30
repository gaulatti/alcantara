import { Button, Card, Input } from '@gaulatti/bleecker';
import { Copy } from 'lucide-react';
import { useState } from 'react';
import { publicOrigin } from '../../utils/publicOrigin';
import { setInvitationLink, slugProblem, type Invitation } from './guestCalls';

/**
 * Each open invitation's custom link: a short address the operator chooses (/join/<slug>), set or changed at any time.
 * It opens what the invitation's private link opens; the private link keeps working.
 */
export function InvitationLinks({ invitations, canOperate, onChanged }: { invitations: readonly Invitation[]; canOperate: boolean; onChanged: () => Promise<void> | void }) {
  if (!invitations.length) return null;
  return (
    <Card variant='outlined' className='p-5'>
      <h2 className='text-base font-medium'>Customize link</h2>
      <p className='mt-1 text-xs text-text-secondary'>
        A short link you choose for a guest. Anyone who has it can ask to join; they wait until you admit them, and a guest you already admitted goes straight back in.
      </p>
      <ul className='mt-4 space-y-4'>
        {invitations.map((invitation) => (
          <InvitationLink key={invitation.id} invitation={invitation} canOperate={canOperate} onChanged={onChanged} />
        ))}
      </ul>
    </Card>
  );
}

function InvitationLink({ invitation, canOperate, onChanged }: { invitation: Invitation; canOperate: boolean; onChanged: () => Promise<void> | void }) {
  // Null until typed in: the list is read again every few seconds and must not undo what is being typed.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const stored = invitation.slug ?? '';
  const value = draft ?? stored;
  const slug = value.trim().toLowerCase();
  const prefix = `${publicOrigin()}/join/`;
  const url = invitation.customPath ? `${publicOrigin()}${invitation.customPath}` : null;

  const save = async () => {
    const problem = slugProblem(slug);
    if (problem) return setError(problem);
    setSaving(true);
    setError('');
    setCopied(false);
    try {
      await setInvitationLink(invitation.id, slug || null);
      await onChanged();
      setDraft(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The link could not be saved. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <li aria-label={`Link for ${invitation.displayName}`}>
      <p className='text-sm'>
        <span className='font-mono text-xs text-text-secondary'>{String(invitation.slotNumber).padStart(2, '0')}</span> {invitation.displayName}
      </p>
      <div className='mt-1 flex items-center gap-2'>
        <Input
          aria-label={`Custom link for ${invitation.displayName}`}
          value={value}
          disabled={!canOperate || saving}
          maxLength={40}
          placeholder='morning-show'
          onChange={(event) => {
            setDraft(event.target.value);
            setError('');
          }}
        />
        <Button size='sm' variant='secondary' disabled={!canOperate || slug === stored} loading={saving} onClick={() => void save()}>
          {stored && !slug ? 'Remove' : 'Save'}
        </Button>
      </div>
      {slug && slug !== stored ? (
        <p className='mt-1 break-all font-mono text-xs text-text-secondary'>
          {prefix}
          {slug}
        </p>
      ) : null}
      {error ? (
        <p role='alert' className='mt-1 text-xs text-terracotta'>
          {error}
        </p>
      ) : null}
      {url ? (
        <div className='mt-2 flex items-center gap-2'>
          <p className='break-all font-mono text-xs'>{url}</p>
          <Button size='sm' aria-label={`Copy custom link for ${invitation.displayName}`} onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}>
            <Copy size={14} /> {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
