import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import * as React from "react";
import { cn } from "./lib.ts";
import { SheetHeader } from "./select-sheet.tsx";
import "./select.css";

/**
 * Radix's `Root` also renders a hidden native select that fires its own bubbling `change` into the
 * surrounding form. The enhanced source select already does that, so a form that saves on change
 * would save twice. The provider is `Root` without that mirror.
 */
export const Select = SelectPrimitive.unstable_Provider;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Trigger ref={ref} className={cn("ui-select-trigger", className)} {...props}>
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown aria-hidden="true" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName;

/** An anchored listbox or, with `sheet`, a titled bottom sheet that contains one. */
export function SelectContent({
  label,
  sheet = false,
  onClose,
  container,
  children,
}: {
  label: string;
  sheet?: boolean;
  onClose: () => void;
  /** Where to render for a field inside a modal dialog, since the page outside it is inert. */
  container?: HTMLElement | null;
  children: React.ReactNode;
}) {
  const panel = React.useRef<HTMLDivElement>(null);
  const titleId = React.useId();
  // A listbox may only contain options, so the sheet wraps its header and the list in a dialog.
  const contentRole = sheet
    ? { role: "dialog", "aria-labelledby": titleId }
    : { "aria-label": label };
  const listRole = sheet ? { role: "listbox", "aria-label": label } : {};

  return (
    <SelectPrimitive.Portal container={container}>
      <SelectPrimitive.Content
        ref={panel}
        className="ui-select-content"
        data-layout={sheet ? "sheet" : "popover"}
        position="popper"
        align="end"
        sideOffset={6}
        collisionPadding={12}
        onKeyDown={sheet ? cycleSheetFocus : undefined}
        {...contentRole}
      >
        {sheet && <SheetHeader title={label} titleId={titleId} panel={panel} onClose={onClose} />}
        <SelectPrimitive.ScrollUpButton className="ui-select-scroll-button">
          <ChevronUp aria-hidden="true" />
        </SelectPrimitive.ScrollUpButton>
        <SelectPrimitive.Viewport className="ui-select-viewport" {...listRole}>
          {children}
        </SelectPrimitive.Viewport>
        <SelectPrimitive.ScrollDownButton className="ui-select-scroll-button">
          <ChevronDown aria-hidden="true" />
        </SelectPrimitive.ScrollDownButton>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

/** Radix ignores Tab inside a list. In a sheet it moves between the list and the close button. */
function cycleSheetFocus(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab") return;
  event.preventDefault();
  const close = event.currentTarget.querySelector<HTMLElement>(".ui-sheet-header button");
  const option =
    event.currentTarget.querySelector<HTMLElement>('[role="option"][data-state="checked"]') ??
    event.currentTarget.querySelector<HTMLElement>('[role="option"]:not([data-disabled])');
  (document.activeElement === close ? option : close)?.focus();
}

export const SelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label ref={ref} className={cn("ui-select-label", className)} {...props} />
));
SelectLabel.displayName = SelectPrimitive.Label.displayName;

export const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & {
    icon?: React.ReactNode;
    description?: string;
  }
>(({ className, children, icon, description, ...props }, ref) => {
  const descriptionId = React.useId();
  return (
    <SelectPrimitive.Item
      ref={ref}
      className={cn("ui-select-item", className)}
      aria-describedby={description ? descriptionId : undefined}
      {...props}
    >
      {icon}
      <span className="ui-select-item-info">
        <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
        {description && <small id={descriptionId}>{description}</small>}
      </span>
      <span className="ui-select-item-indicator">
        <SelectPrimitive.ItemIndicator>
          <Check aria-hidden="true" />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  );
});
SelectItem.displayName = SelectPrimitive.Item.displayName;

export const SelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    className={cn("ui-select-separator", className)}
    {...props}
  />
));
SelectSeparator.displayName = SelectPrimitive.Separator.displayName;
