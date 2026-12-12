import type { FlightCue, FlightCueKind } from './flight.types';
import { normalizeFlightItems } from './flight.service';

describe('break cue kind (gaulatti/alcantara#922)', () => {
  it('includes break in FlightCueKind', () => {
    const kind: FlightCueKind = 'break';
    expect(kind).toBe('break');
  });

  it('accepts a break cue with no instantId and keeps its kind', () => {
    const [cue] = normalizeFlightItems([{ id: 'b1', kind: 'break' }]);

    expect(cue).toBeDefined();
    expect(cue.kind).toBe('break');
    expect(cue.id).toBe('b1');
    expect(cue.instantId).toBeUndefined();
    expect(cue.songId).toBeUndefined();
    expect(cue.sceneId).toBeUndefined();
  });

  it('does not give a break cue a song or scene shape', () => {
    const cue: FlightCue = { id: 'b2', kind: 'break' };
    const [normalized] = normalizeFlightItems([cue]);

    expect(normalized.kind).not.toBe('playSong');
    expect(normalized.kind).not.toBe('scene');
    expect(normalized.songId).toBeUndefined();
    expect(normalized.sceneId).toBeUndefined();
  });

  it('still drops a cue of a kind that does not exist', () => {
    const items = normalizeFlightItems([
      { id: 'x1', kind: 'commercialBreak' },
      { id: 'b3', kind: 'break' },
    ]);

    expect(items.map((item) => item.id)).toEqual(['b3']);
  });
});
