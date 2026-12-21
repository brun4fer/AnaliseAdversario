ALTER TABLE "SubMoment" ADD COLUMN "perspective" TEXT NOT NULL DEFAULT 'opponent';
CREATE INDEX "SubMoment_momentId_perspective_idx" ON "SubMoment"("momentId", "perspective");
