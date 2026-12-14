import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaService } from '../prisma.service';
import { ALCANTARA_PERMISSIONS as P } from '../auth/permissions';
import { MediaAssetsController } from '../media-assets/media-assets.controller';
import { MediaAssetsService } from '../media-assets/media-assets.service';
import { UploadsController } from './uploads.controller';
import { UploadsModule } from './uploads.module';
import { UploadsService } from './uploads.service';

const send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send })),
  PutObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
jest.mock('music-metadata', () => ({ parseBuffer: jest.fn() }), {
  virtual: true,
});

const buffer = Buffer.from('fictional MP4 bytes');
const file = (mimeType = 'video/mp4', filename = 'clip.mp4') => ({
  user: { authorization: { teamId: 17 } },
  file: async () => ({
    mimetype: mimeType,
    filename,
    toBuffer: async () => buffer,
  }),
});

describe('clip multipart upload to VIDEO asset', () => {
  const create = jest.fn();
  const extend = jest.fn();
  let service: UploadsService;
  let controller: UploadsController;

  it('includes the protected clip route in the authorization audit inventory', () => {
    const inventory = JSON.parse(
      readFileSync(
        join(__dirname, '../api-surface/route-inventory.json'),
        'utf8',
      ),
    ) as Array<{ method: string; path: string }>;
    expect(inventory.filter((route) => route.path === '/uploads/clip')).toEqual(
      [
        {
          method: 'POST',
          path: '/uploads/clip',
          public: false,
          permission: P.upload.create,
        },
      ],
    );
  });

  beforeEach(() => {
    send.mockReset().mockResolvedValue({});
    create.mockReset().mockImplementation(async ({ data }) => data);
    extend.mockReset().mockImplementation((extension) => ({
      mediaAsset: {
        create: (args: unknown) =>
          extension.query.$allModels.$allOperations({
            model: 'MediaAsset',
            operation: 'create',
            args,
            query: create,
          }),
      },
    }));
    service = new UploadsService(
      {
        get: (key: string) => (key === 'MEDIA_S3_BUCKET' ? 'clips' : undefined),
      } as never,
      { $extends: extend } as never,
    );
    controller = new UploadsController(service);
  });

  it.each(['clip.mp4', 'CLIP.MP4'])(
    'stores %s bytes and creates a team-owned VIDEO row',
    async (filename) => {
      const result = await controller.uploadClip(file('video/mp4', filename));
      expect(send).toHaveBeenCalledWith({
        input: {
          Bucket: 'clips',
          Key: result.key,
          Body: buffer,
          ContentType: 'video/mp4',
        },
      });
      expect(result.key).toMatch(/^clip\/.*\.mp4$/);
      expect(extend).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'team-17' }),
      );
      expect(create).toHaveBeenCalledWith({
        data: {
          id: result.assetId,
          teamId: 17,
          mediaType: 'VIDEO',
          name: filename,
          sourceUrl: result.url,
        },
      });
      expect(result.assetId).toMatch(/^media:/);
    },
  );

  it.each([
    ['audio/mpeg', 'clip.mp4'],
    ['image/png', 'clip.png'],
    ['video/webm', 'clip.mp4'],
    ['video/mp4', 'clip.webm'],
    ['video/mp4', 'clip'],
    ['', 'clip.mp4'],
  ])('refuses %s with %s as 400 before any write', async (mime, filename) => {
    await expect(
      controller.uploadClip(file(mime, filename)),
    ).rejects.toMatchObject({ status: 400 });
    expect(send).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('lets a non-wildcard media operator retrieve, label and delete an uploaded clip', async () => {
    // In-memory persistence evaluates the real authorization and tenant filters;
    // the upload and catalog controllers/services and scoped Prisma path are real.
    type Row = Record<string, any>;
    const matches = (row: Row, where: Row): boolean =>
      Object.entries(where).every(([key, value]) => {
        if (key === 'AND')
          return value.every((part: Row) => matches(row, part));
        if (key === 'OR') return value.some((part: Row) => matches(row, part));
        if (value && typeof value === 'object' && 'isNot' in value)
          return row[key] != null;
        return row[key] === value;
      });
    let stored: Row | null = null;
    create.mockImplementation(async ({ data }) => {
      stored = {
        ...data,
        kind: null,
        enabled: true,
        image: null,
        audioClip: null,
        backgroundAudio: null,
        song: null,
        transition: null,
        songCovers: [],
        labels: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return stored;
    });
    const rows = (where: Row) =>
      stored && matches(stored, where) ? [stored] : [];
    const operations = {
      create,
      findMany: jest.fn(async ({ where }) => rows(where)),
      count: jest.fn(async ({ where }) => rows(where).length),
      findFirst: jest.fn(async ({ where }) => rows(where)[0] ?? null),
      findUnique: jest.fn(async ({ where }) => rows(where)[0] ?? null),
      delete: jest.fn(async () => {
        stored = null;
      }),
    };
    const label = {
      id: 'label:clips',
      name: 'Clips',
      description: null,
      teamId: 17,
    };
    const assignment = jest.fn(async ({ data }) => {
      stored!.labels = [{ label, position: data.position }];
    });
    const transaction = {
      $queryRaw: jest.fn(),
      mediaAssetLabel: {
        findMany: jest.fn(async () => []),
        deleteMany: jest.fn(),
        aggregate: jest.fn(async () => ({ _max: { position: null } })),
        create: assignment,
      },
    };
    const prisma = {
      $extends: extend,
      $transaction: jest.fn(async (work) => work(transaction)),
    };
    extend.mockImplementation((extension) => ({
      $transaction: prisma.$transaction,
      mediaAsset: Object.fromEntries(
        Object.entries(operations).map(([operation, query]) => [
          operation,
          (args: unknown) =>
            extension.query.$allModels.$allOperations({
              model: 'MediaAsset',
              operation,
              args,
              query,
            }),
        ]),
      ),
      mediaLabel: { findMany: jest.fn(async () => [label]) },
    }));
    const metrics = { recordMediaLabelAssignment: jest.fn() };
    const catalog = new MediaAssetsController(
      new MediaAssetsService(prisma as never, metrics as never, {} as never),
    );
    const request = (permissions: string[], teamId = 17) => ({
      user: { authorization: { teamId, permissions } },
    });
    const operator = request([
      P.access,
      P.upload.create,
      P.media.read,
      P.media.manage,
    ]);
    const reader = request([P.access, P.media.read]);
    const unrelated = request([
      P.access,
      P.upload.create,
      P.stinger.read,
      P.stinger.manage,
    ]);
    const result = await controller.uploadClip({
      ...file(),
      user: operator.user,
    });
    const id = result.assetId!;
    expect((await catalog.findAll(operator)).data).toEqual([
      expect.objectContaining({
        id,
        mediaType: 'VIDEO',
        sourceUrl: result.url,
      }),
    ]);
    await expect(catalog.findOne(id, reader)).resolves.toMatchObject({
      id,
      mediaType: 'VIDEO',
    });
    expect((await catalog.findAll(unrelated)).data).toEqual([]);
    await expect(catalog.findOne(id, unrelated)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      catalog.findOne(id, request(operator.user.authorization.permissions, 18)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      catalog.replaceAssetLabels(id, { labelIds: [label.id] }, reader),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      catalog.removeStandaloneAsset(id, reader),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      catalog.replaceAssetLabels(id, { labelIds: [label.id] }, unrelated),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      catalog.removeStandaloneAsset(id, unrelated),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      catalog.replaceAssetLabels(id, { labelIds: [label.id] }, operator),
    ).resolves.toMatchObject({
      id,
      labels: [{ id: label.id, name: 'Clips', description: null, position: 0 }],
    });
    expect(assignment).toHaveBeenCalledWith({
      data: { assetId: id, labelId: label.id, position: 0 },
    });
    await expect(catalog.removeStandaloneAsset(id, operator)).resolves.toEqual({
      deletedMediaAssetId: id,
    });
    await expect(catalog.findOne(id, operator)).rejects.toMatchObject({
      status: 404,
    });
    expect(metrics.recordMediaLabelAssignment).toHaveBeenCalledWith('success');
  });

  it('requires caller team before reading or storing bytes', async () => {
    const request = { file: jest.fn() };
    await expect(controller.uploadClip(request)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(request.file).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the 200 MiB cap for clips', async () => {
    await expect(
      service.upload({
        kind: 'clip',
        teamId: 17,
        buffer: { length: 200 * 1024 * 1024 + 1 } as Buffer,
        mimeType: 'video/mp4',
        originalFilename: 'clip.mp4',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(send).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps stingers webm-only and does not create a clip row for them', async () => {
    await expect(controller.uploadStinger(file())).rejects.toMatchObject({
      status: 400,
    });
    expect(send).not.toHaveBeenCalled();
    await expect(
      controller.uploadStinger(file('video/webm', 'transition.webm')),
    ).resolves.toMatchObject({ contentType: 'video/webm' });
    expect(create).not.toHaveBeenCalled();
  });

  it('does not create a row when object storage fails', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error('storage unavailable'));
    try {
      await expect(controller.uploadClip(file())).rejects.toMatchObject({
        status: 500,
      });
      expect(create).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('does not return success when the row cannot be created', async () => {
    create.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(controller.uploadClip(file())).rejects.toThrow(
      'database unavailable',
    );
  });

  it('wires the clip endpoint through the real module and service', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          ignoreEnvFile: true,
          isGlobal: true,
          load: [() => ({ MEDIA_S3_BUCKET: 'clips' })],
        }),
        UploadsModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue({ $extends: extend })
      .compile();
    try {
      await expect(
        module.get(UploadsController).uploadClip(file()),
      ).resolves.toHaveProperty('assetId');
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ mediaType: 'VIDEO', teamId: 17 }),
        }),
      );
    } finally {
      await module.close();
    }
  });
});
