ALTER TABLE "stock_transfer_items" ADD COLUMN "purchaseItemId" INTEGER;

ALTER TABLE "stock_transfer_items"
ADD CONSTRAINT "stock_transfer_items_purchaseItemId_fkey"
FOREIGN KEY ("purchaseItemId") REFERENCES "purchase_items"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "stock_transfer_items_purchaseItemId_idx"
ON "stock_transfer_items"("purchaseItemId");
