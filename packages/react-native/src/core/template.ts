import type { LocalizedText } from "./schema.js";

export type TemplatePart = { literal: string } | { placeholder: string };

const TEMPLATE_TOKEN = /\{\{|\}\}|\{([^{}]*)\}/g;

/** Splits `Send {amount} to {recipient.name}` into literals and placeholders; `{{` and `}}` escape braces. */
export function parseTemplate(text: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let last = 0;

  for (const match of text.matchAll(TEMPLATE_TOKEN)) {
    const index = match.index ?? 0;

    if (index > last) {
      parts.push({ literal: text.slice(last, index) });
    }

    if (match[0] === "{{") {
      parts.push({ literal: "{" });
    } else if (match[0] === "}}") {
      parts.push({ literal: "}" });
    } else {
      parts.push({ placeholder: (match[1] ?? "").trim() });
    }

    last = index + match[0].length;
  }

  if (last < text.length) {
    parts.push({ literal: text.slice(last) });
  }

  return parts;
}

/** Placeholder names in first-appearance order, deduplicated. */
export function collectTemplatePlaceholders(text: string): string[] {
  const names: string[] = [];

  for (const part of parseTemplate(text)) {
    if ("placeholder" in part && !names.includes(part.placeholder)) {
      names.push(part.placeholder);
    }
  }

  return names;
}

export function localizedTextVariants(value: LocalizedText): string[] {
  return typeof value === "string" ? [value] : Object.values(value);
}

/** Placeholder names across every locale variant, default locale first, so positions stay stable. */
export function collectLocalizedTemplatePlaceholders(
  value: LocalizedText,
  defaultLocale: string,
): string[] {
  const variants =
    typeof value === "string"
      ? [value]
      : [
          ...(value[defaultLocale] !== undefined ? [value[defaultLocale]] : []),
          ...Object.entries(value)
            .filter(([locale]) => locale !== defaultLocale)
            .map(([, text]) => text),
        ];
  const names: string[] = [];

  for (const variant of variants) {
    for (const name of collectTemplatePlaceholders(variant)) {
      if (!names.includes(name)) {
        names.push(name);
      }
    }
  }

  return names;
}

/** Rewrites a template into a positional format string (`%1$@`) and escapes literal `%`. */
export function toPositionalFormat(text: string, names: readonly string[]): string {
  return parseTemplate(text)
    .map((part) =>
      "literal" in part
        ? part.literal.replaceAll("%", "%%")
        : `%${names.indexOf(part.placeholder) + 1}$@`,
    )
    .join("");
}
