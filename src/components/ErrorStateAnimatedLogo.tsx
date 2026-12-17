import { AnimatedUnauthorizedLogo } from "./icons/AnimatedUnauthorizedLogo";

type ErrorStateAnimatedLogoProps = {
  className?: string;
  size?: number;
};

export const ErrorStateAnimatedLogo = ({
  className = "",
  size = 30,
}: ErrorStateAnimatedLogoProps) => {
  const wrapperClassName = `error-state-graphic ${className}`.trim();

  return (
    <div className={wrapperClassName} aria-hidden="true">
      <AnimatedUnauthorizedLogo width={size} height={size} />
    </div>
  );
};
