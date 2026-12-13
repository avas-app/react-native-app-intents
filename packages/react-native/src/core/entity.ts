import type { IntentDefinition } from "./intent.js";
import type { InferParameterValue, LocalizedText, ObjectParameterDefinition } from "./schema.js";

/**
 * Optional image metadata for an entity's display representation.
 *
 * Surface guide:
 * - `systemName` is the most useful option for iOS App Intents / App Shortcuts.
 * - `uri` is optional metadata for surfaces that can render an external image.
 */
export interface EntityImageRepresentation {
  /** iOS SF Symbol name used when native surfaces render the entity. */
  systemName?: string;
  /** Remote or local URI for an entity image, when supported by the surface. */
  uri?: string;
}

/** User-facing title, subtitle, and image metadata for an entity result. */
export interface EntityDisplayRepresentation {
  /** Primary entity label shown in native surfaces. */
  title: string;
  /** Secondary entity label shown in native surfaces when available. */
  subtitle?: string;
  /** Optional image metadata shown alongside the entity. */
  image?: EntityImageRepresentation;
}

/** How an entity's values are supplied to native surfaces. */
export type EntityCatalogMode = "static" | "runtime";

/** Spotlight indexing options for an entity. */
export interface EntitySpotlightOptions {
  /** Intent that opens one entity when its Spotlight result is tapped. The intent's params reference this entity, so pass its id (or `() => intent`) to avoid a definition cycle. */
  openIntent: IntentDefinition<any> | (() => IntentDefinition<any>) | string;
}

/**
 * What the system receives when an entity is shared, for example when Siri is asked to "share this".
 *
 * These callbacks run in JavaScript: during codegen for `inventory`, and in `setEntities` for
 * runtime entries. Return `undefined` to leave a representation out for one record.
 */
export interface EntityTransferOptions<TValue> {
  /** Plain text for the entity. */
  text?: (entity: TValue) => string | undefined;
  /** Absolute URL for the entity, including its scheme. */
  url?: (entity: TValue) => string | undefined;
}

/** Android-specific options for an entity. */
export interface EntityAndroidOptions {
  /** Emits a generated `find<Entity>s(query: String?)` AppFunction that reads the entity's runtime catalog. Requires `catalog: "runtime"` or a static `inventory`. */
  appFunctionQuery?: boolean;
}

/** Input passed to an entity query callback. */
export interface EntityQueryInput {
  /** Free-text search text provided by the native resolver. */
  search?: string;
  /** Explicit entity identifiers the native resolver wants loaded. */
  ids?: readonly string[];
}

/**
 * Declares an App Entity that can be referenced by intent parameters.
 *
 * Surface guide:
 * - iOS App Intents / Siri: define `title`, `displayRepresentation`, and either `inventory` or
 *   `query` so entities can be presented and resolved.
 * - Android App Actions / Assistant: define `inventory` when entity choices are known at build
 *   time, or pair the intent's `android.appAction.inventory.strategy: "dynamic"` with runtime
 *   donations / dynamic shortcuts when they are not.
 * - Static shortcuts: entity-backed shortcuts work best when `inventory` is defined.
 * - Dynamic shortcuts: reuse the same entity shape; no extra entity-only fields are needed beyond
 *   what helps the target surface resolve and display the entity.
 */
export interface EntityDefinition<
  TSchema extends ObjectParameterDefinition<any> = ObjectParameterDefinition<Record<string, never>>,
> {
  /** Internal marker used to identify entity definitions during codegen. */
  kind: "entity";
  /** Stable identifier used by generated native entity declarations. */
  id: string;
  /** Optional static inventory used for generated native entity catalogs. Define this for fixed entity lists that should power iOS App Intents, static shortcuts, or Android static capability inventory. Omit it when the data is only available at runtime. */
  inventory?: readonly InferParameterValue<TSchema>[];
  /** User-facing entity type title. Recommended for iOS App Intent / Siri UIs; omit only if the surrounding intent names already make the entity type obvious. */
  title?: LocalizedText;
  /** Schema describing the shape of each entity record. */
  schema: TSchema;
  /** Returns a stable string identifier for each entity record. */
  identifier: (entity: InferParameterValue<TSchema>) => string;
  /** Returns the display metadata shown for a resolved entity record. This is important anywhere a native surface needs to show the entity to the user. */
  displayRepresentation: (entity: InferParameterValue<TSchema>) => EntityDisplayRepresentation;
  /** `"static"` (default) bakes `inventory` into the app at codegen. `"runtime"` lets JS replace the values with `setEntities` while the app runs; `inventory` then only seeds the catalog until the first publish. */
  catalog?: EntityCatalogMode;
  /** iOS 18+: index this entity in Spotlight and run `openIntent` when a result is tapped. Requires `catalog: "runtime"`. `openIntent` must be one of the configured intents and take exactly one parameter of this entity. */
  spotlight?: EntitySpotlightOptions;
  /** iOS: makes the generated App Entity `Transferable`, so Siri can share its content instead of a screenshot. */
  transfer?: EntityTransferOptions<InferParameterValue<TSchema>>;
  /** Android-specific generation options. */
  android?: EntityAndroidOptions;
  /** Optional runtime query used to resolve entities by search text or identifier. Define this when iOS App Intents / Siri should be able to search live data instead of relying purely on `inventory`; omit it for fully static catalogs. */
  query?: (
    input: EntityQueryInput,
  ) => Promise<readonly InferParameterValue<TSchema>[]> | readonly InferParameterValue<TSchema>[];
}

/** Resolves the runtime object shape produced by an entity definition. */
export type EntityShape<TEntity extends EntityDefinition<any>> = InferParameterValue<
  TEntity["schema"]
>;

/** Defines an App Entity that intent parameters can reference. Use this with `p.entity(...)` whenever Android or iOS surfaces should treat the parameter as a resolved catalog item instead of a plain scalar. */
export function defineEntity<TSchema extends ObjectParameterDefinition<any>>(
  config: Omit<EntityDefinition<TSchema>, "kind">,
): EntityDefinition<TSchema> {
  return { kind: "entity", ...config };
}

/** Evaluates an entity's transfer callbacks for one record. Throws when a callback returns an unusable value. */
export function resolveEntityTransfer(
  entity: EntityDefinition<any>,
  value: unknown,
): { transferText?: string; transferUrl?: string } {
  const text = entity.transfer?.text?.(value as never);
  const url = entity.transfer?.url?.(value as never);

  if (text !== undefined && typeof text !== "string") {
    throw new TypeError("transfer.text() must return a string or undefined.");
  }

  // React Native's URL global is incomplete, so only the shape is checked.
  if (url !== undefined && (typeof url !== "string" || !/^[a-z][a-z0-9+.-]*:\S+$/i.test(url))) {
    throw new TypeError("transfer.url() must return an absolute URL or undefined.");
  }

  return {
    ...(text ? { transferText: text } : {}),
    ...(url ? { transferUrl: url } : {}),
  };
}
