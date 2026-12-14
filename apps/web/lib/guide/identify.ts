/**
 * Server side of the voice guide: what is the person holding, and which bin? Same flow as the worker
 * (worker/recyclone_worker/claude_namer.py + generic.py): one Claude call on the item crops returns a catalog pick
 * and a generic description incl. "is anything held", then Jev under the city's rules for items not in the catalog.
 * Crops arrive already face-redacted by the phone. Keys stay on the server. Any provider failure -> trash.
 */
import siteJson from "../../../../contracts/fixtures/demo-site.json";
import { CATALOG_IDS, defaultTrash, fromCatalog, fromSuggestion, unsureSuggestion, type GuideMessage } from "./message";
import { LOCAL_RULES, RULES_SOURCE } from "./rules";

export type Keys = { anthropic: string; jev: string; model?: string };
/**
 * source "unclear": Claude could not see what it is (blurry, or covered by the face blackout): worth another look.
 * `name`/`confidence` are only set for source "llm" — what it was, and how sure Jev's destination suggestion was; the
 * dashboard logs it as a new-item sighting.
 */
export type Result = {
  message: GuideMessage | null;
  source: "catalog" | "llm" | "default" | "unclear" | "nothing_held";
  name?: string;
  confidence?: number | null;
};
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<Response>;

const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
export const DEFAULT_CLAUDE_MODEL = "claude-haiku-5-5";
const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const TIMEOUT_MS = 8000;

const CATALOG = (siteJson as { catalog: Array<{ catalog_item_id: string; name?: string }> }).catalog
  .filter((i) => CATALOG_IDS.includes(i.catalog_item_id))
  .map((i) => `${i.catalog_item_id}: ${i.name ?? i.catalog_item_id}`)
  .join("\n");

const CATALOG_PROMPT = (n: number) => `These ${n} images are crops of ONE object a person is carrying to a waste bin (the same object seen at different moments; a hand may be in the crop).
Choose a catalog item only if the object clearly IS that item; if it is something else, or you cannot tell, answer null and describe it in "what". Do not name a brand unless its logo or text is clearly visible.
Catalog (id: description):
${CATALOG}
Answer JSON only: {"catalog_item_id": id or null, "what": "short description of the object", "material": "main material", "brand_visible": "brand or null", "confidence": 0.0-1.0}`;

const GENERIC_PROMPT = (n: number) => `These ${n} images are crops around the hand of ONE person walking to a waste bin (faces are blacked out).
Describe the object generically, for deciding which waste bin it belongs in:
- holding: true if the person is holding any object in their hand (not just an empty hand or a sleeve)
- name: short generic name including its use; if you cannot see the object clearly enough to tell what it is, "unknown" (do not guess)
- material: one of plastic_film, rigid_plastic, paper, cardboard, metal, glass, organic, textile, foam, mixed, unknown
- form: one word for its shape or use: cup, bag, wrapper, box, napkin, bottle, can, container, utensil, food, glove, battery, phone, or other
- condition: one of clean, food_residue, liquid, unknown (only what you can see)
- hazardous: true only for batteries, electronics, chemicals, needles, or items labeled hazardous
Answer JSON only: {"holding": true, "name": "...", "material": "...", "form": "...", "condition": "...", "hazardous": false}`;

/**
 * The vision description -> the catalog's generic kind, whose bin the local rules already decide (bins.json), so
 * Jev is only asked about items the catalog does not cover (17 Oct: Jev called snack wrappers "special" at 57%).
 * By form, then material where the bin depends on it. Bags and boxes are left to Jev (a grocery bag or a clean shipping
 * box is not a chip bag or a takeout box).
 */
const KIND_BY_FORM: Record<string, string | Record<string, string>> = {
  wrapper: "item_generic_wrapper",
  napkin: "item_napkin",
  food: "item_generic_food",
  can: { metal: "item_generic_can" },
  bottle: { rigid_plastic: "item_generic_bottle", glass: "item_generic_glass" },
  cup: { rigid_plastic: "item_generic_cup", paper: "item_generic_paper_cup" },
  container: { rigid_plastic: "item_generic_container" },
  utensil: { rigid_plastic: "item_generic_utensil" },
};

/**
 * The catalog pick and generic description see the same crops; when the unsure pick (confidence < 0.5) describes something else
 * than the generic one names, neither is trusted (17 Oct: "paper wrapper or packet" vs "packaging box" -> recycling;
 * "cup lid" vs "phone" -> none). Agreeing = the generic form or a word of its name appears in the other description.
 */
export function disagree(gen: { name?: string; form?: string } | null, cat: { what?: string; confidence?: number } | null): boolean {
  const what = (cat?.what ?? "").toLowerCase();
  if (!what || (cat?.confidence ?? 1) >= 0.5) return false;
  const words = [gen?.form ?? "", ...(gen?.name ?? "").toLowerCase().split(/\W+/)].filter((w) => w.length >= 3);
  return !words.some((w) => what.includes(w.toLowerCase()));
}

export function catalogKind(item: { form?: string; material?: string; hazardous?: boolean }): string | null {
  if (item.hazardous) return null;
  const m = KIND_BY_FORM[(item.form ?? "").toLowerCase()];
  const id = typeof m === "string" ? m : m?.[(item.material ?? "").toLowerCase()];
  return id && CATALOG_IDS.includes(id) ? id : null;
}

const DESTINATIONS = {
  recycling: "Curbside recycling cart",
  compost: "Curbside compost (food scraps and the paper items the rules accept)",
  trash: "Trash (not recyclable, not compostable, not a special item)",
  special: "Not curbside: drop-off, Recycle Center, textile donation, or hazardous waste event",
};

async function post(fetchFn: Fetch, url: string, key: string, body: object): Promise<any> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return res.json();
}

const string = { type: "string" };
const VISION_SCHEMA = {
  type: "object", additionalProperties: false, required: ["catalog", "generic"],
  properties: {
    catalog: {
      type: "object", additionalProperties: false,
      required: ["catalog_item_id", "what", "material", "brand_visible", "confidence"],
      properties: { catalog_item_id: { anyOf: [string, { type: "null" }] }, what: string, material: string,
        brand_visible: { anyOf: [string, { type: "null" }] }, confidence: { type: "number" } },
    },
    generic: {
      type: "object", additionalProperties: false,
      required: ["holding", "name", "material", "form", "condition", "hazardous"],
      properties: { holding: { type: "boolean" }, name: string, material: string, form: string, condition: string,
        hazardous: { type: "boolean" } },
    },
  },
};

async function claude(fetchFn: Fetch, keys: Keys, crops: string[]): Promise<any> {
  const model = keys.model || DEFAULT_CLAUDE_MODEL;
  const r = await fetchFn(CLAUDE_URL, {
    method: "POST",
    headers: { "x-api-key": keys.anthropic, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      model, max_tokens: 800,
      ...(model === "claude-haiku-5-5" ? { thinking: { type: "disabled" } } : {}),
      output_config: { format: { type: "json_schema", schema: VISION_SCHEMA } },
      messages: [{ role: "user", content: [
        ...crops.map((url) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: url.split(",")[1] } })),
        { type: "text", text: `Return one JSON object with "catalog" and "generic" fields. Black rectangles are redacted faces, never objects.\nCatalog field:\n${CATALOG_PROMPT(crops.length)}\nGeneric field:\n${GENERIC_PROMPT(crops.length)}` },
      ] }],
    }),
  });
  if (!r.ok) throw new Error(`Claude HTTP ${r.status}`);
  const response = await r.json();
  if (response.stop_reason !== "end_turn") throw new Error("Claude did not finish identification");
  const text = response.content?.find((block: { type: string }) => block.type === "text")?.text;
  const answer = JSON.parse(text);
  if (!answer.catalog || !answer.generic || typeof answer.generic.holding !== "boolean") {
    throw new Error("Invalid Claude identification");
  }
  return answer;
}

async function jev(fetchFn: Fetch, key: string, item: object): Promise<{ choice: string; confidence: number }> {
  const r = await post(fetchFn, JEV_URL, key, {
    model: "jev-latest",
    state: JSON.stringify({ item, local_rules: LOCAL_RULES }),
    questions: { bin: { type: "choice", instructions: "Under the local rules given in the state, where should this item be disposed of?", criteria: DESTINATIONS } },
  });
  return r.answers.bin;
}

/** trace: each provider answer as it arrives (the server's GUIDE_DEBUG_DIR log); never sent to the browser. */
export async function identify(crops: string[], keys: Keys, fetchFn: Fetch = fetch as unknown as Fetch,
  trace: (step: object) => void = () => {}): Promise<Result> {
  try {
    const { catalog: cat, generic: gen } = await claude(fetchFn, keys, crops);
    trace({ claude_catalog: cat, claude_generic: gen });
    if (gen && gen.holding === false) return { message: null, source: "nothing_held" };
    if (cat && typeof cat.catalog_item_id === "string" && CATALOG_IDS.includes(cat.catalog_item_id)) {
      return { message: fromCatalog(cat.catalog_item_id), source: "catalog" };
    }
    const item = { name: gen?.name || cat?.what || "", material: gen?.material ?? "unknown", form: gen?.form ?? "",
      condition: gen?.condition ?? "unknown", hazardous: !!gen?.hazardous, description: cat?.what ?? "" };
    if (!item.name || /^unknown\b/i.test(item.name.trim())) return { message: defaultTrash(null), source: "unclear" };
    if (disagree(gen, cat)) return { message: defaultTrash(null), source: "unclear" };
    const kind = catalogKind(item);
    if (kind) return { message: fromCatalog(kind), source: "catalog" };
    let suggestion: { choice?: string; confidence?: number } = {};
    // Dangerous items are "none" whatever Jev says (fromSuggestion): skip the call, it only added time.
    const dangerous = unsureSuggestion({ name: item.name, form: item.form, hazardous: item.hazardous }) === false;
    try {
      if (!dangerous) suggestion = await jev(fetchFn, keys.jev, item);
      trace({ jev: suggestion });
    } catch (e) {
      trace({ jev_error: String(e) });
      suggestion = {}; // no suggestion -> from_suggestion says trash (unless dangerous)
    }
    const proposed = { name: item.name, form: item.form, hazardous: item.hazardous,
      suggested_destination: suggestion.choice ?? null, suggestion_confidence: suggestion.confidence ?? null };
    // Jev unsure (< 50%) or silent: the trash fallback, marked "default" so the camera page can treat it as unsure (and
    // not logged as a sighting: its "trash" is the fallback, not Jev's suggestion).
    if (unsureSuggestion(proposed)) return { message: fromSuggestion(proposed), source: "default" };
    return { message: fromSuggestion(proposed), source: "llm", name: item.name, confidence: suggestion.confidence ?? null };
  } catch (e) {
    trace({ error: String(e) });
    return { message: defaultTrash(null), source: "default" };
  }
}

export { RULES_SOURCE };
