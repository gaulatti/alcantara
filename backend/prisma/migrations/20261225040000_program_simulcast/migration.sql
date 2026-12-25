-- A television program attached to a radio program, and whether it simulcasts it. Additive only.
CREATE TABLE "ProgramSimulcast" (
    "programId" TEXT NOT NULL,
    "radioProgramId" TEXT NOT NULL,
    "recipeId" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "cuedPlaybackId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProgramSimulcast_pkey" PRIMARY KEY ("programId")
);

CREATE INDEX "ProgramSimulcast_radioProgramId_idx" ON "ProgramSimulcast"("radioProgramId");

ALTER TABLE "ProgramSimulcast" ADD CONSTRAINT "ProgramSimulcast_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("programId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProgramSimulcast" ADD CONSTRAINT "ProgramSimulcast_radioProgramId_fkey" FOREIGN KEY ("radioProgramId") REFERENCES "Program"("programId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProgramSimulcast" ADD CONSTRAINT "ProgramSimulcast_recipeId_fkey" FOREIGN KEY ("recipeId") REFERENCES "RundownRecipe"("id") ON DELETE SET NULL ON UPDATE CASCADE;
