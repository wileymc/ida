import React from "react";

interface BoringAvatarProps {
  seed: string;
  size?: number;
  className?: string;
}

const VIEWBOX = 36;

const palette = [
  "var(--accent-color)",
  "var(--accent-secondary)",
  "color-mix(in srgb, var(--accent-color) 35%, var(--surface-2))",
  "color-mix(in srgb, var(--accent-secondary) 35%, var(--surface-2))",
  "var(--surface-3)",
];

const hashString = (value: string) => {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
};

const pick = (hash: number, idx: number) => palette[(hash + idx) % palette.length];


export const BoringAvatar: React.FC<BoringAvatarProps> = ({ seed, size = 16, className }) => {
  const hash = hashString(seed.toLowerCase());
  const colors = {
    bg: pick(hash, 0),
    c1: pick(hash, 1),
    c2: pick(hash, 2),
    c3: pick(hash, 3),
    c4: pick(hash, 4),
  };

  const gridSize = 6;
  const cellSize = VIEWBOX / gridSize;

  let rand = hash || 1;
  const nextRand = () => {
    rand = (rand * 1664525 + 1013904223) % 4294967296;
    return rand / 4294967296;
  };

  const cells: Array<{ x: number; y: number; color: string }> = [];
  for (let y = 0; y < gridSize; y += 1) {
    for (let x = 0; x < Math.ceil(gridSize / 2); x += 1) {
      const roll = nextRand();
      if (roll < 0.28) continue;
      const colorIndex = Math.floor(nextRand() * 4) + 1;
      const color = colors[`c${colorIndex}` as "c1" | "c2" | "c3" | "c4"];
      const leftX = x * cellSize;
      const rightX = (gridSize - 1 - x) * cellSize;
      cells.push({ x: leftX, y: y * cellSize, color });
      if (rightX !== leftX) {
        cells.push({ x: rightX, y: y * cellSize, color });
      }
    }
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${VIEWBOX} ${VIEWBOX}`}
      className={className}
      role="img"
      aria-label="avatar"
    >
      <rect width={VIEWBOX} height={VIEWBOX} rx="8" fill={colors.bg} />
      <rect x="2" y="2" width="32" height="32" rx="7" fill={colors.c4} fillOpacity="0.25" />

      {cells.map((cell, index) => (
        <rect
          key={`${cell.x}-${cell.y}-${index}`}
          x={cell.x}
          y={cell.y}
          width={cellSize}
          height={cellSize}
          rx="1.5"
          fill={cell.color}
        />
      ))}
    </svg>
  );
};
