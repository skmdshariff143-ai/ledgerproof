import { z } from "zod";
import { fail, isUuid } from "./errors.js";

// Request bodies for every write route. Objects are strict, so an unknown field (a typo, or a
// claim like "role": "admin") is a 400 instead of being silently ignored.
const uuid = z.string().refine(isUuid, "must be a lowercase UUID");
// Integer paise only. z.number() refuses NaN and Infinity; the upper bound keeps every amount exact
// in a JS number and well inside the bigint columns. JSON has no NaN, and 1e400 parses to Infinity.
const amountPaise = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const email = z.string().trim().max(254);
const password = z.string().max(200);

export const schemas = {
  login: z.object({ email, password }).strict(),
  register: z.object({ email, password }).strict(),
  bootstrap: z.object({
    email: email.optional(),
    password: password.optional(),
    bootstrapSecret: z.string().max(200).optional(),
    secret: z.string().max(200).optional(),
  }).strict(),
  transfer: z.object({
    fromAccountId: uuid,
    toAccountId: uuid.optional(),
    toAccountNumber: z.string().max(32).optional(),
    amountPaise,
  }).strict(),
  deposit: z.object({ toAccountId: uuid, amountPaise }).strict(),
  withdraw: z.object({ fromAccountId: uuid, amountPaise }).strict(),
  createAccount: z.object({ ownerId: uuid }).strict(),
};

// Returns the parsed body or throws INVALID_INPUT naming the first bad field. Zod's messages
// describe the input only, never the server, so they are safe to return.
export function parseBody(schema, body) {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue.path.length > 0 ? issue.path.join(".") : "body";
  throw fail("INVALID_INPUT", `${field}: ${issue.message}`);
}
