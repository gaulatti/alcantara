-- The call chat (gaulatti/alcantara#895). Additive: one new table. No "invitationId" is a program's general chat; with
-- one it is the one-to-one thread between the studio and that guest.
CREATE TABLE "CallChatMessage" (
    "id" SERIAL NOT NULL,
    "programId" TEXT NOT NULL,
    "invitationId" TEXT,
    "authorId" TEXT,
    "authorName" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CallChatMessage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CallChatMessage_programId_id_idx" ON "CallChatMessage"("programId", "id");
CREATE INDEX "CallChatMessage_authorId_createdAt_idx" ON "CallChatMessage"("authorId", "createdAt");
