# react-native-app-intents

Type-safe App Intents, App Shortcuts, dynamic shortcut helpers, codegen, CLI, and Expo prebuild automation for React Native.

```bash
npm install @avasapp/react-native-app-intents
```

Full usage docs are included in this package under `docs/` and published at:
`https://avas-app.github.io/react-native-app-intents/`

## Basic setup

Create `app-intents.config.ts` at your app root:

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

## Expo setup

Use the package root as an Expo config plugin. The plugin auto-loads the same
`app-intents.config.ts` file used by the CLI:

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
Assistant/App Action deep links.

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

## Runtime usage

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

Each run is kept by the native side until your handlers finish (or throw), then
acknowledged. If the app is killed first, the run is delivered again on the next
launch, so handlers should be safe to run twice.

## Auth-gated apps

For apps where shortcuts should only exist for signed-in users or enabled
features, donate after a successful action, then clear donations and remove
dynamic shortcuts when auth or feature flags change:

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
If native does not finish a sync in time (`catalogSyncTimeoutMs` on
`createAppIntentsRuntime`, 90 s by default), `setEntities` rejects so the next call
can go through; the stored catalog is already updated by then.

## Answer from published data

A background intent can speak a value your app published with `setEntities`, without starting JS.
Siri reads the entry from the shared app-group defaults.

```ts
defineIntent({
  id: "orderEta",
  title: "Order ETA",
  params: {},
  ios: {
    appIntent: {
      response: {
        fromEntity: {
          entity: eta, // catalog: "runtime"
          entry: { id: "current" }, // or { param: "orderId" }
          template: {
            en: "Arriving in {value.minutes} min.",
            fr: "Arrivée dans {value.minutes} min.",
          },
          fallback: { en: "I don't have an ETA right now.", fr: "Je n'ai pas d'heure d'arrivée." },
        },
      },
    },
  },
});

await appIntents.setEntities(eta, [
  { id: "current", title: "ETA", value: { minutes: "12" }, expiresAt: Date.now() + 5 * 60_000 },
]);
```

- `entry` is a fixed `{ id }` or `{ param }`, the name of a string parameter or an entity parameter of the same entity that holds the id. Codegen fails if neither is given.
- Placeholders: `{title}` and `{value.path}` (a required string, int, number or bool field), with the same `{{` and `}}` escapes as other templates. Codegen checks them against the entity schema and fails for `{subtitle}` and optional fields, because an absent value would make the whole reply fall back. Values are spoken as published, so format numbers and dates before `setEntities`.
- Siri speaks `fallback` when the entry is missing, expired, or a placeholder has no value. It never queues the JS URL.
- `expiresAt` (epoch milliseconds or a `Date`) is per entry and only applies to runtime entries; static `inventory` entries never expire. Expiry compares with the device clock. An expired entry still shows in Spotlight and queries, and `expiresAt` is not part of the Spotlight fingerprint, so changing it alone does not re-index the entry. Syncs after `setEntities` index only new or changed entries; the launch sync and `reindexEntities` index everything.
- Privacy: the catalog sits in shared defaults and can be read while the device is locked. Do not publish values you would not want spoken on a locked phone.
- It cannot be combined with `response.dialog` or `behavior.opensAppToForeground`. iOS only.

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

## Native handlers for background intents

A background intent (`behavior: { opensAppToForeground: false }`) that sets `ios: { appIntent: { nativeHandler: true } }` can run native Swift instead of queuing a URL for JS. The flag is off by default, and intents without it generate exactly the URL handoff as before. Register a handler per intent id, in `application(_:didFinishLaunchingWithOptions:)` before React Native starts, so it exists when Siri runs the intent with the app cold:

```swift
ReactNativeAppIntentsHandlers.onCheckEta { params in
  // params.order.id, params.order.value (decoded JSON), params.note, ...
  guard let eta = try await fetchEta(orderId: params.order.id) else {
    return .failure(message: "I could not find that order.")
  }
  return .success(dialog: "It arrives in \(eta) minutes.")
}
```

- Params: each intent gets a `<Intent>IntentParams` struct. Object params are flattened as `parent__child`. An entity param is a `ReactNativeAppIntentsEntityParam` with its `id` and decoded JSON `value`.
- Results: `.success(dialog:)` is spoken (nil falls back to the configured `ios.appIntent.response.dialog`, or nothing). `.failure(message:)` throws an error Siri speaks.
- Handlers must be idempotent and cooperate with cancellation: when the time limit hits, the handler's `Task` is cancelled, but Siri has already reported failure, so check `Task.isCancelled` (or use cancellable awaits) before side effects such as payments, and expect the user to retry.
- Time limit: a handler is cut off after `ReactNativeAppIntentsHandlers.timeoutSeconds` (25 by default, since the system stops background intents at about 30) and Siri speaks a "took too long" error. A handler that throws any other error surfaces that error.
- No handler registered: the intent behaves exactly as before (URL handoff to JS) and logs a line to the console.
- Pass `nil` to an `on<Intent>` function to remove a handler.
- Params are untrusted: Siri and Shortcuts fill them from user speech. The generated intents do not set `authenticationPolicy`, so a handler can run while the device is locked; do not return private data from one unless that is fine on the lock screen.
- Intents that open the app to the foreground do not get handlers, and `nativeHandler` with `opensAppToForeground` is a validation error. Confirmation (`ios.appIntent.confirmation`) runs before the handler. Android is not covered: handlers are iOS only.

## Android App Actions contract

- Use `android.appAction` to opt an intent into Android App Actions.
- Android App Actions are the primary Android target; Google Assistant voice support is best-effort.
- `surfaces.assistant` and top-level `androidBii` are legacy shims and should be avoided in new intent definitions.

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
| Siri reply from a published runtime entity entry         | Supported         | Core validation, codegen snapshot            |
| Dynamic Siri dialog sourced from JS/native perform logic | Not yet supported | Explicit non-goal for current slice          |
