import { describe, expect, it } from "vitest";
import { parsePort } from "./DockerPage";

describe("parsePort", () => {
  it("treats blank text as clearing the value", () => {
    expect(parsePort("")).toEqual({ invalid: false });
    expect(parsePort("   ")).toEqual({ invalid: false });
  });

  it("accepts a port number", () => {
    expect(parsePort("80")).toEqual({ invalid: false, port: 80 });
    expect(parsePort(" 65535 ")).toEqual({ invalid: false, port: 65535 });
    expect(parsePort("0")).toEqual({ invalid: false, port: 0 });
  });

  // The form used to compare against `Number.NaN`, which is never equal to
  // itself, so invalid text was accepted silently and reached the spec.
  it("reports text that is not a port instead of returning NaN", () => {
    for (const text of ["abc", "8.5", "-1", "65536", "1e3", "0x50", "Infinity", "80 90"]) {
      const result = parsePort(text);
      expect(result.invalid, text).toBe(true);
      expect(result.port, text).toBeUndefined();
    }
  });
});
