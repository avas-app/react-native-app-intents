import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

import { loadModule } from "@expo/require-utils";
import {
  DEFAULT_LOCALE,
  collectProjectLocales,
  normalizeIntentDefinitions,
  normalizeLocaleTag,
  normalizeReferencedEntities,
  renderAppleStringsFile,
  resolveLocalizedText,
  toAndroidValuesQualifier,
  toAppleLprojDirectoryName,
  type AnyParameterDefinition,
  type AppIntentsSourceLocation,
  type AppleStringsEntry,
  type EntityDefinition,
  type IntentDefinition,
  type LocalizedText,
  type NormalizedEntityMetadata,
  type IOSAppIntentFromEntityResponse,
  type NormalizedIOSFromEntityResponseMetadata,
  type NormalizedIntentMetadata,
  type ObjectParameterDefinition,
  collectLocalizedTemplatePlaceholders,
  toPositionalFormat,
} from "../core/index.js";

import type { AppIntentsConfig } from "./config.js";
import { ensureAndroidAppFunctionsManifest, renderAndroidAppFunctions } from "./appfunctions.js";

/** Apple `.strings` table holding generated intent titles, descriptions, and dialogs. */
const IOS_STRINGS_TABLE_NAME = "AppIntents";
/** Apple requires App Shortcut invocation phrases to live in this table specifically. */
const IOS_APP_SHORTCUTS_STRINGS_TABLE_NAME = "AppShortcuts";

export interface GeneratedArtifact {
  platform: "ios" | "android" | "types";
  path: string;
}

export interface GenerateAppIntentsOptions {
  cwd?: string;
  check?: boolean;
}

export interface GenerateAppIntentsResult {
  artifacts: GeneratedArtifact[];
  changed: boolean;
  diagnostics?: readonly string[];
  message: string;
}

interface LoadedIntentSource {
  absolutePath: string;
  exportName: string;
  importKind: "default" | "named";
  intent: IntentDefinition<any>;
  location: AppIntentsSourceLocation;
}

interface LoadedDefinitions {
  intentSources: LoadedIntentSource[];
  entities: Map<EntityDefinition<any>, AppIntentsSourceLocation>;
}

interface RenderedArtifacts {
  androidManifest?: string;
  artifacts: Array<GeneratedArtifact & { content: string }>;
  diagnostics: string[];
}

interface AndroidShortcutArtifact {
  capabilityBindings?: readonly AndroidShortcutCapabilityBinding[];
  id: string;
  iconResourceName?: string;
  longLabel: string;
  shortLabel: string;
  shortLabelResourceName: string;
  longLabelResourceName: string;
  url: string;
}

interface AndroidShortcutCapabilityBinding {
  capabilityName: string;
  parameterBindings: readonly AndroidShortcutParameterBinding[];
}

interface AndroidShortcutParameterBinding {
  key: string;
  value: string;
}

interface AndroidCapabilityArtifact {
  name: string;
  parameterNames: readonly string[];
}

type SwiftLeafParameterDefinition = Exclude<AnyParameterDefinition, { kind: "object" }>;

interface SwiftRenderableParameter {
  declarationName: string;
  definition: SwiftLeafParameterDefinition;
  optional: boolean;
  path: readonly string[];
}

const IOS_PENDING_URLS_DEFAULTS_KEY = "ReactNativeAppIntentsPendingURLs";
const ENTITY_CATALOG_KEY_PREFIX = "ReactNativeAppIntentsEntityCatalog.";
const ENTITY_INDEXED_KEY_PREFIX = "ReactNativeAppIntentsIndexedEntities.";

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  let expression = "^";

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    const nextCharacter = pattern[index + 1];

    if (character === "*" && nextCharacter === "*") {
      const slashAfterGlobstar = pattern[index + 2] === "/";

      expression += slashAfterGlobstar ? "(?:.*/)?" : ".*";
      index += slashAfterGlobstar ? 2 : 1;
      continue;
    }

    if (character === "*") {
      expression += "[^/]*";
      continue;
    }

    if (character === "?") {
      expression += "[^/]";
      continue;
    }

    expression += escapeRegExp(character);
  }

  expression += "$";

  return new RegExp(expression);
}

async function walkFiles(root: string, current = root): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") {
      continue;
    }

    const absolutePath = resolve(current, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await walkFiles(root, absolutePath)));
      continue;
    }

    if (entry.isFile()) {
      files.push(absolutePath);
    }
  }

  return files;
}

async function resolveIntentModulePaths(
  patterns: readonly string[],
  cwd: string,
): Promise<string[]> {
  const allFiles = await walkFiles(cwd);
  const matches = new Set<string>();

  for (const pattern of patterns) {
    const matcher = globToRegExp(pattern.replaceAll("\\", "/"));

    for (const file of allFiles) {
      const relativePath = relative(cwd, file).replaceAll("\\", "/");

      if (matcher.test(relativePath)) {
        matches.add(file);
      }
    }
  }

  return [...matches].sort();
}

function isIntentDefinition(value: unknown): value is IntentDefinition<any> {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "intent" &&
    "id" in value &&
    typeof value.id === "string"
  );
}

function isEntityDefinition(value: unknown): value is EntityDefinition<any> {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "entity" &&
    "id" in value &&
    typeof value.id === "string" &&
    "schema" in value
  );
}

/** Converts a 0-based string offset into a 1-based line and column pair. */
function toLineAndColumn(source: string, offset: number): { line: number; column: number } {
  const precedingText = source.slice(0, offset);
  const lineBreaks = precedingText.split("\n");
  const line = lineBreaks.length;
  const column = (lineBreaks.at(-1)?.length ?? 0) + 1;

  return { line, column };
}

/**
 * Locates the declaration of an exported binding so diagnostics can point at a real line.
 *
 * This deliberately uses simple pattern matching rather than a parser: the codegen already
 * evaluates the module to read its exports, so this only needs to find where the developer wrote
 * the declaration in order to make an error message actionable.
 */
function findExportLocation(
  source: string,
  exportName: string,
): { line: number; column: number } | undefined {
  const escapedName = escapeRegExp(exportName);
  const patterns =
    exportName === "default"
      ? [/\bexport\s+default\b/]
      : [
          new RegExp(`\\bexport\\s+(?:const|let|var|function|class)\\s+${escapedName}\\b`),
          new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${escapedName}\\b`),
          new RegExp(`\\b(?:const|let|var|function|class)\\s+${escapedName}\\b`),
        ];

  for (const pattern of patterns) {
    const match = pattern.exec(source);

    if (match?.index !== undefined) {
      return toLineAndColumn(source, match.index);
    }
  }

  return undefined;
}

async function loadDefinitions(
  patterns: readonly string[],
  cwd: string,
): Promise<LoadedDefinitions> {
  const modulePaths = await resolveIntentModulePaths(patterns, cwd);
  const loaded: LoadedIntentSource[] = [];
  const entities: LoadedDefinitions["entities"] = new Map();

  for (const modulePath of modulePaths) {
    const displayPath = relative(cwd, modulePath).replaceAll("\\", "/") || modulePath;
    let moduleExports: Record<string, unknown>;

    try {
      moduleExports = (await loadModule(modulePath)) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `Failed to load intent module ${displayPath}: ${
          error instanceof Error ? error.message : String(error)
        }\nIntent modules are evaluated during codegen, so they must not import React Native or run side effects at module scope.`,
        { cause: error },
      );
    }

    const moduleSource = (await readExistingFile(modulePath)) ?? "";

    for (const [exportName, value] of Object.entries(moduleExports)) {
      if (isEntityDefinition(value) && !entities.has(value)) {
        entities.set(value, {
          filePath: displayPath,
          ...findExportLocation(moduleSource, exportName),
        });
      }

      if (!isIntentDefinition(value)) {
        continue;
      }

      const position = findExportLocation(moduleSource, exportName);

      loaded.push({
        absolutePath: modulePath,
        exportName,
        importKind: exportName === "default" ? "default" : "named",
        intent: value,
        location: { filePath: displayPath, ...position },
      });
    }
  }

  if (loaded.length === 0 && entities.size === 0) {
    throw new Error(
      `No intent or entity definitions were found for the configured patterns (${patterns.join(", ")}) under ${cwd}.\nCheck that the "intents" globs in your app-intents config match files that export defineIntent(...) or defineEntity(...) values.`,
    );
  }

  return { entities, intentSources: loaded };
}

function toPascalCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join("");
}

function escapeSwiftString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

interface LocalizableStringRecord {
  comment: string;
  defaultValue: string;
  key: string;
  values: Record<string, string>;
}

/**
 * Collects the user-facing strings emitted into generated Swift so they can also be written out as
 * Apple `.strings` tables.
 *
 * When a project only uses its default locale the table stays inert and the Swift generator keeps
 * emitting plain string literals, so single-locale projects see no change in generated output.
 */
class LocalizableStringTable {
  /** Whether the project declares locales beyond the default one. */
  readonly localized: boolean;

  private readonly records = new Map<string, LocalizableStringRecord>();

  get defaultLocale(): string {
    return this.defaultLocaleValue;
  }

  constructor(
    readonly locales: readonly string[],
    private readonly defaultLocaleValue: string,
  ) {
    this.localized = locales.length > 1;
  }

  /**
   * Records a translatable string and returns the value for the default locale.
   *
   * The same key registered twice must resolve to the same text; codegen keys are derived from
   * intent and parameter ids, so a collision means two declarations share an id.
   */
  register(
    key: string,
    source: LocalizedText | undefined,
    fallback: string,
    comment: string,
  ): string {
    const defaultValue =
      resolveLocalizedText(source, fallback, { defaultLocale: this.defaultLocaleValue }) ??
      fallback;

    // A missing source means the value is a derived fallback such as a parameter name. Those are
    // not authored text, so they stay out of the translation tables.
    if (!this.localized || source === undefined) {
      return defaultValue;
    }

    const values: Record<string, string> = {};

    for (const locale of this.locales) {
      values[locale] =
        resolveLocalizedText(source, defaultValue, {
          locale,
          defaultLocale: this.defaultLocaleValue,
        }) ?? defaultValue;
    }

    this.records.set(key, { comment, defaultValue, key, values });

    return defaultValue;
  }

  /**
   * Renders a Swift expression for a registered string.
   *
   * Single-locale projects get a plain literal; localized projects get a keyed
   * `LocalizedStringResource` that falls back to the default value when no table is bundled.
   */
  swiftExpression(
    key: string,
    source: LocalizedText | undefined,
    fallback: string,
    comment: string,
  ): string {
    const defaultValue = this.register(key, source, fallback, comment);

    if (!this.localized || source === undefined) {
      return `"${escapeSwiftString(defaultValue)}"`;
    }

    return `LocalizedStringResource("${escapeSwiftString(key)}", defaultValue: "${escapeSwiftString(
      defaultValue,
    )}", table: "${IOS_STRINGS_TABLE_NAME}")`;
  }

  /**
   * Renders a Swift `String` expression for a template with `{name}` placeholders.
   *
   * The table stores positional format strings (`%1$@`), so translators can reorder values; Swift
   * formats the resolved string with `args`, one Swift string expression per placeholder name.
   */
  swiftTemplateExpression(
    key: string,
    source: LocalizedText,
    comment: string,
    placeholderNames: readonly string[],
    args: readonly string[],
  ): string {
    const format = (text: string) => toPositionalFormat(text, placeholderNames);
    const formatted: LocalizedText =
      typeof source === "string"
        ? format(source)
        : Object.fromEntries(
            Object.entries(source).map(([locale, text]) => [locale, format(text)]),
          );
    const defaultValue = this.register(key, formatted, "", comment);
    const resource = this.localized
      ? `LocalizedStringResource("${escapeSwiftString(key)}", defaultValue: "${escapeSwiftString(
          defaultValue,
        )}", table: "${IOS_STRINGS_TABLE_NAME}")`
      : `LocalizedStringResource(stringLiteral: "${escapeSwiftString(defaultValue)}")`;

    return `reactNativeAppIntentsFormat(${resource}, [${args.join(", ")}])`;
  }

  /** Returns every registered string translated into `locale`, in registration order. */
  entriesForLocale(locale: string): AppleStringsEntry[] {
    return [...this.records.values()].map((record) => ({
      comment: record.comment,
      key: record.key,
      value: record.values[locale] ?? record.defaultValue,
    }));
  }
}

function serializeParameterDefault(definition: AnyParameterDefinition, value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }

  switch (definition.kind) {
    case "date":
      return value instanceof Date ? value.toISOString() : value;
    case "entity":
      return serializeObjectParameterDefault(definition.entity.schema, value);
    case "object": {
      return serializeObjectParameterDefault(definition, value);
    }
    default:
      return value;
  }
}

function serializeObjectParameterDefault(
  definition:
    | Extract<AnyParameterDefinition, { kind: "object" }>
    | ObjectParameterDefinition<Record<string, AnyParameterDefinition>, boolean>,
  value: unknown,
): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }

  const serialized: Record<string, unknown> = {};

  for (const [fieldName, fieldDefinition] of Object.entries(definition.fields) as [
    string,
    AnyParameterDefinition,
  ][]) {
    serialized[fieldName] = serializeParameterDefault(
      fieldDefinition,
      (value as Record<string, unknown>)[fieldName],
    );
  }

  return serialized;
}

function buildDefaultParams(intent: NormalizedIntentMetadata): Record<string, unknown> | null {
  const params: Record<string, unknown> = {};

  for (const [paramName, definition] of Object.entries(intent.intent.params) as [
    string,
    AnyParameterDefinition,
  ][]) {
    if (!("default" in definition) || definition.default === undefined) {
      return null;
    }

    params[paramName] = serializeParameterDefault(definition, definition.default);
  }

  return params;
}

function buildIntentUrl(scheme: string, intentId: string, params: Record<string, unknown>): string {
  return `${scheme}://app-intents/${encodeURIComponent(intentId)}?payload=${encodeURIComponent(
    JSON.stringify(params),
  )}`;
}

function toSwiftAppShortcutPhrase(
  phrase: string,
  parametersByName: ReadonlyMap<string, NormalizedIntentMetadata["params"][number]>,
  swiftNames: ReadonlyMap<string, string> = new Map(),
): string {
  const appNameSentinel = "__APP_NAME_PLACEHOLDER__";
  const parameterSentinelPattern = /__PARAMETER_PLACEHOLDER_([A-Za-z0-9_]+)__/g;
  let rendered = phrase.replaceAll("${.applicationName}", appNameSentinel);

  rendered = rendered.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_match, parameterName: string) => {
    return parametersByName.get(parameterName)?.kind === "entity"
      ? `__PARAMETER_PLACEHOLDER_${parameterName}__`
      : "";
  });
  rendered = rendered.replace(/\s+/g, " ").trim();
  rendered = escapeSwiftString(rendered).replaceAll(appNameSentinel, "\\(.applicationName)");

  return rendered.replace(
    parameterSentinelPattern,
    (_match, parameterName: string) => `\\(\\.$${swiftNames.get(parameterName) ?? parameterName})`,
  );
}

/**
 * Renders the lookup key Apple expects for an App Shortcut phrase in `AppShortcuts.strings`.
 *
 * This mirrors {@link toSwiftAppShortcutPhrase} exactly — same placeholder dropping, same
 * whitespace collapsing — but emits Apple's `${...}` token syntax instead of Swift interpolation,
 * so the key always lines up with the phrase literal in the generated source.
 */
function toAppShortcutsPhraseKey(
  phrase: string,
  parametersByName: ReadonlyMap<string, NormalizedIntentMetadata["params"][number]>,
  swiftNames: ReadonlyMap<string, string> = new Map(),
): string {
  const appNameSentinel = "__APP_NAME_PLACEHOLDER__";
  let rendered = phrase.replaceAll("${.applicationName}", appNameSentinel);

  rendered = rendered.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_match, parameterName: string) =>
    parametersByName.get(parameterName)?.kind === "entity"
      ? `\${${swiftNames.get(parameterName) ?? parameterName}}`
      : "",
  );
  rendered = rendered.replace(/\s+/g, " ").trim();

  return rendered.replaceAll(appNameSentinel, "${applicationName}");
}

function toAndroidResourceName(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .toLowerCase();
}

function getAndroidAppActionCapabilityName(intent: NormalizedIntentMetadata): string | null {
  return intent.android?.appAction?.capabilityName ?? null;
}

/** Locale a set of Android label resources is being rendered for. */
interface LocaleContext {
  defaultLocale: string;
  locale: string;
}

function localizeIntentTitle(
  intent: NormalizedIntentMetadata,
  localeContext: LocaleContext | undefined,
): string {
  if (!localeContext) {
    return intent.title;
  }

  return resolveLocalizedText(intent.intent.title, intent.title, localeContext) ?? intent.title;
}

function localizeIntentDescription(
  intent: NormalizedIntentMetadata,
  localeContext: LocaleContext | undefined,
): string | undefined {
  if (!localeContext) {
    return intent.description;
  }

  return resolveLocalizedText(intent.intent.description, intent.description, localeContext);
}

function getAndroidShortcutArtifact(
  intent: NormalizedIntentMetadata,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
  scheme: string,
  localeContext?: LocaleContext,
): AndroidShortcutArtifact | null {
  const defaultParams = buildDefaultParams(intent);

  if (!defaultParams) {
    return null;
  }

  const resourceBaseName = toAndroidResourceName(intent.id);
  const title = localizeIntentTitle(intent, localeContext);

  return {
    id: intent.id,
    longLabel: localizeIntentDescription(intent, localeContext) ?? title,
    longLabelResourceName: `react_native_app_intents_${resourceBaseName}_long_label`,
    shortLabel: title,
    shortLabelResourceName: `react_native_app_intents_${resourceBaseName}_short_label`,
    ...(intent.appShortcut.iconAndroidResourceName
      ? { iconResourceName: intent.appShortcut.iconAndroidResourceName }
      : {}),
    ...(getAndroidAppActionCapabilityName(intent)
      ? {
          capabilityBindings: getAndroidCapabilityBindings(intent, defaultParams, entitiesById),
        }
      : {}),
    url: buildIntentUrl(scheme, intent.id, defaultParams),
  };
}

function getAndroidShortcutArtifacts(
  intentMetadata: readonly NormalizedIntentMetadata[],
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
  scheme: string,
  localeContext?: LocaleContext,
): AndroidShortcutArtifact[] {
  const artifacts: AndroidShortcutArtifact[] = [];

  for (const intent of intentMetadata) {
    if (!intent.surfaces.appShortcut) {
      continue;
    }

    const artifact = getAndroidShortcutArtifact(intent, entitiesById, scheme, localeContext);

    if (artifact) {
      artifacts.push(artifact);
    }
  }

  return artifacts;
}

function buildDefaultParamsExcept(
  intent: NormalizedIntentMetadata,
  omittedParameterName: string,
): Record<string, unknown> | null {
  const params: Record<string, unknown> = {};

  for (const [paramName, definition] of Object.entries(intent.intent.params) as [
    string,
    AnyParameterDefinition,
  ][]) {
    if (paramName === omittedParameterName) {
      continue;
    }

    if (!("default" in definition) || definition.default === undefined) {
      return null;
    }

    params[paramName] = serializeParameterDefault(definition, definition.default);
  }

  return params;
}

function getAndroidCapabilityBindingValue(
  parameter: NormalizedIntentMetadata["params"][number],
  value: unknown,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): string | null {
  if (value === undefined) {
    return null;
  }

  if (parameter.kind === "entity" && parameter.entityId) {
    const entity = entitiesById.get(parameter.entityId);

    if (!entity) {
      return null;
    }

    const serializedValue = JSON.stringify(value);
    const inventoryItem = entity.inventory.find((item) => item.jsonValue === serializedValue);

    return inventoryItem?.displayRepresentation.title ?? null;
  }

  return String(value);
}

function getAndroidCapabilityBindings(
  intent: NormalizedIntentMetadata,
  params: Record<string, unknown>,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): readonly AndroidShortcutCapabilityBinding[] {
  const capabilityName = getAndroidAppActionCapabilityName(intent);

  if (!capabilityName) {
    return [];
  }

  const parameterBindings = intent.params.flatMap((parameter) => {
    if (!parameter.androidBiiParam) {
      return [];
    }

    const value = getAndroidCapabilityBindingValue(parameter, params[parameter.name], entitiesById);

    if (value === null) {
      return [];
    }

    return [{ key: parameter.androidBiiParam, value }];
  });

  if (parameterBindings.length === 0) {
    return [];
  }

  return [{ capabilityName, parameterBindings }];
}

function getAndroidCapabilityArtifacts(
  intentMetadata: readonly NormalizedIntentMetadata[],
): AndroidCapabilityArtifact[] {
  const parameterNamesByCapability = new Map<string, Set<string>>();

  for (const intent of intentMetadata) {
    const capabilityName = getAndroidAppActionCapabilityName(intent);

    if (!capabilityName) {
      continue;
    }

    const parameterNames = parameterNamesByCapability.get(capabilityName) ?? new Set<string>();

    for (const parameter of intent.params) {
      if (parameter.androidBiiParam) {
        parameterNames.add(parameter.androidBiiParam);
      }
    }

    parameterNamesByCapability.set(capabilityName, parameterNames);
  }

  return [...parameterNamesByCapability.entries()].map(([name, parameterNames]) => ({
    name,
    parameterNames: [...parameterNames],
  }));
}

function getAndroidCapabilityInventoryShortcuts(
  intentMetadata: readonly NormalizedIntentMetadata[],
  entityMetadata: readonly NormalizedEntityMetadata[],
  scheme: string,
  localeContext?: LocaleContext,
): AndroidShortcutArtifact[] {
  const entitiesById = new Map(entityMetadata.map((entity) => [entity.id, entity]));

  return intentMetadata.flatMap((intent) => {
    if (!getAndroidAppActionCapabilityName(intent)) {
      return [];
    }

    const entityParameters = intent.params.filter(
      (
        parameter,
      ): parameter is NormalizedIntentMetadata["params"][number] & {
        entityId: string;
        kind: "entity";
      } => parameter.kind === "entity" && parameter.entityId !== undefined,
    );

    if (entityParameters.length !== 1) {
      return [];
    }

    const entityParameter = entityParameters[0];

    if (!entityParameter) {
      return [];
    }

    const entity = entitiesById.get(entityParameter.entityId);

    if (!entity) {
      return [];
    }

    const baseParams = buildDefaultParamsExcept(intent, entityParameter.name);

    if (baseParams === null) {
      return [];
    }

    return entity.inventory.map((inventoryItem) => {
      const shortcutId = `${intent.id}_${entity.id}_${inventoryItem.identifier}`;
      const params = {
        ...baseParams,
        [entityParameter.name]: inventoryItem.value,
      };

      return {
        capabilityBindings: getAndroidCapabilityBindings(intent, params, entitiesById),
        id: shortcutId,
        longLabel:
          `${localizeIntentTitle(intent, localeContext)} ${inventoryItem.displayRepresentation.title}`.trim(),
        longLabelResourceName: `react_native_app_intents_${toAndroidResourceName(shortcutId)}_long_label`,
        shortLabel: inventoryItem.displayRepresentation.title,
        shortLabelResourceName: `react_native_app_intents_${toAndroidResourceName(shortcutId)}_short_label`,
        ...(intent.appShortcut.iconAndroidResourceName
          ? { iconResourceName: intent.appShortcut.iconAndroidResourceName }
          : {}),
        url: buildIntentUrl(scheme, intent.id, params),
      } satisfies AndroidShortcutArtifact;
    });
  });
}

function renderAndroidShortcutXml(shortcut: AndroidShortcutArtifact, packageName: string): string {
  const iconResourceName = shortcut.iconResourceName ?? "@mipmap/ic_launcher";

  return [
    "    <shortcut",
    `        android:shortcutId="${escapeXml(shortcut.id)}"`,
    '        android:enabled="true"',
    `        android:icon="${escapeXml(iconResourceName)}"`,
    `        android:shortcutShortLabel="@string/${shortcut.shortLabelResourceName}"`,
    `        android:shortcutLongLabel="@string/${shortcut.longLabelResourceName}">`,
    "        <intent",
    '            android:action="android.intent.action.VIEW"',
    `            android:targetPackage="${escapeXml(packageName)}"`,
    `            android:targetClass="${escapeXml(`${packageName}.MainActivity`)}"`,
    `            android:data="${escapeXml(shortcut.url)}" />`,
    ...(shortcut.capabilityBindings ?? []).flatMap((binding) => [
      `        <capability-binding android:key="${escapeXml(binding.capabilityName)}">`,
      ...binding.parameterBindings.map(
        (parameterBinding) =>
          `            <parameter-binding android:key="${escapeXml(parameterBinding.key)}" android:value="${escapeXml(parameterBinding.value)}" />`,
      ),
      "        </capability-binding>",
    ]),
    "    </shortcut>",
  ].join("\n");
}

function getNormalizedEntityMetadata(
  entityId: string,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): NormalizedEntityMetadata {
  const entity = entitiesById.get(entityId);

  if (!entity) {
    throw new Error(`Referenced entity "${entityId}" was not normalized.`);
  }

  return entity;
}

function getSwiftEntityTypeName(entityId: string): string {
  return `${toPascalCase(entityId)}AppEntity`;
}

function getSwiftEntityQueryTypeName(entityId: string): string {
  return `${toPascalCase(entityId)}EntityQuery`;
}

function getSwiftEntityCatalogTypeName(entityId: string): string {
  return `${toPascalCase(entityId)}EntityCatalog`;
}

function getSwiftEntityRecordTypeName(entityId: string): string {
  return `${toPascalCase(entityId)}EntityRecord`;
}

function getSwiftType(
  definition: AnyParameterDefinition,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): string {
  switch (definition.kind) {
    case "string":
      return "String";
    case "int":
      return "Int";
    case "number":
      return "Double";
    case "bool":
      return "Bool";
    case "date":
      return "Date";
    case "entity":
      return getSwiftEntityTypeName(
        getNormalizedEntityMetadata(definition.entity.id, entitiesById).id,
      );
    case "object":
      throw new Error(
        `iOS codegen does not yet support "${definition.kind}" App Intent parameters.`,
      );
  }
}

function getSwiftParameterDeclarationName(path: readonly string[]): string {
  return path.join("__");
}

function collectSwiftRenderableParameters(
  definitions: readonly [string, AnyParameterDefinition][],
  usedNames: Set<string>,
  pathPrefix: readonly string[] = [],
  parentOptional = false,
): SwiftRenderableParameter[] {
  return definitions.flatMap(([name, definition]) => {
    const path = [...pathPrefix, name];
    const optional = parentOptional || definition.optional === true;

    if (definition.kind === "object") {
      return collectSwiftRenderableParameters(
        Object.entries(definition.fields) as [string, AnyParameterDefinition][],
        usedNames,
        path,
        optional,
      );
    }

    const declarationName = getSwiftParameterDeclarationName(path);

    if (usedNames.has(declarationName)) {
      throw new Error(
        `iOS App Intent parameter flattening produced duplicate Swift parameter name "${declarationName}".`,
      );
    }

    usedNames.add(declarationName);

    return [
      {
        declarationName,
        definition,
        optional,
        path,
      },
    ];
  });
}

function getSwiftParameterType(
  parameter: SwiftRenderableParameter,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): string {
  const type = getSwiftType(parameter.definition, entitiesById);
  return parameter.optional ? `${type}?` : type;
}

function renderSwiftParameter(
  parameter: SwiftRenderableParameter,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
  intentId: string,
  strings: LocalizableStringTable,
): string {
  const name = parameter.path.at(-1) ?? parameter.declarationName;
  const definition = parameter.definition;
  const parameterKey = `intent.${intentId}.parameter.${parameter.path.join(".")}`;
  const lines = [
    `  @Parameter(`,
    `    title: ${strings.swiftExpression(
      `${parameterKey}.title`,
      definition.title,
      name,
      `Title of the "${name}" parameter of the "${intentId}" intent.`,
    )},`,
  ];

  const requestValueDialog = resolveLocalizedText(definition.requestValueDialog);

  if (requestValueDialog) {
    lines.push(
      `    requestValueDialog: IntentDialog(${strings.swiftExpression(
        `${parameterKey}.requestValueDialog`,
        definition.requestValueDialog,
        requestValueDialog,
        `Prompt shown when Siri asks for the "${name}" parameter of the "${intentId}" intent.`,
      )})`,
    );
  }

  lines.push("  )");
  lines.push(
    `  var ${parameter.declarationName}: ${getSwiftParameterType(parameter, entitiesById)}`,
  );

  return lines.join("\n");
}

function renderSwiftDisplayRepresentationLiteral(
  displayRepresentation: NormalizedEntityMetadata["inventory"][number]["displayRepresentation"],
): string {
  const argumentsList = [`title: "${escapeSwiftString(displayRepresentation.title)}"`];

  if (displayRepresentation.subtitle) {
    argumentsList.push(`subtitle: "${escapeSwiftString(displayRepresentation.subtitle)}"`);
  }

  if (displayRepresentation.imageSystemName) {
    argumentsList.push(
      `image: DisplayRepresentation.Image(systemName: "${escapeSwiftString(displayRepresentation.imageSystemName)}")`,
    );
  }

  return `DisplayRepresentation(${argumentsList.join(", ")})`;
}

function renderSwiftOptionalString(value: string | undefined): string {
  return value === undefined ? "nil" : `"${escapeSwiftString(value)}"`;
}

function renderSwiftTransferable(
  entity: NormalizedEntityMetadata,
  recordExpression: string,
): string[] {
  if (!entity.transfer) {
    return [];
  }

  const entityTypeName = getSwiftEntityTypeName(entity.id);
  const renderRepresentation = (type: string, property: string) => [
    `    ProxyRepresentation { (entity: ${entityTypeName}) throws -> ${type} in`,
    `      guard let value = entity.${property} else {`,
    "        throw CocoaError(.fileReadNoSuchFile)",
    "      }",
    "      return value",
    "    }",
    `    .exportingCondition { $0.${property} != nil }`,
  ];

  return [
    "@available(iOS 16.0, *)",
    `extension ${entityTypeName}: Transferable {`,
    ...(entity.transfer.text
      ? [
          "  private var transferText: String? {",
          `    ${recordExpression}?.transferText`,
          "  }",
          "",
        ]
      : []),
    ...(entity.transfer.url
      ? [
          "  private var transferURL: URL? {",
          `    ${recordExpression}?.transferURL.flatMap { URL(string: $0) }`,
          "  }",
          "",
        ]
      : []),
    "  static var transferRepresentation: some TransferRepresentation {",
    ...(entity.transfer.text ? renderRepresentation("String", "transferText") : []),
    ...(entity.transfer.url ? renderRepresentation("URL", "transferURL") : []),
    "  }",
    "}",
    "",
  ];
}

function renderSwiftEntity(
  entity: NormalizedEntityMetadata,
  strings: LocalizableStringTable,
): string {
  const entityTypeName = getSwiftEntityTypeName(entity.id);
  const entityQueryTypeName = getSwiftEntityQueryTypeName(entity.id);
  const entityCatalogTypeName = getSwiftEntityCatalogTypeName(entity.id);
  const entityRecordTypeName = getSwiftEntityRecordTypeName(entity.id);
  const records = entity.inventory.map((item) =>
    [
      `    ${entityRecordTypeName}(`,
      `      id: "${escapeSwiftString(item.identifier)}",`,
      `      displayRepresentation: ${renderSwiftDisplayRepresentationLiteral(item.displayRepresentation)},`,
      `      jsonValue: "${escapeSwiftString(item.jsonValue)}",`,
      `      searchText: "${escapeSwiftString(
        [item.identifier, item.displayRepresentation.title, item.displayRepresentation.subtitle]
          .filter(Boolean)
          .join(" "),
      )}"${entity.transfer ? "," : ""}`,
      ...(entity.transfer
        ? [
            `      transferText: ${renderSwiftOptionalString(item.transferText)},`,
            `      transferURL: ${renderSwiftOptionalString(item.transferUrl)}`,
          ]
        : []),
      "    ),",
    ].join("\n"),
  );

  return [
    "@available(iOS 16.0, *)",
    `struct ${entityTypeName}: AppEntity {`,
    `  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: ${strings.swiftExpression(
      `entity.${entity.id}.title`,
      entity.entity.title,
      entity.title,
      `Display name of the "${entity.id}" App Entity type.`,
    )})`,
    `  static let defaultQuery = ${entityQueryTypeName}()`,
    "",
    "  let id: String",
    "",
    "  var displayRepresentation: DisplayRepresentation {",
    `    ${entityCatalogTypeName}.displayRepresentation(for: id)`,
    "  }",
    "}",
    "",
    ...renderSwiftTransferable(entity, `${entityCatalogTypeName}.recordsById[id]`),
    "@available(iOS 16.0, *)",
    `private struct ${entityRecordTypeName} {`,
    "  let id: String",
    "  let displayRepresentation: DisplayRepresentation",
    "  let jsonValue: String",
    "  let searchText: String",
    ...(entity.transfer ? ["  let transferText: String?", "  let transferURL: String?"] : []),
    "}",
    "",
    "@available(iOS 16.0, *)",
    `private enum ${entityCatalogTypeName} {`,
    `  static let records: [${entityRecordTypeName}] = [`,
    ...records,
    "  ]",
    `  static let recordsById: [String: ${entityRecordTypeName}] = Dictionary(uniqueKeysWithValues: records.map { ($0.id, $0) })`,
    `  static let allEntities: [${entityTypeName}] = records.map { ${entityTypeName}(id: $0.id) }`,
    "",
    "  static func displayRepresentation(for id: String) -> DisplayRepresentation {",
    '    recordsById[id]?.displayRepresentation ?? DisplayRepresentation(title: "Unknown")',
    "  }",
    "",
    "  static func jsonValue(for id: String) throws -> String {",
    "    guard let record = recordsById[id] else {",
    "      throw NSError(",
    '        domain: "ReactNativeAppIntents",',
    "        code: 2,",
    '        userInfo: [NSLocalizedDescriptionKey: "Could not resolve App Entity payload."]',
    "      )",
    "    }",
    "",
    "    return record.jsonValue",
    "  }",
    "",
    `  static func entities(for identifiers: [String]) -> [${entityTypeName}] {`,
    `    identifiers.compactMap { recordsById[$0].map { ${entityTypeName}(id: $0.id) } }`,
    "  }",
    "",
    `  static func search(matching query: String) -> [${entityTypeName}] {`,
    "    if query.isEmpty {",
    "      return allEntities",
    "    }",
    "",
    "    let normalizedQuery = query.lowercased()",
    "",
    "    return records",
    "      .filter { $0.searchText.lowercased().contains(normalizedQuery) }",
    `      .map { ${entityTypeName}(id: $0.id) }`,
    "  }",
    "}",
    "",
    "@available(iOS 16.0, *)",
    `struct ${entityQueryTypeName}: EntityQuery, EntityStringQuery {`,
    `  func entities(for identifiers: [String]) async throws -> [${entityTypeName}] {`,
    `    ${entityCatalogTypeName}.entities(for: identifiers)`,
    "  }",
    "",
    `  func suggestedEntities() async throws -> [${entityTypeName}] {`,
    `    ${entityCatalogTypeName}.allEntities`,
    "  }",
    "",
    `  func entities(matching string: String) async throws -> [${entityTypeName}] {`,
    `    ${entityCatalogTypeName}.search(matching: string)`,
    "  }",
    "}",
    "",
  ].join("\n");
}

function renderSwiftRuntimeEntity(
  entity: NormalizedEntityMetadata,
  strings: LocalizableStringTable,
): string {
  const entityTypeName = getSwiftEntityTypeName(entity.id);
  const entityQueryTypeName = getSwiftEntityQueryTypeName(entity.id);
  const entityCatalogTypeName = getSwiftEntityCatalogTypeName(entity.id);
  const entityRecordTypeName = getSwiftEntityRecordTypeName(entity.id);
  const seedRecords = entity.inventory.map((item) => {
    const searchText = [
      item.identifier,
      item.displayRepresentation.title,
      item.displayRepresentation.subtitle,
    ]
      .filter(Boolean)
      .join(" ");

    return [
      `    ${entityRecordTypeName}(`,
      `      id: "${escapeSwiftString(item.identifier)}",`,
      `      displayRepresentation: ${renderSwiftDisplayRepresentationLiteral(item.displayRepresentation)},`,
      `      jsonValue: "${escapeSwiftString(item.jsonValue)}",`,
      `      searchText: "${escapeSwiftString(searchText)}",`,
      "      hideInSpotlight: false,",
      `      title: "${escapeSwiftString(item.displayRepresentation.title)}",`,
      `      subtitle: ${item.displayRepresentation.subtitle ? `"${escapeSwiftString(item.displayRepresentation.subtitle)}"` : "nil"},`,
      `      fingerprint: "${escapeSwiftString(JSON.stringify([item.identifier, item.displayRepresentation, item.jsonValue]))}",`,
      `      transferText: ${renderSwiftOptionalString(item.transferText)},`,
      `      transferURL: ${renderSwiftOptionalString(item.transferUrl)}`,
      "    ),",
    ].join("\n");
  });
  const lines = [
    "@available(iOS 16.0, *)",
    `struct ${entityTypeName}: AppEntity {`,
    `  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: ${strings.swiftExpression(
      `entity.${entity.id}.title`,
      entity.entity.title,
      entity.title,
      `Display name of the "${entity.id}" App Entity type.`,
    )})`,
    `  static let defaultQuery = ${entityQueryTypeName}()`,
    "",
    "  let id: String",
    "",
    "  var displayRepresentation: DisplayRepresentation {",
    `    ${entityCatalogTypeName}.displayRepresentation(for: id)`,
    "  }",
    "}",
    "",
    ...renderSwiftTransferable(entity, `${entityCatalogTypeName}.record(for: id)`),
  ];

  if (entity.spotlight) {
    lines.push(
      "@available(iOS 18.0, *)",
      `extension ${entityTypeName}: IndexedEntity {`,
      "  var hideInSpotlight: Bool {",
      `    ${entityCatalogTypeName}.record(for: id)?.hideInSpotlight ?? true`,
      "  }",
      "",
      "  var attributeSet: CSSearchableItemAttributeSet {",
      "    let attributes = defaultAttributeSet",
      `    if let record = ${entityCatalogTypeName}.record(for: id) {`,
      "      attributes.displayName = record.title",
      "      attributes.contentDescription = record.subtitle",
      "      attributes.keywords = record.synonyms",
      "    }",
      "    return attributes",
      "  }",
      "}",
      "",
    );
  }

  lines.push(
    "@available(iOS 16.0, *)",
    `private struct ${entityRecordTypeName} {`,
    "  let id: String",
    "  let displayRepresentation: DisplayRepresentation",
    "  let jsonValue: String",
    "  let searchText: String",
    "  let hideInSpotlight: Bool",
    "  let fingerprint: String",
    "  let title: String",
    "  let subtitle: String?",
    "  let synonyms: [String]",
    "  let transferText: String?",
    "  let transferURL: String?",
    "  let expiresAt: Double?",
    "",
    "  init(",
    "    id: String,",
    "    displayRepresentation: DisplayRepresentation,",
    "    jsonValue: String,",
    "    searchText: String,",
    "    hideInSpotlight: Bool,",
    "    title: String,",
    "    subtitle: String?,",
    "    fingerprint: String,",
    "    transferText: String?,",
    "    transferURL: String?,",
    "    expiresAt: Double? = nil",
    "  ) {",
    "    self.id = id",
    "    self.displayRepresentation = displayRepresentation",
    "    self.jsonValue = jsonValue",
    "    self.searchText = searchText",
    "    self.hideInSpotlight = hideInSpotlight",
    "    self.title = title",
    "    self.subtitle = subtitle",
    "    self.synonyms = []",
    "    self.fingerprint = fingerprint",
    "    self.transferText = transferText",
    "    self.transferURL = transferURL",
    "    self.expiresAt = expiresAt",
    "  }",
    "",
    "  init(entry: ReactNativeAppIntentsCatalogEntry) {",
    "    self.id = entry.id",
    "    self.title = entry.title",
    "    self.subtitle = entry.subtitle",
    "    self.synonyms = entry.synonyms",
    "    self.displayRepresentation = DisplayRepresentation(",
    "      title: LocalizedStringResource(stringLiteral: entry.title),",
    "      subtitle: entry.subtitle.map { LocalizedStringResource(stringLiteral: $0) }",
    "    )",
    "    self.jsonValue = entry.jsonValue",
    '    self.searchText = ([entry.id, entry.title] + [entry.subtitle].compactMap { $0 } + entry.synonyms).joined(separator: " ")',
    "    self.hideInSpotlight = entry.hideInSpotlight",
    "    self.fingerprint = entry.fingerprint",
    "    self.transferText = entry.transferText",
    "    self.transferURL = entry.transferURL",
    "    self.expiresAt = entry.expiresAt",
    "  }",
    "}",
    "",
    "@available(iOS 16.0, *)",
    `private enum ${entityCatalogTypeName} {`,
    `  static let storeKey = "${ENTITY_CATALOG_KEY_PREFIX}${escapeSwiftString(entity.id)}"`,
    `  static let indexedKey = "${ENTITY_INDEXED_KEY_PREFIX}${escapeSwiftString(entity.id)}"`,
    `  static let seedRecords: [${entityRecordTypeName}] = [`,
    ...seedRecords,
    "  ]",
    "",
    `  static var records: [${entityRecordTypeName}] {`,
    `    reactNativeAppIntentsCatalogEntries(forKey: storeKey)?.map { ${entityRecordTypeName}(entry: $0) } ?? seedRecords`,
    "  }",
    "",
    `  static func record(for id: String) -> ${entityRecordTypeName}? {`,
    "    guard let entries = reactNativeAppIntentsCatalogEntries(forKey: storeKey) else {",
    "      return seedRecords.first { $0.id == id }",
    "    }",
    "",
    `    return entries.first { $0.id == id }.map { ${entityRecordTypeName}(entry: $0) }`,
    "  }",
    "",
    "  static func displayRepresentation(for id: String) -> DisplayRepresentation {",
    '    record(for: id)?.displayRepresentation ?? DisplayRepresentation(title: "Unknown")',
    "  }",
    "",
    "  static func jsonValue(for id: String) throws -> String {",
    "    guard let record = record(for: id) else {",
    "      throw NSError(",
    '        domain: "ReactNativeAppIntents",',
    "        code: 2,",
    '        userInfo: [NSLocalizedDescriptionKey: "Could not resolve App Entity payload."]',
    "      )",
    "    }",
    "",
    "    return record.jsonValue",
    "  }",
    "",
    `  static func entities(for identifiers: [String]) -> [${entityTypeName}] {`,
    "    let all = records",
    `    return identifiers.compactMap { id in all.first { $0.id == id }.map { ${entityTypeName}(id: $0.id) } }`,
    "  }",
    "",
    `  static func search(matching query: String) -> [${entityTypeName}] {`,
    "    let all = records",
    "",
    "    if query.isEmpty {",
    `      return all.map { ${entityTypeName}(id: $0.id) }`,
    "    }",
    "",
    "    let normalizedQuery = query.lowercased()",
    "",
    "    return all",
    "      .filter { $0.searchText.lowercased().contains(normalizedQuery) }",
    `      .map { ${entityTypeName}(id: $0.id) }`,
    "  }",
    "}",
    "",
  );

  if (entity.spotlight) {
    lines.push(
      "@available(iOS 18.0, *)",
      `extension ${entityCatalogTypeName} {`,
      "  static func syncSpotlight(rebuild: Bool, full: Bool, generation: Int) async throws {",
      "    let defaults = reactNativeAppIntentsUserDefaults()",
      "    let index = CSSearchableIndex.default()",
      "    let visible = records.filter { !$0.hideInSpotlight }",
      "    let previous = rebuild ? [:] : (defaults.dictionary(forKey: indexedKey) as? [String: String] ?? [:])",
      "",
      "    // A sync that timed out stops touching Spotlight once a newer one has started.",
      "    func ensureCurrent() throws {",
      "      if !ReactNativeAppIntentsSyncState.isCurrent(generation) { throw CancellationError() }",
      "    }",
      "",
      "    if rebuild {",
      "      try ensureCurrent()",
      `      try await index.deleteAppEntities(ofType: ${entityTypeName}.self)`,
      "    }",
      "",
      "    let current = Dictionary(visible.map { ($0.id, $0.fingerprint) }, uniquingKeysWith: { first, _ in first })",
      "    let removed = previous.keys.filter { current[$0] == nil }",
      "",
      "    if !removed.isEmpty {",
      "      try ensureCurrent()",
      `      try await index.deleteAppEntities(identifiedBy: Array(removed), ofType: ${entityTypeName}.self)`,
      "    }",
      "",
      "    // A launch or full sync re-indexes everything, since the stored record can outlive the index (e.g. after a reinstall); others index only new or changed entries.",
      "    let toIndex = full || rebuild ? visible : visible.filter { previous[$0.id] != $0.fingerprint }",
      "",
      "    if !toIndex.isEmpty {",
      "      try ensureCurrent()",
      `      try await index.indexAppEntities(toIndex.map { ${entityTypeName}(id: $0.id) }, priority: 0)`,
      "    }",
      "",
      "    try ensureCurrent()",
      "    defaults.set(current, forKey: indexedKey)",
      "  }",
      "}",
      "",
    );
  }

  lines.push(
    "@available(iOS 16.0, *)",
    `struct ${entityQueryTypeName}: EntityQuery, EntityStringQuery {`,
    `  func entities(for identifiers: [String]) async throws -> [${entityTypeName}] {`,
    `    ${entityCatalogTypeName}.entities(for: identifiers)`,
    "  }",
    "",
    `  func suggestedEntities() async throws -> [${entityTypeName}] {`,
    `    ${entityCatalogTypeName}.search(matching: "")`,
    "  }",
    "",
    `  func entities(matching string: String) async throws -> [${entityTypeName}] {`,
    `    ${entityCatalogTypeName}.search(matching: string)`,
    "  }",
    "}",
    "",
  );

  return lines.join("\n");
}

function renderSwiftCatalogHelpers(): string {
  return [
    "private struct ReactNativeAppIntentsCatalogEntry {",
    "  let id: String",
    "  let title: String",
    "  let subtitle: String?",
    "  let synonyms: [String]",
    "  let jsonValue: String",
    "  let hideInSpotlight: Bool",
    "  let fingerprint: String",
    "  let transferText: String?",
    "  let transferURL: String?",
    "  let expiresAt: Double?",
    "}",
    "",
    "private final class ReactNativeAppIntentsCatalogCache: @unchecked Sendable {",
    "  static let shared = ReactNativeAppIntentsCatalogCache()",
    "",
    "  private let lock = NSLock()",
    "  private var cache: [String: (json: String, entries: [ReactNativeAppIntentsCatalogEntry]?)] = [:]",
    "",
    "  func entries(forKey key: String, json: String) -> [ReactNativeAppIntentsCatalogEntry]? {",
    "    lock.lock()",
    "    defer { lock.unlock() }",
    "",
    "    if let cached = cache[key], cached.json == json {",
    "      return cached.entries",
    "    }",
    "",
    "    let entries = reactNativeAppIntentsParseCatalog(json)",
    "    cache[key] = (json, entries)",
    "    return entries",
    "  }",
    "}",
    "",
    "private func reactNativeAppIntentsCatalogEntries(forKey key: String) -> [ReactNativeAppIntentsCatalogEntry]? {",
    "  guard let json = reactNativeAppIntentsUserDefaults().string(forKey: key) else {",
    "    return nil",
    "  }",
    "",
    "  return ReactNativeAppIntentsCatalogCache.shared.entries(forKey: key, json: json)",
    "}",
    "",
    "private func reactNativeAppIntentsParseCatalog(_ json: String) -> [ReactNativeAppIntentsCatalogEntry]? {",
    "  guard let items = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]] else {",
    "    return nil",
    "  }",
    "",
    "  return items.compactMap { item in",
    "    guard",
    '      let id = item["id"] as? String, !id.isEmpty,',
    '      let title = item["title"] as? String,',
    '      let value = item["value"],',
    "      let valueData = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),",
    '      let itemData = try? JSONSerialization.data(withJSONObject: item.filter { $0.key != "expiresAt" }, options: [.sortedKeys])',
    "    else {",
    "      return nil",
    "    }",
    "",
    "    return ReactNativeAppIntentsCatalogEntry(",
    "      id: id,",
    "      title: title,",
    '      subtitle: item["subtitle"] as? String,',
    '      synonyms: (item["synonyms"] as? [String]) ?? [],',
    "      jsonValue: String(decoding: valueData, as: UTF8.self),",
    '      hideInSpotlight: (item["hideInSpotlight"] as? Bool) ?? false,',
    "      fingerprint: String(decoding: itemData, as: UTF8.self),",
    '      transferText: item["transferText"] as? String,',
    '      transferURL: item["transferUrl"] as? String,',
    '      expiresAt: (item["expiresAt"] as? NSNumber)?.doubleValue',
    "    )",
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Swift mirror of parseTemplate (`{{`/`}}` escapes): fills `{title}` and `{value.path}`; returns nil when one has no value. */
function renderSwiftTemplateHelper(): string {
  return [
    "private func reactNativeAppIntentsFillTemplate(",
    "  _ template: String,",
    "  title: String,",
    "  jsonValue: String",
    ") -> String? {",
    "  let root = try? JSONSerialization.jsonObject(with: Data(jsonValue.utf8), options: [.fragmentsAllowed])",
    "  let chars = Array(template)",
    '  var result = ""',
    "  var index = 0",
    "",
    "  while index < chars.count {",
    "    let char = chars[index]",
    "",
    '    if char == "{" || char == "}" {',
    "      if index + 1 < chars.count, chars[index + 1] == char {",
    "        result.append(char)",
    "        index += 2",
    "        continue",
    "      }",
    "",
    '      if char == "{", let close = chars[(index + 1)...].firstIndex(where: { $0 == "{" || $0 == "}" }), chars[close] == "}" {',
    "        let key = String(chars[(index + 1)..<close]).trimmingCharacters(in: .whitespaces)",
    "        let replacement: String?",
    "",
    '        if key == "title" {',
    "          replacement = title",
    "        } else {",
    '          var node: Any? = key.hasPrefix("value.") ? root : nil',
    '          for part in key.dropFirst("value.".count).split(separator: ".") {',
    "            node = (node as? [String: Any])?[String(part)]",
    "          }",
    "",
    "          if let text = node as? String {",
    "            replacement = text",
    "          } else if let number = node as? NSNumber {",
    '            replacement = CFGetTypeID(number) == CFBooleanGetTypeID() ? (number.boolValue ? "true" : "false") : number.stringValue',
    "          } else {",
    "            replacement = nil",
    "          }",
    "        }",
    "",
    "        guard let replacement else {",
    "          return nil",
    "        }",
    "",
    "        result.append(replacement)",
    "        index = close + 1",
    "        continue",
    "      }",
    "    }",
    "",
    "    result.append(char)",
    "    index += 1",
    "  }",
    "",
    "  return result",
    "}",
    "",
  ].join("\n");
}

function renderSwiftFromEntityPerform(
  intent: NormalizedIntentMetadata,
  fromEntity: NormalizedIOSFromEntityResponseMetadata,
  rawFromEntity: IOSAppIntentFromEntityResponse,
  parameterDeclarationNames: ReadonlyMap<string, string>,
  strings: LocalizableStringTable,
): string[] {
  const key = `intent.${intent.id}.fromEntity`;
  const resolveText = (expression: string) =>
    expression.startsWith('"') ? expression : `String(localized: ${expression})`;
  let entryExpression = `"${escapeSwiftString((fromEntity.entry as { id: string }).id ?? "")}"`;

  if ("param" in fromEntity.entry) {
    const definition = intent.intent.params[fromEntity.entry.param] as AnyParameterDefinition;
    const name = `self.${parameterDeclarationNames.get(fromEntity.entry.param) ?? fromEntity.entry.param}`;

    entryExpression =
      definition.kind === "entity"
        ? `${name}${definition.optional ? "?" : ""}.id${definition.optional ? ' ?? ""' : ""}`
        : `${name}${definition.optional ? ' ?? ""' : ""}`;
  }

  return [
    `    let entryId: String = ${entryExpression}`,
    "    let now = Date().timeIntervalSince1970 * 1000",
    `    if let record = ${getSwiftEntityCatalogTypeName(fromEntity.entityId)}.record(for: entryId),`,
    "      (record.expiresAt ?? .infinity) > now,",
    `      let text = reactNativeAppIntentsFillTemplate(${resolveText(
      strings.swiftExpression(
        `${key}.template`,
        rawFromEntity.template,
        fromEntity.template,
        `Siri reply for the "${intent.id}" App Intent when published data is available. {title} and {value.path} are replaced.`,
      ),
    )}, title: record.title, jsonValue: record.jsonValue) {`,
    "      return .result(dialog: IntentDialog(LocalizedStringResource(stringLiteral: text)))",
    "    }",
    "",
    `    return .result(dialog: IntentDialog(${strings.swiftExpression(
      `${key}.fallback`,
      rawFromEntity.fallback,
      fromEntity.fallback,
      `Siri reply for the "${intent.id}" App Intent when published data is missing or expired.`,
    )}))`,
  ];
}

function renderSwiftBridge(
  entityMetadata: readonly NormalizedEntityMetadata[],
  providerName: string,
): string {
  const spotlightEntities = entityMetadata.filter((entity) => entity.spotlight);
  const hasSpotlight = spotlightEntities.length > 0;
  const lines: string[] = [];

  if (hasSpotlight) {
    lines.push(
      "@available(iOS 18.0, *)",
      "private final class ReactNativeAppIntentsIndexDelegate: NSObject, CSSearchableIndexDelegate {",
      "  static let shared = ReactNativeAppIntentsIndexDelegate()",
      "",
      "  static func install() {",
      "    CSSearchableIndex.default().indexDelegate = shared",
      "  }",
      "",
      "  func searchableIndex(",
      "    _ searchableIndex: CSSearchableIndex,",
      "    reindexAllSearchableItemsWithAcknowledgementHandler acknowledgementHandler: @escaping () -> Void",
      "  ) {",
      "    Task {",
      "      try? await ReactNativeAppIntentsGeneratedBridge.syncCatalog(entityId: nil, rebuild: true)",
      "      acknowledgementHandler()",
      "    }",
      "  }",
      "",
      "  func searchableIndex(",
      "    _ searchableIndex: CSSearchableIndex,",
      "    reindexSearchableItemsWithIdentifiers identifiers: [String],",
      "    acknowledgementHandler: @escaping () -> Void",
      "  ) {",
      "    Task {",
      "      try? await ReactNativeAppIntentsGeneratedBridge.syncCatalog(entityId: nil, rebuild: true)",
      "      acknowledgementHandler()",
      "    }",
      "  }",
      "}",
      "",
    );
  }

  lines.push(
    "private struct ReactNativeAppIntentsSyncTimeout: LocalizedError {",
    '  var errorDescription: String? { "The catalog sync did not finish in time." }',
    "}",
    "",
    "private enum ReactNativeAppIntentsSyncState {",
    "  private static let lock = NSLock()",
    "  nonisolated(unsafe) private static var latest = 0",
    '  private static let rebuildKey = "ReactNativeAppIntentsNeedsRebuild"',
    "",
    "  static func begin() -> Int {",
    "    lock.lock(); defer { lock.unlock() }",
    "    latest += 1",
    "    return latest",
    "  }",
    "",
    "  static func isCurrent(_ generation: Int) -> Bool {",
    "    lock.lock(); defer { lock.unlock() }",
    "    return generation == latest",
    "  }",
    "",
    "  // Kept in UserDefaults so a failed sync is still repaired after a restart.",
    "  static func markNeedsRebuild(_ entityIds: [String]) {",
    "    lock.lock(); defer { lock.unlock() }",
    "    let defaults = reactNativeAppIntentsUserDefaults()",
    "    let marked = Set(defaults.stringArray(forKey: rebuildKey) ?? []).union(entityIds)",
    "    defaults.set(Array(marked), forKey: rebuildKey)",
    "  }",
    "",
    "  static func needsRebuild(_ entityId: String) -> Bool {",
    "    lock.lock(); defer { lock.unlock() }",
    "    return (reactNativeAppIntentsUserDefaults().stringArray(forKey: rebuildKey) ?? []).contains(entityId)",
    "  }",
    "",
    "  // A late success from a timed-out sync must not clear a mark a newer sync still relies on.",
    "  static func clearRebuild(_ entityId: String, generation: Int) {",
    "    lock.lock(); defer { lock.unlock() }",
    "    guard generation == latest else { return }",
    "    let defaults = reactNativeAppIntentsUserDefaults()",
    "    defaults.set((defaults.stringArray(forKey: rebuildKey) ?? []).filter { $0 != entityId }, forKey: rebuildKey)",
    "  }",
    "}",
    "",
    "// Runs `work` unstructured so a call that never returns cannot block the timeout; its late result is ignored.",
    "private func withReactNativeAppIntentsTimeout(seconds: Double, _ work: @escaping @Sendable () async throws -> Void) async throws {",
    "  try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in",
    "    let once = ReactNativeAppIntentsOnce()",
    "",
    "    Task {",
    "      do {",
    "        try await work()",
    "        if once.claim() { continuation.resume() }",
    "      } catch {",
    "        if once.claim() { continuation.resume(throwing: error) }",
    "      }",
    "    }",
    "",
    "    Task {",
    "      try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))",
    "      if once.claim() { continuation.resume(throwing: ReactNativeAppIntentsSyncTimeout()) }",
    "    }",
    "  }",
    "}",
    "",
    "private final class ReactNativeAppIntentsOnce: @unchecked Sendable {",
    "  private let lock = NSLock()",
    "  private var claimed = false",
    "",
    "  func claim() -> Bool {",
    "    lock.lock(); defer { lock.unlock() }",
    "    if claimed { return false }",
    "    claimed = true",
    "    return true",
    "  }",
    "}",
    "",
    "private actor ReactNativeAppIntentsSyncGate {",
    "  private var busy = false",
    "  private var waiters: [CheckedContinuation<Void, Never>] = []",
    "",
    "  func acquire() async {",
    "    if busy {",
    "      await withCheckedContinuation { waiters.append($0) }",
    "    } else {",
    "      busy = true",
    "    }",
    "  }",
    "",
    "  func release() {",
    "    if waiters.isEmpty {",
    "      busy = false",
    "    } else {",
    "      waiters.removeFirst().resume()",
    "    }",
    "  }",
    "}",
    "",
    "@available(iOS 16.0, *)",
    "private func reactNativeAppIntentsEntityIdentifier(_ entityId: String, _ id: String) -> EntityIdentifier? {",
    "  switch entityId {",
    ...entityMetadata.flatMap((entity) => [
      `  case "${escapeSwiftString(entity.id)}":`,
      `    return EntityIdentifier(for: ${getSwiftEntityTypeName(entity.id)}.self, identifier: id)`,
    ]),
    "  default:",
    "    return nil",
    "  }",
    "}",
    "",
    "@objc(ReactNativeAppIntentsGeneratedBridge)",
    "final class ReactNativeAppIntentsGeneratedBridge: NSObject {",
    "  @objc static func catalogDidChange(_ entityId: String, completion: @escaping (NSError?) -> Void) {",
    "    Task {",
    "      do {",
    "        try await syncCatalog(entityId: entityId, rebuild: false)",
    "        completion(nil)",
    "      } catch {",
    "        completion(error as NSError)",
    "      }",
    "    }",
    "  }",
    "",
    "  @objc static func reindex(_ entityId: String?, completion: @escaping (NSError?) -> Void) {",
    "    Task {",
    "      do {",
    "        try await syncCatalog(entityId: entityId, rebuild: true)",
    "        completion(nil)",
    "      } catch {",
    "        completion(error as NSError)",
    "      }",
    "    }",
    "  }",
    "",
    "  private static let syncGate = ReactNativeAppIntentsSyncGate()",
    "  private static let spotlightEntityIds: [String] = [" +
      (hasSpotlight
        ? spotlightEntities.map((entity) => `"${escapeSwiftString(entity.id)}"`).join(", ")
        : "") +
      "]",
    "  nonisolated(unsafe) private static var onscreenOwners: [(token: String, entityId: String, id: String)] = []",
    "",
    "  fileprivate static func syncCatalog(entityId: String?, rebuild: Bool) async throws {",
    "    await syncGate.acquire()",
    "",
    "    // A timed-out or failed sync may have left Spotlight half-updated, so the next one for that entity rebuilds.",
    "    let generation = ReactNativeAppIntentsSyncState.begin()",
    "",
    "    do {",
    "      try await withReactNativeAppIntentsTimeout(seconds: 30) {",
    "        try await syncCatalogUnlocked(entityId: entityId, rebuild: rebuild, generation: generation)",
    "      }",
    "      await syncGate.release()",
    "    } catch {",
    "      // A timeout leaves the background work running; a failure may have indexed part of a batch.",
    "      if error is ReactNativeAppIntentsSyncTimeout {",
    "        ReactNativeAppIntentsSyncState.markNeedsRebuild(entityId.map { [$0] } ?? spotlightEntityIds)",
    "      }",
    "",
    "      await syncGate.release()",
    "      throw error",
    "    }",
    "  }",
    "",
    "  private static func syncCatalogUnlocked(entityId: String?, rebuild: Bool, generation: Int) async throws {",
  );

  if (hasSpotlight) {
    lines.push(
      "    if #available(iOS 18.0, *) {",
      "      ReactNativeAppIntentsIndexDelegate.install()",
      "",
      "      for id in [" +
        spotlightEntities.map((entity) => `"${escapeSwiftString(entity.id)}"`).join(", ") +
        "] where entityId == nil || entityId == id {",
      "        switch id {",
      ...spotlightEntities.flatMap((entity) => [
        `        case "${escapeSwiftString(entity.id)}":`,
        "          do {",
        `            try await ${getSwiftEntityCatalogTypeName(entity.id)}.syncSpotlight(rebuild: rebuild || ReactNativeAppIntentsSyncState.needsRebuild(id), full: entityId == nil, generation: generation)`,
        "            ReactNativeAppIntentsSyncState.clearRebuild(id, generation: generation)",
        "          } catch {",
        "            if !(error is CancellationError) { ReactNativeAppIntentsSyncState.markNeedsRebuild([id]) }",
        "            throw error",
        "          }",
      ]),
      "        default:",
      "          break",
      "        }",
      "      }",
      "    }",
      "",
    );
  }

  lines.push(
    "    if #available(iOS 16.0, *) {",
    `      ${providerName}.updateAppShortcutParameters()`,
    "    }",
    "  }",
    "",
    "  @objc static func start() {",
    ...(hasSpotlight
      ? [
          "    if #available(iOS 18.0, *) {",
          "      ReactNativeAppIntentsIndexDelegate.install()",
          "      // Once per launch, so an index that lost entries (e.g. after a reinstall) is repaired.",
          "      Task(priority: .utility) {",
          "        try? await ReactNativeAppIntentsGeneratedBridge.syncCatalog(entityId: nil, rebuild: false)",
          "      }",
          "    }",
        ]
      : []),
    "  }",
    "",
    "  @objc static func setOnscreenEntity(_ token: String, entityId: String?, id: String?) {",
    "    DispatchQueue.main.async {",
    "      onscreenOwners.removeAll { $0.token == token }",
    "",
    "      if let entityId, let id {",
    "        onscreenOwners.append((token: token, entityId: entityId, id: id))",
    "      }",
    "",
    "      guard #available(iOS 18.2, *) else {",
    "        return",
    "      }",
    "",
    "      let root = UIApplication.shared.connectedScenes",
    "        .compactMap { $0 as? UIWindowScene }",
    "        .flatMap { $0.windows }",
    "        .first { $0.isKeyWindow }?",
    "        .rootViewController",
    "",
    "      guard let root else {",
    "        return",
    "      }",
    "",
    "      if let owner = onscreenOwners.last, let identifier = reactNativeAppIntentsEntityIdentifier(owner.entityId, owner.id) {",
    '        let activity = NSUserActivity(activityType: "ReactNativeAppIntents.onscreenEntity")',
    "        activity.appEntityIdentifier = identifier",
    "        root.userActivity = activity",
    "        activity.becomeCurrent()",
    "      } else if let activity = root.userActivity {",
    "        activity.appEntityIdentifier = nil",
    "        activity.resignCurrent()",
    "        root.userActivity = nil",
    "      }",
    "    }",
    "  }",
    "",
    "  @objc static func setEntityIdentifier(on view: UIView, entityId: String?, id: String?) {",
    "    DispatchQueue.main.async {",
    "      guard #available(iOS 18.4, *) else {",
    "        return",
    "      }",
    "",
    "      if let entityId, let id {",
    "        view.appEntityIdentifier = reactNativeAppIntentsEntityIdentifier(entityId, id)",
    "      } else {",
    "        view.appEntityIdentifier = nil",
    "      }",
    "    }",
    "  }",
    "}",
    "",
  );

  return lines.join("\n");
}

function renderSwiftJSONValueExpression(
  valueExpression: string,
  definition: SwiftLeafParameterDefinition,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): string {
  switch (definition.kind) {
    case "entity": {
      const entity = getNormalizedEntityMetadata(definition.entity.id, entitiesById);
      return `try reactNativeAppIntentsJSONObject(fromJSONString: try ${getSwiftEntityCatalogTypeName(entity.id)}.jsonValue(for: ${valueExpression}.id))`;
    }
    default:
      return `try reactNativeAppIntentsJSONObject(${valueExpression})`;
  }
}

function getSwiftParameterPathKey(path: readonly string[]): string {
  return path.join(".");
}

function renderSwiftPayloadAssignmentLines(
  containerName: string,
  key: string,
  definition: AnyParameterDefinition,
  flattenedParametersByPath: ReadonlyMap<string, SwiftRenderableParameter>,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
  indent = "    ",
  pathPrefix: readonly string[] = [],
  parentOptional = false,
): string[] {
  const path = [...pathPrefix, key];
  const optional = parentOptional || definition.optional === true;

  if (definition.kind === "object") {
    const objectVariableName = `${getSwiftParameterDeclarationName(path)}Payload`;
    const lines = [`${indent}var ${objectVariableName}: [String: Any] = [:]`];

    for (const [fieldName, fieldDefinition] of Object.entries(definition.fields) as [
      string,
      AnyParameterDefinition,
    ][]) {
      lines.push(
        ...renderSwiftPayloadAssignmentLines(
          objectVariableName,
          fieldName,
          fieldDefinition,
          flattenedParametersByPath,
          entitiesById,
          indent,
          path,
          optional,
        ),
      );
    }

    if (optional) {
      lines.push(
        `${indent}if !${objectVariableName}.isEmpty {`,
        `${indent}  ${containerName}["${escapeSwiftString(key)}"] = ${objectVariableName}`,
        `${indent}}`,
      );
    } else {
      lines.push(`${indent}${containerName}["${escapeSwiftString(key)}"] = ${objectVariableName}`);
    }

    return lines;
  }

  const parameter = flattenedParametersByPath.get(getSwiftParameterPathKey(path));

  if (!parameter) {
    throw new Error(`Missing flattened Swift parameter for "${path.join(".")}".`);
  }

  const valueExpression = parameter.optional
    ? `${parameter.declarationName}Value`
    : parameter.declarationName;
  const assignmentExpression = `${containerName}["${escapeSwiftString(key)}"] = ${renderSwiftJSONValueExpression(
    valueExpression,
    parameter.definition,
    entitiesById,
  )}`;

  if (!parameter.optional) {
    return [`${indent}${assignmentExpression}`];
  }

  return [
    `${indent}if let ${parameter.declarationName}Value = ${parameter.declarationName} {`,
    `${indent}  ${assignmentExpression}`,
    `${indent}}`,
  ];
}

/** Swift `String` expression for a parameter's value inside a prompt template; unset optionals become "". */
function renderSwiftTemplateArgument(parameter: SwiftRenderableParameter): string {
  const toText = (value: string): string => {
    switch (parameter.definition.kind) {
      case "string":
        return value;
      case "date":
        return `${value}.formatted(date: .abbreviated, time: .shortened)`;
      case "entity":
        return `String(localized: ${value}.displayRepresentation.title)`;
      default:
        return `String(${value})`;
    }
  };

  return parameter.optional
    ? `(${parameter.declarationName}.map { ${toText("$0")} } ?? "")`
    : toText(parameter.declarationName);
}

/** `requestConfirmation` must stay the first statement of perform(): declining throws before anything runs. */
function renderSwiftConfirmationLines(
  intent: NormalizedIntentMetadata,
  flattenedParametersByPath: ReadonlyMap<string, SwiftRenderableParameter>,
  strings: LocalizableStringTable,
): string[] {
  const source = intent.intent.ios?.appIntent?.confirmation?.prompt;

  if (!intent.ios?.appIntent?.confirmation || source === undefined) {
    return [];
  }

  const names = collectLocalizedTemplatePlaceholders(source, strings.defaultLocale);
  const args = names.map((name) => {
    const parameter = flattenedParametersByPath.get(getSwiftParameterPathKey(name.split(".")));

    if (!parameter) {
      throw new Error(
        `Confirmation prompt of "${intent.id}" references unknown parameter "${name}".`,
      );
    }

    return renderSwiftTemplateArgument(parameter);
  });
  const prompt = strings.swiftTemplateExpression(
    `intent.${intent.id}.confirmation`,
    source,
    `Confirmation prompt shown before the "${intent.id}" App Intent runs.`,
    names,
    args,
  );

  return [
    `    try await requestConfirmation(result: .result(dialog: IntentDialog(LocalizedStringResource(stringLiteral: ${prompt}))))`,
    "",
  ];
}

function renderSwiftParameterSummary(
  intent: NormalizedIntentMetadata,
  parameters: readonly SwiftRenderableParameter[],
): string[] {
  if (parameters.length === 0) {
    return [];
  }

  const placeholders = parameters.map((parameter) => `\\(\\.$${parameter.declarationName})`);
  const summaryText = escapeSwiftString(intent.title);

  return [
    "  static var parameterSummary: some ParameterSummary {",
    `    Summary("${summaryText}${placeholders.length > 0 ? ` ${placeholders.join(" ")}` : ""}")`,
    "  }",
    "",
  ];
}

interface RenderSwiftOptions {
  appGroupIdentifier?: string;
  providerName: string;
  scheme: string;
  strings: LocalizableStringTable;
}

interface RenderedSwift {
  /** Generated Swift source. */
  source: string;
  /** App Shortcut phrase translations keyed by locale, for `AppShortcuts.strings`. */
  phrasesByLocale: Map<string, AppleStringsEntry[]>;
}

function renderSwift(
  intentMetadata: readonly NormalizedIntentMetadata[],
  entityMetadata: readonly NormalizedEntityMetadata[],
  options: RenderSwiftOptions,
): RenderedSwift {
  const { appGroupIdentifier, providerName, scheme, strings } = options;
  const phrasesByLocale = new Map<string, AppleStringsEntry[]>(
    strings.localized ? strings.locales.map((locale) => [locale, []]) : [],
  );
  const entitiesById = new Map(entityMetadata.map((entity) => [entity.id, entity]));
  const needsBridge = entityMetadata.some((entity) => entity.catalog === "runtime");
  const openIntentEntities = new Map(
    entityMetadata.flatMap((entity) =>
      entity.spotlight ? [[entity.spotlight.openIntentId, entity.id] as const] : [],
    ),
  );
  const declarations: string[] = [
    "import AppIntents",
    ...(needsBridge ? ["import CoreSpotlight"] : []),
    ...(entityMetadata.some((entity) => entity.transfer) ? ["import CoreTransferable"] : []),
    "import Foundation",
    ...(needsBridge ? ["import UIKit"] : []),
    "",
    'private let reactNativeAppIntentsAppGroupInfoKey = "ReactNativeAppIntentsAppGroupIdentifier"',
    `private let reactNativeAppIntentsAppGroupIdentifier: String? = ${
      appGroupIdentifier ? `"${escapeSwiftString(appGroupIdentifier)}"` : "nil"
    }`,
    `private let reactNativeAppIntentsPendingURLsKey = "${IOS_PENDING_URLS_DEFAULTS_KEY}"`,
    "private func reactNativeAppIntentsUserDefaults() -> UserDefaults {",
    "  if let suiteName = reactNativeAppIntentsAppGroupIdentifier,",
    "     let sharedDefaults = UserDefaults(suiteName: suiteName) {",
    "    return sharedDefaults",
    "  }",
    "",
    "  if let suiteName = Bundle.main.object(forInfoDictionaryKey: reactNativeAppIntentsAppGroupInfoKey) as? String,",
    "     let sharedDefaults = UserDefaults(suiteName: suiteName) {",
    "    return sharedDefaults",
    "  }",
    "",
    "  return UserDefaults.standard",
    "}",
    "private func enqueueReactNativeAppIntentURL(_ url: URL) {",
    "  guard",
    "    let invocationId = URLComponents(url: url, resolvingAgainstBaseURL: false)?",
    '      .queryItems?.first(where: { $0.name == "invocationId" })?.value,',
    "    !invocationId.isEmpty",
    "  else {",
    "    return",
    "  }",
    "",
    "  let defaults = reactNativeAppIntentsUserDefaults()",
    "  defaults.set(",
    '    ["url": url.absoluteString, "createdAt": Date().timeIntervalSince1970],',
    '    forKey: "\\(reactNativeAppIntentsPendingURLsKey).\\(invocationId)"',
    "  )",
    "  defaults.synchronize()",
    '  NotificationCenter.default.post(name: Notification.Name("ReactNativeAppIntentsDidEnqueue"), object: nil)',
    "}",
    "",
    "private func reactNativeAppIntentsJSONObject<T: Encodable>(_ value: T) throws -> Any {",
    "  let encoder = JSONEncoder()",
    "  encoder.dateEncodingStrategy = .iso8601",
    "  let data = try encoder.encode(value)",
    "  return try JSONSerialization.jsonObject(with: data)",
    "}",
    "",
    "private func reactNativeAppIntentsJSONObject(fromJSONString json: String) throws -> Any {",
    "  let data = Data(json.utf8)",
    "  return try JSONSerialization.jsonObject(with: data)",
    "}",
    "",
    "private func reactNativeAppIntentsJSONString(_ payload: [String: Any]) throws -> String {",
    "  let data = try JSONSerialization.data(withJSONObject: payload)",
    "  return String(decoding: data, as: UTF8.self)",
    "}",
    "",
  ];

  if (needsBridge) {
    declarations.push(renderSwiftCatalogHelpers());
  }

  if (intentMetadata.some((intent) => intent.ios?.appIntent?.confirmation)) {
    declarations.push(
      "private func reactNativeAppIntentsFormat(_ resource: LocalizedStringResource, _ args: [String]) -> String {",
      "  String(format: String(localized: resource), arguments: args.map { $0 as CVarArg })",
      "}",
      "",
    );
  }

  if (intentMetadata.some((intent) => intent.ios?.appIntent?.response?.fromEntity)) {
    declarations.push(renderSwiftTemplateHelper());
  }

  const handlerIntents = intentMetadata.filter(hasNativeHandler);

  if (handlerIntents.length > 0) {
    declarations.push(
      renderSwiftHandlerSupport(
        handlerIntents.map((intent) => ({
          intent,
          parameters: collectSwiftRenderableParameters(
            Object.entries(intent.intent.params) as [string, AnyParameterDefinition][],
            new Set<string>(),
          ),
        })),
        entitiesById,
      ),
    );
  }

  for (const entity of entityMetadata) {
    declarations.push(
      entity.catalog === "runtime"
        ? renderSwiftRuntimeEntity(entity, strings)
        : renderSwiftEntity(entity, strings),
    );
  }

  for (const intent of intentMetadata) {
    const typeName = `${toPascalCase(intent.id)}Intent`;
    const openTargetEntityId = openIntentEntities.get(intent.id);
    const renderableParameters = collectSwiftRenderableParameters(
      Object.entries(intent.intent.params) as [string, AnyParameterDefinition][],
      new Set<string>(),
    ).map((parameter) =>
      openTargetEntityId !== undefined &&
      parameter.path.length === 1 &&
      parameter.definition.kind === "entity" &&
      parameter.definition.entity.id === openTargetEntityId
        ? { ...parameter, declarationName: "target" }
        : parameter,
    );

    if (
      openTargetEntityId !== undefined &&
      renderableParameters.filter((parameter) => parameter.declarationName === "target").length > 1
    ) {
      throw new Error(
        `Spotlight open intent "${intent.id}" cannot also declare a parameter named "target".`,
      );
    }
    const parameters = renderableParameters.map((parameter) =>
      renderSwiftParameter(parameter, entitiesById, intent.id, strings),
    );
    const flattenedParametersByPath = new Map(
      renderableParameters.map((parameter) => [
        getSwiftParameterPathKey(parameter.path),
        parameter,
      ]),
    );
    const payloadBuilderLines =
      Object.keys(intent.intent.params).length === 0
        ? ['    let payloadString = "{}"']
        : [
            "    var payload: [String: Any] = [:]",
            ...(Object.entries(intent.intent.params) as [string, AnyParameterDefinition][]).flatMap(
              ([name, definition]) =>
                renderSwiftPayloadAssignmentLines(
                  "payload",
                  name,
                  definition,
                  flattenedParametersByPath,
                  entitiesById,
                ),
            ),
            "    let payloadString = try reactNativeAppIntentsJSONString(payload)",
          ];
    const dialog = intent.ios?.appIntent?.response?.dialog;
    const fromEntity = intent.ios?.appIntent?.response?.fromEntity;
    const fromEntityPerform = fromEntity
      ? renderSwiftFromEntityPerform(
          intent,
          fromEntity,
          intent.intent.ios!.appIntent!.response!.fromEntity!,
          new Map(
            renderableParameters
              .filter((parameter) => parameter.path.length === 1)
              .map((parameter) => [parameter.path[0]!, parameter.declarationName]),
          ),
          strings,
        )
      : undefined;

    declarations.push(
      "@available(iOS 16.0, *)",
      `struct ${typeName}: AppIntent${openTargetEntityId !== undefined ? ", OpenIntent" : ""} {`,
      `  static let title: LocalizedStringResource = ${strings.swiftExpression(
        `intent.${intent.id}.title`,
        intent.intent.title,
        intent.title,
        `Title of the "${intent.id}" App Intent.`,
      )}`,
      intent.description
        ? `  static let description = IntentDescription(${strings.swiftExpression(
            `intent.${intent.id}.description`,
            intent.intent.description,
            intent.description,
            `Description of the "${intent.id}" App Intent.`,
          )})`
        : '  static let description = IntentDescription("")',
      `  static let openAppWhenRun = ${intent.behavior.opensAppToForeground ? "true" : "false"}`,
      "",
      ...renderSwiftParameterSummary(intent, renderableParameters),
      ...(parameters.length === 0 ? [] : parameters.flatMap((parameter) => [parameter, ""])),
      `  func perform() async throws -> some ${dialog || fromEntity || hasNativeHandler(intent) ? "IntentResult & ProvidesDialog" : "IntentResult"} {`,
      ...renderSwiftConfirmationLines(intent, flattenedParametersByPath, strings),
      ...(hasNativeHandler(intent)
        ? renderSwiftHandlerBranch(
            intent,
            renderableParameters,
            entitiesById,
            dialog
              ? strings.swiftExpression(
                  `intent.${intent.id}.dialog`,
                  intent.intent.ios?.appIntent?.response?.dialog,
                  dialog,
                  `Siri dialog spoken after the "${intent.id}" App Intent runs.`,
                )
              : undefined,
          )
        : []),
      ...(fromEntityPerform ?? [
        ...payloadBuilderLines,
        "    var components = URLComponents()",
        `    components.scheme = "${escapeSwiftString(scheme)}"`,
        '    components.host = "app-intents"',
        `    components.path = "/${escapeSwiftString(intent.id)}"`,
        "    components.queryItems = [",
        '      URLQueryItem(name: "payload", value: payloadString),',
        '      URLQueryItem(name: "invocationId", value: UUID().uuidString),',
        "    ]",
        "",
        "    guard let url = components.url else {",
        "      throw NSError(",
        '        domain: "ReactNativeAppIntents",',
        "        code: 1,",
        '        userInfo: [NSLocalizedDescriptionKey: "Could not create app-intents URL."]',
        "      )",
        "    }",
        "",
        "    enqueueReactNativeAppIntentURL(url)",
        dialog
          ? `    return .result(dialog: IntentDialog(${strings.swiftExpression(
              `intent.${intent.id}.dialog`,
              intent.intent.ios?.appIntent?.response?.dialog,
              dialog,
              `Siri dialog spoken after the "${intent.id}" App Intent runs.`,
            )}))`
          : hasNativeHandler(intent)
            ? '    return .result(dialog: IntentDialog(""))'
            : "    return .result()",
      ]),
      "  }",
      "}",
      "",
    );
  }

  const shortcuts = intentMetadata
    .filter((intent) => intent.surfaces.appShortcut)
    .map((intent) => {
      const typeName = `${toPascalCase(intent.id)}Intent`;
      const parametersByName = new Map(
        intent.params.map((parameter) => [parameter.name, parameter]),
      );
      const openTargetEntityId = openIntentEntities.get(intent.id);
      const swiftNames = new Map(
        intent.params.flatMap((parameter) =>
          openTargetEntityId !== undefined && parameter.entityId === openTargetEntityId
            ? [[parameter.name, "target"] as const]
            : [],
        ),
      );
      const uniquePhrases = new Map(
        intent.phrases.map((phrase) => [phrase.swiftAppShortcutPhrase, phrase]),
      );
      const phrases = [...uniquePhrases.values()].map(
        (phrase) =>
          `          "${toSwiftAppShortcutPhrase(phrase.swiftAppShortcutPhrase, parametersByName, swiftNames)}",`,
      );

      if (strings.localized) {
        for (const phrase of uniquePhrases.values()) {
          const key = toAppShortcutsPhraseKey(
            phrase.swiftAppShortcutPhrase,
            parametersByName,
            swiftNames,
          );
          const comment = `App Shortcut phrase for the "${intent.id}" intent.`;

          for (const [locale, entries] of phrasesByLocale) {
            const translated = phrase.translations[locale];

            entries.push({
              comment,
              key,
              value: translated
                ? toAppShortcutsPhraseKey(translated, parametersByName, swiftNames)
                : key,
            });
          }
        }
      }

      const shortcutIconSystemName = intent.appShortcut.iconSystemName ?? "square.grid.2x2";

      return [
        "      AppShortcut(",
        `        intent: ${typeName}(),`,
        "        phrases: [",
        ...phrases,
        "        ],",
        `        shortTitle: ${strings.swiftExpression(
          `intent.${intent.id}.title`,
          intent.intent.title,
          intent.title,
          `Title of the "${intent.id}" App Intent.`,
        )},`,
        `        systemImageName: "${escapeSwiftString(shortcutIconSystemName)}"`,
        "      ),",
      ].join("\n");
    });

  declarations.push(
    "@available(iOS 16.0, *)",
    `struct ${providerName}: AppShortcutsProvider {`,
    "  static var appShortcuts: [AppShortcut] {",
    "    return [",
    ...shortcuts,
    "    ]",
    "  }",
    "}",
    "",
  );

  if (needsBridge) {
    declarations.push(renderSwiftBridge(entityMetadata, providerName));
  }

  return { phrasesByLocale, source: declarations.join("\n") };
}

function renderAndroidShortcuts(
  intentMetadata: readonly NormalizedIntentMetadata[],
  entityMetadata: readonly NormalizedEntityMetadata[],
  scheme: string,
  packageName: string,
): string {
  const entitiesById = new Map(entityMetadata.map((entity) => [entity.id, entity]));
  const shortcuts = getAndroidShortcutArtifacts(intentMetadata, entitiesById, scheme);
  const capabilityInventoryShortcuts = getAndroidCapabilityInventoryShortcuts(
    intentMetadata,
    entityMetadata,
    scheme,
  );
  const capabilities = getAndroidCapabilityArtifacts(intentMetadata).map((capability) =>
    [
      `    <capability android:name="${escapeXml(capability.name)}">`,
      "        <shortcut-fulfillment>",
      ...capability.parameterNames.map(
        (parameterName) => `            <parameter android:name="${escapeXml(parameterName)}" />`,
      ),
      "        </shortcut-fulfillment>",
      "    </capability>",
    ].join("\n"),
  );
  const allShortcuts = [...shortcuts, ...capabilityInventoryShortcuts].map((shortcut) =>
    renderAndroidShortcutXml(shortcut, packageName),
  );

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">',
    ...capabilities,
    ...allShortcuts,
    "</shortcuts>",
    "",
  ].join("\n");
}

function renderAndroidShortcutStrings(
  intentMetadata: readonly NormalizedIntentMetadata[],
  entityMetadata: readonly NormalizedEntityMetadata[],
  scheme: string,
  localeContext?: LocaleContext,
): string {
  const entitiesById = new Map(entityMetadata.map((entity) => [entity.id, entity]));
  const strings = [
    ...getAndroidShortcutArtifacts(intentMetadata, entitiesById, scheme, localeContext),
    ...getAndroidCapabilityInventoryShortcuts(
      intentMetadata,
      entityMetadata,
      scheme,
      localeContext,
    ),
  ].flatMap((shortcut) => [
    `    <string name="${shortcut.shortLabelResourceName}">${escapeXml(shortcut.shortLabel)}</string>`,
    `    <string name="${shortcut.longLabelResourceName}">${escapeXml(shortcut.longLabel)}</string>`,
  ]);

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<resources>",
    ...strings,
    "</resources>",
    "",
  ].join("\n");
}

function getAndroidDiagnostics(
  intentMetadata: readonly NormalizedIntentMetadata[],
  config: AppIntentsConfig,
): string[] {
  const appActionIntents = intentMetadata.flatMap((intent) => {
    const appAction = intent.android?.appAction;

    if (!appAction) {
      return [];
    }

    return [
      `${intent.id}: ${appAction.capabilityName} (${appAction.fulfillment}, ${appAction.inventoryStrategy} inventory)`,
    ];
  });
  const iosAppIntentIds = intentMetadata.flatMap((intent) =>
    intent.ios?.appIntent ? [intent.id] : [],
  );
  const diagnostics: string[] = [];

  if (appActionIntents.length > 0) {
    diagnostics.push(`Android App Actions configured: ${appActionIntents.join("; ")}`);

    if (!config.android?.manifest || !config.android?.shortcutsOutput) {
      diagnostics.push(
        "Android App Actions still need android.manifest and android.shortcutsOutput configured for Android artifact generation.",
      );
    } else {
      diagnostics.push(
        "Verified App Links, Play Console setup, and any Assistant review steps remain manual Android setup tasks.",
      );
    }
  }

  const androidIgnoredConfirmations = intentMetadata.flatMap((intent) =>
    intent.ios?.appIntent?.confirmation &&
    (intent.android?.appAction || intent.android?.appFunction)
      ? [intent.id]
      : [],
  );

  if (androidIgnoredConfirmations.length > 0) {
    diagnostics.push(
      `Warning: ios.appIntent.confirmation is iOS-only and is ignored on Android for: ${androidIgnoredConfirmations.join("; ")}`,
    );
  }

  if (iosAppIntentIds.length > 0) {
    diagnostics.push(`iOS App Intents configured: ${iosAppIntentIds.join("; ")}`);

    if (!config.ios?.output) {
      diagnostics.push(
        "iOS App Intents still need ios.output configured for Swift artifact generation.",
      );
    } else {
      diagnostics.push(
        "Generated Siri/App Intent dialogs are static only in the current iOS slice; dynamic native dialog flows remain manual work.",
      );
    }
  }

  return diagnostics;
}

function resolveAndroidShortcutStringsOutput(
  config: NonNullable<AppIntentsConfig["android"]> & { shortcutsOutput: string },
): string {
  if (config.shortcutsStringsOutput) {
    return config.shortcutsStringsOutput;
  }

  const shortcutsOutputFileName = basename(config.shortcutsOutput, ".xml");
  const resDirectory = dirname(dirname(config.shortcutsOutput));

  return join(resDirectory, "values", `${shortcutsOutputFileName}_strings.xml`);
}

/**
 * Places a locale's shortcut label strings next to the default ones, under the matching Android
 * resource qualifier directory.
 */
function resolveAndroidShortcutStringsOutputForLocale(
  config: NonNullable<AppIntentsConfig["android"]> & { shortcutsOutput: string },
  locale: string,
  defaultLocale: string,
): string {
  const defaultOutput = resolveAndroidShortcutStringsOutput(config);
  const qualifier = toAndroidValuesQualifier(locale, defaultLocale);

  if (qualifier === "values") {
    return defaultOutput;
  }

  return join(dirname(dirname(defaultOutput)), qualifier, basename(defaultOutput));
}

/** Directory that generated Apple `.lproj` string tables are written into. */
function resolveIOSResourcesDirectory(config: AppIntentsConfig): string | undefined {
  if (config.localization?.iosResourcesDirectory) {
    return config.localization.iosResourcesDirectory;
  }

  return config.ios?.output ? dirname(config.ios.output) : undefined;
}

function formatTypeScriptPropertyKey(value: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value) ? value : JSON.stringify(value);
}

function escapeJSDoc(value: string): string {
  return value.replaceAll("*/", "*\\/");
}

function renderJSDoc(lines: readonly string[], indent = ""): string[] {
  const normalizedLines = lines
    .flatMap((line) => line.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  return [
    `${indent}/**`,
    ...normalizedLines.map((line) => `${indent} * ${escapeJSDoc(line)}`),
    `${indent} */`,
  ];
}

function renderTypes(
  intentSources: readonly LoadedIntentSource[],
  typesOutputPath: string,
  defaultLocale: string,
): string {
  const imports: string[] = [
    'import type { IntentEventUnion, ParamsOf } from "@avasapp/react-native-app-intents";',
  ];
  const tupleEntries: string[] = [];
  const mapEntries: string[] = [];

  intentSources.forEach((source, index) => {
    const symbolName = `Intent${index}`;
    const importPath = relative(dirname(typesOutputPath), source.absolutePath)
      .replaceAll("\\", "/")
      .replace(/\.ts$/, ".js");
    const normalizedImportPath = importPath.startsWith(".") ? importPath : `./${importPath}`;

    if (source.importKind === "default") {
      imports.push(`import ${symbolName} from "${normalizedImportPath}";`);
    } else {
      imports.push(
        `import { ${source.exportName} as ${symbolName} } from "${normalizedImportPath}";`,
      );
    }

    tupleEntries.push(`typeof ${symbolName}`);
    mapEntries.push(
      ...renderJSDoc(
        [
          resolveLocalizedText(source.intent.title, source.intent.id, { defaultLocale }) ??
            source.intent.id,
          resolveLocalizedText(source.intent.description, undefined, { defaultLocale }) ?? "",
        ],
        "  ",
      ),
      `  ${formatTypeScriptPropertyKey(source.intent.id)}: ParamsOf<typeof ${symbolName}>;`,
    );
  });

  const generatedTupleDeclaration =
    tupleEntries.length <= 2
      ? `export declare const generatedAppIntents: readonly [${tupleEntries.join(", ")}];`
      : [
          "export declare const generatedAppIntents: readonly [",
          ...tupleEntries.map((entry) => `  ${entry},`),
          "];",
        ].join("\n");

  return [
    "// Generated by react-native-app-intents. Do not edit manually.",
    ...imports,
    "",
    ...renderJSDoc(["Generated intent definitions in codegen discovery order."]),
    generatedTupleDeclaration,
    "",
    ...renderJSDoc(["Maps each generated intent id to its typed params object."]),
    "export interface GeneratedAppIntentMap {",
    ...mapEntries,
    "}",
    "",
    ...renderJSDoc(["Union of generated intent ids."]),
    "export type GeneratedAppIntentId = keyof GeneratedAppIntentMap;",
    ...renderJSDoc(["Discriminated union of generated intent events."]),
    "export type GeneratedAppIntentEvent = IntentEventUnion<typeof generatedAppIntents>;",
    "",
  ].join("\n");
}

type AndroidActivityMatch = {
  index: number;
  openingTag: string;
  source: string;
  selfClosing: boolean;
};

function findMainActivity(manifest: string): AndroidActivityMatch | null {
  for (const match of manifest.matchAll(/<activity\b[^>]*(?:\/>|>)/g)) {
    const openingTag = match[0];
    const index = match.index;

    if (index === undefined || !openingTag.includes('android:name=".MainActivity"')) {
      continue;
    }

    const selfClosing = /\/>\s*$/.test(openingTag);

    if (selfClosing) {
      return { index, openingTag, source: openingTag, selfClosing };
    }

    const closeIndex = manifest.indexOf("</activity>", index + openingTag.length);

    if (closeIndex === -1) {
      return null;
    }

    return {
      index,
      openingTag,
      source: manifest.slice(index, closeIndex + "</activity>".length),
      selfClosing,
    };
  }

  return null;
}

function androidTagHasAttribute(tag: string, name: string, value: string): boolean {
  return new RegExp(`\\bandroid:${name}\\s*=\\s*"${escapeRegExp(value)}"`).test(tag);
}

function hasAppIntentsFilter(activitySource: string, scheme: string): boolean {
  const intentFilters = activitySource.match(/<intent-filter\b[\s\S]*?<\/intent-filter>/g) ?? [];

  return intentFilters.some((intentFilter) => {
    const dataTags = intentFilter.match(/<data\b[\s\S]*?(?:\/>|><\/data>)/g) ?? [];

    return dataTags.some(
      (dataTag) =>
        androidTagHasAttribute(dataTag, "scheme", scheme) &&
        androidTagHasAttribute(dataTag, "host", "app-intents"),
    );
  });
}

function renderAppIntentsFilter(scheme: string): string {
  return [
    "        <intent-filter>",
    '            <action android:name="android.intent.action.VIEW" />',
    '            <category android:name="android.intent.category.DEFAULT" />',
    '            <category android:name="android.intent.category.BROWSABLE" />',
    "            <data",
    `              android:scheme="${escapeXml(scheme)}"`,
    '              android:host="app-intents" />',
    "        </intent-filter>",
  ].join("\n");
}

function ensureAndroidManifest(manifest: string, config: AppIntentsConfig): string {
  if (!config.android?.manifest || !config.android.shortcutsOutput) {
    return manifest;
  }

  let updatedManifest = manifest;
  const shortcutsResourceName = basename(config.android.shortcutsOutput, ".xml");
  const mainActivity = findMainActivity(updatedManifest);

  if (!updatedManifest.includes('android:name="android.app.shortcuts"')) {
    updatedManifest = updatedManifest.replace(
      /<application([^>]*)>/,
      `<application$1>\n      <meta-data\n        android:name="android.app.shortcuts"\n        android:resource="@xml/${shortcutsResourceName}" />`,
    );
  }

  if (
    mainActivity &&
    !mainActivity.openingTag.includes('android:launchMode="singleTask"') &&
    !mainActivity.openingTag.includes('android:launchMode="singleTop"') &&
    !mainActivity.openingTag.includes("android:launchMode=")
  ) {
    const tagEnding = mainActivity.selfClosing ? "/>" : ">";
    const updatedOpeningTag = `${mainActivity.openingTag.slice(0, -tagEnding.length)}\n        android:launchMode="singleTask"${tagEnding}`;
    updatedManifest = updatedManifest.replace(mainActivity.openingTag, updatedOpeningTag);
  }

  const updatedMainActivity = findMainActivity(updatedManifest);

  if (updatedMainActivity && !hasAppIntentsFilter(updatedMainActivity.source, config.scheme)) {
    const appIntentsFilter = renderAppIntentsFilter(config.scheme);
    const replacement = updatedMainActivity.selfClosing
      ? `${updatedMainActivity.openingTag.replace(/\/>\s*$/, ">")}\n${appIntentsFilter}\n      </activity>`
      : updatedMainActivity.source.replace("</activity>", `${appIntentsFilter}\n      </activity>`);

    updatedManifest = `${updatedManifest.slice(0, updatedMainActivity.index)}${replacement}${updatedManifest.slice(
      updatedMainActivity.index + updatedMainActivity.source.length,
    )}`;
  }

  return updatedManifest;
}

async function readExistingFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function writeArtifact(
  artifact: GeneratedArtifact & { content: string },
  check: boolean,
): Promise<boolean> {
  const existing = await readExistingFile(artifact.path);

  if (check) {
    if (existing !== artifact.content) {
      throw new Error(`Generated artifact is out of date: ${artifact.path}`);
    }

    return false;
  }

  if (existing === artifact.content) {
    return false;
  }

  await mkdir(dirname(artifact.path), { recursive: true });
  await writeFile(artifact.path, artifact.content, "utf8");
  return true;
}

async function renderArtifacts(config: AppIntentsConfig, cwd: string): Promise<RenderedArtifacts> {
  const { entities, intentSources } = await loadDefinitions(config.intents, cwd);
  const exportedEntities = [...entities.keys()];
  const intents = intentSources.map((source) => source.intent);
  const sourceLocations = new Map<object, AppIntentsSourceLocation>([
    ...entities,
    ...intentSources.map((source) => [source.intent, source.location] as const),
  ]);
  const defaultLocale = normalizeLocaleTag(config.localization?.defaultLocale ?? DEFAULT_LOCALE);
  const normalizeOptions = { defaultLocale, sourceLocations };
  const normalizedIntents = normalizeIntentDefinitions(intents, normalizeOptions);
  const normalizedEntities = normalizeReferencedEntities(
    intents,
    normalizeOptions,
    exportedEntities,
  );
  const locales = collectProjectLocales(intents, normalizeOptions, exportedEntities);
  const translatedLocales = locales.filter((locale) => locale !== defaultLocale);
  const artifacts: Array<GeneratedArtifact & { content: string }> = [];
  const diagnostics = getAndroidDiagnostics(normalizedIntents, config);
  const strings = new LocalizableStringTable(locales, defaultLocale);

  if (config.ios?.output) {
    const rendered = renderSwift(normalizedIntents, normalizedEntities, {
      ...(config.ios.appGroupIdentifier
        ? { appGroupIdentifier: config.ios.appGroupIdentifier }
        : {}),
      providerName: config.ios.appShortcutsProviderName ?? "GeneratedAppShortcuts",
      scheme: config.scheme,
      strings,
    });

    artifacts.push({
      content: rendered.source,
      path: resolve(cwd, config.ios.output),
      platform: "ios",
    });

    const resourcesDirectory = resolveIOSResourcesDirectory(config);

    if (strings.localized && !resourcesDirectory) {
      diagnostics.push(
        "Localized intents were found but no iOS resources directory could be resolved. Set localization.iosResourcesDirectory to emit .lproj string tables.",
      );
    }

    if (strings.localized && resourcesDirectory) {
      for (const locale of locales) {
        const lprojDirectory = join(resourcesDirectory, toAppleLprojDirectoryName(locale));

        artifacts.push({
          content: renderAppleStringsFile(strings.entriesForLocale(locale)),
          path: resolve(cwd, join(lprojDirectory, `${IOS_STRINGS_TABLE_NAME}.strings`)),
          platform: "ios",
        });

        const phraseEntries = rendered.phrasesByLocale.get(locale) ?? [];

        if (phraseEntries.length > 0) {
          artifacts.push({
            content: renderAppleStringsFile(phraseEntries),
            path: resolve(
              cwd,
              join(lprojDirectory, `${IOS_APP_SHORTCUTS_STRINGS_TABLE_NAME}.strings`),
            ),
            platform: "ios",
          });
        }
      }
    }
  }

  if (config.android?.shortcutsOutput) {
    const androidConfig = { ...config.android, shortcutsOutput: config.android.shortcutsOutput };

    if (!config.android.packageName) {
      throw new Error("android.packageName is required when generating Android shortcuts.");
    }

    artifacts.push({
      content: renderAndroidShortcuts(
        normalizedIntents,
        normalizedEntities,
        config.scheme,
        config.android.packageName,
      ),
      path: resolve(cwd, androidConfig.shortcutsOutput),
      platform: "android",
    });
    artifacts.push({
      content: renderAndroidShortcutStrings(normalizedIntents, normalizedEntities, config.scheme),
      path: resolve(cwd, resolveAndroidShortcutStringsOutput(androidConfig)),
      platform: "android",
    });

    for (const locale of translatedLocales) {
      artifacts.push({
        content: renderAndroidShortcutStrings(
          normalizedIntents,
          normalizedEntities,
          config.scheme,
          {
            defaultLocale,
            locale,
          },
        ),
        path: resolve(
          cwd,
          resolveAndroidShortcutStringsOutputForLocale(androidConfig, locale, defaultLocale),
        ),
        platform: "android",
      });
    }
  }

  if (config.types?.output) {
    artifacts.push({
      content: renderTypes(intentSources, resolve(cwd, config.types.output), defaultLocale),
      path: resolve(cwd, config.types.output),
      platform: "types",
    });
  }

  if (translatedLocales.length > 0) {
    diagnostics.push(
      `Localization enabled: default locale "${defaultLocale}", translations for ${translatedLocales.join(", ")}.`,
    );

    if (config.ios?.output) {
      diagnostics.push(
        "Generated .lproj string tables must be added to the iOS target's Copy Bundle Resources phase, and the app's Info.plist must list the locales under CFBundleLocalizations.",
      );
    }
  }

  if (config.android?.appFunctions) {
    const appFunctions = await renderAndroidAppFunctions(
      normalizedIntents,
      normalizedEntities,
      config,
      cwd,
    );

    for (const artifact of appFunctions.artifacts) {
      artifacts.push({ ...artifact, platform: "android" });
    }

    diagnostics.push(...appFunctions.diagnostics);
  }

  let androidManifest = config.android?.manifest
    ? ensureAndroidManifest(
        (await readExistingFile(resolve(cwd, config.android.manifest))) ?? "<manifest />",
        config,
      )
    : undefined;

  if (androidManifest !== undefined && config.android?.appFunctions) {
    androidManifest = ensureAndroidAppFunctionsManifest(androidManifest, config);
  }

  return {
    artifacts,
    diagnostics,
    ...(androidManifest ? { androidManifest } : {}),
  };
}

export async function generateAppIntents(
  config: AppIntentsConfig,
  options: GenerateAppIntentsOptions = {},
): Promise<GenerateAppIntentsResult> {
  const cwd = options.cwd ?? process.cwd();
  const rendered = await renderArtifacts(config, cwd);
  let changed = false;

  for (const artifact of rendered.artifacts) {
    changed = (await writeArtifact(artifact, options.check === true)) || changed;
  }

  if (config.android?.manifest && rendered.androidManifest !== undefined) {
    changed =
      (await writeArtifact(
        {
          content: rendered.androidManifest,
          path: resolve(cwd, config.android.manifest),
          platform: "android",
        },
        options.check === true,
      )) || changed;
  }

  return {
    artifacts: rendered.artifacts.map(({ content: _content, ...artifact }) => artifact),
    changed,
    ...(rendered.diagnostics.length > 0 ? { diagnostics: rendered.diagnostics } : {}),
    message:
      options.check === true
        ? "Generated artifacts are up to date."
        : rendered.artifacts.length === 0
          ? "No outputs configured."
          : `Wrote ${rendered.artifacts.length} generated artifact${rendered.artifacts.length === 1 ? "" : "s"}.`,
  };
}

type SwiftHandlerIntent = {
  intent: NormalizedIntentMetadata;
  parameters: readonly SwiftRenderableParameter[];
};

function getSwiftHandlerVariableName(intentId: string): string {
  const pascal = toPascalCase(intentId);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function getSwiftHandlerParamsTypeName(intentId: string): string {
  return `${toPascalCase(intentId)}IntentParams`;
}

function getSwiftHandlerParameterType(
  parameter: SwiftRenderableParameter,
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): string {
  const type =
    parameter.definition.kind === "entity"
      ? "ReactNativeAppIntentsEntityParam"
      : getSwiftType(parameter.definition, entitiesById);
  return parameter.optional ? `${type}?` : type;
}

function hasNativeHandler(intent: NormalizedIntentMetadata): boolean {
  return intent.ios?.appIntent?.nativeHandler === true && !intent.behavior.opensAppToForeground;
}

function renderSwiftHandlerSupport(
  handlerIntents: readonly SwiftHandlerIntent[],
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
): string {
  const lines: string[] = [
    "// Native handlers for background intents. Register them before React Native starts.",
    "struct ReactNativeAppIntentsEntityParam: @unchecked Sendable {",
    "  let id: String",
    "  let value: Any",
    "}",
    "",
    "enum ReactNativeAppIntentsHandlerResult: Sendable {",
    "  case success(dialog: String?)",
    "  case failure(message: String)",
    "}",
    "",
    "private enum ReactNativeAppIntentsHandlerError: LocalizedError {",
    "  case failure(String)",
    "  case timedOut",
    "",
    "  var errorDescription: String? {",
    "    switch self {",
    "    case .failure(let message): return message",
    '    case .timedOut: return "This took too long. Please try again."',
    "    }",
    "  }",
    "}",
    "",
    "private final class ReactNativeAppIntentsHandlerOnce: @unchecked Sendable {",
    "  private let lock = NSLock()",
    "  private var claimed = false",
    "",
    "  func claim() -> Bool {",
    "    lock.lock(); defer { lock.unlock() }",
    "    if claimed { return false }",
    "    claimed = true",
    "    return true",
    "  }",
    "}",
    "",
    "private final class ReactNativeAppIntentsHandlerTasks: @unchecked Sendable {",
    "  private let lock = NSLock()",
    "  private var cancelWorkTask: (@Sendable () -> Void)?",
    "  private var cancelTimerTask: (@Sendable () -> Void)?",
    "  private var cancelled = false",
    "",
    "  func set(work: @escaping @Sendable () -> Void, timer: @escaping @Sendable () -> Void) {",
    "    lock.lock()",
    "    cancelWorkTask = work",
    "    cancelTimerTask = timer",
    "    let isCancelled = cancelled",
    "    lock.unlock()",
    "    if isCancelled { work(); timer() }",
    "  }",
    "",
    "  func cancelWork() {",
    "    lock.lock(); cancelled = true; let task = cancelWorkTask; lock.unlock()",
    "    task?()",
    "  }",
    "",
    "  func cancelTimer() {",
    "    lock.lock(); let task = cancelTimerTask; lock.unlock()",
    "    task?()",
    "  }",
    "}",
    "",
    "// Runs `work` unstructured so a handler that never returns cannot block the timeout. The loser task is cancelled.",
    "private func withReactNativeAppIntentsHandlerTimeout<T: Sendable>(seconds: Double, _ work: @escaping @Sendable () async throws -> T) async throws -> T {",
    "  let once = ReactNativeAppIntentsHandlerOnce()",
    "  let tasks = ReactNativeAppIntentsHandlerTasks()",
    "",
    "  return try await withTaskCancellationHandler {",
    "    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in",
    "      let workTask = Task {",
    "        do {",
    "          let value = try await work()",
    "          if once.claim() { tasks.cancelTimer(); continuation.resume(returning: value) }",
    "        } catch {",
    "          if once.claim() { tasks.cancelTimer(); continuation.resume(throwing: error) }",
    "        }",
    "      }",
    "",
    "      let timerTask = Task {",
    "        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))",
    "        if once.claim() {",
    "          tasks.cancelWork()",
    "          continuation.resume(throwing: ReactNativeAppIntentsHandlerError.timedOut)",
    "        }",
    "      }",
    "",
    "      tasks.set(work: { workTask.cancel() }, timer: { timerTask.cancel() })",
    "    }",
    "  } onCancel: {",
    "    tasks.cancelWork()",
    "    tasks.cancelTimer()",
    "  }",
    "}",
    "",
    "private func runReactNativeAppIntentsHandler<P: Sendable>(",
    "  _ handler: @escaping @Sendable (P) async throws -> ReactNativeAppIntentsHandlerResult,",
    "  params: P",
    ") async throws -> String? {",
    "  let result = try await withReactNativeAppIntentsHandlerTimeout(seconds: ReactNativeAppIntentsHandlers.timeoutSeconds) {",
    "    try await handler(params)",
    "  }",
    "",
    "  switch result {",
    "  case .success(let dialog): return dialog",
    "  case .failure(let message): throw ReactNativeAppIntentsHandlerError.failure(message)",
    "  }",
    "}",
    "",
  ];

  for (const { intent, parameters } of handlerIntents) {
    lines.push(
      `struct ${getSwiftHandlerParamsTypeName(intent.id)}: Sendable {`,
      ...parameters.map(
        (parameter) =>
          `  let ${parameter.declarationName}: ${getSwiftHandlerParameterType(parameter, entitiesById)}`,
      ),
      "}",
      "",
    );
  }

  lines.push(
    "enum ReactNativeAppIntentsHandlers {",
    "  private static let lock = NSLock()",
    "  // Siri gives background intents roughly 30 seconds; stay under it.",
    "  nonisolated(unsafe) static var timeoutSeconds: Double = 25",
  );

  for (const { intent } of handlerIntents) {
    const pascal = toPascalCase(intent.id);
    const variable = getSwiftHandlerVariableName(intent.id);
    const paramsType = getSwiftHandlerParamsTypeName(intent.id);
    const handlerType = `(@Sendable (${paramsType}) async throws -> ReactNativeAppIntentsHandlerResult)`;

    lines.push(
      "",
      `  nonisolated(unsafe) private static var ${variable}Handler: ${handlerType}?`,
      `  static func on${pascal}(_ handler: ${handlerType}?) {`,
      "    lock.lock(); defer { lock.unlock() }",
      `    ${variable}Handler = handler`,
      "  }",
      `  fileprivate static func ${getSwiftHandlerVariableName(intent.id)}HandlerValue() -> ${handlerType}? {`,
      "    lock.lock(); defer { lock.unlock() }",
      `    return ${variable}Handler`,
      "  }",
    );
  }

  lines.push("}", "");
  return lines.join("\n");
}

function renderSwiftHandlerBranch(
  intent: NormalizedIntentMetadata,
  parameters: readonly SwiftRenderableParameter[],
  entitiesById: ReadonlyMap<string, NormalizedEntityMetadata>,
  dialogExpression: string | undefined,
): string[] {
  const paramsType = getSwiftHandlerParamsTypeName(intent.id);
  const assignments = parameters.map((parameter) => {
    const name = parameter.declarationName;

    if (parameter.definition.kind !== "entity") {
      return `${name}: ${name}`;
    }

    const catalog = getSwiftEntityCatalogTypeName(
      getNormalizedEntityMetadata(parameter.definition.entity.id, entitiesById).id,
    );
    const convert = (value: string) =>
      `ReactNativeAppIntentsEntityParam(id: ${value}.id, value: try reactNativeAppIntentsJSONObject(fromJSONString: try ${catalog}.jsonValue(for: ${value}.id)))`;

    return parameter.optional
      ? `${name}: try ${name}.map { value in ${convert("value")} }`
      : `${name}: ${convert(name)}`;
  });

  return [
    `    if let handler = ReactNativeAppIntentsHandlers.${getSwiftHandlerVariableName(intent.id)}HandlerValue() {`,
    `      let params = ${paramsType}(${assignments.join(", ")})`,
    "      let spoken = try await runReactNativeAppIntentsHandler(handler, params: params)",
    "      if let spoken { return .result(dialog: IntentDialog(stringLiteral: spoken)) }",
    `      return .result(dialog: ${dialogExpression === undefined ? 'IntentDialog("")' : `IntentDialog(${dialogExpression})`})`,
    "    }",
    `    print("[ReactNativeAppIntents] No native handler registered for ${escapeSwiftString(intent.id)}; queuing it for JS.")`,
  ];
}
