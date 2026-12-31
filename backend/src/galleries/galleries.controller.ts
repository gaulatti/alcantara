import { Controller, Get, Param } from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { ProgramService } from '../program/program.service';
import {
  GalleriesService,
  galleryUrlsOfScenes,
  type GalleryFeed,
} from './galleries.service';

@Controller('program')
export class GalleriesController {
  constructor(
    private readonly programs: ProgramService,
    private readonly galleries: GalleriesService,
  ) {}
  @Get(':programId/galleries')
  @Public()
  async getProgramGalleries(
    @Param('programId') programId: string,
  ): Promise<{ feeds: GalleryFeed[] }> {
    const state = (await this.programs.getState(programId)) as {
      activeScene?: unknown;
      stagedScene?: unknown;
    };
    const urls = galleryUrlsOfScenes(state.activeScene, state.stagedScene);
    return {
      feeds: await Promise.all(urls.map((url) => this.galleries.getFeed(url))),
    };
  }
}
