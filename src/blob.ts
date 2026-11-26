/**
 * Blobs in JSON: a `Uint8Array` is written `{ "$blob": "<base64>" }`.
 *
 * The client uses this form to store the payload of a mutator. `encodeJson` / `decodeJson`
 * let a `Syncer` speaking JSON carry blobs: the engine itself only takes `Uint8Array`, and
 * stores any other object, `{ "$blob": … }` included, as its JSON text.
 */

export const BLOB_TAG = "$blob";

export type TaggedBlob = { [BLOB_TAG]: string };

/**
 * `Uint8Array.prototype.toBase64` / `Uint8Array.fromBase64` (ES2026). A polyfill on
 * `btoa` / `atob` for the runtimes that miss them (Chrome < 140, Node < 25), without
 * touching the globals of the app.
 */
type NativeBase64 = {
  toBase64?: (this: Uint8Array) => string;
};
type NativeFromBase64 = {
  fromBase64?: (base64: string) => Uint8Array<ArrayBuffer>;
};

const nativeToBase64 = (Uint8Array.prototype as NativeBase64).toBase64;
const nativeFromBase64 = (Uint8Array as NativeFromBase64).fromBase64;

const CHUNK = 0x8000;

export const bytesToBase64: (bytes: Uint8Array) => string = nativeToBase64
  ? (bytes) => nativeToBase64.call(bytes)
  : (bytes) => {
      let binary = "";
      for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
      }
      return btoa(binary);
    };

/** Both skip ASCII whitespace: the line breaks of PostgreSQL's `encode()` are fine. */
export const base64ToBytes: (base64: string) => Uint8Array<ArrayBuffer> = nativeFromBase64
  ? (base64) => nativeFromBase64(base64)
  : (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

function isTaggedBlob(value: unknown): value is TaggedBlob {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === BLOB_TAG &&
    typeof (value as TaggedBlob)[BLOB_TAG] === "string"
  );
}

/** `JSON.stringify` replacer: a `Uint8Array` (or `ArrayBuffer`) becomes `{ "$blob": … }`. */
export function blobReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BLOB_TAG]: bytesToBase64(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { [BLOB_TAG]: bytesToBase64(new Uint8Array(value)) };
  }
  return value;
}

/** `JSON.parse` reviver: `{ "$blob": … }` becomes a `Uint8Array`. */
export function blobReviver(_key: string, value: unknown): unknown {
  return isTaggedBlob(value) ? base64ToBytes(value[BLOB_TAG]) : value;
}

/** `JSON.stringify` that writes each `Uint8Array` as `{ "$blob": "<base64>" }`. */
export function encodeJson(value: unknown): string {
  return JSON.stringify(value, blobReplacer);
}

/** `JSON.parse` that turns each `{ "$blob": "<base64>" }` back into a `Uint8Array`. */
export function decodeJson<T = unknown>(text: string): T {
  return JSON.parse(text, blobReviver) as T;
}

/** Turns each `{ "$blob": … }` of an already parsed value into a `Uint8Array`, in place. */
export function reviveBlobs(value: unknown): unknown {
  if (isTaggedBlob(value)) {
    return base64ToBytes(value[BLOB_TAG]);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = reviveBlobs(value[i]);
    }
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = reviveBlobs(record[key]);
    }
  }
  return value;
}
