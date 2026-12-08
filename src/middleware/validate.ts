import type { RequestHandler } from "express";
import type { ZodTypeAny } from "zod";

export const validateBody = (schema: ZodTypeAny): RequestHandler => (req, _res, next) => {
  req.body = schema.parse(req.body); // ZodError is handled by errorHandler
  next();
};
