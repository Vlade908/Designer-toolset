from __future__ import annotations

from typing import Literal

QueueLane = Literal["priority", "standard"]


class WeightedFairScheduler:
    """Escalonador WFQ simples (padrão 4:1 priority:standard) com anti-starvation."""

    def __init__(self, priority_weight: int = 4, standard_weight: int = 1) -> None:
        if priority_weight < 1 or standard_weight < 1:
            msg = "Pesos WFQ devem ser >= 1."
            raise ValueError(msg)
        priority_entries: list[QueueLane] = ["priority"] * priority_weight
        standard_entries: list[QueueLane] = ["standard"] * standard_weight
        self._pattern: list[QueueLane] = priority_entries + standard_entries
        self._cursor: int = 0

    def next_order(self) -> tuple[QueueLane, QueueLane]:
        preferred = self._pattern[self._cursor]
        self._cursor = (self._cursor + 1) % len(self._pattern)
        fallback: QueueLane = "standard" if preferred == "priority" else "priority"
        return (preferred, fallback)
