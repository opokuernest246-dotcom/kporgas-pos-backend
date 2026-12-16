-- The manager confirmed that legacy expense entries should be cleared.
DELETE FROM "expenses";

CREATE TABLE "capital_operations" (
    "id" SERIAL NOT NULL,
    "branchId" INTEGER NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "oldCapital" DECIMAL(12,2) NOT NULL,
    "cashIn" DECIMAL(12,2) NOT NULL,
    "newLoad" DECIMAL(12,2) NOT NULL,
    "expenses" DECIMAL(12,2) NOT NULL,
    "recordedById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "capital_operations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "capital_operations_branchId_periodStart_periodEnd_idx"
ON "capital_operations"("branchId", "periodStart", "periodEnd");

ALTER TABLE "capital_operations"
ADD CONSTRAINT "capital_operations_branchId_fkey"
FOREIGN KEY ("branchId") REFERENCES "branches"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "capital_operations"
ADD CONSTRAINT "capital_operations_recordedById_fkey"
FOREIGN KEY ("recordedById") REFERENCES "users"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
