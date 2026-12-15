ALTER TABLE "AsRunRecord"
  ADD COLUMN "kind" TEXT,
  ADD COLUMN "isInstant" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "durationSeconds" DOUBLE PRECISION,
  ADD COLUMN "durationSource" TEXT;
