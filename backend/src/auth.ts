// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
// Password hashing with Bun's native bcrypt. It runs off the main thread, so a
// burst of logins cannot stall the event loop the way the old pure-JS bcrypt did.
// Cost 12 is the modern baseline. Bun.password.verify reads the cost from each
// stored hash, so existing bcryptjs hashes (any cost) keep verifying. Bun only
// accepts the $2b$ prefix, so $2a$ and $2y$ hashes are read as $2b$: for
// passwords up to 72 bytes (all we accept) the three variants are the same
// algorithm and produce the same hash.
const BCRYPT_COST = 12;

/** Rewrites a $2a$/$2y$ bcrypt prefix to $2b$, which Bun.password.verify accepts. */
export function normalizeBcryptPrefix(hash: string): string {
  return /^\$2[ay]\$/.test(hash) ? `$2b$${hash.slice(4)}` : hash;
}

/** bcrypt only uses the first 72 bytes of a password; longer ones are refused. */
export const MAX_PASSWORD_BYTES = 72;
/** Minimum length for a password set through the API. */
export const MIN_PASSWORD_LENGTH = 12;

export function passwordByteLength(password: string): number {
  return Buffer.byteLength(password, "utf8");
}

/** Error message when a password is too long for bcrypt, else null. */
export function passwordTooLong(password: string): string | null {
  return passwordByteLength(password) > MAX_PASSWORD_BYTES
    ? `Password must be at most ${MAX_PASSWORD_BYTES} bytes`
    : null;
}

/**
 * Longest password accepted when checking an existing one (login, current
 * password). Passwords set before the 72-byte limit may be longer: bcryptjs
 * silently used only their first 72 bytes.
 */
export const MAX_VERIFY_PASSWORD_LENGTH = 1024;

/**
 * What bcrypt actually reads: the UTF-8 bytes, cut at 72. Bun prehashes longer
 * input with SHA-512 instead, which would never match a bcryptjs hash of a long
 * password, so the cut is made here, the same way bcryptjs made it.
 */
export function bcryptInput(password: string): string | Uint8Array {
  const bytes = Buffer.from(password, "utf8");
  return bytes.length > MAX_PASSWORD_BYTES ? new Uint8Array(bytes.subarray(0, MAX_PASSWORD_BYTES)) : password;
}

/** True when a stored hash should be replaced by a fresh $2b$ cost-12 hash. */
export function needsRehash(hash: string): boolean {
  return !hash.startsWith(`$2b$${BCRYPT_COST}$`);
}

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(bcryptInput(password), { algorithm: "bcrypt", cost: BCRYPT_COST });
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!hash) {
    return false;
  }
  try {
    return await Bun.password.verify(bcryptInput(password), normalizeBcryptPrefix(hash));
  } catch {
    // Unknown or malformed hash format: never a match.
    return false;
  }
}

let dummyPasswordHash: Promise<string> | null = null;

/** Runs a real bcrypt compare when the account does not exist, so login timing stays even. */
export async function verifyAgainstDummy(password: string): Promise<void> {
  if (!dummyPasswordHash) {
    dummyPasswordHash = hashPassword("timing-pad");
  }
  await verifyPassword(password, await dummyPasswordHash);
}
