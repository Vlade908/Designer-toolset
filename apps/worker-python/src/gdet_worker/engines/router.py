from __future__ import annotations

import gc
import logging
from collections.abc import Callable
from typing import Any, Protocol

from gdet_worker.contracts import JobMessage
from gdet_worker.engines.birefnet_engine import UnsupportedOperationError
from gdet_worker.stub_engine import StubExecutionOutput

logger = logging.getLogger("gdet_worker.router")


class ManagedInferenceEngine(Protocol):
    @property
    def active_providers(self) -> list[str]: ...

    def close(self) -> None: ...

    def run(
        self,
        job: JobMessage,
        sanitized_source_bytes: bytes,
        *,
        on_progress: Any,
        is_cancelled: Any,
        mask_bytes: bytes | None = None,
    ) -> StubExecutionOutput: ...


class MultiModelRouter:
    """Roteador GPU com política LRU-1 para GPUs de 8 GB VRAM.

    Mantém no máximo uma sessão ONNX carregada na VRAM por vez; ao alternar
    entre `remove_bg` (BiRefNet) e `upscale` (Real-ESRGAN), desaloca explicitamente
    a sessão anterior antes de carregar a próxima.
    """

    def __init__(self, factories: dict[str, Callable[[], ManagedInferenceEngine]]) -> None:
        self._factories = factories
        self._active_key: str | None = None
        self._active_engine: ManagedInferenceEngine | None = None
        self.eviction_count: int = 0

    @property
    def active_key(self) -> str | None:
        return self._active_key

    @property
    def active_providers(self) -> list[str]:
        if self._active_engine is None:
            return []
        return self._active_engine.active_providers

    def evict_current(self) -> None:
        if self._active_engine is not None:
            prev_key = self._active_key
            self._active_engine.close()
            self._active_engine = None
            self._active_key = None
            self.eviction_count += 1
            gc.collect()
            logger.info("router LRU-1 evictou engine=%s total=%d", prev_key, self.eviction_count)

    def _acquire(self, operation: str) -> ManagedInferenceEngine:
        if operation not in self._factories:
            msg = f"Operacao nao suportada pelo MultiModelRouter: {operation!r}"
            raise UnsupportedOperationError(msg)

        if self._active_key == operation and self._active_engine is not None:
            return self._active_engine

        if self._active_engine is not None:
            self.evict_current()

        engine = self._factories[operation]()
        self._active_key = operation
        self._active_engine = engine
        logger.info(
            "router LRU-1 carregou engine=%s providers=%s",
            operation,
            engine.active_providers,
        )
        return engine

    def run(
        self,
        job: JobMessage,
        sanitized_source_bytes: bytes,
        *,
        on_progress: Any,
        is_cancelled: Any,
        mask_bytes: bytes | None = None,
    ) -> StubExecutionOutput:
        engine = self._acquire(job.operation)
        return engine.run(
            job,
            sanitized_source_bytes,
            on_progress=on_progress,
            is_cancelled=is_cancelled,
            mask_bytes=mask_bytes,
        )
