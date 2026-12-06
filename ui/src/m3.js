import React from "react";

/**
 * ui/src/m3.js — 本地 Material 3 控件。
 *
 * 只做外观，行为和 props 跟原来 `@hana/app-sdk/components` 的同名件对齐，
 * 所以页面里的调用点不用改：`Button` 仍是 variant / size / loading / iconLeft，
 * `Tabs` 仍是 items / value / onChange / ariaLabel，`Select` 仍是 options / value / onChange。
 *
 * 这样做是为了把外观从 SDK 的 hashed class 里拿出来：SDK 的类名会随版本变，
 * 本地组件用稳定的 `.m3-*`，升级 SDK 时不会静默失效。
 */

const h = React.createElement;

/** Material 3 indeterminate spinner：环整体转，弧长自己伸缩。 */
export function Spinner({ size = 14, className }) {
  return h(
    "svg",
    {
      className: ["m3-spinner", className].filter(Boolean).join(" "),
      viewBox: "0 0 16 16",
      width: size,
      height: size,
      "aria-hidden": "true",
      focusable: "false",
    },
    h("circle", {
      className: "m3-spinner__arc",
      cx: 8,
      cy: 8,
      r: 6.5,
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
    }),
  );
}

/**
 * M3 按钮。variant 映射：
 *   primary   → filled
 *   secondary → tonal
 *   ghost     → text
 *   danger    → filled error
 */
export function Button({
  variant = "secondary",
  size = "md",
  loading,
  iconLeft,
  iconRight,
  disabled,
  className,
  children,
  type = "button",
  ...rest
}) {
  const tone = variant === "secondary" ? "tonal" : variant === "ghost" ? "text" : variant;
  return h(
    "button",
    {
      ...rest,
      type,
      className: ["m3-btn", "m3-btn--" + tone, "m3-btn--" + size, className].filter(Boolean).join(" "),
      disabled: disabled || loading,
      "aria-busy": loading || undefined,
    },
    loading ? h(Spinner, { size: size === "sm" ? 14 : 16 }) : iconLeft,
    children,
    !loading && iconRight,
  );
}

/** M3 加载态：Material spinner + 一句标签。 */
export function Busy({ label, className }) {
  return h(
    "div",
    {
      role: "status",
      "aria-live": "polite",
      className: ["m3-busy", className].filter(Boolean).join(" "),
    },
    h(Spinner, { size: 14 }),
    label !== undefined && h("span", { className: "m3-busy__label" }, label),
  );
}

/** M3 segmented tabs。目前页面只用到 segmented 一种。 */
export function Tabs({ items = [], value, onChange, ariaLabel, variant = "segmented", className }) {
  return h(
    "div",
    {
      className: ["m3-tabs", "m3-tabs--" + variant, className].filter(Boolean).join(" "),
      role: "tablist",
      "aria-label": ariaLabel,
    },
    items.map((item) =>
      h(
        "button",
        {
          key: item.value,
          type: "button",
          role: "tab",
          "aria-selected": item.value === value ? "true" : "false",
          className: "m3-tab" + (item.value === value ? " is-selected" : ""),
          onClick: () => onChange(item.value),
        },
        item.label,
      ),
    ),
  );
}

/** M3 outlined select。options 是 [{ value, label }]。 */
export function Select({ options = [], value, onChange, ariaLabel, className, disabled }) {
  return h(
    "span",
    { className: ["m3-select", className].filter(Boolean).join(" ") },
    h(
      "select",
      {
        value: value ?? "",
        disabled,
        "aria-label": ariaLabel,
        onChange: (event) => onChange(event.target.value),
      },
      options.map((option) => h("option", { key: option.value, value: option.value }, option.label)),
    ),
    h("span", { className: "m3-select__chevron", "aria-hidden": "true" }, "\u25be"),
  );
}

/** M3 switch。回调给布尔值，和 SDK 的 Switch 一致。 */
export function Switch({ checked, onChange, ariaLabel, disabled }) {
  return h(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": checked ? "true" : "false",
      "aria-label": ariaLabel,
      disabled,
      className: "m3-switch" + (checked ? " is-on" : ""),
      onClick: () => onChange(!checked),
    },
    h("span", { className: "m3-switch__thumb" }),
  );
}

/** M3 outlined text field。props 直接落到原生 input 上。 */
export function TextInput({ className, ...rest }) {
  return h("input", { className: ["m3-input", className].filter(Boolean).join(" "), ...rest });
}
