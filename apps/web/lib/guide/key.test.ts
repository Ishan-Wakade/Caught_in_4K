import { afterEach, describe, expect, it, vi } from "vitest";
import { readGuideKey } from "./redact";

afterEach(() => vi.unstubAllGlobals());

function browser(hash: string, blocked = false) {
  const saved = new Map<string, string>();
  const replaceState = vi.fn();
  vi.stubGlobal("window", { location: { hash, pathname: "/camera", search: "?debug" }, history: { replaceState } });
  vi.stubGlobal("localStorage", {
    setItem: (k: string, v: string) => { if (blocked) throw new Error("blocked"); saved.set(k, v); },
    getItem: (k: string) => { if (blocked) throw new Error("blocked"); return saved.get(k) ?? null; },
    removeItem: (k: string) => saved.delete(k),
  });
  return { saved, replaceState };
}

describe("guide password", () => {
  it("saves the fragment password and scrubs it while preserving page options", () => {
    const b = browser("#key=private-key&section=demo");
    expect(readGuideKey()).toBe("private-key");
    expect(b.saved.get("guide.token")).toBe("private-key");
    expect(b.replaceState).toHaveBeenCalledWith(null, "", "/camera?debug#section=demo");
  });
  it("uses the stored password on later visits", () => {
    const b = browser("");
    b.saved.set("guide.token", "stored");
    expect(readGuideKey()).toBe("stored");
  });
  it("removes the stored password when an empty key is supplied", () => {
    const b = browser("#key=");
    b.saved.set("guide.token", "stored");
    expect(readGuideKey()).toBe("");
    expect(b.saved.has("guide.token")).toBe(false);
    expect(b.replaceState).toHaveBeenCalledWith(null, "", "/camera?debug");
  });
  it("scrubs the password and uses it for this session even if storage is blocked", () => {
    const b = browser("#key=private-key", true);
    expect(readGuideKey()).toBe("private-key");
    expect(b.replaceState).toHaveBeenCalledWith(null, "", "/camera?debug");
  });
  it("visitors without a password stay on device", () => {
    browser("");
    expect(readGuideKey()).toBe("");
    browser("", true);
    expect(readGuideKey()).toBe("");
  });
});
