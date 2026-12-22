CREATE TABLE "fishing_equipment_products" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(190) NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fishing_equipment_products_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "fishing_equipment_activities" (
    "id" SERIAL NOT NULL,
    "productId" INTEGER NOT NULL,
    "activityDate" DATE NOT NULL,
    "quantitySold" INTEGER,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "productAmount" DECIMAL(12,2),
    "messagesReceived" INTEGER NOT NULL DEFAULT 0,
    "actualSalesAmount" DECIMAL(12,2),
    "recordedById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fishing_equipment_activities_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "fishing_equipment_products_name_key" ON "fishing_equipment_products"("name");
CREATE INDEX "fishing_equipment_products_isActive_idx" ON "fishing_equipment_products"("isActive");
CREATE INDEX "fishing_equipment_activities_activityDate_idx" ON "fishing_equipment_activities"("activityDate");
CREATE INDEX "fishing_equipment_activities_productId_activityDate_idx" ON "fishing_equipment_activities"("productId", "activityDate");

ALTER TABLE "fishing_equipment_products"
ADD CONSTRAINT "fishing_equipment_products_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "fishing_equipment_activities"
ADD CONSTRAINT "fishing_equipment_activities_productId_fkey"
FOREIGN KEY ("productId") REFERENCES "fishing_equipment_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "fishing_equipment_activities"
ADD CONSTRAINT "fishing_equipment_activities_recordedById_fkey"
FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
