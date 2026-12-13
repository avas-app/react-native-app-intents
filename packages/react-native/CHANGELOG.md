# Changelog

All notable changes to this package are documented here.

Entries before 0.2.5 were reconstructed from git history after the fact and may be incomplete.

## 0.3.0-beta.4

### Fixed

- An entity is rebuilt in Spotlight after any failed sync, not only after a timeout, so entries a
  failed `indexAppEntities` added are removed by the next sync. The mark survives an app restart.
  Refs #29.

## 0.3.0-beta.3

### Added

- `ios.appIntent.response.fromEntity` answers from a runtime entity's last published entry without
  starting JS, with a localized template, a fallback, and an optional per-entry `expiresAt`. Refs #17.
- `ios.appIntent.nativeHandler: true` lets a background intent run a native async handler
  registered per intent id, with a timeout. Without a registered handler the URL handoff still
  runs. Refs #18.
- `ios.appIntent.confirmation` asks for confirmation, with a localized prompt that can include
  parameter values, before anything else runs. Declining runs nothing and queues no URL. Refs #19.

### Fixed

- A stuck catalog sync times out (`catalogSyncTimeoutMs` in JS, 30 s natively) instead of blocking
  later `setEntities` calls, and a late result from a timed-out sync cannot overwrite newer data.
  Refs #20.
- `setEntities(entity, [])` after a publish that stored entries but failed to index now writes the
  empty catalog. Refs #26.

## 0.3.0-beta.2

### Added

- `transfer: { text, url }` on `defineEntity` makes the generated App Entity `Transferable`, so Siri
  can share an onscreen entity's content instead of a screenshot. Refs #13.

### Fixed

- Entities exported from an intents file are generated even when no intent references them, so
  `useOnscreenEntity` works without a placeholder intent. Refs #12.
- `app-intents generate` finds `.mts`, `.cts`, `.mjs`, `.cjs` and `.js` configs without `--config`,
  like the Expo plugin does. Refs #12.

### Changed

- Two exported entities with the same id now fail codegen, even when no intent references them.

## 0.3.0-beta.1

### Fixed

- The Expo plugin works on Expo SDK 56 and later. `@expo/config` and `@expo/config-plugins` are now
  optional peer dependencies (`>=55`), so apps no longer get a second, older copy, and the plugin
  loads `evalConfig` by resolved path because `@expo/config`'s exports map no longer allows the deep
  import. Refs #9.

## 0.3.0-beta.0

### Added

- Android AppFunctions (Android 16+). Set `android.appFunctions` in the codegen config and
  `android.appFunction` on an intent to let Gemini and other on-device agents call it directly.
  Codegen emits the Kotlin AppFunctions, the runtime adds `setAppFunctionEnabled`, and the Expo
  plugin adds KSP, the dependencies and `compileSdk 37` during prebuild. Needs React Native 0.88+.
- Runtime entity catalogs: an entity with `catalog: "runtime"` takes its values from JavaScript
  through `setEntities` / `getEntities` instead of the inventory baked in at codegen. Works on iOS
  and Android.
- Spotlight indexing (iOS 18+) for runtime entities via `spotlight: { openIntent }`, with
  `reindexEntities` to force a rebuild. The open intent is generated as an `OpenIntent`.
- `useOnscreenEntity` (iOS 18.2+) and `useAppEntityTag` (iOS 18.4+) tell Siri and Apple
  Intelligence which entity the screen or a view is showing.
- Localization now reaches the generated native artifacts. Locale maps were already accepted on
  intent `title` / `description`, parameter `title` / `prompt` / `requestValueDialog`, entity
  `title`, `ios.appIntent.response.dialog`, and `phrases`, but every locale other than the default
  was silently discarded during codegen. Codegen now emits `<locale>.lproj/AppIntents.strings` and
  `<locale>.lproj/AppShortcuts.strings` for iOS, and `res/values-<qualifier>/..._strings.xml` for
  Android. Android qualifiers follow the platform's own rules, so `pt-BR` becomes `values-pt-rBR`
  and script subtags use the `values-b+zh+Hans` form.
- `localization.defaultLocale` (default `"en"`) selects the locale that generated native files are
  authored in, and `localization.iosResourcesDirectory` overrides where `.lproj` tables are written.
  Both are also honored by the Expo config plugin.
- `createAppIntentsRuntime` accepts `locale` and `defaultLocale`. Donations and dynamic shortcuts
  now resolve locale maps against the device locale rather than always using English, and
  `DynamicShortcut.shortTitle` / `longTitle` accept locale maps.
- Codegen diagnostics now carry the file and line of the declaration that failed, for example
  `src/orders.intents.ts:12:1 [openOrder] Phrase "..." references unknown placeholder "orderId".`
  `AppIntentsValidationError` exposes the parts separately through a new `details` array; the
  existing `issues` array keeps working and now includes the location prefix.
- Failures loading an intent module now name the file and explain that intent modules are evaluated
  during codegen, and the "no intents found" error lists the patterns and directory it searched.

### Changed

- When a project declares more than one locale, generated Swift routes user-facing text through
  keyed `LocalizedStringResource` lookups against an `AppIntents` table, keeping the default-locale
  text inline as the fallback. Projects that use a single locale generate byte-identical output to
  before.
- Translated App Shortcut phrases must now include `${.applicationName}` themselves. The default
  locale still gets the app name appended with an English connector when it is missing, but doing
  that to a translation produced broken phrases such as `Ouvrir la commande in MyApp`, so codegen
  rejects it instead. Phrase lists are matched by position, so all locales must declare the same
  number of phrases.

### Fixed

- Every intent run is now delivered once and acknowledged only after it is handled, on both
  platforms. iOS keeps `app-intents` links out of React Native `Linking`, so handlers no longer see
  the same run twice.
- Regenerated the bare example app's checked-in `AppShortcuts.swift`, which was stale relative to
  the parameter-summary and JSON-payload changes that shipped in earlier releases.

## 0.2.8

### Fixed

- The Expo plugin works on Expo SDK 56 and later. `@expo/config` and `@expo/config-plugins` are now
  optional peer dependencies (`>=55`), so apps no longer get a second, older copy, and the plugin
  loads `evalConfig` by resolved path because `@expo/config`'s exports map no longer allows the deep
  import. Refs #9.

## 0.2.7

### Fixed

- Android builds no longer fail on Android Gradle Plugin 9, which registers the `kotlin` extension
  itself. The library now applies `kotlin-android` only when that extension is missing, so AGP 8
  builds are unchanged.

## 0.2.6

### Fixed

- `parseIntentUrl` no longer throws when an intent URL carries a malformed `payload` query
  parameter. A URL such as `myapp://app-intents/openOrder?payload=not-json` previously raised a
  `SyntaxError` out of the internal dispatch path, surfacing as an unhandled promise rejection, and
  rejected the promise returned by `getInitialIntent()`. Any app or web page can open a custom
  scheme URL, so this was reachable from outside the app. Malformed payloads are now treated as
  non-intent URLs and ignored.
- JSON payloads that parse to an array are now rejected. Previously `?payload=[1,2]` passed the
  object check and produced an intent event with empty params, invoking handlers with `undefined`
  values for parameters typed as required.
- Corrected the documentation link in the README, which pointed at a non-existent GitHub Pages host.

### Changed

- Consolidated the duplicated `@react-native-app-intents/{core,codegen,cli,expo-plugin}` workspace
  packages into `packages/react-native`. Those packages were private and never published, so there
  is no change to the public API, the `exports` map, or the contents of the npm tarball. Their test
  suites now run against the source that ships.

## 0.2.5

### Breaking

- Renamed the package from `@crockalet/react-native-app-intents` to
  `@avasapp/react-native-app-intents`. This is a new package name on npm; installs of the old name
  will not receive further updates. Application identifiers were renamed from `crockalet` to
  `avasapp` at the same time.

  This change shipped in a patch release by mistake — it warranted a minor bump — and was not
  recorded in the changelog at the time.

### Added

- Claim the reserved `app-intents` deep-link host and preserve existing Android intent filters when
  patching `AndroidManifest.xml`.

### Fixed

- Deliver foreground intent URLs without requiring the app to call `getInitialIntent()`.
- Silence Android `NativeEventEmitter` `addListener`/`removeListeners` warnings.
- Corrected the repository URL in package metadata.

## 0.2.4

- Clarified the platform surface documentation.

## 0.2.3

- Added JSDoc to the exposed intent surfaces.

## 0.2.2

- Fixed the format check that gated releases.

## 0.2.1

- Fixed Expo Android foreground App Actions.

## 0.2.0

- Version bump; no functional changes over 0.1.5.

## 0.1.5

- Patch the Expo `AppDelegate` to forward quick actions.

## 0.1.3

- Fixed npm package metadata.

## 0.1.1

- Initial public release: consolidated the codegen, CLI, runtime, and Expo prebuild plugin into a
  single package, with documentation.
