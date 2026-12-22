CREATE TABLE "fishing_equipment_cash_ins" (
    "id" SERIAL NOT NULL,
    "cashDate" DATE NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "recordedById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fishing_equipment_cash_ins_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "fishing_equipment_cash_ins_cashDate_idx" ON "fishing_equipment_cash_ins"("cashDate");

ALTER TABLE "fishing_equipment_cash_ins"
ADD CONSTRAINT "fishing_equipment_cash_ins_recordedById_fkey"
FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
