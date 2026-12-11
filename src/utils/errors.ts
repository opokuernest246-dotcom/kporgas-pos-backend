export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
export const unauthorized = () => new AppError(401, "UNAUTHORIZED", "Please sign in to continue.");
export const forbidden = (msg = "You do not have permission to do this.") => new AppError(403, "FORBIDDEN", msg);
export const notFound = (what = "Record") => new AppError(404, "NOT_FOUND", `${what} not found.`);
export const conflict = (msg: string) => new AppError(409, "CONFLICT", msg);
export const badRequest = (msg: string) => new AppError(400, "BAD_REQUEST", msg);
 