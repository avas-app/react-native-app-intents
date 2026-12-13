# react-native-app-intents

Type-safe App Intents, App Shortcuts, and dynamic shortcut helpers for React Native.

```bash
npm install @avasapp/react-native-app-intents
```

Full usage docs are set up for GitHub Pages at:
`https://avas-app.github.io/react-native-app-intents/`

## Basic setup

Create `app-intents.config.ts`:

```ts
import { defineAppIntentsConfig } from "@avasapp/react-native-app-intents/codegen";

export default defineAppIntentsConfig({
  intents: ["src/**/*.intents.ts"],
  scheme: "myapp",
  ios: {
    output: "ios/MyApp/AppShortcuts.swift",
    bundleIdentifier: "com.example.myapp",
    siriUsageDescription: "Used to let Siri run app actions.",
  },
  android: {
    manifest: "android/app/src/main/AndroidManifest.xml",
    shortcutsOutput: "android/app/src/main/res/xml/app_shortcuts.xml",
    packageName: "com.example.myapp",
  },
  types: { output: "src/generated/app-intents.d.ts" },
});
```

Define intents:

```ts
import { defineIntent, p } from "@avasapp/react-native-app-intents";

export const openOrder = defineIntent({
  id: "openOrder",
  title: "Open Order",
  phrases: ["Open order ${orderNumber} in ${.applicationName}"],
  params: {
    orderNumber: p.string({
      androidBiiParam: "order",
      title: "Order number",
      default: "1234",
    }),
  },
  surfaces: {
    spotlight: true,
    appShortcut: {
      icon: {
        androidResourceName: "@mipmap/ic_launcher_round",
        systemName: "shippingbox",
      },
    },
  },
  android: {
    appAction: {
      capability: "actions.intent.GET_ORDER",
    },
  },
  ios: {
    appIntent: {},
  },
});
```

Generate native files:

```bash
npx app-intents generate
```

Handle intents in JS:

```ts
import { createAppIntentsRuntime } from "@avasapp/react-native-app-intents";
import { openOrder } from "./orders.intents";

const appIntents = createAppIntentsRuntime({
  scheme: "myapp",
  intents: [openOrder] as const,
});

appIntents.onIntent(openOrder, (params) => {
  // Navigate to the requested order.
});
```

App-intents URLs use the reserved `app-intents` host, such as
`myapp://app-intents/openOrder?...`. You can share `myapp` with normal app deep
links, but route only the `app-intents` host through this library and let React
Native `Linking` handle the rest.

For auth-gated apps, donate only after a real user action, and clear donations
plus dynamic shortcuts on logout or when the feature is disabled:

```ts
import { useEffect } from "react";

async function handleOpenedOrder(orderNumber: string) {
  await appIntents.donate(openOrder, { orderNumber });
}

useEffect(() => {
  if (!session || !flags.orderShortcuts) {
    void appIntents.clearDonations();
    void appIntents.updateDynamicShortcuts([]);
    return;
  }

  void appIntents.updateDynamicShortcuts([
    {
      icon: {
        androidResourceName: "@mipmap/ic_launcher_round",
        systemName: "shippingbox",
      },
      intent: openOrder,
      params: { orderNumber: session.lastViewedOrderNumber },
      shortTitle: "Open last order",
      longTitle: `Open order ${session.lastViewedOrderNumber}`,
    },
  ]);
}, [session, flags.orderShortcuts]);

async function logout() {
  await auth.signOut();
  await appIntents.clearDonations();
  await appIntents.updateDynamicShortcuts([]);
}
```

`surfaces.appShortcut` still accepts `true`, but you can also pass an object to set
an iOS SF Symbol (`systemName`) and/or an Android shortcut resource reference
(`androidResourceName`, such as `@mipmap/ic_launcher_round`).

## Localization

Intent `title` and `description`, parameter `title` / `prompt` / `requestValueDialog`, entity
`title`, `ios.appIntent.response.dialog`, and `phrases` accept a locale map instead of a plain
string:

```ts
export const openOrder = defineIntent({
  id: "openOrder",
  title: { en: "Open Order", fr: "Ouvrir la commande" },
  phrases: {
    en: ["Open order ${orderNumber} in ${.applicationName}"],
    fr: ["Ouvrir la commande ${orderNumber} dans ${.applicationName}"],
  },
  params: {
    orderNumber: p.string({ title: { en: "Order number", fr: "Numéro de commande" } }),
  },
  surfaces: { appShortcut: true },
});
```

Codegen resolves `localization.defaultLocale` (default `"en"`) into the generated native files and
emits the other locales as `<locale>.lproj/AppIntents.strings`,
`<locale>.lproj/AppShortcuts.strings`, and `res/values-<qualifier>/..._strings.xml`. Single-locale
projects generate exactly what they did before, with no extra files.

```ts
export default defineAppIntentsConfig({
  intents: ["src/**/*.intents.ts"],
  scheme: "myapp",
  localization: {
    defaultLocale: "en",
    iosResourcesDirectory: "ios/MyApp/Resources",
  },
});
```

Generated `.lproj` directories still need adding to the iOS target's Copy Bundle Resources phase,
and the locales listing under `CFBundleLocalizations`. At runtime, `donate` and
`updateDynamicShortcuts` resolve locale maps against the device locale.

## Runtime entity catalogs

An entity with `catalog: "runtime"` takes its values from JavaScript at run time
instead of the values baked in at codegen.

```ts
export const order = defineEntity({
  id: "order",
  title: "Order",
  catalog: "runtime",
  schema: p.object({ orderNumber: p.string() }),
  identifier: (order) => order.orderNumber,
  displayRepresentation: (order) => ({ title: `Order ${order.orderNumber}` }),
});

await appIntents.setEntities(order, [
  {
    id: "4521",
    title: "Order 4521",
    subtitle: "Arrives Tue",
    synonyms: ["last order"],
    value: { orderNumber: "4521" },
  },
]);

const orders = await appIntents.getEntities(order);
```

`setEntities` checks that every entry has a non-empty `id` and `title` and a unique
`id`; a bad entry rejects and leaves the stored catalog unchanged. Publishing a
catalog equal to the current one is a no-op, so calling `setEntities` on every
launch is safe. Static `inventory` seeds Siri and Shortcuts, but a Spotlight entity
is not indexed until the first `setEntities` or `reindexEntities`.
The catalog is stored natively on the device (`UserDefaults` on iOS, shared
preferences on Android), so keep it to the rows Siri and agents need. Clear it
on logout with `setEntities(order, [])`.

## Spotlight

Index an entity in Spotlight (iOS 18+) so it appears in search and Apple
Intelligence. Tapping a result runs its open intent.

```ts
export const order = defineEntity({
  id: "order",
  title: "Order",
  catalog: "runtime",
  schema: p.object({ orderNumber: p.string() }),
  identifier: (order) => order.orderNumber,
  displayRepresentation: (order) => ({ title: `Order ${order.orderNumber}` }),
  spotlight: { openIntent: "openOrder" },
});
```

`spotlight.openIntent` is the id of an intent that takes exactly one required
parameter of this entity. Spotlight requires `catalog: "runtime"`. An entry with
`hideInSpotlight: true` stays resolvable but is not indexed. Indexing follows the
published catalog: added and changed entries are indexed, removed entries are
deleted. `reindexEntities(entity)` forces a full rebuild of the index for one entity,
or for every spotlight entity when called with no argument, for example after a
failed sync. A system-evicted index is rebuilt automatically.

## Onscreen entity

Tell Siri and Apple Intelligence which entity the screen is showing (iOS 18.2+),
so requests like "send this" or "summarize this" resolve.

```ts
useOnscreenEntity(order, selectedOrder?.id);
```

Pass the entity and the id on screen; pass `null` or `undefined` to clear it.
The entity must be exported from a file matched by the config's `intents` globs. No intent has
to use it.

### Share the entity's content

By default Siri shares a screenshot for "share this". Add `transfer` to make the generated entity
`Transferable`, so Siri gets its text or URL instead.

```ts
export const order = defineEntity({
  // …
  transfer: {
    text: (order) => `Order ${order.orderNumber}`,
    url: (order) => `https://example.com/orders/${order.orderNumber}`,
  },
});
```

Set either or both. The callbacks run in `setEntities` (and during codegen for `inventory`), not
when Siri asks, so publish the entity again when its content changes. `url` must be absolute.
Return `undefined` to leave one out for a record.

### Tag a view

Tag a single view, such as a list row, with the entity it shows (iOS 18.4+).

```tsx
const ref = useRef<View>(null);
useAppEntityTag(ref, order, row.id);

<View ref={ref} collapsable={false}>
  …
</View>;
```

The view needs `collapsable={false}` so it exists as a native view. The tag is cleared on unmount or when the id changes. It does nothing on Android and older iOS.

`reindexEntities`, `useOnscreenEntity`, `useAppEntityTag` and Spotlight are
iOS-only. On Android they resolve and do nothing. `setEntities` and `getEntities`
work on both platforms.

## Android App Actions contract

- Use `android.appAction` to opt an intent into Android App Actions.
- Android App Actions are the primary Android target; Google Assistant voice support is best-effort.
- `surfaces.assistant` and top-level `androidBii` are legacy shims and should be avoided in new intent definitions.

## Android App Actions support matrix

| Scenario                                                    | Status                | Coverage                                        |
| ----------------------------------------------------------- | --------------------- | ----------------------------------------------- |
| `actions.intent.GET_ORDER` scalar slot binding              | Supported             | Core validation, codegen snapshot, runtime test |
| `actions.intent.GET_ORDER` entity-backed shortcut inventory | Supported             | Core validation, codegen snapshot, example app  |
| Capability-bound Android donations and dynamic shortcuts    | Supported             | Runtime test, Android native module wiring      |
| Legacy `surfaces.assistant` / top-level `androidBii` usage  | Compatibility only    | Core validation                                 |
| Google Assistant voice triggering                           | Best effort           | Manual verification only                        |
| Verified App Links / Play Console review steps              | Manual setup required | Codegen diagnostics                             |

For an opt-in `adb` smoke test against the bare Android example app, run:

```bash
RN_APP_INTENTS_ANDROID_E2E=1 bun test packages/react-native/test/android-app-actions.e2e.test.ts
```

## Android AppFunctions

Android AppFunctions (Android 16+) let Gemini and other on-device agents call an intent directly. It is opt-in at two levels: `android.appFunctions` in the codegen config turns generation on for the project, and `android.appFunction` on an intent exposes that intent. Turning on the project setting on its own exposes nothing.

AppFunctions need React Native 0.88+ (AGP 9.1+), `compileSdk 37` and KSP. Add the KSP plugin to `android/build.gradle`:

```gradle
buildscript {
  dependencies {
    classpath("com.google.devtools.ksp:com.google.devtools.ksp.gradle.plugin:2.2.0-2.0.2")
  }
}
```

Apply it and add the dependencies in `android/app/build.gradle`, then set the SDK in `android/gradle.properties`:

```gradle
apply plugin: "com.google.devtools.ksp"

dependencies {
  implementation("androidx.appfunctions:appfunctions:1.0.0")
  ksp("androidx.appfunctions:appfunctions-compiler:1.0.0")
}
```

```properties
android.compileSdkVersion=37
```

The KSP plugin version follows the app's Kotlin version; `2.2.0-2.0.2` matches Kotlin 2.2.0 on React Native 0.88. The Expo plugin adds the plugin, both dependencies and `compileSdk 37` during prebuild when `android.appFunctions` is set, so none of these lines are needed there.

Enable it in the config:

```ts
export default defineAppIntentsConfig({
  intents: ["src/**/*.intents.ts"],
  scheme: "myapp",
  android: {
    manifest: "android/app/src/main/AndroidManifest.xml",
    shortcutsOutput: "android/app/src/main/res/xml/app_shortcuts.xml",
    packageName: "com.example.myapp",
    appFunctions: {
      output: "android/app/src/main/java/com/example/myapp/appfunctions/AppFunctions.kt",
      appMetadata: { instructions: "Order tracking for the shop." },
    },
  },
});
```

Then opt an intent in, and optionally an entity query:

```ts
export const order = defineEntity({
  id: "order",
  title: "Order",
  catalog: "runtime",
  schema: p.object({ orderNumber: p.string() }),
  identifier: (order) => order.orderNumber,
  displayRepresentation: (order) => ({ title: `Order ${order.orderNumber}` }),
  android: { appFunctionQuery: true },
});

export const openOrder = defineIntent({
  id: "openOrder",
  title: "Open Order",
  description: "Open a saved order.",
  params: {
    order: p.entity(order, { title: "Order", prompt: "Which order?" }),
    note: p.string({ optional: true, title: "Note", prompt: "Add a note." }),
  },
  android: { appFunction: true },
  behavior: { opensAppToForeground: true },
});
```

`android.appFunctionQuery` generates a `find<Entity>s(query: String?)` function so the agent can resolve an entity before calling the intent.

Parameters map to Kotlin types:

| Definition          | AppFunction type                           |
| ------------------- | ------------------------------------------ |
| `p.string()`        | `String`                                   |
| `p.int()`           | `Int`                                      |
| `p.number()`        | `Double`                                   |
| `p.bool()`          | `Boolean`                                  |
| `p.date()`          | `String` (ISO-8601)                        |
| `p.object({ ... })` | generated `@AppFunctionSerializable` class |
| `p.entity(Order)`   | generated `OrderEntity` class              |

Optional parameters are nullable. A `default` is applied in the function body, because agents send null or a zero value for omitted parameters, so Kotlin parameter defaults do not apply. The function KDoc is built from `title`, `description` and each parameter's `title`/`prompt`, which the agent reads; only the base locale is emitted.

Calls arrive in `onIntent` like any other intent, with the same payload and invocation id. The function returns `status: "delivered"` and the invocation id as soon as the call is queued, and does not wait for JS. If the intent has `behavior.opensAppToForeground`, the app is opened as a best effort: Android 16 blocks background activity launches, so a blocked call stays queued until the app is opened.

`setEntities` also works on Android now, storing the catalog on the device. The generated `find<Entity>s` functions read that catalog and use the codegen `inventory` when nothing is stored.

Set `android.appFunction: { enabledByDefault: false }` to gate a function, then enable or disable it at runtime:

```ts
await appIntents.setAppFunctionEnabled(openOrder, true);
```

`setAppFunctionEnabled(intent, enabled)` is a no-op on iOS, on web and below Android 16.

To check generated functions, use an Android 16 QPR2 or newer image:

```bash
adb shell cmd app_function list-app-functions --package com.example.myapp
adb shell cmd app_function execute-app-function --package com.example.myapp ...
```

Calls from Gemini also require the app to be in Google's Connected Apps Platform developer preview.

## iOS Siri / App Intents contract

- Use `ios.appIntent` to opt an intent into native Siri/App Intents generation.
- `surfaces.siri` no longer enables App Intents by itself; keep using `surfaces.appShortcut` and `surfaces.spotlight` for those separate surfaces.
- Static `ios.appIntent.response.dialog` is supported only for background intents; it cannot be combined with `behavior.opensAppToForeground`.
- `ios.appIntent.confirmation.prompt` asks the user to confirm before anything runs (first statement of `perform()`); declining queues no URL. The prompt accepts `{param}` placeholders (`{object.field}` for nested fields, `{{`/`}}` for literal braces); entity params insert their display title and unset optional params insert nothing. Localized prompts are stored as positional formats (`%1$@`) in `AppIntents.strings`. Android ignores it (codegen prints a warning). Shortcuts automations cannot confirm interactively, so an automation that runs the intent will fail when the confirmation cannot be shown.
- `object` params are flattened into Swift leaf parameters for App Intents, but phrases cannot interpolate the object parameter itself.

## iOS Siri / App Intents support matrix

| Scenario                                                 | Status            | Coverage                                     |
| -------------------------------------------------------- | ----------------- | -------------------------------------------- |
| `ios.appIntent` foreground URL handoff                   | Supported         | Codegen snapshot, runtime tests, example app |
| Static `ios.appIntent.response.dialog`                   | Supported         | Core validation, Swift typecheck, snapshot   |
| Nested `object` params in generated App Intents          | Supported         | Core validation, Swift typecheck, snapshot   |
| `surfaces.siri` without `ios.appIntent`                  | Unsupported       | Core validation                              |
| Object-param placeholders inside `phrases`               | Unsupported       | Core validation                              |
| Custom bundled image assets in generated App Shortcuts   | Unsupported       | Documentation only                           |
| Dynamic Siri dialog sourced from JS/native perform logic | Not yet supported | Explicit non-goal for current slice          |

## Expo setup

Use the package root as an Expo config plugin. The plugin reads the same
`app-intents.config.ts` file used by the CLI, so `app.config.ts` does not need to
duplicate your intent configuration:

```json
{
  "expo": {
    "plugins": ["@avasapp/react-native-app-intents"]
  }
}
```

To use a different config file, pass `configPath`:

```json
{
  "expo": {
    "plugins": [["@avasapp/react-native-app-intents", { "configPath": "./config/app-intents.ts" }]]
  }
}
```

In Expo prebuilds, configured `ios.output`, `android.manifest`,
`android.shortcutsOutput`, and `android.shortcutsStringsOutput` paths are honored
relative to the app root. If `ios.output` does not start with `ios/`, it is
written under the generated iOS project folder. The generated Android manifest
also ensures `MainActivity` uses a foreground-intent-compatible launch mode for
Assistant/App Action deep links and adds the `scheme://app-intents` filter
without replacing existing app or Expo dev-client deep-link filters.

### Custom shortcut icons with `expo-asset`

For custom **Android** shortcut icons in Expo apps, add the image files to native
resources with the `expo-asset` config plugin, then reference the generated
resource name from `androidResourceName`:

```json
{
  "expo": {
    "plugins": [
      ["expo-asset", { "assets": ["./assets/shortcuts/open_order.png"] }],
      "@avasapp/react-native-app-intents"
    ]
  }
}
```

```ts
surfaces: {
  appShortcut: {
    icon: {
      androidResourceName: "@drawable/open_order",
      systemName: "shippingbox",
    },
  },
}
```

For iOS **dynamic shortcuts**, you can also point at a bundled template image
name from the same asset file:

```ts
await appIntents.updateDynamicShortcuts([
  {
    icon: {
      androidResourceName: "@drawable/open_order",
      iosTemplateImageName: "open_order",
      systemName: "shippingbox",
    },
    intent: openOrder,
    params: { orderNumber: "1234" },
    shortTitle: "Open order #1234",
  },
]);
```

`expo-asset` uses the file name as the native resource name, so keep shortcut
asset files lowercase with underscores (for example, `open_order.png`). Run
`npx expo prebuild` again after adding or renaming assets.

On iOS, `iosTemplateImageName` only applies to **dynamic shortcuts** and renders
as a template/tinted silhouette. Generated App Shortcuts still use `systemName`
only; Expo-bundled PNG assets are not used there.

## Current features

- Single scoped npm package: runtime, authoring API, codegen, CLI, and Expo plugin.
- Type-safe `defineIntent`, `defineEntity`, and `p.*` parameter builders.
- First-class `android.appAction` authoring plus Android shortcuts XML, strings XML, and manifest patching.
- First-class `ios.appIntent` authoring plus Swift App Intents/App Shortcuts generation.
- Nested object-parameter support in generated iOS App Intents, including generated parameter summaries.
- Static iOS App Intent dialog responses via `ios.appIntent.response.dialog`.
- Generated TypeScript event types.
- Multi-locale titles, descriptions, dialogs, and phrases, emitted as Apple `.strings` tables and
  Android `values-*/strings.xml` resources.
- Codegen diagnostics that point at the file and line of the failing declaration.
- Runtime helpers for initial intents, warm intent events, intent URL parsing/building, donations,
  donation clearing, and dynamic shortcuts.
- Expo prebuild plugin for iOS codegen, URL scheme setup, app group entitlements, quick-action forwarding, and Android foreground deep-link manifest setup.
- Bare React Native iOS and Android native modules.

## Planned features

- Expanded Android App Actions coverage.
- Dynamic Siri/App Intent dialog flows beyond the current static-response slice.
- Richer icons and metadata for generated shortcuts.
- More Expo and bare-app setup automation.
- Expanded examples and end-to-end app templates.
- More generated type helpers for navigation integrations.

## Development

```bash
bun install
bun run typecheck
bun run lint
bun run test
bun run build
```

The repository is a Bun workspace. `packages/react-native` is the public
`@avasapp/react-native-app-intents` package; the other workspace packages are private internal boundaries.
