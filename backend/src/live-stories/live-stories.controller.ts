import { Controller, Get, Param } from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { ProgramService } from '../program/program.service';
import {
  LiveStoriesService,
  liveStoryUrlsOfScenes,
  type LiveStoryFeed,
} from './live-stories.service';

@Controller('program')
export class LiveStoriesController {
  constructor(
    private readonly programs: ProgramService,
    private readonly liveStories: LiveStoriesService,
  ) {}

  /**
   * The live stories the program's on-air and staged scenes follow (a chyron's `liveStoryUrl`), each with its newest
   * updates, for the on-air page. Public like the program's state: it repeats what the story pages already publish,
   * and only a story an operator linked in a scene is ever read.
   */
  @Get(':programId/live-stories')
  @Public()
  async getProgramLiveStories(
    @Param('programId') programId: string,
  ): Promise<{ feeds: LiveStoryFeed[] }> {
    const state = (await this.programs.getState(programId)) as {
      activeScene?: unknown;
      stagedScene?: unknown;
    };
    const urls = liveStoryUrlsOfScenes(state.activeScene, state.stagedScene);
    return {
      feeds: await Promise.all(
        urls.map((url) => this.liveStories.getFeed(url)),
      ),
    };
  }
}
