import { ProgramService } from '../program/program.service';

describe('program playing track instant events', () => {
  it('ignores instant starts and ends without queuing playing track updates', () => {
    const service = Object.create(ProgramService.prototype) as any;
    service.trackEventChains = new Map();
    service.normalizeProgramId = jest.fn((id: string) => id);
    service.applyTrackEvent = jest.fn();
    for (const type of ['track.started', 'track.ended']) {
      service.handleTrackEvent({ type, programId: 'p', isInstant: true });
    }
    expect(service.normalizeProgramId).not.toHaveBeenCalled();
    expect(service.trackEventChains.size).toBe(0);
    expect(service.applyTrackEvent).not.toHaveBeenCalled();
  });
});
