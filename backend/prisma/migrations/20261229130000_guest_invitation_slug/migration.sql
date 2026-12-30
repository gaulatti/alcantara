-- A custom, readable call link per invitation (/join/<slug>). Null: the invitation has only its private link.
-- Additive only.
ALTER TABLE "GuestInvitation" ADD COLUMN "slug" TEXT;
CREATE UNIQUE INDEX "GuestInvitation_slug_key" ON "GuestInvitation"("slug");
