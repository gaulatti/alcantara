import {
  programOnTake,
  withAudioFollowsVideo,
  type AudioRoute,
} from './audio-follows-video';

const off: AudioRoute = {
  previewVideo: false,
  previewAudio: false,
  programVideo: false,
  programAudio: false,
  audioFollowsVideo: false,
};

describe('audio follows video (#904)', () => {
  it('with the flag off, a PATCH writes exactly what was asked', () => {
    expect(withAudioFollowsVideo(off, { previewVideo: true })).toEqual({
      previewVideo: true,
    });
    expect(
      withAudioFollowsVideo(
        { ...off, programVideo: true, programAudio: true },
        { programVideo: false },
      ),
    ).toEqual({
      programVideo: false,
    });
  });

  it('with the flag on, Preview audio follows Preview video', () => {
    const afv = { ...off, audioFollowsVideo: true };
    expect(withAudioFollowsVideo(afv, { previewVideo: true })).toEqual({
      previewVideo: true,
      previewAudio: true,
    });
    expect(
      withAudioFollowsVideo(
        { ...afv, previewAudio: true, previewVideo: true },
        { previewVideo: false },
      ),
    ).toEqual({
      previewVideo: false,
      previewAudio: false,
    });
  });

  it('turning Program video off with the flag on also turns Program audio off', () => {
    const live = {
      ...off,
      programVideo: true,
      programAudio: true,
      audioFollowsVideo: true,
    };
    expect(withAudioFollowsVideo(live, { programVideo: false })).toEqual({
      programVideo: false,
      programAudio: false,
    });
  });

  it('turning the flag on brings both audio fields into line at once', () => {
    const mismatched = {
      ...off,
      previewVideo: true,
      previewAudio: false,
      programVideo: true,
      programAudio: false,
    };
    expect(
      withAudioFollowsVideo(mismatched, { audioFollowsVideo: true }),
    ).toEqual({
      audioFollowsVideo: true,
      previewAudio: true,
      programAudio: true,
    });
  });

  it('turning the flag off leaves the audio fields as they are', () => {
    const afv = {
      ...off,
      previewVideo: true,
      previewAudio: false,
      audioFollowsVideo: true,
    };
    expect(withAudioFollowsVideo(afv, { audioFollowsVideo: false })).toEqual({
      audioFollowsVideo: false,
    });
  });

  it('a Preview change does not move Program audio', () => {
    const afv = {
      ...off,
      programVideo: true,
      programAudio: false,
      audioFollowsVideo: true,
    };
    expect(withAudioFollowsVideo(afv, { previewVideo: true })).toEqual({
      previewVideo: true,
      previewAudio: true,
    });
  });

  it('a TAKE with the flag on puts the picture and its sound on Program', () => {
    expect(
      programOnTake({
        ...off,
        previewVideo: true,
        previewAudio: false,
        audioFollowsVideo: true,
      }),
    ).toEqual({
      programVideo: true,
      programAudio: true,
    });
  });

  it('a TAKE with the flag on and no picture puts nothing on Program', () => {
    expect(
      programOnTake({
        ...off,
        previewVideo: false,
        previewAudio: true,
        audioFollowsVideo: true,
      }),
    ).toEqual({
      programVideo: false,
      programAudio: false,
    });
  });

  it('a TAKE with the flag off copies Preview audio as before', () => {
    expect(
      programOnTake({ ...off, previewVideo: true, previewAudio: false }),
    ).toEqual({
      programVideo: true,
      programAudio: false,
    });
    expect(programOnTake(undefined)).toEqual({
      programVideo: false,
      programAudio: false,
    });
  });
});
