import { Injectable } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { CallRecordingService } from '../../call-recording/call-recording.service';
import { McpToolProvider, type McpToolSpec } from '../contract';
import { actionSpec, programIdArg, readSpec } from './support';

// gaulatti/alcantara#897: MCP parity for recording a call's sources (GET, POST start and POST stop under
// /webrtc/rooms/:programId/recording). This is not the program recording of recording.ts, which drives Alana.

const permissions = ALCANTARA_PERMISSIONS.webrtc;

type Status = Awaited<ReturnType<CallRecordingService['status']>>;

const state = (status: Status) =>
  status.recording?.active
    ? `recording since ${status.recording.startedAt}`
    : 'not recording';

@Injectable()
@McpToolProvider()
export class CallRecordingMcpTools {
  constructor(private readonly recordings: CallRecordingService) {}

  specs(): McpToolSpec[] {
    return [
      readSpec({
        name: 'webrtc_call_recording_status',
        title: "Read the recording of a program's call",
        description:
          'The latest recording of the sources in a program call room: whether it is open, when it started and stopped, and each file with its participant, source, attempt, status (starting, recording, complete or failed) and object key in the recordings bucket. null when the program has never recorded. No media or links are returned.',
        permission: permissions.read,
        shape: { program_id: programIdArg },
        run: (args) => this.recordings.status(args.program_id),
      }),
      this.command(
        'start',
        'Record the sources of a call',
        'Starts recording every source in a program call room (admitted guests, the host microphone, the desktop program feed and external sources), one file per track, including those that join later. The guests are told. A program already recording keeps its recording. Refused as unavailable when the recording service does not answer.',
        'Starts recording the sources of the call',
      ),
      this.command(
        'stop',
        'Stop recording the sources of a call',
        'Stops the open recording of a program call room; each file is finished and uploaded. A stopped recording is not resumed: a later start is a new one.',
        'Stops recording the sources of the call',
      ),
    ];
  }

  private command(
    action: 'start' | 'stop',
    title: string,
    description: string,
    summary: string,
  ): McpToolSpec {
    return actionSpec({
      name: `webrtc_call_recording_${action}`,
      title,
      description,
      permission: permissions.operate,
      tier: 'A',
      shape: { program_id: programIdArg },
      load: (args) => this.recordings.status(args.program_id),
      id: (_args, status) => status.programId,
      label: (_args, status) => `${status.programId} (${state(status)})`,
      plan: (_args, status) => ({
        summary: `${summary} of ${status.programId}, now ${state(status)}.`,
        affects: [
          {
            kind: 'program',
            id: status.programId,
            name: status.programId,
          },
        ],
        recoverable: action === 'start',
      }),
      run: (args, _status, ctx) =>
        this.recordings[action](args.program_id, ctx.principal.subject),
    });
  }
}
