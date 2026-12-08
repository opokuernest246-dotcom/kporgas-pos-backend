import type { Role } from "@prisma/client";

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  role: Role;
  branchId: number | null;
}

declare global {
  namespace Express {
    interface Request {
      auth?: { sessionId: string; user: AuthUser };
    }
  }
}
