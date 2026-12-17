import { useEffect, useState, type CSSProperties } from "react";
import { SiteHeaderAnimatedLogo } from "./SiteHeaderAnimatedLogo";
import "./AnimatedSplashLogo.css";

export type AnimatedSplashLogoProps = {
  className?: string;
  size?: number;
  color?: CSSProperties["color"];
  durationMs?: number;
  composeEveryMs?: number;
  composeDurationMs?: number;
};

type AnimatedSplashLogoStyle = CSSProperties & {
  "--animated-splash-logo-duration": string;
  "--animated-splash-logo-compose-transition": string;
};

export function AnimatedSplashLogo({
  className = "",
  size = 16,
  color = "var(--text-secondary)",
  durationMs = 1800,
  composeEveryMs = 3600,
  composeDurationMs = 150,
}: AnimatedSplashLogoProps) {
  const [isComposed, setIsComposed] = useState(false);

  useEffect(() => {
    if (composeEveryMs <= 0 || composeDurationMs <= 0) return;

    let releaseTimer: number | undefined;
    const composeTimer = window.setInterval(() => {
      setIsComposed(true);
      releaseTimer = window.setTimeout(() => {
        setIsComposed(false);
      }, composeDurationMs);
    }, composeEveryMs);

    return () => {
      window.clearInterval(composeTimer);
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
    };
  }, [composeDurationMs, composeEveryMs]);

  const style: AnimatedSplashLogoStyle = {
    color,
    "--animated-splash-logo-duration": `${durationMs}ms`,
    "--animated-splash-logo-compose-transition": `${Math.min(360, Math.round(composeDurationMs * 0.55))}ms`,
  };

  return (
    <SiteHeaderAnimatedLogo
      className={`animated-splash-logo ${isComposed ? "is-composed" : ""} ${className}`.trim()}
      size={size}
      style={style}
    />
  );
}
