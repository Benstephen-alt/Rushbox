// Turns a thrown error into what a client may see. Messages the application
// throws on purpose (plain Error or errors carrying a status) are user-facing.
// Programming and platform errors (TypeError, SQLite, file system, …) can leak
// internals, so they are logged on the server and replaced by a generic message.
const internalTypes = [TypeError, ReferenceError, RangeError, EvalError, URIError];

export function isInternalError(error) {
  if (!(error instanceof Error)) return true;
  if (error.status) return false;
  if (internalTypes.some((type) => error instanceof type)) return true;
  // Node/SQLite/system errors carry codes such as ERR_SQLITE_ERROR or ENOENT.
  if (typeof error.code === "string" && /^(ERR_|E[A-Z]+$)/.test(error.code)) return true;
  if (typeof error.errno === "number" || typeof error.errcode === "number") return true;
  return false;
}

export function publicError(error, context = "Request") {
  if (typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)) {
    const conflict = ["23505", "23503", "23514", "P0001"].includes(error.code);
    const safe = [
      "Insufficient cleared balance",
      "Journal must balance",
      "Posted journals are immutable",
      "Partner already has an active package assignment",
      "Partner already has an active taxi assignment",
    ];
    return {
      status: conflict ? 409 : 503,
      message: safe.includes(error.message)
        ? error.message
        : conflict
          ? "This change conflicts with existing records. Refresh and try again."
          : "The database is temporarily unavailable. Please try again later.",
    };
  }
  if (error instanceof SyntaxError && !error.status)
    return { status: 400, message: "The request body is not valid JSON." };
  if (isInternalError(error)) {
    console.error(`${context} failed:`, error);
    return { status: 500, message: "Something went wrong. Please try again." };
  }
  return { status: error.status || 400, message: error.message };
}
