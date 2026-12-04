// The backends answer an error in two shapes: { error: "message", code } (the
// router's json helpers) and { error: { code, message } } (the outbox). The
// shell's request() keeps the body on `payload`, so this reads either shape.
export function apiFailure(caught, fallback = "The request failed") {
  const payload = caught?.payload;
  const nested = payload?.error && typeof payload.error === "object" ? payload.error : null;
  const own = typeof caught?.message === "string" && caught.message !== "[object Object]" ? caught.message : "";
  return {
    status: caught?.status,
    code: caught?.code || nested?.code || payload?.code || "",
    message: nested?.message || own || fallback,
  };
}
