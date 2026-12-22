-- alcantara#946-2: per-program media chain. Additive only: a new table keyed by the Program, with no change
-- to any existing table and no backfill. A program without a row has no chain and keeps today's behaviour.
-- externalTargets holds only Secrets Manager references ({id, url, keyRef}); no key is ever stored.
CREATE TABLE "MediaChain" (
    "programId" TEXT NOT NULL,
    "renderService" TEXT,
    "renderUrl" TEXT,
    "distributeUrl" TEXT,
    "deliverUrl" TEXT,
    "externalTargets" JSONB NOT NULL DEFAULT '[]',
    "leaseSeconds" INTEGER NOT NULL DEFAULT 90,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MediaChain_pkey" PRIMARY KEY ("programId")
);

ALTER TABLE "MediaChain" ADD CONSTRAINT "MediaChain_programId_fkey"
    FOREIGN KEY ("programId") REFERENCES "Program"("programId") ON DELETE CASCADE ON UPDATE CASCADE;
