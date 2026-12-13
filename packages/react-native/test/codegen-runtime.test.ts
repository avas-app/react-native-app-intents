import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  collectProjectLocales,
  defineEntity,
  defineIntent,
  normalizeIntentDefinitions,
  normalizeReferencedEntities,
  p,
} from "../src/core/index.js";
import { generateAppIntents } from "../src/codegen/index.js";

async function generateSwift(sourceLines: string[]): Promise<string> {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const cwd = await mkdtemp(join(repoRoot, ".tmp-codegen-runtime-"));

  try {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src/orders.intents.ts"), sourceLines.join("\n"), "utf8");
    await generateAppIntents(
      {
        intents: ["src/**/*.intents.ts"],
        scheme: "example",
        ios: {
          output: "ios/G.swift",
          appGroupIdentifier: "group.com.avasapp.appintents.example",
        },
      },
      { cwd },
    );
    return await readFile(join(cwd, "ios/G.swift"), "utf8");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function readFixture(name: string, actual: string): Promise<string> {
  const path = join(import.meta.dirname, "fixtures", name);

  if (process.env.UPDATE_FIXTURES === "1") {
    await writeFile(path, actual, "utf8");
  }

  return readFile(path, "utf8");
}

const staticSource: string[] = [
  'import { defineEntity, defineIntent, p } from "@avasapp/react-native-app-intents";',
  "",
  "const Order = defineEntity({",
  '  id: "Order",',
  '  title: "Order",',
  '  inventory: [{ id: 1, number: "1234", customer: "Taylor" }],',
  "  schema: p.object({",
  "    id: p.int(),",
  "    number: p.string(),",
  "    customer: p.string(),",
  "  }),",
  "  identifier: (order) => String(order.id),",
  "  displayRepresentation: (order) => ({",
  "    title: `Order #${order.number}`,",
  "    subtitle: order.customer,",
  '    image: { systemName: "bag" },',
  "  }),",
  "});",
  "",
  "export const openOrder = defineIntent({",
  '  id: "openOrder",',
  '  title: "Open Order",',
  '  description: "Open a specific order.",',
  '  phrases: ["Open order ${orderNumber} in ${.applicationName}", "Show my order ${orderNumber}"],',
  "  params: {",
  '    orderNumber: p.string({ androidBiiParam: "order", default: "1234", title: "Order Number" }),',
  "  },",
  "  surfaces: {",
  '    appShortcut: { icon: { androidResourceName: "@mipmap/ic_launcher_round", systemName: "shippingbox" } },',
  "  },",
  '  android: { appAction: { capability: "actions.intent.GET_ORDER" } },',
  "});",
  "",
  "export const openSavedOrder = defineIntent({",
  '  id: "openSavedOrder",',
  '  title: "Open Saved Order",',
  '  description: "Open a saved order.",',
  '  phrases: ["Open ${order} in ${.applicationName}"],',
  "  params: {",
  '    order: p.entity(Order, { androidBiiParam: "order", default: { id: 1, number: "1234", customer: "Taylor" }, title: "Order" }),',
  "  },",
  "  surfaces: {",
  "    appShortcut: true,",
  "  },",
  '  android: { appAction: { capability: "actions.intent.GET_ORDER" } },',
  "});",
  "",
  "export const checkDelivery = defineIntent({",
  '  id: "checkDelivery",',
  '  title: "Check Delivery",',
  "  params: {",
  "    deliveryWindow: p.object({",
  '      startDate: p.date({ title: "Start Date" }),',
  "      destination: p.object({",
  '        city: p.string({ optional: true, title: "City" }),',
  "      }),",
  "    }),",
  "  },",
  "  ios: {",
  '    appIntent: { response: { dialog: "Checking delivery window." } },',
  "  },",
  "});",
  "",
];

const runtimeSource: string[] = [
  'import { defineEntity, defineIntent, p } from "@avasapp/react-native-app-intents";',
  "",
  "export const order = defineEntity({",
  '  id: "order",',
  '  title: "Order \\"Quoted\\"",',
  '  catalog: "runtime",',
  '  inventory: [{ orderNumber: "1" }],',
  "  schema: p.object({ orderNumber: p.string() }),",
  "  identifier: (o) => o.orderNumber,",
  "  displayRepresentation: (o) => ({ title: `Order ${o.orderNumber}` }),",
  '  spotlight: { openIntent: "openOrder" },',
  "});",
  "",
  "export const openOrder = defineIntent({",
  '  id: "openOrder",',
  '  title: "Open Order",',
  '  phrases: ["Open ${order} in ${.applicationName}"],',
  '  params: { order: p.entity(order, { default: { orderNumber: "1" } }) },',
  "  surfaces: { appShortcut: true },",
  "});",
  "",
  "export const plain = defineEntity({",
  '  id: "plain",',
  '  catalog: "runtime",',
  "  schema: p.object({ key: p.string() }),",
  "  identifier: (o) => o.key,",
  "  displayRepresentation: (o) => ({ title: o.key }),",
  "});",
  "",
  "export const usePlain = defineIntent({",
  '  id: "usePlain",',
  '  title: "Use Plain",',
  "  params: { plain: p.entity(plain) },",
  "});",
  "",
];

test("static-only projects generate the same Swift as before runtime catalogs", async () => {
  const swift = await generateSwift(staticSource);
  const expected = await readFixture("static-entities.swift", swift);

  assert.equal(swift, expected);
  assert.doesNotMatch(swift, /ReactNativeAppIntentsGeneratedBridge/);
});

test("runtime + spotlight entities generate store-backed queries, IndexedEntity and the bridge", async () => {
  const swift = await generateSwift(runtimeSource);
  const expected = await readFixture("runtime-entities.swift", swift);

  assert.equal(swift, expected);
  assert.match(swift, /ReactNativeAppIntentsEntityCatalog\.order/);
  assert.match(swift, /extension OrderAppEntity: IndexedEntity/);
  assert.match(swift, /struct OpenOrderIntent: AppIntent, OpenIntent/);
  assert.match(swift, /var target: OrderAppEntity/);
  assert.match(
    swift,
    /if !toIndex\.isEmpty \{\n      try ensureCurrent\(\)\n      try await index\.indexAppEntities\(toIndex\.map \{ OrderAppEntity\(id: \$0\.id\) \}, priority: 0\)/,
  );
  assert.doesNotMatch(swift, /let changed = visible/);
  assert.match(
    swift,
    /@objc static func catalogDidChange\(_ entityId: String, completion: @escaping \(NSError\?\) -> Void\)/,
  );
  assert.match(
    swift,
    /@objc static func reindex\(_ entityId: String\?, completion: @escaping \(NSError\?\) -> Void\)/,
  );
  assert.match(
    swift,
    /@objc static func start\(\) \{\n    if #available\(iOS 18\.0, \*\) \{\n      ReactNativeAppIntentsIndexDelegate\.install\(\)/,
  );
  assert.match(
    swift,
    /Task\(priority: \.utility\) \{\n        try\? await ReactNativeAppIntentsGeneratedBridge\.syncCatalog\(entityId: nil, rebuild: false\)/,
  );
  assert.match(
    swift,
    /@objc static func setOnscreenEntity\(_ token: String, entityId: String\?, id: String\?\)/,
  );
  assert.match(swift, /onscreenOwners\.removeAll \{ \$0\.token == token \}/);
  assert.match(swift, /if let owner = onscreenOwners\.last/);
  assert.match(swift, /actor ReactNativeAppIntentsSyncGate/);
  assert.match(swift, /fileprivate static func syncCatalog[\s\S]*?await syncGate\.acquire\(\)/);
  assert.match(swift, /final class ReactNativeAppIntentsCatalogCache/);
  assert.match(swift, /withReactNativeAppIntentsTimeout\(seconds: 30\)/);
  assert.match(swift, /ReactNativeAppIntentsSyncState\.isCurrent\(generation\)/);
  assert.match(swift, /stringArray\(forKey: rebuildKey\)/);
  assert.match(
    swift,
    /catch \{\n\s+if !\(error is CancellationError\) \{ ReactNativeAppIntentsSyncState\.markNeedsRebuild\(\[id\]\) \}/,
  );
  assert.match(
    swift,
    /syncSpotlight\(rebuild: rebuild \|\| ReactNativeAppIntentsSyncState\.needsRebuild\(id\)[^\n]*\n\s+ReactNativeAppIntentsSyncState\.clearRebuild\(id, generation: generation\)/,
  );
  assert.match(swift, /cached\.json == json/);
  assert.match(
    swift,
    /@objc static func setEntityIdentifier\(on view: UIView, entityId: String\?, id: String\?\)/,
  );
  assert.match(swift, /name: "Order \\"Quoted\\""/);
  assert.doesNotMatch(swift, /extension PlainAppEntity: IndexedEntity/);
});

const orderSchema = p.object({ orderNumber: p.string() });

function entityWith(options: Record<string, unknown>) {
  return defineEntity({
    id: "order",
    schema: orderSchema,
    identifier: (o) => o.orderNumber,
    displayRepresentation: (o) => ({ title: o.orderNumber }),
    ...options,
  });
}

test("spotlight validation requires a runtime catalog and a configured open intent", () => {
  const dummy = entityWith({ id: "dummy" });
  const other = defineIntent({ id: "other", title: "Other", params: {} });
  const openOther = defineIntent({
    id: "openOther",
    title: "Open",
    params: { order: p.entity(dummy) },
  });
  const bad = entityWith({ id: "bad", catalog: "runtime", spotlight: { openIntent: "other" } });
  const useBad = defineIntent({ id: "useBad", title: "Use", params: { order: p.entity(bad) } });

  assert.throws(
    () => normalizeReferencedEntities([useBad, other]),
    /exactly one required parameter of this entity/,
  );
  assert.throws(() => normalizeReferencedEntities([useBad]), /not one of the configured intents/);

  const staticSpotlight = entityWith({ id: "staticOrder", spotlight: { openIntent: "openOther" } });
  const useStatic = defineIntent({
    id: "useStatic",
    title: "Use",
    params: { order: p.entity(staticSpotlight) },
  });

  assert.throws(
    () => normalizeReferencedEntities([useStatic, openOther]),
    /requires catalog: "runtime"/,
  );

  const badCatalog = entityWith({ id: "badCatalog", catalog: "weird" });
  const useCatalog = defineIntent({
    id: "useCatalog",
    title: "Use",
    params: { order: p.entity(badCatalog) },
  });

  assert.throws(() => normalizeReferencedEntities([useCatalog]), /catalog must be/);

  const noIntent = entityWith({ id: "noIntent", catalog: "runtime", spotlight: { openIntent: 5 } });
  const useNone = defineIntent({
    id: "useNone",
    title: "Use",
    params: { order: p.entity(noIntent) },
  });

  assert.throws(() => normalizeReferencedEntities([useNone]), /spotlight.openIntent must be/);
});

test("a valid spotlight entity normalizes with its open intent id, by id or by function", () => {
  for (const reference of ["openOrder", () => openOrder] as const) {
    const order = entityWith({ catalog: "runtime", spotlight: { openIntent: reference } });
    var openOrder: ReturnType<typeof defineIntent<any>> = defineIntent({
      id: "openOrder",
      title: "Open",
      params: { order: p.entity(order) },
    });

    const [normalized] = normalizeReferencedEntities([openOrder]);

    assert.equal(normalized?.catalog, "runtime");
    assert.deepEqual(normalized?.spotlight, { openIntentId: "openOrder" });
  }
});

const tripLines = (id: string, options: string[]): string[] => [
  `export const ${id} = defineEntity({`,
  `  id: "${id}",`,
  ...options,
  "  schema: p.object({ tripId: p.string() }),",
  "  identifier: (o) => o.tripId,",
  "  displayRepresentation: (o) => ({ title: `Trip ${o.tripId}` }),",
  "});",
];
const importLine =
  'import { defineEntity, defineIntent, p } from "@avasapp/react-native-app-intents";';

test("an exported entity that no intent references is generated", async () => {
  const swift = await generateSwift([
    importLine,
    ...tripLines("trip", ['  catalog: "runtime",', '  title: { en: "Trip", fr: "Trajet" },']),
    'export const hello = defineIntent({ id: "hello", title: "Hello", params: {} });',
  ]);

  assert.match(swift, /struct TripAppEntity: AppEntity/);
  assert.match(swift, /EntityIdentifier\(for: TripAppEntity\.self, identifier: id\)/);
});

test("a project that exports only entities generates", async () => {
  const swift = await generateSwift([importLine, ...tripLines("trip", ['  catalog: "runtime",'])]);

  assert.match(swift, /struct TripAppEntity: AppEntity/);
});

test("two exported entities with the same id are rejected", async () => {
  await assert.rejects(
    generateSwift([
      importLine,
      ...tripLines("trip", []),
      ...tripLines("other", []).map((line) => line.replace('id: "other"', 'id: "trip"')),
    ]),
    /Duplicate entity id/,
  );
});

test("locales used only by an unreferenced entity are collected", () => {
  const trip = entityWith({ title: { en: "Trip", fr: "Trajet" } });

  assert.deepEqual(collectProjectLocales([], {}, [trip]), ["en", "fr"]);
});

const transferOption = [
  "  transfer: {",
  '    text: (o) => `Trip "${o.tripId}"`,',
  '    url: (o) => (o.tripId === "2" ? undefined : `https://example.com/t/${o.tripId}`),',
  "  },",
];

test("transfer makes static and runtime entities Transferable", async () => {
  const swift = await generateSwift([
    importLine,
    ...tripLines("trip", ['  catalog: "runtime",', ...transferOption]),
    ...tripLines("stop", ['  inventory: [{ tripId: "1" }, { tripId: "2" }],', ...transferOption]),
    ...tripLines("link", ['  catalog: "runtime",', "  transfer: { url: () => undefined },"]),
    ...tripLines("plain", ['  catalog: "runtime",']),
  ]);

  assert.equal(swift, await readFixture("transferable-entities.swift", swift));
  assert.match(swift, /import CoreTransferable/);
  assert.match(swift, /extension TripAppEntity: Transferable/);
  assert.match(swift, /extension StopAppEntity: Transferable/);
  assert.match(
    swift,
    /transferText: "Trip \\"1\\"",\n {6}transferURL: "https:\/\/example\.com\/t\/1"/,
  );
  assert.match(swift, /transferText: "Trip \\"2\\"",\n {6}transferURL: nil/);
  assert.doesNotMatch(swift, /extension PlainAppEntity: Transferable/);
});

test("a relative transfer url in the inventory is rejected", () => {
  const bad = entityWith({
    inventory: [{ orderNumber: "1" }],
    transfer: { url: () => "/orders/1" },
  });

  assert.throws(() => normalizeReferencedEntities([], {}, [bad]), /must return an absolute URL/);
});

const fromEntityIntent = (response: string, extra = ""): string[] => [
  "export const orderEta = defineIntent({",
  '  id: "orderEta",',
  '  title: "Order ETA",',
  `  params: { ${extra} },`,
  `  ios: { appIntent: { response: { ${response} } } },`,
  "});",
];

const publishedEntity: string[] = [
  importLine,
  "const eta = defineEntity({",
  '  id: "eta",',
  '  catalog: "runtime",',
  "  schema: p.object({ minutes: p.string(), driver: p.object({ name: p.string() }), live: p.bool(), note: p.string({ optional: true }) }),",
  "  identifier: (o) => o.minutes,",
  "  displayRepresentation: (o) => ({ title: o.minutes }),",
  "});",
  "",
];

test("fromEntity speaks the template or the fallback from the published entry", async () => {
  const swift = await generateSwift([
    ...publishedEntity,
    ...fromEntityIntent(
      'fromEntity: { entity: eta, entry: { id: "current" }, template: { en: "Arriving in {value.minutes} min, {title}", fr: "Arrivée dans {value.minutes} min" }, fallback: "No ETA yet." }',
    ),
    "",
    "export const orderEtaFor = defineIntent({",
    '  id: "orderEtaFor",',
    '  title: "Order ETA for",',
    "  params: { orderId: p.string({ optional: true }) },",
    '  ios: { appIntent: { response: { fromEntity: { entity: eta, entry: { param: "orderId" }, template: "{value.driver.name} is {value.live}", fallback: { en: "Unknown.", fr: "Inconnu." } } } } },',
    "});",
  ]);

  assert.equal(swift, await readFixture("published-answers.swift", swift));
  assert.match(swift, /EtaEntityCatalog\.record\(for: entryId\)/);
  assert.match(swift, /item\.filter \{ \$0\.key != "expiresAt" \}/);
  assert.match(swift, /\(record\.expiresAt \?\? \.infinity\) > now/);
});

test("fromEntity template filler mirrors the {{ }} escapes and spotlight skips unchanged entries", async () => {
  const swift = await generateSwift([
    importLine,
    "const eta = defineEntity({",
    '  id: "eta", catalog: "runtime", spotlight: { openIntent: "openEta" },',
    "  schema: p.object({ minutes: p.string() }),",
    "  identifier: (o) => o.minutes,",
    "  displayRepresentation: (o) => ({ title: o.minutes }),",
    "});",
    "export const openEta = defineIntent({",
    '  id: "openEta", title: "Open ETA", params: { eta: p.entity(eta, { default: { minutes: "1" } }) },',
    "});",
    ...fromEntityIntent(
      'fromEntity: { entity: eta, entry: { id: "current" }, template: "{{literal}} {value.minutes}", fallback: "none" }',
    ),
  ]);

  assert.match(swift, /chars\[index \+ 1\] == char/);
  assert.doesNotMatch(swift, /subtitle: record\.subtitle/);
  assert.match(swift, /syncSpotlight\(rebuild: Bool, full: Bool, generation: Int\)/);
  assert.match(
    swift,
    /let toIndex = full \|\| rebuild \? visible : visible\.filter \{ previous\[\$0\.id\] != \$0\.fingerprint \}/,
  );
  assert.match(swift, /full: entityId == nil, generation: generation/);
});

test("fromEntity works together with confirmation and asks first", async () => {
  const swift = await generateSwift([
    ...publishedEntity,
    "export const orderEta = defineIntent({",
    '  id: "orderEta",',
    '  title: "Order ETA",',
    "  params: {},",
    '  ios: { appIntent: { confirmation: { prompt: "Check the ETA?" }, response: { fromEntity: { entity: eta, entry: { id: "current" }, template: "{value.minutes} min", fallback: "No ETA yet." } } } },',
    "});",
  ]);

  assert.equal(swift, await readFixture("published-answers-confirmation.swift", swift));
  assert.ok(swift.indexOf("requestConfirmation") < swift.indexOf("let entryId"));
  assert.match(swift, /some IntentResult & ProvidesDialog/);
});

test("fromEntity rejects bad entries, placeholders and combinations", async () => {
  const entity = defineEntity({
    id: "eta",
    catalog: "runtime",
    schema: p.object({
      minutes: p.string(),
      driver: p.object({ name: p.string() }),
      note: p.string({ optional: true }),
    }),
    identifier: (o) => o.minutes,
    displayRepresentation: (o) => ({ title: o.minutes }),
  });
  const check = (
    fromEntity: Record<string, unknown>,
    pattern: RegExp,
    extra: Record<string, unknown> = {},
  ) =>
    assert.throws(
      () =>
        normalizeIntentDefinitions([
          defineIntent({
            id: "eta",
            title: "ETA",
            params: { orderId: p.int() },
            ios: { appIntent: { response: { fromEntity: fromEntity as never } } },
            ...extra,
          }),
        ]),
      pattern,
    );
  const base = { entity, entry: { id: "x" }, template: "{title}", fallback: "none" };

  check({ ...base, entry: {} }, /needs exactly one of/);
  check({ ...base, entry: { id: "x", param: "orderId" } }, /needs exactly one of/);
  check({ ...base, entry: { param: "orderId" } }, /must name a string parameter/);
  check({ ...base, entry: { param: "nope" } }, /must name a string parameter/);
  check({ ...base, template: "{value.nope}" }, /does not match a field/);
  check({ ...base, template: "{value.driver}" }, /must point at a string, int, number or bool/);
  check({ ...base, template: "Hi {subtitle}" }, /"\{subtitle\}" can be absent/);
  check({ ...base, template: "{value.note}" }, /optional field that can be absent/);
  check({ ...base, template: { en: "{title}", fr: "{other}" } }, /unknown placeholder "\{other\}"/);
  check({ ...base, fallback: undefined }, /fallback is required/);
  check({ ...base, entity: { ...entity, catalog: "static" } }, /must use catalog: "runtime"/);
  check(base, /cannot be combined with behavior\.opensAppToForeground/, {
    behavior: { opensAppToForeground: true },
  });
  assert.throws(
    () =>
      normalizeIntentDefinitions([
        defineIntent({
          id: "eta",
          title: "ETA",
          params: {},
          ios: { appIntent: { response: { dialog: "Hi", fromEntity: base } } },
        }),
      ]),
    /cannot be combined with response\.dialog/,
  );
  assert.throws(
    () =>
      normalizeIntentDefinitions([
        defineIntent({
          id: "eta",
          title: "ETA",
          params: {},
          ios: { appIntent: { nativeHandler: true, response: { fromEntity: base } } },
        }),
      ]),
    /nativeHandler cannot be combined with response\.fromEntity/,
  );
});

const handlerSource: string[] = [
  'import { defineEntity, defineIntent, p } from "@avasapp/react-native-app-intents";',
  "",
  "export const order = defineEntity({",
  '  id: "order",',
  '  title: "Order",',
  '  inventory: [{ orderNumber: "1" }],',
  "  schema: p.object({ orderNumber: p.string() }),",
  "  identifier: (o) => o.orderNumber,",
  "  displayRepresentation: (o) => ({ title: `Order ${o.orderNumber}` }),",
  "});",
  "",
  "export const checkEta = defineIntent({",
  '  id: "checkEta",',
  '  title: "Check ETA",',
  "  params: {",
  "    order: p.entity(order),",
  "    note: p.string({ optional: true }),",
  "    count: p.int(),",
  "    window: p.object({ start: p.date() }),",
  "  },",
  '  ios: { appIntent: { nativeHandler: true, confirmation: { prompt: "Check {note}?" }, response: { dialog: "Checking." } } },',
  "});",
  "",
  "export const plainBackground = defineIntent({",
  '  id: "plainBackground",',
  '  title: "Plain Background",',
  "  params: {},",
  "  ios: { appIntent: {} },",
  "});",
  "",
  "export const openCheckout = defineIntent({",
  '  id: "openCheckout",',
  '  title: "Open Checkout",',
  "  params: {},",
  "  behavior: { opensAppToForeground: true },",
  "});",
  "",
];

test("background intents get typed params, a handler registry and keep the URL fallback", async () => {
  const swift = await generateSwift(handlerSource);
  const expected = await readFixture("handler-intents.swift", swift);

  assert.equal(swift, expected);
  assert.match(swift, /struct CheckEtaIntentParams: Sendable/);
  assert.match(swift, /let order: ReactNativeAppIntentsEntityParam/);
  assert.match(swift, /let note: String\?/);
  assert.match(swift, /let window__start: Date/);
  assert.match(swift, /static func onCheckEta\(/);
  assert.match(swift, /No native handler registered for checkEta/);
  assert.match(swift, /enqueueReactNativeAppIntentURL\(url\)/);
  assert.doesNotMatch(swift, /OpenCheckoutIntentParams/);
  assert.doesNotMatch(swift, /PlainBackgroundIntentParams/);
  assert.match(swift, /withTaskCancellationHandler/);
  assert.match(swift, /tasks\.cancelWork\(\)/);
  assert.match(
    swift,
    /struct PlainBackgroundIntent[\s\S]*?some IntentResult \{[\s\S]*?return \.result\(\)\n/,
  );
  const perform = swift.slice(swift.indexOf("struct CheckEtaIntent: AppIntent"));
  assert.ok(perform.indexOf("requestConfirmation") < perform.indexOf("HandlerValue()"));
  assert.match(swift, /static let openAppWhenRun = true[\s\S]*return \.result\(\)/);
});
