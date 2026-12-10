import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { AppError } from "../utils/errors.js";
import { env } from "../config/env.js";

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  if (err instanceof ZodError) {
    return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Some fields are invalid.",
      fields: err.issues.map(i => ({ path: i.path.join("."), message: i.message })) } });
  }
  if (typeof err === "object" && err && (err as { code?: string }).code === "P2002") {
    return res.status(409).json({ error: { code: "CONFLICT", message: "That value is already in use." } });
  }
  if (env.NODE_ENV !== "test") {
    const details = err instanceof Error ? err.stack ?? err : err;
    console.error(`Unhandled request error for ${req.method} ${req.originalUrl}:`, details);
  }
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong. Please try again." } });
};
