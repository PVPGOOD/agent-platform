import { LoaderCircle } from "lucide-react";
import type { ButtonHTMLAttributes } from "react";
import "./ui.css";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  loading?: boolean;
  iconOnly?: boolean;
}
export function Button({
  variant = "secondary",
  loading = false,
  iconOnly = false,
  className = "",
  children,
  onClick,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={`ui-button ui-button--${variant} ${iconOnly ? "ui-button--icon" : ""} ${className}`}
      aria-busy={loading || undefined}
      aria-disabled={loading || props.disabled || undefined}
      onClick={(event) => {
        if (!loading && !props.disabled) onClick?.(event);
      }}
    >
      {loading && <LoaderCircle size={16} strokeWidth={1.75} aria-hidden="true" />}
      {children}
    </button>
  );
}
