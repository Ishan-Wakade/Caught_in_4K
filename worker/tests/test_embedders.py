import builtins
import sys
from contextlib import nullcontext
from types import SimpleNamespace

import numpy as np
import pytest

from recyclone_worker.embedders import (
    EnsembleEmbedder,
    OpenAIClipEmbedder,
    OpenClipEmbedder,
    SigLipEmbedder,
    create_embedder,
    parse_embedder_spec,
)


class _Features:
    def __init__(self, rows):
        self.rows = np.asarray(rows, dtype=np.float32)

    def to(self, device):
        assert device == "cpu"
        return self

    def float(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self.rows


class _FakeTorch:
    no_grad = staticmethod(nullcontext)
    stack = staticmethod(_Features)


class _FakeEmbedder:
    def __init__(self, images, texts):
        self.image_rows = np.array(images, dtype=np.float32)
        self.text_rows = np.array(texts, dtype=np.float32)

    def images(self, crops):
        return self.image_rows[: len(crops)]

    def texts(self, prompts):
        return self.text_rows[: len(prompts)]


def test_factory_parses_backends_without_importing_optional_packages(monkeypatch):
    original_import = builtins.__import__

    def guard(name, *args, **kwargs):
        if name in {"clip", "open_clip", "transformers", "torch"}:
            raise AssertionError(f"Loaded {name} before embedding")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", guard)
    assert isinstance(create_embedder("clip"), OpenAIClipEmbedder)
    assert create_embedder("clip:ViT-L/14").images([]).shape == (0, 768)
    assert isinstance(create_embedder("openclip:ViT-B-32/laion2b_s34b_b79k"), OpenClipEmbedder)
    assert isinstance(create_embedder("siglip:google/siglip-base-patch16-224"), SigLipEmbedder)
    assert isinstance(create_embedder("ensemble:clip+siglip:org/model"), EnsembleEmbedder)
    assert parse_embedder_spec("openclip:ViT-B-32/laion").pretrained == "laion"


@pytest.mark.parametrize("spec", ["", "clip:", "clip:ViT-H/14", "openclip:ViT-B-32", "siglip:", "clip+", "ensemble:clip"])
def test_invalid_specs(spec):
    with pytest.raises(ValueError, match="embedder|ensemble"):
        parse_embedder_spec(spec)


def test_openai_clip_normalizes_vectors_and_passes_bgr_as_rgb(monkeypatch, tmp_path):
    calls = []
    model = SimpleNamespace()
    model.eval = lambda: model
    model.encode_image = lambda batch: _Features([[3, 4]] * len(batch.rows))
    model.encode_text = lambda batch: _Features([[0, 2]] * len(batch.rows))

    def preprocess(pil):
        # Input crop is BGR. Pillow should receive the reversed RGB channels.
        assert pil.getpixel((0, 0)) == (30, 20, 10)
        return [0]

    def load(checkpoint, device):
        calls.append((checkpoint, device))
        return model, preprocess

    monkeypatch.setitem(sys.modules, "clip", SimpleNamespace(load=load, tokenize=lambda rows: _Features([[0]] * len(rows))))
    monkeypatch.setitem(sys.modules, "torch", _FakeTorch())
    encoder = create_embedder("clip:ViT-L/14", tmp_path / "weights.pt", device="cpu")
    assert calls == []
    np.testing.assert_allclose(encoder.embed(np.array([[[10, 20, 30]]], dtype=np.uint8)), [0.6, 0.8])
    np.testing.assert_allclose(encoder.embed_text(["a can", "a bottle"]), [[0, 1], [0, 1]])
    assert calls == [(str(tmp_path / "weights.pt"), "cpu")]


@pytest.mark.parametrize("spec,dependency,extra", [("openclip:ViT-B-32/test", "open_clip", "openclip"), ("siglip:org/model", "transformers", "siglip")])
def test_missing_optional_dependency_names_the_install_extra(monkeypatch, spec, dependency, extra):
    monkeypatch.setitem(sys.modules, dependency, None)
    with pytest.raises(ImportError, match=rf"\[({extra})\]"):
        create_embedder(spec).texts(["a bottle"])


def test_openclip_loads_the_named_checkpoint_and_tokenizer(monkeypatch):
    model = SimpleNamespace()
    model.eval = lambda: model
    model.encode_text = lambda batch: _Features([[0, -3]] * len(batch.rows))
    model.logit_scale = SimpleNamespace(detach=lambda: SimpleNamespace(exp=lambda: np.float32(14)))

    def create_model(name, *, pretrained, device):
        assert (name, pretrained, device) == ("ViT-B-32", "test-checkpoint", "cpu")
        return model, None, None

    def get_tokenizer(name):
        assert name == "ViT-B-32"
        return lambda rows: _Features([[0]] * len(rows))

    monkeypatch.setitem(sys.modules, "torch", _FakeTorch())
    monkeypatch.setitem(sys.modules, "open_clip", SimpleNamespace(
        create_model_and_transforms=create_model,
        get_tokenizer=get_tokenizer,
    ))
    encoder = create_embedder("openclip:ViT-B-32/test-checkpoint", device="cpu")
    assert encoder.recommended_logit_scale == 14
    np.testing.assert_allclose(encoder.texts(["bottle"]), [[0, -1]])


def test_siglip_reads_model_calibration_and_projection(monkeypatch, tmp_path):
    model = SimpleNamespace()
    model.to = lambda device: model
    model.eval = lambda: model
    model.logit_scale = SimpleNamespace(detach=lambda: SimpleNamespace(exp=lambda: np.float32(12)))
    model.logit_bias = SimpleNamespace(detach=lambda: np.float32(-8))
    model.get_text_features = lambda **_: SimpleNamespace(pooler_output=_Features([[4, 3]]))
    processor_inputs = type("ProcessorInputs", (dict,), {"to": lambda self, _: self})

    def load_model(source, *, local_files_only):
        assert source == str(tmp_path) and local_files_only
        return model

    def load_processor(source, *, local_files_only):
        assert source == str(tmp_path) and local_files_only
        return lambda **kwargs: processor_inputs(**kwargs)

    fake = SimpleNamespace(
        AutoModel=SimpleNamespace(from_pretrained=load_model),
        AutoProcessor=SimpleNamespace(from_pretrained=load_processor),
    )
    monkeypatch.setitem(sys.modules, "transformers", fake)
    monkeypatch.setitem(sys.modules, "torch", _FakeTorch())
    encoder = create_embedder("siglip:org/model", weights=tmp_path, device="cpu")
    assert encoder.uses_sigmoid
    assert encoder.recommended_logit_scale == 12
    assert encoder.logit_bias == -8
    np.testing.assert_allclose(encoder.texts(["bottle"]), [[0.8, 0.6]])


def test_ensemble_concatenation_gives_weighted_similarity():
    a = _FakeEmbedder([[2, 0]], [[1, 0]])
    b = _FakeEmbedder([[4, 0, 0]], [[0, 1, 0]])
    encoder = EnsembleEmbedder([a, b], weights=[3, 1])
    image = encoder.embed(np.zeros((16, 16, 3), np.uint8))
    text = encoder.texts(["a can"])[0]
    assert image.shape == (5,)
    assert image @ text == pytest.approx(0.75)


def test_ensemble_average_requires_aligned_spaces_and_normalizes():
    a = _FakeEmbedder([[1, 0]], [[1, 0]])
    b = _FakeEmbedder([[0, 1]], [[0, 1]])
    encoder = EnsembleEmbedder([a, b], weights=[3, 1], fusion="average")
    np.testing.assert_allclose(encoder.texts(["a can"]), [[3 / np.sqrt(10), 1 / np.sqrt(10)]])
    with pytest.raises(ValueError, match="dimensions"):
        EnsembleEmbedder([a, _FakeEmbedder([[1]], [[1]])], fusion="average").texts(["a can"])
