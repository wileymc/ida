import React, { useMemo } from "react";

interface RadialMandalaAvatarProps {
  seed: string;
  size?: number;
  className?: string;
  shape?: "circle" | "rounded";
}

const hashSeed = (input: string): number => {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

const pseudoRandom = (seedValue: number): (() => number) => {
  let state = seedValue >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let nextValue = Math.imul(state ^ (state >>> 15), state | 1);
    nextValue ^= nextValue + Math.imul(nextValue ^ (nextValue >>> 7), nextValue | 61);
    return ((nextValue ^ (nextValue >>> 14)) >>> 0) / 4294967296;
  };
};

export const RadialMandalaAvatar: React.FC<RadialMandalaAvatarProps> = ({
  seed,
  size = 16,
  className,
  shape = "circle",
}) => {
  const borderRadius = shape === "rounded" ? 12 : "50%";

  const mandala = useMemo(() => {
    const seedHash = hashSeed(seed || "radial-mandala");
    const random = pseudoRandom(seedHash);
    const viewSize = 100;
    const center = viewSize / 2;

    const baseHue = Math.floor(random() * 360);
    const accentHue = (baseHue + 40 + Math.floor(random() * 90)) % 360;
    const secondaryHue = (baseHue + 180 + Math.floor(random() * 40)) % 360;
    const ringCount = 3 + Math.floor(random() * 2);
    const petalBase = 10 + Math.floor(random() * 5);

    const petals: React.ReactNode[] = [];
    for (let ringIndex = 0; ringIndex < ringCount; ringIndex += 1) {
      const ringRadius = 16 + ringIndex * 10;
      const petalsInRing = petalBase + ringIndex * 4;
      const petalLength = 6 + ringIndex * 2.2;
      const petalWidth = 1.4 + ringIndex * 0.45;
      const strokeHue = ringIndex % 2 === 0 ? accentHue : secondaryHue;
      const strokeOpacity = 0.5 + random() * 0.35;

      for (let petalIndex = 0; petalIndex < petalsInRing; petalIndex += 1) {
        const angleRadians = (Math.PI * 2 * petalIndex) / petalsInRing;
        const x = center + Math.cos(angleRadians) * ringRadius;
        const y = center + Math.sin(angleRadians) * ringRadius;
        const angleDegrees = (angleRadians * 180) / Math.PI + 90;

        petals.push(
          <ellipse
            key={`ring-${ringIndex}-petal-${petalIndex}`}
            cx={x}
            cy={y}
            rx={petalWidth}
            ry={petalLength}
            transform={`rotate(${angleDegrees} ${x} ${y})`}
            fill="none"
            stroke={`hsla(${strokeHue}, 78%, 72%, ${strokeOpacity})`}
            strokeWidth={0.9 + ringIndex * 0.3}
          />
        );
      }
    }

    const dots: React.ReactNode[] = [];
    for (let dotIndex = 0; dotIndex < 14; dotIndex += 1) {
      const angleRadians = (Math.PI * 2 * dotIndex) / 14 + random() * 0.18;
      const radius = 14 + random() * 20;
      const x = center + Math.cos(angleRadians) * radius;
      const y = center + Math.sin(angleRadians) * radius;
      dots.push(
        <circle
          key={`dot-${dotIndex}`}
          cx={x}
          cy={y}
          r={0.9 + random() * 0.8}
          fill={`hsl(${dotIndex % 2 === 0 ? accentHue : secondaryHue}, 82%, 74%)`}
          opacity={0.9}
        />
      );
    }

    return {
      seedHash,
      baseHue,
      accentHue,
      petals,
      dots,
    };
  }, [seed]);

  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role="img"
      aria-label="Radial mandala avatar"
      style={{ display: "block", borderRadius, flexShrink: 0 }}
    >
      <defs>
        <linearGradient id={`mandala-bg-${mandala.seedHash}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={`hsl(${mandala.baseHue}, 62%, 28%)`} />
          <stop offset="100%" stopColor={`hsl(${mandala.accentHue}, 64%, 20%)`} />
        </linearGradient>
      </defs>
      <rect width="100" height="100" fill={`url(#mandala-bg-${mandala.seedHash})`} />
      <circle
        cx="50"
        cy="50"
        r="7"
        fill="none"
        stroke={`hsl(${mandala.accentHue}, 84%, 78%)`}
        strokeWidth="1.9"
      />
      {mandala.petals}
      {mandala.dots}
    </svg>
  );
};
