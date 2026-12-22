CREATE TABLE "fishing_equipment_records" (
    "id" SERIAL NOT NULL,
    "recordDate" DATE NOT NULL,
    "reference" VARCHAR(190),
    "totalAmount" DECIMAL(12,2) NOT NULL,
    "recordedById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fishing_equipment_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "fishing_equipment_record_items" (
    "id" SERIAL NOT NULL,
    "recordId" INTEGER NOT NULL,
    "productId" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "productAmount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "fishing_equipment_record_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "fishing_equipment_records_recordDate_idx" ON "fishing_equipment_records"("recordDate");
CREATE UNIQUE INDEX "fishing_equipment_record_items_recordId_productId_key" ON "fishing_equipment_record_items"("recordId", "productId");
CREATE INDEX "fishing_equipment_record_items_productId_idx" ON "fishing_equipment_record_items"("productId");

ALTER TABLE "fishing_equipment_records"
ADD CONSTRAINT "fishing_equipment_records_recordedById_fkey"
FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "fishing_equipment_record_items"
ADD CONSTRAINT "fishing_equipment_record_items_recordId_fkey"
FOREIGN KEY ("recordId") REFERENCES "fishing_equipment_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "fishing_equipment_record_items"
ADD CONSTRAINT "fishing_equipment_record_items_productId_fkey"
FOREIGN KEY ("productId") REFERENCES "fishing_equipment_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
