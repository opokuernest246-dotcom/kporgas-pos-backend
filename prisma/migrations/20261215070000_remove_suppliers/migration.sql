ALTER TABLE "purchases" DROP CONSTRAINT "purchases_supplierId_fkey";
DROP INDEX "purchases_supplierId_invoiceRef_key";
ALTER TABLE "purchases" DROP COLUMN "supplierId";
DROP TABLE "suppliers";
