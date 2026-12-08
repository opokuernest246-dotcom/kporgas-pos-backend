import dotenv from "dotenv";
dotenv.config({ path: ".env.test" }); // must run before src/config/env.ts is imported
// Tests never touch a real provider.
process.env.PAYMENTS_MODE = "mock";
process.env.SMS_MODE = "mock";
process.env.PAYMENTS_REQUIRE_PHONE_OTP = "true";
