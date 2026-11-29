-- AlterTable
ALTER TABLE "ProgramState" ADD COLUMN     "routesVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "SourceRoute" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "previewVideo" BOOLEAN NOT NULL DEFAULT false,
    "previewAudio" BOOLEAN NOT NULL DEFAULT false,
    "programVideo" BOOLEAN NOT NULL DEFAULT false,
    "programAudio" BOOLEAN NOT NULL DEFAULT false,
    "audioFollowsVideo" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SourceRoute_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SourceRoute_programId_idx" ON "SourceRoute"("programId");

-- CreateIndex
CREATE UNIQUE INDEX "SourceRoute_programId_sourceKey_key" ON "SourceRoute"("programId", "sourceKey");

-- AddForeignKey
ALTER TABLE "SourceRoute" ADD CONSTRAINT "SourceRoute_programId_fkey" FOREIGN KEY ("programId") REFERENCES "ProgramState"("programId") ON DELETE CASCADE ON UPDATE CASCADE;

