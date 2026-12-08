import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { env } from "./config/env.js";
import { attachSession, requireCustomHeader } from "./middleware/auth.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { branchesRouter } from "./modules/branches/branches.routes.js";
import { categoriesRouter } from "./modules/categories/categories.routes.js";
import { productsRouter } from "./modules/products/products.routes.js";
import { usersRouter } from "./modules/users/users.routes.js";
import { inventoryRouter } from "./modules/inventory/inventory.routes.js";
import { purchasesRouter } from "./modules/purchases/purchases.routes.js";
import { suppliersRouter } from "./modules/suppliers/suppliers.routes.js";
import { discountsRouter } from "./modules/discounts/discounts.routes.js";
import { salesRouter } from "./modules/sales/sales.routes.js";
import { paymentMethodsRouter, settingsRouter } from "./modules/settings/settings.routes.js";
import { paymentsPublicRouter, paymentsRouter } from "./modules/payments/payments.routes.js";
import { smsLogsRouter } from "./modules/sms/smslogs.routes.js";
import { transfersRouter } from "./modules/transfers/transfers.routes.js";
import { expensesRouter } from "./modules/expenses/expenses.routes.js";
import { returnsRouter } from "./modules/returns/returns.routes.js";
import { reportsRouter } from "./modules/reports/reports.routes.js";
import { managerRouter } from "./modules/manager/manager.routes.js";
import { auditRouter } from "./modules/audit/audit.routes.js";

export const app = express();
app.set("trust proxy", 1);
app.use(helmet());
app.use(cors({ origin: env.CLIENT_ORIGIN, credentials: true }));
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());

app.get("/api/health", (_req, res) => res.json({ ok: true }));

// Public provider endpoints: no session, and no CSRF header (Hubtel cannot send one). Protected by an unguessable token and status verification.
app.use("/api/payments", paymentsPublicRouter);

app.use("/api", requireCustomHeader, attachSession);
app.use("/api/auth", authRouter);
app.use("/api/branches", branchesRouter);
app.use("/api/manager", managerRouter);
app.use("/api/audit-logs", auditRouter);
app.use("/api/users", usersRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/products", productsRouter);
app.use("/api/inventory", inventoryRouter);
app.use("/api/suppliers", suppliersRouter);
app.use("/api/purchases", purchasesRouter);
app.use("/api/sales", salesRouter);
app.use("/api/discount-rules", discountsRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/transfers", transfersRouter);
app.use("/api/expenses", expensesRouter);
app.use("/api/returns", returnsRouter);
app.use("/api/reports", reportsRouter);
app.use("/api/sms-logs", smsLogsRouter);
app.use("/api/payment-methods", paymentMethodsRouter);

app.use("/api", (_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Endpoint not found." } }));
app.use(errorHandler);
