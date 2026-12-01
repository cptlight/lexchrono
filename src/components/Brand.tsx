import logoDark from "../assets/lexchrono-logo-transparent.png";
import markLight from "../assets/lexchrono-mark-light.png";

type Variant = "dark" | "light";

export function BrandMark({
  variant = "dark",
  size = 48,
  className = "",
}: {
  variant?: Variant;
  size?: number;
  className?: string;
}) {
  return (
    <img
      src={variant === "light" ? markLight : logoDark}
      alt=""
      width={size}
      height={size}
      className={`shrink-0 object-contain ${className}`}
      draggable={false}
    />
  );
}

export function BrandWordmark({ className = "" }: { className?: string }) {
  return <span className={`brand-wordmark ${className}`}>LexChrono</span>;
}

export function BrandLockup({
  variant = "dark",
  size = 44,
  tagline = false,
  wordmarkClassName = "",
  className = "",
}: {
  variant?: Variant;
  size?: number;
  tagline?: boolean;
  wordmarkClassName?: string;
  className?: string;
}) {
  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <BrandMark variant={variant} size={size} />
      <div className="min-w-0">
        <BrandWordmark className={wordmarkClassName} />
        {tagline && <span className="brand-tagline block">Courtroom chronology</span>}
      </div>
    </div>
  );
}

export function BrandMasthead({
  variant = "dark",
  size = 88,
  className = "",
}: {
  variant?: Variant;
  size?: number;
  className?: string;
}) {
  return (
    <div className={`flex flex-col items-center text-center ${className}`}>
      <BrandMark variant={variant} size={size} />
      <BrandWordmark className="mt-3 text-3xl text-slate-900" />
      <span className="brand-tagline mt-1.5 text-slate-500">Courtroom chronology</span>
    </div>
  );
}
