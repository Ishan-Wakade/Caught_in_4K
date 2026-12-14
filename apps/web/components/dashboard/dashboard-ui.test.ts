import { describe, expect, it } from "vitest";
import type { CatalogRow } from "@/lib/dashboard/db";
import { catalogToCsv, filterAndSortCatalog } from "./CatalogManager";
import { filterPendingItems, toggleSelection } from "./NewItemsList";

function row(fields: Partial<CatalogRow> = {}): CatalogRow {
  return {
    id: "can",
    name: "Soda can",
    basis: "Metal cans are recyclable",
    reason: "Aluminum is accepted",
    destination: "recycle",
    status: "approved",
    confidence: null,
    times_seen: 2,
    first_seen_at: "2026-10-18T00:00:00Z",
    last_seen_at: "2026-10-18T00:00:00Z",
    ...fields,
  };
}

describe("catalog helpers", () => {
  const can = row();
  const peel = row({ id: "peel", name: "Banana peel", basis: "Food scraps", reason: null, destination: "compost", times_seen: 10 });
  const rows = [can, peel];

  it("searches name, basis, and reason while applying a destination filter", () => {
    expect(filterAndSortCatalog(rows, "  SODA ", "all", "name", "asc")).toEqual([can]);
    expect(filterAndSortCatalog(rows, "food scraps", "compost", "name", "asc")).toEqual([peel]);
    expect(filterAndSortCatalog(rows, "ALUMINUM", "recycle", "name", "asc")).toEqual([can]);
    expect(filterAndSortCatalog(rows, "aluminum", "compost", "name", "asc")).toEqual([]);
  });

  it("sorts by name, destination, and numeric sightings without rearranging the source", () => {
    expect(filterAndSortCatalog(rows, "", "all", "name", "asc")).toEqual([peel, can]);
    expect(filterAndSortCatalog(rows, "", "all", "destination", "desc")).toEqual([can, peel]);
    expect(filterAndSortCatalog(rows, "", "all", "times_seen", "desc")).toEqual([peel, can]);
    expect(filterAndSortCatalog(rows, "", "all", "times_seen", "asc")).toEqual([can, peel]);
    expect(rows).toEqual([can, peel]);
  });

  it.each(["=", "+", "-", "@", "\t", "\r"])("neutralizes CSV cells starting with %j", (prefix) => {
    const name = `${prefix}test`;
    expect(catalogToCsv([row({ name })])).toContain(`'${name}`);
  });

  it("escapes commas, double quotes, and line breaks in the same CSV field", () => {
    expect(catalogToCsv([row({ basis: 'Metal, "including cans"\nSee guide' })]))
      .toContain('"Metal, ""including cans""\nSee guide"');
  });
});

describe("pending review helpers", () => {
  it("searches pending items by name, rule text, reason, and destination", () => {
    const can = row({ status: "pending" });
    const bag = row({ id: "bag", name: "Paper bag", basis: "Food-soiled paper", reason: null, destination: "compost", status: "pending" });
    const items = [can, bag];
    expect(filterPendingItems(items, "  PaPeR bAg ")).toEqual([bag]);
    expect(filterPendingItems(items, "soiled")).toEqual([bag]);
    expect(filterPendingItems(items, "aluminum")).toEqual([can]);
    expect(filterPendingItems(items, "compost")).toEqual([bag]);
    expect(filterPendingItems(items, "missing")).toEqual([]);
  });

  it("selects or clears visible matches while preserving selections outside the filter", () => {
    const selected = new Set(["hidden", "can"]);
    const allVisible = toggleSelection(selected, ["can", "bag"]);
    expect(allVisible).toEqual(new Set(["hidden", "can", "bag"]));
    expect(toggleSelection(allVisible, ["can", "bag"])).toEqual(new Set(["hidden"]));
    expect(selected).toEqual(new Set(["hidden", "can"]));
  });

  it("handles individual actions and explicit clearing after a submission", () => {
    const selected = toggleSelection(new Set<string>(), ["can"], true);
    expect(selected.has("can")).toBe(true);
    expect(toggleSelection(selected, ["can"], false).size).toBe(0);
    expect(toggleSelection(selected, [])).toEqual(selected);
  });
});
