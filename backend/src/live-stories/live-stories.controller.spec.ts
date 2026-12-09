import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { LiveStoriesController } from './live-stories.controller';
import { LiveStoriesModule } from './live-stories.module';
import { LiveStoriesService } from './live-stories.service';
import type { ProgramService } from '../program/program.service';

describe('LiveStoriesController', () => {
  it("reads only the stories the program's on-air and staged scenes follow", async () => {
    const getState = jest.fn().mockResolvedValue({
      activeScene: {
        metadata: JSON.stringify({
          chyron: { liveStoryUrl: 'https://news.example.com/a' },
        }),
      },
      stagedScene: {
        metadata: JSON.stringify({
          chyron: { liveStoryUrl: 'https://news.example.com/b' },
        }),
      },
      scenes: [
        {
          metadata: JSON.stringify({
            chyron: { liveStoryUrl: 'https://news.example.com/not-on-air' },
          }),
        },
      ],
    });
    const getFeed = jest.fn((url: string) => Promise.resolve({ url }));
    const controller = new LiveStoriesController(
      { getState } as unknown as ProgramService,
      { getFeed } as unknown as LiveStoriesService,
    );
    await expect(controller.getProgramLiveStories('main')).resolves.toEqual({
      feeds: [
        { url: 'https://news.example.com/a' },
        { url: 'https://news.example.com/b' },
      ],
    });
    expect(getState).toHaveBeenCalledWith('main');
    expect(getFeed).toHaveBeenCalledTimes(2);
  });

  it('answers no feeds for a program that follows none', async () => {
    const getFeed = jest.fn();
    const controller = new LiveStoriesController(
      { getState: () => Promise.resolve({}) } as unknown as ProgramService,
      { getFeed } as unknown as LiveStoriesService,
    );
    await expect(controller.getProgramLiveStories('main')).resolves.toEqual({
      feeds: [],
    });
    expect(getFeed).not.toHaveBeenCalled();
  });

  it('is public and builds its service with optional metrics', () => {
    expect(
      new Reflector().get(
        IS_PUBLIC_KEY,
        Object.getOwnPropertyDescriptor(
          LiveStoriesController.prototype,
          'getProgramLiveStories',
        )?.value as () => unknown,
      ),
    ).toBe(true);
    const providers = Reflect.getMetadata(
      'providers',
      LiveStoriesModule,
    ) as Array<{ useFactory: (metrics?: unknown) => unknown }>;
    expect(providers[0].useFactory(undefined)).toBeInstanceOf(
      LiveStoriesService,
    );
  });
});
