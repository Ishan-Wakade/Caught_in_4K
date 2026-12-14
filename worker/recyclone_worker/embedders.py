"""Local image and text encoders for the guide's shared embedding space."""

from collections.abc import Sequence
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path
from typing import Protocol

import numpy as np


class VisionEmbedder(Protocol):
    backend_name: str

    @property
    def recommended_logit_scale(self) -> float: ...

    @property
    def logit_bias(self) -> float: ...

    def images(self, crops: Sequence[np.ndarray]) -> np.ndarray: ...
    def texts(self, prompts: Sequence[str]) -> np.ndarray: ...
    def embed(self, image: np.ndarray) -> np.ndarray: ...
    def embed_text(self, prompts: Sequence[str]) -> np.ndarray: ...


def _normalize(vectors: np.ndarray) -> np.ndarray:
    vectors = np.asarray(vectors, dtype=np.float32)
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms > 0, norms, 1)


def _device(torch, device: str | None) -> str:
    if device:
        return device
    if torch.cuda.is_available():
        return "cuda"
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


class _EmbeddingMethods:
    backend_name: str
    recommended_logit_scale = 100.0
    logit_bias = 0.0
    uses_sigmoid = False
    _dimension = 0

    def embed(self, image: np.ndarray) -> np.ndarray:
        return self.images([image])[0]

    def embed_text(self, prompts: Sequence[str]) -> np.ndarray:
        return self.texts(prompts)

    def _numpy(self, features) -> np.ndarray:
        # Newer Transformers can return a model output with a projected pooler_output.
        features = getattr(features, "pooler_output", features)
        vectors = _normalize(features.float().cpu().numpy())
        self._dimension = vectors.shape[1]
        return vectors


class _ClipMethods(_EmbeddingMethods):
    def images(self, crops: Sequence[np.ndarray]) -> np.ndarray:
        if len(crops) == 0:
            return np.empty((0, self._dimension), dtype=np.float32)
        torch, image, model, preprocess, _, device = self._runtime
        batch = torch.stack([preprocess(image.fromarray(c[:, :, ::-1])) for c in crops]).to(device)
        with torch.no_grad():
            return self._numpy(model.encode_image(batch))

    def texts(self, prompts: Sequence[str]) -> np.ndarray:
        if len(prompts) == 0:
            return np.empty((0, self._dimension), dtype=np.float32)
        torch, _, model, _, tokenize, device = self._runtime
        with torch.no_grad():
            return self._numpy(model.encode_text(tokenize(list(prompts)).to(device)))


_CLIP_DIMENSIONS = {"ViT-B/32": 512, "ViT-L/14": 768}


class OpenAIClipEmbedder(_ClipMethods):
    """The CLIP package encodes BGR crops locally using the named model or a checkpoint."""

    backend_name = "clip"

    def __init__(self, model: str = "ViT-B/32", weights: Path | None = None, device: str | None = None):
        if model not in _CLIP_DIMENSIONS:
            raise ValueError(f"Unsupported CLIP model {model!r}")
        self.model_name = model
        self.weights = weights
        self.device = device
        self._dimension = _CLIP_DIMENSIONS[model]

    @cached_property
    def _runtime(self):
        import clip
        import torch
        from PIL import Image

        device = _device(torch, self.device)
        model, preprocess = clip.load(
            str(Path(self.weights).expanduser()) if self.weights is not None else self.model_name,
            device=device,
        )
        return torch, Image, model.eval(), preprocess, clip.tokenize, device


class OpenClipEmbedder(_ClipMethods):
    backend_name = "openclip"

    def __init__(self, model: str, pretrained: str, weights: Path | None = None, device: str | None = None):
        self.model_name = model
        self.pretrained = pretrained
        self.weights = weights
        self.device = device

    @cached_property
    def _runtime(self):
        try:
            import open_clip
        except ImportError as exc:
            raise ImportError("OpenCLIP requires the worker's openclip extra. Install with pip install '.[openclip]' in worker/.") from exc
        import torch
        from PIL import Image

        device = _device(torch, self.device)
        pretrained = str(Path(self.weights).expanduser()) if self.weights is not None else self.pretrained
        model, _, preprocess = open_clip.create_model_and_transforms(self.model_name, pretrained=pretrained, device=device)
        return torch, Image, model.eval(), preprocess, open_clip.get_tokenizer(self.model_name), device

    @property
    def recommended_logit_scale(self) -> float:
        scale = getattr(self._runtime[2], "logit_scale", None)
        return float(scale.detach().exp().item()) if scale is not None else 100.0

    @property
    def logit_bias(self) -> float:
        bias = getattr(self._runtime[2], "logit_bias", None)
        return float(bias.detach().item()) if bias is not None else 0.0


class SigLipEmbedder(_EmbeddingMethods):
    backend_name = "siglip"
    uses_sigmoid = True

    def __init__(self, model: str, weights: Path | None = None, device: str | None = None):
        self.model_name = model
        self.weights = weights
        self.device = device

    @cached_property
    def _runtime(self):
        try:
            from transformers import AutoModel, AutoProcessor
        except ImportError as exc:
            raise ImportError("SigLIP requires the worker's siglip extra. Install with pip install '.[siglip]' in worker/.") from exc
        import torch
        from PIL import Image

        device = _device(torch, self.device)
        source = str(Path(self.weights).expanduser()) if self.weights is not None else self.model_name
        options = {"local_files_only": True} if self.weights is not None else {}
        model = AutoModel.from_pretrained(source, **options).to(device).eval()
        processor = AutoProcessor.from_pretrained(source, **options)
        return torch, Image, model, processor, device

    @property
    def recommended_logit_scale(self) -> float:
        scale = getattr(self._runtime[2], "logit_scale", None)
        return float(scale.detach().exp().item()) if scale is not None else 10.0

    @property
    def logit_bias(self) -> float:
        bias = getattr(self._runtime[2], "logit_bias", None)
        return float(bias.detach().item()) if bias is not None else -10.0

    def images(self, crops: Sequence[np.ndarray]) -> np.ndarray:
        if len(crops) == 0:
            return np.empty((0, self._dimension), dtype=np.float32)
        torch, image, model, processor, device = self._runtime
        inputs = processor(images=[image.fromarray(c[:, :, ::-1]) for c in crops], return_tensors="pt")
        with torch.no_grad():
            return self._numpy(model.get_image_features(**inputs.to(device)))

    def texts(self, prompts: Sequence[str]) -> np.ndarray:
        if len(prompts) == 0:
            return np.empty((0, self._dimension), dtype=np.float32)
        torch, _, model, processor, device = self._runtime
        inputs = processor(text=list(prompts), padding="max_length", truncation=True, return_tensors="pt")
        with torch.no_grad():
            return self._numpy(model.get_text_features(**inputs.to(device)))


class EnsembleEmbedder(_EmbeddingMethods):
    """Fuse normalized features. Concatenation gives a weighted mean of member similarities."""

    backend_name = "ensemble"

    def __init__(
        self,
        embedders: Sequence[VisionEmbedder],
        weights: Sequence[float] | None = None,
        fusion: str = "concat",
    ):
        self.embedders = tuple(embedders)
        values = np.asarray(np.ones(len(self.embedders)) if weights is None else weights, dtype=np.float64)
        if (
            not self.embedders
            or values.shape != (len(self.embedders),)
            or not np.all(np.isfinite(values) & (values >= 0))
            or not np.isfinite(values.sum())
            or values.sum() <= 0
        ):
            raise ValueError("Ensemble weights must be nonnegative, finite, and sum to a positive value")
        if fusion not in {"concat", "average"}:
            raise ValueError("Ensemble fusion must be 'concat' or 'average'")
        self.weights = values / values.sum()
        self.fusion = fusion

    def _fuse(self, batches: list[np.ndarray]) -> np.ndarray:
        if self.fusion == "concat":
            return _normalize(np.concatenate([np.sqrt(w) * v for w, v in zip(self.weights, batches)], axis=1))
        if any(v.shape != batches[0].shape for v in batches):
            raise ValueError("Average fusion requires compatible embedding dimensions from every member")
        return _normalize(sum(w * v for w, v in zip(self.weights, batches)))

    def images(self, crops: Sequence[np.ndarray]) -> np.ndarray:
        if not len(crops):
            return np.empty((0, self._dimension), dtype=np.float32)
        vectors = self._fuse([_normalize(e.images(crops)) for e in self.embedders])
        self._dimension = vectors.shape[1]
        return vectors

    def texts(self, prompts: Sequence[str]) -> np.ndarray:
        if not len(prompts):
            return np.empty((0, self._dimension), dtype=np.float32)
        vectors = self._fuse([_normalize(e.texts(prompts)) for e in self.embedders])
        self._dimension = vectors.shape[1]
        return vectors


@dataclass(frozen=True)
class EmbedderSpec:
    backend: str
    model: str | None = None
    pretrained: str | None = None
    members: tuple["EmbedderSpec", ...] = ()


def parse_embedder_spec(spec: str) -> EmbedderSpec:
    """Parse CLIP, OpenCLIP, SigLIP, or a plus-separated ensemble of backend specs."""
    spec = spec.strip()
    if spec.startswith("ensemble:"):
        spec = spec.removeprefix("ensemble:").replace(",", "+")
        if "+" not in spec:
            raise ValueError("An ensemble spec requires at least two backend specs")
    if "+" in spec:
        return EmbedderSpec("ensemble", members=tuple(parse_embedder_spec(part) for part in spec.split("+")))
    backend, separator, name = spec.partition(":")
    if backend == "clip" and not separator:
        name = "ViT-B/32"
    if backend == "clip" and name in _CLIP_DIMENSIONS:
        return EmbedderSpec(backend, name)
    if backend == "openclip":
        model, _, pretrained = name.partition("/")
        if model and pretrained:
            return EmbedderSpec(backend, model, pretrained)
    if backend == "siglip" and name:
        return EmbedderSpec(backend, name)
    raise ValueError(f"Invalid embedder {spec!r}. Use clip[:ViT-B/32|ViT-L/14], openclip:<model>/<pretrained>, or siglip:<hf_model_id>.")


def create_embedder(spec: str, weights: Path | None = None, device: str | None = None) -> VisionEmbedder:
    """Build an encoder without loading model weights or importing optional packages."""
    def build(parsed: EmbedderSpec) -> VisionEmbedder:
        if parsed.backend == "clip":
            return OpenAIClipEmbedder(parsed.model, weights, device)
        if parsed.backend == "openclip":
            return OpenClipEmbedder(parsed.model, parsed.pretrained, weights, device)
        if parsed.backend == "siglip":
            return SigLipEmbedder(parsed.model, weights, device)
        if weights is not None:
            raise ValueError("A single weights path cannot configure an ensemble")
        return EnsembleEmbedder([build(member) for member in parsed.members])

    return build(parse_embedder_spec(spec))
