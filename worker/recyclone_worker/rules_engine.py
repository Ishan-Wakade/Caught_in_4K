"""Local, deterministic decisions from a municipal bin table and optional overrides."""

import json
import re
from dataclasses import dataclass
from pathlib import Path

from . import guide_message as gm

DEFAULT_RULES_PATH = gm.WORKER_RULES / "cambridge-ma-2022.bins.json"

# Match complete words, including plural forms and punctuation variants.
_HAZARDS = (
    (("car battery", "car batteries", "propane", "paint", "paints", "aerosol", "aerosols",
      "chemical", "chemicals"), "a hazardous waste drop-off"),
    (("needle", "needles", "sharps", "syringe", "syringes"), "a sharps collection drop-off"),
    (("battery", "batteries", "lithium", "vape", "vapes", "e cigarette", "e cigarettes",
      "electronics", "electronic", "phone", "phones", "light bulb", "light bulbs",
      "lightbulb", "lightbulbs",
      "charger", "charging cable", "fluorescent bulb", "fluorescent bulbs"), "the Recycle Center"),
)
_CAMBRIDGE_ALIASES = {
    "item_generic_cup": ("plastic cup",),
    "item_generic_can": ("aluminum drink can", "aluminium can", "metal can", "soda can", "drink can"),
    "item_generic_bottle": ("plastic water bottle", "plastic soda bottle"),
    "item_generic_container": ("plastic takeout container", "plastic food tray"),
    "item_generic_glass": ("glass jar",),
    "item_generic_paper": ("paper", "cardboard", "cardboard box", "flattened cardboard box", "sheet of paper"),
    "item_generic_food": ("food scrap", "leftover food", "banana peel", "apple core"),
    "item_napkin": ("napkin", "paper towel", "paper towels"),
    "item_generic_wrapper": ("plastic wrapper", "candy wrapper", "plastic film", "plastic bag"),
}
_CAMBRIDGE_FOIL = {"foil", "metal foil", "aluminum foil", "aluminium foil"}


def _normalize(text: str) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", text.casefold()))


def _name(description: str) -> str:
    return re.sub(r"^(?:(?:a|an|the|used|empty|clean|dirty) )+", "", _normalize(description))


def _hazard_place(text: str) -> str | None:
    return next((place for terms, place in _HAZARDS if any(f" {term} " in text for term in terms)), None)


def _message(bin: str, item: str, reason: str, place: str | None = None) -> dict:
    if bin != "none":
        return gm.make_message(bin, item, reason)
    message = {"bin": "none", "item": " ".join(item.split()[:gm.MAX_ITEM_WORDS])[:120] or "this item",
               "place": place or "a hazardous waste drop-off", "reason": gm.DANGEROUS}
    gm.validate_message(message)
    return message


@dataclass(frozen=True)
class RuleEntry:
    item_id: str
    name: str
    bin: str
    reason: str = ""
    basis: str = ""
    aliases: tuple[str, ...] = ()
    material: str | None = None
    place: str | None = None

    def to_message(self) -> dict:
        return _message(self.bin, self.name, self.reason, self.place)


class RulesEngine:
    """Read an existing bin table without changing its catalog IDs or rows.

    A pack may add item aliases, material qualifiers, and special disposal places
    to its item rows. Optional material_overrides maps materials to decision rows
    with bin, reason, and optional place. contamination_overrides uses the same
    row format and is keyed by item ID, material, or "default" in that order.
    hazard_overrides maps hazards to local special disposal places in strings or
    {"place": ...} rows and always produces a "none" message.
    """

    def __init__(self, path: Path | str = DEFAULT_RULES_PATH):
        self.path = Path(path)
        pack = json.loads(self.path.read_text(encoding="utf-8"))
        self._rows = pack["items"]
        self._cambridge = self.path.resolve() == DEFAULT_RULES_PATH.resolve()
        self._materials = {_normalize(key): row for key, row in pack.get("material_overrides", {}).items()}
        self._contamination = {
            _normalize(key): row for key, row in pack.get("contamination_overrides", {}).items()
        }
        self._hazards = {_normalize(key): row for key, row in pack.get("hazard_overrides", {}).items()}
        self._entries = {item_id: self._entry(item_id, row) for item_id, row in self._rows.items()}
        self._by_name: dict[str, list[RuleEntry]] = {}
        for entry in self._entries.values():
            aliases = _CAMBRIDGE_ALIASES.get(entry.item_id, ()) if self._cambridge else ()
            for alias in {entry.name, *entry.aliases, *aliases}:
                self._by_name.setdefault(_name(alias), []).append(entry)

    def _entry(self, item_id: str, row: dict) -> RuleEntry:
        name, material = row["name"], row.get("material")
        hazard = self._hazard_message(name, material)
        return RuleEntry(item_id=item_id, name=name, bin="none" if hazard else row["bin"],
                         reason=gm.DANGEROUS if hazard else row.get("reason", ""),
                         basis=row.get("basis", ""), aliases=tuple(row.get("aliases", ())),
                         material=material, place=row.get("place") or (hazard or {}).get("place"))

    def lookup_catalog(self, item_id: str) -> RuleEntry | None:
        return self._entries.get(item_id)

    def list_items(self) -> list[RuleEntry]:
        return list(self._entries.values())

    def to_bin_table(self) -> dict[str, dict]:
        """Return the legacy mapping used by the watcher and speech cache."""
        return {item_id: dict(row) for item_id, row in self._rows.items()
                if self._entries[item_id].bin in gm.BINS}

    def _hazard_message(self, description: str, material: str | None) -> dict | None:
        text = f" {_normalize(description)} {_normalize(material or '')} "
        for hazard, row in self._hazards.items():
            if hazard and f" {hazard} " in text:
                place = row.get("place") if isinstance(row, dict) else row
                return _message("none", description, gm.DANGEROUS, place)
        place = _hazard_place(text)
        return _message("none", description, gm.DANGEROUS, place) if place else None

    def resolve_description(self, description: str, material: str | None = None,
                            contaminated: bool = False) -> dict | None:
        """Produce validated speech when the rules decide the case, or None when they do not."""
        label, material_key = _name(description), _normalize(material or "")
        if not label:
            return None
        hazard = self._hazard_message(description, material)
        if hazard:
            return hazard

        entries = [
            entry for entry in self._by_name.get(label, ())
            if entry.bin in (*gm.BINS, "none") and not entry.basis.lower().startswith("undecided")
        ]
        special_entries = [entry for entry in entries if entry.bin == "none"]
        if special_entries:
            places = {entry.place for entry in special_entries}
            if len(places) == 1:
                return special_entries[0].to_message()
            return _message("none", description, gm.DANGEROUS)
        entries = [entry for entry in entries
                   if not entry.material or material_key in ("", "unknown", _normalize(entry.material))]
        exact_material = [entry for entry in entries if entry.material and _normalize(entry.material) == material_key]
        if exact_material:
            entries = exact_material
        if len({entry.bin for entry in entries}) > 1:
            return None
        entry = entries[0] if entries else None
        row = self._materials.get(material_key)
        if row is None and self._cambridge and label in _CAMBRIDGE_FOIL:
            row = {"bin": "recycle", "reason": "clean metal foil is recyclable in Cambridge"}
        if row and row["bin"] == "none":
            return self._from_row(description, row)
        if contaminated:
            for key in (_normalize(entry.item_id) if entry else "", material_key, "default"):
                if key and (override := self._contamination.get(key)):
                    return self._from_row(description, override)
            if self._cambridge and (row or ({"bin": entry.bin} if entry else {})).get("bin") == "recycle":
                return gm.make_message("trash", description, "items with food or liquid cannot be recycled")
        if row:
            return self._from_row(description, row)
        if entry:
            return entry.to_message()
        return None

    @staticmethod
    def _from_row(description: str, row: dict) -> dict:
        return _message(row["bin"], description, row.get("reason", ""), row.get("place"))
