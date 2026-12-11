import React from "react";

interface DecorativeRingsProps {
  width: number;
  height: number;
  color: string;
  variant: "bold" | "thin";
}

const BOLD_RINGS = [
  { r: 320, strokeWidth: 50 },
  { r: 230, strokeWidth: 40 },
  { r: 150, strokeWidth: 30 },
];

const THIN_RINGS = [
  { r: 180, strokeWidth: 3 },
  { r: 140, strokeWidth: 3 },
  { r: 100, strokeWidth: 3 },
  { r: 60, strokeWidth: 3 },
];

export const DecorativeRings: React.FC<DecorativeRingsProps> = ({ width, height, color, variant }) => {
  const isBold = variant === "bold";
  const cx = width * (isBold ? 0.18 : 0.15);
  const cy = height * (isBold ? 0.45 : 0.5);
  const rings = isBold ? BOLD_RINGS : THIN_RINGS;

  return (
    <svg width={width} height={height} style={{ position: "absolute", top: 0, left: 0, opacity: isBold ? 0.25 : 0.15 }}>
      {rings.map((ring, i) => (
        <circle key={i} cx={cx} cy={cy} r={ring.r} fill="none" stroke={color} strokeWidth={ring.strokeWidth} />
      ))}
    </svg>
  );
};
