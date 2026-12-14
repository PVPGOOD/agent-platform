import {
  useId,
  useState,
  type InputHTMLAttributes,
  type TextareaHTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "./Button.js";

interface FieldProps {
  label: string;
  description?: string | undefined;
  error?: string | undefined;
}
function Field({
  id,
  label,
  description,
  error,
  children,
}: FieldProps & { id: string; children: ReactNode }) {
  return (
    <div className="ui-field">
      <label htmlFor={id}>{label}</label>
      {children}
      {error ? (
        <p id={`${id}-hint`} className="ui-field-error" role="alert">
          {error}
        </p>
      ) : description ? (
        <p id={`${id}-hint`} className="ui-field-hint">
          {description}
        </p>
      ) : null}
    </div>
  );
}
export function Input({
  label,
  description,
  error,
  id: suppliedId,
  className = "",
  ...props
}: FieldProps & InputHTMLAttributes<HTMLInputElement>) {
  const generated = useId();
  const id = suppliedId ?? generated;
  return (
    <Field id={id} label={label} description={description} error={error}>
      <input
        {...props}
        id={id}
        className={`ui-input ${className}`}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={
          [props["aria-describedby"], (description || error) && `${id}-hint`]
            .filter(Boolean)
            .join(" ") || undefined
        }
      />
    </Field>
  );
}
export function PasswordField({
  label,
  description,
  error,
  id: suppliedId,
  ...props
}: FieldProps & Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const generated = useId();
  const id = suppliedId ?? generated;
  const [visible, setVisible] = useState(false);
  return (
    <Field id={id} label={label} description={description} error={error}>
      <div className="ui-password">
        <input
          {...props}
          id={id}
          className="ui-input"
          type={visible ? "text" : "password"}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={description || error ? `${id}-hint` : undefined}
        />
        <Button
          variant="ghost"
          iconOnly
          aria-label={visible ? `隐藏${label}` : `显示${label}`}
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
        >
          {visible ? <EyeOff size={16} strokeWidth={1.75} /> : <Eye size={16} strokeWidth={1.75} />}
        </Button>
      </div>
    </Field>
  );
}
export function Textarea({
  label,
  description,
  error,
  id: suppliedId,
  ...props
}: FieldProps & TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  const generated = useId();
  const id = suppliedId ?? generated;
  return (
    <Field id={id} label={label} description={description} error={error}>
      <textarea
        {...props}
        id={id}
        className="ui-input ui-textarea"
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={description || error ? `${id}-hint` : undefined}
      />
    </Field>
  );
}
export function Checkbox({
  label,
  ...props
}: { label: string } & Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  return (
    <label className="ui-checkbox">
      <input {...props} type="checkbox" />
      <span>{label}</span>
    </label>
  );
}
export function RadioGroup({
  label,
  name,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  name: string;
  value: string;
  options: { value: string; label: ReactNode }[];
  onChange(value: string): void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="ui-radio-group" disabled={disabled}>
      <legend>{label}</legend>
      <div className="ui-radio-options">
        {options.map((option) => (
          <label
            key={option.value}
            className={`ui-radio ${option.value === value ? "is-selected" : ""}`}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
export function Switch({
  checked,
  onChange,
  label,
  loading = false,
}: {
  checked: boolean;
  onChange(): void;
  label: string;
  loading?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      className="ui-switch"
      onClick={() => {
        if (!loading) onChange();
      }}
    >
      <span />
    </button>
  );
}
