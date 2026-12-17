interface AppLogoProps {
  width?: number;
  height?: number;
  className?: string;
  onClick?: () => void;
  style?: React.CSSProperties;
}

export function AppLogo({ width = 28, height = 28, className, onClick, style }: AppLogoProps) {
  return (
    <svg
      className={className}
      width={width}
      height={height}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      onClick={onClick}
      style={style}
    >
      {/* Outer eye/lens ring */}
      <circle cx="16" cy="16" r="14" stroke="url(#eyeGradient)" strokeWidth="1.5" opacity="0.3"/>

      {/* Sound waves - left side */}
      <path d="M6 12 C6 12, 4 14, 4 16 C4 18, 6 20, 6 20" stroke="url(#waveGradient)" strokeWidth="1.5" strokeLinecap="round" opacity="0.6"/>
      <path d="M8 13.5 C8 13.5, 7 14.5, 7 16 C7 17.5, 8 18.5, 8 18.5" stroke="url(#waveGradient)" strokeWidth="1.5" strokeLinecap="round" opacity="0.8"/>

      {/* Sound waves - right side */}
      <path d="M26 12 C26 12, 28 14, 28 16 C28 18, 26 20, 26 20" stroke="url(#waveGradient)" strokeWidth="1.5" strokeLinecap="round" opacity="0.6"/>
      <path d="M24 13.5 C24 13.5, 25 14.5, 25 16 C25 17.5, 24 18.5, 24 18.5" stroke="url(#waveGradient)" strokeWidth="1.5" strokeLinecap="round" opacity="0.8"/>

      {/* Center iris with AI neural pattern */}
      <circle cx="16" cy="16" r="7" fill="url(#irisGradient)"/>

      {/* Neural network nodes */}
      <circle cx="16" cy="12" r="1.2" fill="url(#nodeGradient)"/>
      <circle cx="19" cy="16" r="1.2" fill="url(#nodeGradient)"/>
      <circle cx="16" cy="20" r="1.2" fill="url(#nodeGradient)"/>
      <circle cx="13" cy="16" r="1.2" fill="url(#nodeGradient)"/>

      {/* Neural connections */}
      <path d="M16 12 L19 16 L16 20 L13 16 Z" stroke="url(#connectionGradient)" strokeWidth="0.8" fill="none" opacity="0.4"/>

      {/* Center pupil/focus point */}
      <circle cx="16" cy="16" r="2.5" fill="url(#pupilGradient)"/>
      <circle cx="16" cy="16" r="1" fill="#60a5fa" opacity="0.9"/>

      <defs>
        <linearGradient id="eyeGradient" x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop stopColor="#60a5fa"/>
          <stop offset="1" stopColor="#3b82f6"/>
        </linearGradient>
        <linearGradient id="waveGradient" x1="4" y1="16" x2="28" y2="16" gradientUnits="userSpaceOnUse">
          <stop stopColor="#10b981"/>
          <stop offset="0.5" stopColor="#3b82f6"/>
          <stop offset="1" stopColor="#8b5cf6"/>
        </linearGradient>
        <radialGradient id="irisGradient" cx="16" cy="16" r="7" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3b82f6" stopOpacity="0.3"/>
          <stop offset="1" stopColor="#1e40af" stopOpacity="0.6"/>
        </radialGradient>
        <linearGradient id="nodeGradient" x1="13" y1="12" x2="19" y2="20" gradientUnits="userSpaceOnUse">
          <stop stopColor="#60a5fa"/>
          <stop offset="1" stopColor="#3b82f6"/>
        </linearGradient>
        <linearGradient id="connectionGradient" x1="13" y1="12" x2="19" y2="20" gradientUnits="userSpaceOnUse">
          <stop stopColor="#60a5fa"/>
          <stop offset="1" stopColor="#8b5cf6"/>
        </linearGradient>
        <radialGradient id="pupilGradient" cx="16" cy="16" r="2.5" gradientUnits="userSpaceOnUse">
          <stop stopColor="#1e293b"/>
          <stop offset="1" stopColor="#0f172a"/>
        </radialGradient>
      </defs>
    </svg>
  );
}
