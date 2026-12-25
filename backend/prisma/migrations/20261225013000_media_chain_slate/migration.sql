-- Owner, 2026-12-24: each program's no-source slate (Croccante), set in program settings.
ALTER TABLE "MediaChain" ADD COLUMN "slate" JSONB NOT NULL DEFAULT '{}';
