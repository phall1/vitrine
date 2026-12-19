import { VitrineApiError } from "@vitrine/shared";

/** SPEC "CLI": 0 ok, 2 usage, 3 conflict, 4 auth, 1 other. */
export const EXIT = { ok: 0, other: 1, usage: 2, conflict: 3, auth: 4 } as const;

export class UsageError extends Error {
  readonly hint: string | undefined;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "UsageError";
    this.hint = hint;
  }
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export function exitCodeFor(err: unknown): number {
  if (err instanceof UsageError) return EXIT.usage;
  if (err instanceof AuthError) return EXIT.auth;
  if (err instanceof VitrineApiError) {
    if (err.status === 409) return EXIT.conflict;
    if (err.status === 401 || err.status === 403) return EXIT.auth;
  }
  return EXIT.other;
}
