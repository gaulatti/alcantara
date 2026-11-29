-- gaulatti/alcantara#902: per-source stereo pan. Additive: no existing table changes. Rollback: DROP TABLE "SourcePan";
CREATE TABLE "SourcePan" (
    "id" SERIAL NOT NULL,
    "programId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "pan" DOUBLE PRECISION NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SourcePan_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SourcePan_programId_sourceKey_key" ON "SourcePan"("programId", "sourceKey");
