import type { ErrorCode, SerializedError } from "./messages.ts";

/**
 * The names of the Errors the wasm core throws (it cannot build the classes).
 * Strings, not `DatabaseLockedError.name`: a consumer's minifier may rename
 * the classes.
 */
const LOCKED = "DatabaseLockedError";
const KEY_MISMATCH = "KeyMismatchError";

/**
 * The database files are held by another context: typically the worker of a
 * page that was just reloaded or left, which lets go of them a moment after
 * the page is gone. Thrown by `start()` (or passed to `onError` when the tab
 * takes the lead later). Retrying is the caller's choice.
 */
export class DatabaseLockedError extends Error {
  name = LOCKED;
}

/**
 * The database is encrypted and the key is missing or invalid, or a key was
 * given for a plain database: when this tab opens it, or when it joins the
 * tab that opened it with another key. Thrown by `start()`.
 */
export class KeyMismatchError extends Error {
  name = KEY_MISMATCH;
  constructor(message = "cannot read database: it is encrypted and the key is missing or invalid") {
    super(message);
  }
}

/**
 * The platform was closed: by `close()` while the call was waiting, or before
 * it. The expected end of what was running when the app closed the database,
 * so the default `onSync` does not report it.
 */
export class PlatformClosedError extends Error {
  name = "PlatformClosedError";
  constructor() {
    super("platform closed");
  }
}

/** The code of a known error thrown by the wasm core, if it is one */
export function codeOf(e: unknown): ErrorCode | undefined {
  if (!(e instanceof Error)) return undefined;
  switch (e.name) {
    case LOCKED:
      return "DATABASE_LOCKED";
    case KEY_MISMATCH:
      return "KEY_MISMATCH";
  }
}

/** The error a worker reported, as the class of its code */
export function fromSerialized(error: SerializedError): Error {
  switch (error.code) {
    case "DATABASE_LOCKED":
      return new DatabaseLockedError(error.message);
    case "KEY_MISMATCH":
      return new KeyMismatchError(error.message);
    default:
      return new Error(error.message);
  }
}
