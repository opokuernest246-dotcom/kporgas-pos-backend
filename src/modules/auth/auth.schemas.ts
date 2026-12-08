import { z } from "zod";
export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(190),
  password: z.string().min(1).max(200),
});

const managerPhone = z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? null : value,
  z.string().trim().min(7).max(20).regex(/^\+?[0-9][0-9 ()-]*$/, "Enter a valid phone number.").nullable(),
);

export const managerProfileSchema = z.object({ phone: managerPhone });
