import { useId, useRef, useState, type KeyboardEvent } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Circle, CircleDot } from "lucide-react";
import type { ModelView, ProviderView } from "@agent-platform/api-contracts";
import { groupModelOptions, modelOptions, type ModelOptionPolicy } from "../lib/model-options.js";
import { ModelBrandIcon } from "./ModelBrandIcon.js";
import "./ui/ui.css";

interface ModelSelectProps extends ModelOptionPolicy {
  models: readonly ModelView[];
  providers: readonly ProviderView[];
  value: string;
  label: string;
  disabled?: boolean;
  onValueChange(value: string): void;
}

function moveFocus(event: KeyboardEvent<HTMLElement>, horizontal = false) {
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  let next: number;
  if (event.key === "Home") next = 0;
  else if (event.key === "End") next = buttons.length - 1;
  else if (event.key === "ArrowRight" || (!horizontal && event.key === "ArrowDown"))
    next = (index + 1) % buttons.length;
  else if (event.key === "ArrowLeft" || (!horizontal && event.key === "ArrowUp"))
    next = (index - 1 + buttons.length) % buttons.length;
  else return;
  event.preventDefault();
  buttons[next]?.focus();
}

export function ModelSelect({
  models,
  providers,
  value,
  mode = "agent",
  assignedIds = [],
  label,
  disabled = false,
  onValueChange,
}: ModelSelectProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<string>();
  const options = modelOptions(models, providers, value, { mode, assignedIds });
  const vendors = groupModelOptions(options);
  const selected = options.find((option) => option.value === value);
  const active = vendors.find(({ vendor }) => vendor === (filter ?? selected?.group)) ?? vendors[0];
  const summary = [
    selected?.provider && `供应商：${selected.provider.label}`,
    selected?.group && `厂商：${selected.group}`,
    selected?.detail,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="ui-field">
      <Popover.Root
        open={open && !disabled}
        onOpenChange={(next) => {
          if (next) setFilter(undefined);
          setOpen(next);
        }}
      >
        <label id={`${id}-label`} htmlFor={id}>
          {label}
        </label>
        <Popover.Trigger
          id={id}
          ref={trigger}
          className="ui-input ui-select-trigger"
          disabled={disabled || !active}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-value`}
          onClick={(event) => {
            if (open) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && !open) {
              event.preventDefault();
              setFilter(undefined);
              setOpen(true);
            }
          }}
        >
          <span id={`${id}-value`}>
            <span className="model-select-brand">
              {selected && <ModelBrandIcon group={selected.group} />}
              <span className="model-select-title">{selected?.label ?? "暂无可选模型"}</span>
            </span>
            {summary && <span className="model-select-detail">{summary}</span>}
          </span>
          <span>
            <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
          </span>
        </Popover.Trigger>
        <Popover.Portal container={trigger.current?.closest("dialog") ?? undefined}>
          <Popover.Content
            className="model-select-popover"
            aria-label={`选择${label}`}
            align="start"
            sideOffset={6}
            collisionPadding={16}
            onOpenAutoFocus={(event) => {
              const target = (event.target as HTMLElement).querySelector<HTMLButtonElement>(
                '.model-select-vendors button[aria-pressed="true"]',
              );
              if (target) {
                event.preventDefault();
                target.focus();
              }
            }}
          >
            <div
              className="model-select-vendors"
              role="group"
              aria-label="模型厂商"
              onKeyDown={(event) => {
                const horizontal = window.matchMedia("(max-width: 600px)").matches;
                moveFocus(event, horizontal);
              }}
            >
              <p className="model-select-heading">模型厂商</p>
              {vendors.map(({ vendor, count }) => (
                <button
                  key={vendor}
                  type="button"
                  className="model-select-row"
                  aria-pressed={vendor === active?.vendor}
                  aria-controls={`${id}-models`}
                  onClick={() => setFilter(vendor)}
                >
                  <span className="model-select-brand">
                    <span className="model-select-brand-icon" aria-hidden="true">
                      <ModelBrandIcon group={vendor} />
                    </span>
                    <span>{vendor}</span>
                  </span>
                  <span
                    className="model-select-detail model-select-count numeric"
                    aria-hidden="true"
                  >
                    {count}
                  </span>
                </button>
              ))}
            </div>
            <div
              key={active?.vendor}
              className="model-select-models"
              id={`${id}-models`}
              role="group"
              aria-label="按供应商分组的模型"
              onKeyDown={moveFocus}
            >
              {active?.providers.map(({ id: providerId, label: provider, families }, index) => (
                <section
                  key={`${active.vendor}:${providerId ?? ""}`}
                  aria-labelledby={`${id}-provider-${index}`}
                >
                  <h3 id={`${id}-provider-${index}`} className="model-select-heading">
                    {providerId === undefined ? provider : `供应商：${provider}`}
                  </h3>
                  {families.map(({ key, name, variants }, familyIndex) => {
                    const option = variants[0]!;
                    if (variants.length === 1 && !option.tier) return renderOption(option, name);
                    const familyId = `${id}-family-${index}-${familyIndex}`;
                    const repeated = new Set<string>();
                    const seen = new Set<string>();
                    for (const variant of variants) {
                      const tier = variant.tier ?? "默认";
                      if (seen.has(tier)) repeated.add(tier);
                      seen.add(tier);
                    }
                    return (
                      <div key={key} className="model-select-family">
                        <p className="model-select-brand" id={familyId}>
                          <ModelBrandIcon group={option.group} />
                          <span className="model-select-title">{name}</span>
                        </p>
                        <div className="model-select-tiers" role="group" aria-labelledby={familyId}>
                          {variants.map((variant) => {
                            const tier = variant.tier ?? "默认";
                            const current = variant.value === value;
                            const Icon = current ? CircleDot : Circle;
                            return (
                              <button
                                key={variant.value}
                                className="model-select-tier"
                                type="button"
                                title={variant.detail}
                                disabled={disabled || variant.disabled}
                                aria-pressed={current}
                                onClick={() => onValueChange(variant.value)}
                              >
                                <Icon size={14} aria-hidden="true" />
                                <span>
                                  {tier}
                                  {variant.status && ` · ${variant.status}`}
                                  {repeated.has(tier) && variant.detail && (
                                    <span className="model-select-detail">{variant.detail}</span>
                                  )}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </section>
              ))}
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );

  function renderOption(option: (typeof options)[number], title: string) {
    return (
      <button
        key={option.value}
        className="model-select-row"
        type="button"
        disabled={disabled || option.disabled}
        aria-pressed={option.value === value}
        onClick={() => onValueChange(option.value)}
      >
        <span>
          <span className="model-select-brand">
            <ModelBrandIcon group={option.group} />
            <span className="model-select-title">{title}</span>
          </span>
          {(option.detail || option.status) && (
            <span className="model-select-detail">
              {[option.detail, option.status].filter(Boolean).join(" · ")}
            </span>
          )}
        </span>
        {option.value === value && <Check size={16} aria-hidden="true" />}
      </button>
    );
  }
}
