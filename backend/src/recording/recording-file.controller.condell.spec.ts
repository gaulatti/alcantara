import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { RecordingDownloadTicketService } from './recording-download-ticket.service';
import { RecordingFileController } from './recording-file.controller';
import type { RecordingService } from './recording.service';

// croccante#68: the download of a part recorded by Croccante, through the same ticketed route.

function build() {
  const openFile = jest.fn();
  const tickets = new RecordingDownloadTicketService();
  const controller = new RecordingFileController(
    { openFile } as unknown as RecordingService,
    tickets,
  );
  const reply = {
    raw: { once: jest.fn() },
    status: jest.fn().mockReturnThis(),
    headers: jest.fn().mockReturnThis(),
    send: jest.fn(),
  };
  return { openFile, tickets, controller, reply };
}

describe('RecordingFileController: a part recorded by Croccante', () => {
  it('passes the part and the range on, and answers the MPEG-TS as a stream with its headers', async () => {
    const { openFile, tickets, controller, reply } = build();
    const body = Readable.from([Buffer.from('ts')]);
    const abort = jest.fn();
    openFile.mockResolvedValue({
      status: 206,
      headers: {
        'content-type': 'video/mp2t',
        'content-length': '2',
        'content-range': 'bytes 5-6/7',
        'accept-ranges': 'bytes',
        'content-disposition': 'attachment; filename="fifthbell-rec-1-p1.ts"',
      },
      body,
      abort,
    });
    const { ticket } = tickets.issue('fifthbell');
    await controller.file(
      'fifthbell',
      ticket,
      'bytes=5-',
      reply as never,
      'p1',
    );
    expect(openFile).toHaveBeenCalledWith('fifthbell', 'p1', 'bytes=5-');
    expect(reply.status).toHaveBeenCalledWith(206);
    expect(reply.headers).toHaveBeenCalledWith({
      'content-type': 'video/mp2t',
      'content-length': '2',
      'content-range': 'bytes 5-6/7',
      'accept-ranges': 'bytes',
      'content-disposition': 'attachment; filename="fifthbell-rec-1-p1.ts"',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    // The stream itself is handed to the reply: nothing is read into memory here.
    expect(reply.send).toHaveBeenCalledWith(body);
    expect(reply.raw.once).toHaveBeenCalledWith('close', abort);
  });

  it("refuses another program's ticket and a part id that is not one, before any call", async () => {
    const { openFile, tickets, controller, reply } = build();
    const { ticket } = tickets.issue('fifthbell');
    await expect(
      controller.file(
        'modoitaliano.tv',
        ticket,
        undefined,
        reply as never,
        'p1',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.file('fifthbell', ticket, undefined, reply as never, '../p1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(openFile).not.toHaveBeenCalled();
  });

  it('answers 404 for a part with no file and 416 for a range past its end', async () => {
    const { openFile, tickets, controller, reply } = build();
    const { ticket } = tickets.issue('fifthbell');
    openFile.mockResolvedValue({ status: 404, headers: {}, body: null });
    await expect(
      controller.file('fifthbell', ticket, undefined, reply as never, 'p1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    openFile.mockResolvedValue({
      status: 416,
      headers: { 'content-range': 'bytes */7' },
      body: null,
    });
    await controller.file(
      'fifthbell',
      ticket,
      'bytes=9-',
      reply as never,
      'p1',
    );
    expect(reply.status).toHaveBeenCalledWith(416);
    expect(reply.headers).toHaveBeenCalledWith({
      'content-range': 'bytes */7',
    });
  });

  it('takes a whole recording by its id through the same route and ticket', async () => {
    const { openFile, tickets, controller, reply } = build();
    const body = Readable.from([Buffer.from('ts')]);
    openFile.mockResolvedValue({
      status: 200,
      headers: {
        'content-length': '2',
        'content-disposition': 'attachment; filename="fifthbell-rec-1.ts"',
      },
      body,
      abort: jest.fn(),
    });
    const { ticket } = tickets.issue('fifthbell');
    await controller.file(
      'fifthbell',
      ticket,
      undefined,
      reply as never,
      'rec-20261227T153012Z-a1b2c3',
    );
    expect(openFile).toHaveBeenCalledWith(
      'fifthbell',
      'rec-20261227T153012Z-a1b2c3',
      undefined,
    );
    expect(reply.status).toHaveBeenCalledWith(200);
    expect(reply.headers).toHaveBeenCalledWith(
      expect.objectContaining({
        'content-length': '2',
        'content-disposition': 'attachment; filename="fifthbell-rec-1.ts"',
      }),
    );
    expect(reply.send).toHaveBeenCalledWith(body);
  });
});
