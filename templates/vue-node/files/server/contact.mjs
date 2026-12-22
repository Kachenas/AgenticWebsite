// Contact inquiry validation. Pure, so it is unit-tested without a server.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LIMITS = { name: 200, email: 320, message: 5_000 };

/** Returns `{ ok: true, value }` or `{ ok: false, errors }` with a message per invalid field. */
export function validateInquiry(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, errors: { body: "Expected a JSON object" } };
  }
  const errors = {};
  const value = {};
  for (const field of ["name", "email", "message"]) {
    const raw = body[field];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") errors[field] = "Required";
    else if (text.length > LIMITS[field]) errors[field] = `At most ${LIMITS[field]} characters`;
    else value[field] = text;
  }
  if (value.email && !EMAIL.test(value.email)) errors.email = "Enter a valid email address";
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}
