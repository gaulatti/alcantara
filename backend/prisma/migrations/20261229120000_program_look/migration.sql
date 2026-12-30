-- The show-wide look: clock options set for the whole program instead of per scene. Null: every option is per scene.
-- Additive only.
ALTER TABLE "ProgramState" ADD COLUMN "look" JSONB;
