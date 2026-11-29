-- gaulatti/alcantara#897: call recordings and the egress files each one asked for.
CREATE TABLE "CallRecording" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "startedBy" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMP(3),
    "stoppedBy" TEXT,
    "lastSourceAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CallRecording_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CallRecordingTrack" (
    "id" TEXT NOT NULL,
    "recordingId" TEXT NOT NULL,
    "participantIdentity" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "objectKey" TEXT NOT NULL,
    "egressId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'starting',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CallRecordingTrack_pkey" PRIMARY KEY ("id")
);

-- One open recording per program.
CREATE UNIQUE INDEX "CallRecording_open_program_key" ON "CallRecording"("programId") WHERE "stoppedAt" IS NULL;
CREATE INDEX "CallRecording_programId_startedAt_idx" ON "CallRecording"("programId", "startedAt");
-- The claim that lets one backend instance start each attempt.
CREATE UNIQUE INDEX "CallRecordingTrack_recordingId_trackId_attempt_key" ON "CallRecordingTrack"("recordingId", "trackId", "attempt");
CREATE INDEX "CallRecordingTrack_status_idx" ON "CallRecordingTrack"("status");

ALTER TABLE "CallRecordingTrack" ADD CONSTRAINT "CallRecordingTrack_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "CallRecording"("id") ON DELETE CASCADE ON UPDATE CASCADE;
