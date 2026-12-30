import {
  ConflictException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Readable } from 'node:stream';
import {
  CondellRecorder,
  RecorderRejectedError,
  RecorderUnavailableError,
  type RecorderTarget,
} from '../condell/condell-recorder';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { AlanaRecordingClient } from './alana-recording.client';
import type { RecordingStatus, TapeStatus } from './recording.contract';

type RecordingAction = 'start' | 'stop';

export interface OpenedRecordingFile {
  status: number;
  headers: Record<string, string>;
  body: Readable | null;
  abort: () => void;
}

/**
 * croccante#68: the recorder of a program, wherever it is. A program that broadcasts through a Condell chain is
 * recorded by Croccante (the `recording.id` label of its Distribute order); every other program keeps the recorder
 * in Alana, unchanged. Both answer the console's recording status; Croccante's adds the list of recorded parts.
 *
 * A recorder that cannot be used is a 503 with a closed `reason` and one plain sentence, never a guess at a state.
 */
@Injectable()
export class RecordingService {
  private readonly logger = new Logger(RecordingService.name);

  constructor(
    private readonly alana: AlanaRecordingClient,
    @Optional() private readonly condell?: CondellRecorder,
    @Optional() private readonly metrics?: ManagedMetricsService,
  ) {}

  status(programId: string): Promise<RecordingStatus> {
    // With no Condell recorder wired, Alana is called at once, exactly as before.
    if (!this.condell) return this.alana.status(programId);
    return this.statusOf(programId);
  }

  private async statusOf(programId: string): Promise<RecordingStatus> {
    const target = await this.target(programId);
    if (!target) return this.alana.status(programId);
    return this.guard(() => this.condell!.status(programId, target));
  }

  command(
    programId: string,
    action: RecordingAction,
    idempotencyKey: string,
  ): Promise<RecordingStatus> {
    if (!this.condell)
      return this.alana.command(programId, action, idempotencyKey);
    return this.commandOf(programId, action, idempotencyKey);
  }

  private async commandOf(
    programId: string,
    action: RecordingAction,
    idempotencyKey: string,
  ): Promise<RecordingStatus> {
    const target = await this.target(programId);
    if (!target) return this.alana.command(programId, action, idempotencyKey);
    try {
      const status = await this.guard(() =>
        action === 'start'
          ? this.condell!.start(programId, target)
          : this.condell!.stop(programId, target),
      );
      this.audit(action, 'accepted', action === 'start' ? 202 : 200);
      return status;
    } catch (error) {
      const body =
        error instanceof ConflictException ||
        error instanceof ServiceUnavailableException
          ? (error.getResponse() as { reason?: string })
          : {};
      this.audit(
        action,
        body.reason ?? 'unknown',
        error instanceof ConflictException ? 409 : 503,
      );
      throw error;
    }
  }

  /** The tape is Alana's alone: a Condell render has none. */
  tapeStatus(programId: string): Promise<TapeStatus> {
    return this.alana.tapeStatus(programId);
  }

  tapeCommand(
    programId: string,
    action: RecordingAction,
    idempotencyKey: string,
  ): Promise<TapeStatus> {
    return this.alana.tapeCommand(programId, action, idempotencyKey);
  }

  /** The recorded file: one part's MPEG-TS from Croccante or a whole recording's (by its id), or Alana's final MP4. */
  async openFile(
    programId: string,
    partId: string | undefined,
    range: string | undefined,
  ): Promise<OpenedRecordingFile> {
    const target = await this.target(programId);
    if (!target) return this.alana.openRecordingFile(programId, range);
    return this.guard(() => this.condell!.open(target, partId, range));
  }

  /** Croccante, when it is the program's recorder. A lookup that fails leaves the program on the legacy recorder. */
  private async target(programId: string): Promise<RecorderTarget | null> {
    if (!this.condell) return null;
    try {
      return await this.condell.target(programId);
    } catch {
      return null;
    }
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof RecorderUnavailableError)
        throw new ServiceUnavailableException({
          error: 'RECORDING_UNAVAILABLE',
          reason: error.reason,
          message: error.message,
        });
      if (error instanceof RecorderRejectedError)
        throw new ConflictException({
          error: 'RECORDING_COMMAND_REJECTED',
          reason: error.reason,
        });
      throw error;
    }
  }

  /** The same closed fields as Alana's commands: no program, id, address or free text. */
  private audit(action: RecordingAction, result: string, status: number) {
    this.metrics?.recordRecordingCommand(action, result);
    this.logger.log(
      JSON.stringify({
        event: 'recording-command',
        recorder: 'croccante',
        action,
        result,
        status,
      }),
    );
  }
}
