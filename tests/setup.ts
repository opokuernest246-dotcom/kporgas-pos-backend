import dotenv from "dotenv";
dotenv.config({ path: ".env.test" }); // must run before src/config/env.ts is imported

// Use the direct connection for PrismaClient tests instead of the pooler URL.
if (process.env.DIRECT_URL) process.env.DATABASE_URL = process.env.DIRECT_URL;
