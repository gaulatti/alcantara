import { Button } from '@gaulatti/bleecker';
import { PROGRAM_LOOK_KEYS, type ProgramLook, type ProgramLookKey } from '../utils/programRow';

const ROWS: ReadonlyArray<{ key: ProgramLookKey; label: string }> = [
  { key: 'showWorldClocks', label: 'World clocks' },
  { key: 'showLogo', label: 'Logo' },
  { key: 'showPlaybackProgress', label: 'Song progress' }
];

const CHOICES: ReadonlyArray<{ value: boolean | null; label: string }> = [
  { value: true, label: 'On' },
  { value: false, label: 'Off' },
  { value: null, label: 'Per scene' }
];

/** The look with all three options named: true or false when set for the show, null when left to each scene. */
export type ProgramLookChoice = Record<ProgramLookKey, boolean | null>;

const choiceOf = (look: ProgramLook | null | undefined, key: ProgramLookKey): boolean | null => {
  const value = look?.[key];
  return typeof value === 'boolean' ? value : null;
};

/**
 * The show-wide look on the TV control page's Director tab: the clock's world clocks, logo and song progress, each on
 * or off for every scene of the show, or left to each scene. It keeps nothing itself: the page saves what it reports.
 */
export function ProgramLookControls({
  look,
  canOperate,
  onChange
}: {
  look: ProgramLook | null | undefined;
  canOperate: boolean;
  onChange: (nextLook: ProgramLookChoice) => void;
}) {
  const current = Object.fromEntries(PROGRAM_LOOK_KEYS.map((key) => [key, choiceOf(look, key)])) as ProgramLookChoice;
  return (
    <section className='mt-3 border-t border-sand/30 pt-3' aria-label='Show look'>
      <h2 className='text-sm font-semibold'>Show look</h2>
      <ul className='mt-2 flex flex-col gap-1.5'>
        {ROWS.map((row) => (
          <li key={row.key} className='flex flex-wrap items-center justify-between gap-2 text-sm'>
            <span id={`program-look-${row.key}`}>{row.label}</span>
            <div role='group' aria-labelledby={`program-look-${row.key}`} className='flex gap-1'>
              {CHOICES.map((choice) => {
                const selected = current[row.key] === choice.value;
                return (
                  <Button
                    key={choice.label}
                    type='button'
                    size='xs'
                    variant={selected ? 'primary' : 'ghost'}
                    aria-pressed={selected}
                    disabled={!canOperate}
                    onClick={() => {
                      if (!selected) onChange({ ...current, [row.key]: choice.value });
                    }}
                  >
                    {choice.label}
                  </Button>
                );
              })}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
