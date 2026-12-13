/** Config file names looked up, in order, when no path is given. */
export const DEFAULT_CONFIG_FILE_NAMES = [
  "app-intents.config.ts",
  "app-intents.config.mts",
  "app-intents.config.cts",
  "app-intents.config.mjs",
  "app-intents.config.cjs",
  "app-intents.config.js",
] as const;

export interface IOSAppIntentsConfig {
  output?: string;
  appShortcutsProviderName?: string;
  appGroupIdentifier?: string;
  bundleIdentifier?: string;
  siriUsageDescription?: string;
}

export interface AndroidAppFunctionsAppMetadataConfig {
  /** Agent-facing instructions written to `res/xml/app_metadata.xml`. */
  instructions?: string;
}

export interface AndroidAppFunctionsConfig {
  /** Path of the generated Kotlin file holding the AppFunction service and bridge. */
  output: string;
  /** Generated `AppFunctionService` class name. Defaults to `AppIntentsAppFunctionService`. */
  serviceName?: string;
  /** App-level metadata written to `res/xml/app_metadata.xml` and referenced from the manifest. */
  appMetadata?: AndroidAppFunctionsAppMetadataConfig;
}

export interface AndroidAppIntentsConfig {
  manifest?: string;
  shortcutsOutput?: string;
  shortcutsStringsOutput?: string;
  packageName?: string;
  /** Opts the project into Android AppFunctions codegen. When omitted nothing AppFunctions-specific is generated. */
  appFunctions?: AndroidAppFunctionsConfig;
}

export interface TypesOutputConfig {
  output: string;
}

export interface LocalizationConfig {
  /**
   * Locale the intent definitions are authored in.
   *
   * Generated native artifacts use this locale, and every other locale found in the definitions is
   * emitted as a translation table alongside them. Defaults to `"en"`.
   */
  defaultLocale?: string;
  /**
   * Directory that per-locale Apple `.lproj` string tables are written to.
   *
   * Defaults to the directory holding `ios.output`. Ignored when `ios.output` is not configured.
   */
  iosResourcesDirectory?: string;
}

export interface AppIntentsConfigInput {
  intents: string | readonly string[];
  scheme: string;
  ios?: IOSAppIntentsConfig;
  android?: AndroidAppIntentsConfig;
  localization?: LocalizationConfig;
  types?: TypesOutputConfig;
}

export interface AppIntentsConfig extends Omit<AppIntentsConfigInput, "intents"> {
  intents: readonly string[];
}

export function defineAppIntentsConfig(config: AppIntentsConfigInput): AppIntentsConfig {
  return {
    ...config,
    intents: Array.isArray(config.intents) ? [...config.intents] : [config.intents],
  };
}
