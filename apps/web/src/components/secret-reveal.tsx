import { Button } from "@knowledge-base/ui/components/button";
import { CodeSnippet } from "@knowledge-base/ui/components/code-snippet";
import { CopyField } from "@knowledge-base/ui/components/copy-field";
import { TriangleAlert } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";

export const SECRET_MASK = "••••••••";

/** Copy an issued secret while keeping its rendered value hidden until Show. */
export function SecretReveal({
  value,
  label,
  multiline = false,
  maskedValue = multiline
    ? value
        .split("\n")
        .map(() => SECRET_MASK)
        .join("\n")
    : SECRET_MASK,
  title,
  description,
  copyLabel,
  onCopied,
  onCopyError,
  doneLabel,
  onDone,
  children,
}: {
  value: string;
  label: string;
  multiline?: boolean;
  maskedValue?: string;
  title?: string;
  description?: string;
  copyLabel: string;
  onCopied?: () => void;
  onCopyError?: () => void;
  doneLabel?: string;
  onDone?: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation("common");
  const fieldId = useId();
  const [revealedValue, setRevealedValue] = useState<string>();
  const revealed = revealedValue === value;
  const display = revealed ? value : maskedValue;
  const copyProps = { id: fieldId, className: "flex-1", copyLabel, onCopied, onCopyError };

  return (
    <div className="flex min-w-0 flex-col gap-3" data-secret-reveal>
      {title ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
        >
          <TriangleAlert
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300"
          />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{title}</p>
            {description ? <p className="text-muted-foreground">{description}</p> : null}
          </div>
        </div>
      ) : null}
      <div className="flex min-w-0 items-start gap-2">
        {multiline ? (
          <CodeSnippet code={value} displayCode={display} {...copyProps} />
        ) : (
          <CopyField value={value} displayValue={display} {...copyProps} />
        )}
        <Button
          type="button"
          variant="ghost"
          size="touch"
          className="shrink-0"
          aria-label={t(revealed ? "secretReveal.hide" : "secretReveal.show", { label })}
          aria-controls={fieldId}
          aria-expanded={revealed}
          onClick={() => setRevealedValue(revealed ? undefined : value)}
        >
          {t(revealed ? "actions.hide" : "actions.show")}
        </Button>
      </div>
      {children}
      {onDone && doneLabel ? (
        <Button type="button" size="touch" onClick={onDone}>
          {doneLabel}
        </Button>
      ) : null}
    </div>
  );
}
