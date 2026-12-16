-- Keep historical SMS logs available in the database, but detach them from the application.
ALTER TABLE "sms_logs" RENAME TO "sms_logs_archive";

-- Phone OTP rows are short-lived verification state, not transaction history.
DROP TABLE "phone_otps";

-- Store legacy provider details in an archive before removing provider columns from active payments.
CREATE TABLE "payment_provider_history_archive" AS
SELECT
    "id" AS "paymentId",
    "providerName",
    "momoChannel",
    "payerPhone",
    "checkoutUrl",
    "providerTransactionId",
    "externalTransactionId",
    "failureReason",
    "lastCheckedAt"
FROM "payments"
WHERE "providerName" IS NOT NULL
   OR "momoChannel" IS NOT NULL
   OR "payerPhone" IS NOT NULL
   OR "checkoutUrl" IS NOT NULL
   OR "providerTransactionId" IS NOT NULL
   OR "externalTransactionId" IS NOT NULL
   OR "failureReason" IS NOT NULL
   OR "lastCheckedAt" IS NOT NULL;

ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "payments_callbackToken_key";
ALTER TABLE "payments"
    DROP COLUMN IF EXISTS "providerName",
    DROP COLUMN IF EXISTS "momoChannel",
    DROP COLUMN IF EXISTS "payerPhone",
    DROP COLUMN IF EXISTS "checkoutUrl",
    DROP COLUMN IF EXISTS "providerTransactionId",
    DROP COLUMN IF EXISTS "externalTransactionId",
    DROP COLUMN IF EXISTS "failureReason",
    DROP COLUMN IF EXISTS "callbackToken",
    DROP COLUMN IF EXISTS "lastCheckedAt";

DELETE FROM "system_settings" WHERE "key" = 'payment_methods';
