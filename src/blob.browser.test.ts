import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "./blob";

// the unit tests run on Node, without the native API: this covers the native path
describe("base64 in the browser", () => {
  it("uses the native Uint8Array base64", () => {
    expect(typeof (Uint8Array.prototype as { toBase64?: unknown }).toBase64).toBe("function");
  });

  it("round trips, and skips the line breaks of a server", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
    expect(bytesToBase64(bytes)).toBe("AAF/gP8=");
    expect(base64ToBytes("AAF/\ngP8=")).toEqual(bytes);
    expect(base64ToBytes("")).toEqual(new Uint8Array());
  });
});
