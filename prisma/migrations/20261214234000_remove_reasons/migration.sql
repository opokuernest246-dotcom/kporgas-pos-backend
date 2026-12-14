ALTER TABLE "stock_movements" DROP COLUMN "reason";
ALTER TABLE "stock_transfers" DROP COLUMN "reason";
ALTER TABLE "stock_transfers" DROP COLUMN "rejectionReason";
ALTER TABLE "returns" DROP COLUMN "reason";
ALTER TABLE "expenses" DROP COLUMN "voidReason";
