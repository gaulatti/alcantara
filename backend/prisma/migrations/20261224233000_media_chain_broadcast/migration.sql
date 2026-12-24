-- Owner, 2026-12-24: a program broadcasts only when it opts in, in its program settings. The flag turns its
-- media chain on. Every chain stored before this flag existed was on the air, so existing rows keep broadcasting.
ALTER TABLE "MediaChain" ADD COLUMN "broadcast" BOOLEAN NOT NULL DEFAULT false;
UPDATE "MediaChain" SET "broadcast" = true;
