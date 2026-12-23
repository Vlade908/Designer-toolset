from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray


@dataclass(frozen=True)
class TileCoord:
    x0: int
    y0: int
    x1: int
    y1: int

    @property
    def width(self) -> int:
        return self.x1 - self.x0

    @property
    def height(self) -> int:
        return self.y1 - self.y0


def _axis_starts(length: int, tile_size: int, overlap: int) -> list[int]:
    if length <= tile_size:
        return [0]
    stride = max(1, tile_size - overlap)
    starts: list[int] = []
    pos = 0
    while True:
        if pos + tile_size >= length:
            last = max(0, length - tile_size)
            if not starts or starts[-1] != last:
                starts.append(last)
            break
        starts.append(pos)
        pos += stride
    return starts


def compute_tile_grid(
    width: int,
    height: int,
    tile_size: int = 256,
    overlap: int = 32,
) -> list[TileCoord]:
    """Gera grade determinística de tiles cobrindo 100% da imagem sem esticar bordas."""
    if width < 1 or height < 1:
        msg = f"Dimensoes invalidas para tiling: {width}x{height}"
        raise ValueError(msg)
    if tile_size < 16:
        msg = f"tile_size deve ser >= 16 (recebido: {tile_size})"
        raise ValueError(msg)
    safe_overlap = max(0, min(overlap, tile_size // 2))

    xs = _axis_starts(width, tile_size, safe_overlap)
    ys = _axis_starts(height, tile_size, safe_overlap)
    tiles: list[TileCoord] = []
    for y0 in ys:
        y1 = min(height, y0 + tile_size)
        for x0 in xs:
            x1 = min(width, x0 + tile_size)
            tiles.append(TileCoord(x0=x0, y0=y0, x1=x1, y1=y1))
    return tiles


def make_feather_weight_2d(
    tile_w: int,
    tile_h: int,
    overlap_out: int,
    *,
    has_left: bool,
    has_top: bool,
    has_right: bool,
    has_bottom: bool,
) -> NDArray[np.float32]:
    """Janela 2D Hann (raised-cosine) aplicada apenas nas bordas internas de sobreposição."""
    wx = np.ones(tile_w, dtype=np.float32)
    wy = np.ones(tile_h, dtype=np.float32)

    fade_x = min(max(0, overlap_out), tile_w // 2)
    if fade_x > 0:
        ramp_x = 0.5 * (1.0 - np.cos(np.pi * (np.arange(fade_x, dtype=np.float32) + 0.5) / fade_x))
        ramp_x = np.maximum(ramp_x, 1e-3).astype(np.float32)
        if has_left:
            wx[:fade_x] *= ramp_x
        if has_right:
            wx[tile_w - fade_x :] *= ramp_x[::-1]

    fade_y = min(max(0, overlap_out), tile_h // 2)
    if fade_y > 0:
        ramp_y = 0.5 * (1.0 - np.cos(np.pi * (np.arange(fade_y, dtype=np.float32) + 0.5) / fade_y))
        ramp_y = np.maximum(ramp_y, 1e-3).astype(np.float32)
        if has_top:
            wy[:fade_y] *= ramp_y
        if has_bottom:
            wy[tile_h - fade_y :] *= ramp_y[::-1]

    return np.outer(wy, wx).astype(np.float32)


class TiledUpscaleAccumulator:
    """Acumulador float32 para costura suave (seam-free) de tiles escalados."""

    def __init__(self, out_width: int, out_height: int) -> None:
        self._accum = np.zeros((out_height, out_width, 3), dtype=np.float32)
        self._weights = np.zeros((out_height, out_width, 1), dtype=np.float32)

    def add_tile(
        self,
        tile_rgb_f32: NDArray[np.float32],
        out_x0: int,
        out_y0: int,
        weight_2d: NDArray[np.float32],
    ) -> None:
        th, tw, _ = tile_rgb_f32.shape
        w = weight_2d[:, :, np.newaxis]
        self._accum[out_y0 : out_y0 + th, out_x0 : out_x0 + tw, :] += tile_rgb_f32 * w
        self._weights[out_y0 : out_y0 + th, out_x0 : out_x0 + tw, :] += w

    def finalize_u8(self) -> NDArray[np.uint8]:
        safe_weights = np.maximum(self._weights, 1e-6)
        blended = np.clip(self._accum / safe_weights, 0.0, 1.0)
        return np.rint(blended * 255.0).astype(np.uint8)
