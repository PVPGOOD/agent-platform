import { useId, useRef, useState } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import "./ui.css";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}
export interface SelectProps {
  label: string;
  options: SelectOption[];
  value?: string;
  defaultValue?: string;
  onValueChange?(value: string): void;
  name?: string;
  description?: string;
  error?: string;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
}

// Project-owned presentation; Radix supplies keyboard navigation and focus semantics.
export function Select({
  label,
  options,
  value,
  defaultValue,
  onValueChange,
  name,
  description,
  error,
  disabled,
  required,
  placeholder = "请选择",
}: SelectProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const groups = new Map<string | undefined, SelectOption[]>();
  for (const option of options) {
    if (!groups.has(option.group)) groups.set(option.group, []);
    groups.get(option.group)!.push(option);
  }
  function renderOption(option: SelectOption) {
    return (
      <SelectPrimitive.Item
        key={option.value}
        value={option.value}
        disabled={option.disabled ?? false}
        className="ui-select-option"
      >
        <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
        <SelectPrimitive.ItemIndicator>
          <Check size={16} strokeWidth={1.75} aria-hidden="true" />
        </SelectPrimitive.ItemIndicator>
      </SelectPrimitive.Item>
    );
  }
  return (
    <div className="ui-field">
      <label id={`${id}-label`} htmlFor={id}>
        {label}
      </label>
      <SelectPrimitive.Root
        open={open}
        onOpenChange={setOpen}
        {...(value === undefined ? {} : { value })}
        {...(defaultValue === undefined ? {} : { defaultValue })}
        {...(onValueChange ? { onValueChange } : {})}
        {...(name ? { name } : {})}
        disabled={disabled ?? false}
        required={required ?? false}
      >
        <SelectPrimitive.Trigger
          id={id}
          ref={trigger}
          className="ui-input ui-select-trigger"
          aria-labelledby={`${id}-label`}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={description || error ? `${id}-hint` : undefined}
        >
          <SelectPrimitive.Value placeholder={placeholder} />
          <SelectPrimitive.Icon>
            <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal container={trigger.current?.closest("dialog") ?? undefined}>
          <SelectPrimitive.Content
            className="ui-select-content"
            position="popper"
            sideOffset={6}
            collisionPadding={16}
          >
            <SelectPrimitive.ScrollUpButton className="ui-select-scroll">
              <ChevronUp size={16} strokeWidth={1.75} aria-hidden="true" />
            </SelectPrimitive.ScrollUpButton>
            <SelectPrimitive.Viewport className="ui-select-viewport">
              {[...groups].map(([group, items]) =>
                group ? (
                  <SelectPrimitive.Group key={group} className="ui-select-group">
                    <SelectPrimitive.Label className="ui-select-group-label">
                      {group}
                    </SelectPrimitive.Label>
                    {items.map(renderOption)}
                  </SelectPrimitive.Group>
                ) : (
                  items.map(renderOption)
                ),
              )}
            </SelectPrimitive.Viewport>
            <SelectPrimitive.ScrollDownButton className="ui-select-scroll">
              <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
            </SelectPrimitive.ScrollDownButton>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
      {error ? (
        <p id={`${id}-hint`} className="ui-field-error" role="alert">
          {error}
        </p>
      ) : (
        description && (
          <p id={`${id}-hint`} className="ui-field-hint">
            {description}
          </p>
        )
      )}
    </div>
  );
}
