import json

import pytest

from recyclone_worker import guide_message as gm
from recyclone_worker.rules_engine import DEFAULT_RULES_PATH, RuleEntry, RulesEngine


def test_bundled_catalog_matches_existing_bin_table():
    engine = RulesEngine()
    assert engine.to_bin_table() == gm.load_bin_table(DEFAULT_RULES_PATH)
    assert engine.lookup_catalog("item_generic_can") == next(
        item for item in engine.list_items() if item.item_id == "item_generic_can"
    )
    assert isinstance(engine.lookup_catalog("item_generic_can"), RuleEntry)
    assert engine.lookup_catalog("missing") is None


@pytest.mark.parametrize(
    "description,destination",
    [
        ("an aluminum drink can", "recycle"), ("used paper napkin", "compost"),
        ("glass jar", "recycle"), ("aluminum foil", "recycle"), ("flattened cardboard box", "recycle"),
        ("paper takeout box", "trash"), ("snack wrapper", "trash"),
        ("paper coffee cup", None), ("bottle cap", None), ("Tetra Pak carton", None), ("unknown metal item", None),
    ],
)
def test_resolves_only_supported_descriptions(description, destination):
    result = RulesEngine().resolve_description(description)
    if destination is None:
        assert result is None
    else:
        assert result["bin"] == destination
        gm.validate_message(result)


def test_contamination_affects_recycling_and_preserves_compost():
    engine = RulesEngine()
    assert engine.resolve_description("plastic takeout container", contaminated=True)["bin"] == "trash"
    assert engine.resolve_description("paper napkin", contaminated=True)["bin"] == "compost"
    assert engine.resolve_description("unidentified wrapper", contaminated=True) is None


@pytest.mark.parametrize(
    "description",
    [
        "battery", "lithium", "vape", "e-cigarette", "electronics", "phone", "paint", "aerosol",
        "propane", "chemical", "needle", "sharps", "light bulb", "car batteries", "PAINT!", "medical needles",
    ],
)
def test_hazards_override_contamination(description):
    message = RulesEngine().resolve_description(description, material="metal", contaminated=True)
    assert message["bin"] == "none"
    assert message["reason"] == gm.DANGEROUS
    gm.validate_message(message)


def test_custom_rule_pack(tmp_path):
    rule_pack = tmp_path / "custom.json"
    rule_pack.write_text(json.dumps({
        "items": {
            "cup": {"bin": "recycle", "name": "cup", "aliases": ["clear glass"], "material": "glass"},
            "paper_cup": {"bin": "trash", "name": "cup", "material": "paper"},
            "cell": {"bin": "recycle", "name": "button battery"},
            "dropoff": {"bin": "none", "name": "regulated product", "place": "a supervised facility"},
        },
        "material_overrides": {"cardboard": {"bin": "recycle", "reason": "cardboard is accepted here"}},
        "contamination_overrides": {"cup": {"bin": "trash"}},
        "hazard_overrides": {"battery": {"place": "the town drop-off", "bin": "recycle"}},
    }))

    engine = RulesEngine(rule_pack)
    assert engine.resolve_description("cup") is None
    assert engine.resolve_description("cup", material="glass")["bin"] == "recycle"
    assert engine.resolve_description("cup", material="paper")["bin"] == "trash"
    assert engine.resolve_description("clear glass", contaminated=True)["bin"] == "trash"
    assert engine.resolve_description("container", material="cardboard")["bin"] == "recycle"
    assert engine.resolve_description("aluminum foil") is None
    battery = engine.resolve_description("a battery", material="cardboard", contaminated=True)
    assert battery["bin"] == "none"
    assert battery["place"] == "the town drop-off"
    assert engine.lookup_catalog("cell").to_message()["place"] == "the town drop-off"
    assert engine.lookup_catalog("dropoff").to_message()["place"] == "a supervised facility"
    assert set(engine.to_bin_table()) == {"cup", "paper_cup"}
