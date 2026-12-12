// Tool answers whose outcome isn't just ok or error (step 16): REFUSALS (a
// 403 for the role, a confirmation that failed) and QUESTIONS (the two-call
// "Confirmation needed" answer). The audit log records them as "refused"
// and "confirm". A WeakMap: it marks the result object itself, keeps nothing
// alive, and adds no field the client would see.
export const MARKED = new WeakMap<object, "refused" | "confirm">();

export function markRefused<T extends object>(result: T): T {
  MARKED.set(result, "refused");
  return result;
}

export function markAsked<T extends object>(result: T): T {
  MARKED.set(result, "confirm");
  return result;
}
