-- The media labels attached to a song, in order: a duet carries one per artist. Additive only.
CREATE TABLE "SongLabel" (
    "songId" INTEGER NOT NULL,
    "labelId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SongLabel_pkey" PRIMARY KEY ("songId","labelId")
);

CREATE INDEX "SongLabel_labelId_idx" ON "SongLabel"("labelId");

ALTER TABLE "SongLabel" ADD CONSTRAINT "SongLabel_songId_fkey" FOREIGN KEY ("songId") REFERENCES "Song"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SongLabel" ADD CONSTRAINT "SongLabel_labelId_fkey" FOREIGN KEY ("labelId") REFERENCES "MediaLabel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
