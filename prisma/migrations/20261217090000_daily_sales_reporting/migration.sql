ALTER TABLE "branch_daily_closings"
ADD COLUMN "salesAmount" DECIMAL(12, 2);

CREATE INDEX "branch_daily_closings_closingDate_idx"
ON "branch_daily_closings"("closingDate");
