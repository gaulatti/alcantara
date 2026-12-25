import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';

export const MAX_SONG_LABELS = 10;

export interface SongLabelsRow {
  songId: number;
  labelIds: string[];
}

/**
 * The media labels attached to a song, in order. A duet carries one per artist, and the song recipe takes the
 * pictures from all of them. A song with none uses its artist's label (ArtistLabelsService).
 */
@Injectable()
export class SongLabelsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The songs the caller's team may see: its own and the catalog's, which carry no team. */
  private visible(callerTeam: number) {
    return callerTeam > 0
      ? { OR: [{ teamId: callerTeam }, { teamId: null }] }
      : {};
  }

  async list(callerTeam: number): Promise<SongLabelsRow[]> {
    const rows = await this.prisma.songLabel.findMany({
      where: { song: this.visible(callerTeam) },
      orderBy: [{ songId: 'asc' }, { position: 'asc' }],
      select: { songId: true, labelId: true },
    });
    const bySong = new Map<number, string[]>();
    for (const { songId, labelId } of rows)
      bySong.set(songId, [...(bySong.get(songId) ?? []), labelId]);
    return [...bySong].map(([songId, labelIds]) => ({ songId, labelIds }));
  }

  async songLabelsFor(songId: number): Promise<string[]> {
    const rows = await this.prisma.songLabel.findMany({
      where: { songId },
      orderBy: { position: 'asc' },
      select: { labelId: true },
    });
    return rows.map((row) => row.labelId);
  }

  /** Replaces the song's labels with these, in this order; an empty list removes them. */
  async set(
    callerTeam: number,
    songId: unknown,
    labelIds: unknown,
  ): Promise<SongLabelsRow> {
    if (!Number.isInteger(songId) || (songId as number) <= 0)
      throw new BadRequestException('songId must be a song id');
    if (
      !Array.isArray(labelIds) ||
      labelIds.length > MAX_SONG_LABELS ||
      labelIds.some((id) => typeof id !== 'string' || !id) ||
      new Set(labelIds).size !== labelIds.length
    )
      throw new BadRequestException(
        `labelIds must be up to ${MAX_SONG_LABELS} different label ids`,
      );
    const id = songId as number;
    const ids = labelIds as string[];
    const song = await this.prisma.song.findFirst({
      where: { id, ...this.visible(callerTeam) },
      select: { id: true },
    });
    if (!song) throw new NotFoundException('Song not found');
    const labels = await this.prisma.mediaLabel.count({
      where: { id: { in: ids }, ...this.visible(callerTeam) },
    });
    if (labels !== ids.length)
      throw new BadRequestException('A label does not exist for this team');
    await this.prisma.$transaction([
      this.prisma.songLabel.deleteMany({ where: { songId: id } }),
      this.prisma.songLabel.createMany({
        data: ids.map((labelId, position) => ({
          songId: id,
          labelId,
          position,
        })),
      }),
    ]);
    return { songId: id, labelIds: ids };
  }
}
