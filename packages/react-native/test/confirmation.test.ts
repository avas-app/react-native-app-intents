import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import { defineAppIntentsConfig, generateAppIntents } from "../src/codegen/index.js";
import {
  collectTemplatePlaceholders,
  defineIntent,
  normalizeIntentDefinitions,
  p,
  toPositionalFormat,
} from "../src/core/index.js";

test("template helpers parse placeholders and escape literals", () => {
  assert.deepEqual(collectTemplatePlaceholders("Send {amount} to {to.name} ({amount})"), [
    "amount",
    "to.name",
  ]);
  assert.equal(toPositionalFormat("Pay {{50%}} {b} {a}", ["a", "b"]), "Pay {50%%} %2$@ %1$@");
});

test("confirmation prompt placeholders must name real parameters", () => {
  const intent = defineIntent({
    id: "pay",
    title: "Pay",
    params: { amount: p.number({ title: "Amount" }) },
    ios: { appIntent: { confirmation: { prompt: { en: "Pay {amount}?", fr: "Payer {nope} ?" } } } },
  });

  assert.throws(() => normalizeIntentDefinitions([intent]), /unknown parameter "\{nope\}"/);
});

test("confirmation prompt must not be empty", () => {
  const intent = defineIntent({
    id: "pay",
    title: "Pay",
    params: {},
    ios: { appIntent: { confirmation: { prompt: " " } } },
  });

  assert.throws(
    () => normalizeIntentDefinitions([intent]),
    /confirmation\.prompt must not be empty/,
  );
});

const SOURCE = [
  'import { defineIntent, p } from "../../src/core/index.js";',
  "export const pay = defineIntent({",
  '  id: "pay",',
  '  title: "Pay",',
  "  params: {",
  '    amount: p.number({ title: "Amount" }),',
  '    note: p.string({ title: "Note", optional: true }),',
  "  },",
  "  ios: { appIntent: { confirmation: { prompt: PROMPT } } },",
  "  android: { appFunction: true },",
  "});",
  "",
].join("\n");

async function generate(prompt: string, extraLocale: boolean) {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const cwd = await mkdtemp(join(repoRoot, ".tmp-confirm-"));

  try {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src/pay.intents.ts"),
      SOURCE.replace(
        "../../src/core/index.js",
        resolve(import.meta.dirname, "../src/core/index.js"),
      ).replace("PROMPT", prompt),
      "utf8",
    );
    const config = defineAppIntentsConfig({
      intents: ["src/**/*.intents.ts"],
      scheme: "example",
      ios: { output: "ios/GeneratedAppIntents.swift" },
      ...(extraLocale ? { localization: { defaultLocale: "en", locales: ["en", "fr"] } } : {}),
    } as never);
    const result = await generateAppIntents(config, { cwd });
    const swift = await readFile(join(cwd, "ios/GeneratedAppIntents.swift"), "utf8");
    const strings = extraLocale
      ? await readFile(join(cwd, "ios/fr.lproj/AppIntents.strings"), "utf8")
      : "";

    return { result, strings, swift };
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

test("requestConfirmation is the first statement of perform() and uses the format helper", async () => {
  const { swift } = await generate('"Pay {amount} ({note})?"', false);
  const body = swift.slice(swift.indexOf("func perform()"));
  const firstStatement = body.split("\n")[1];

  assert.match(
    firstStatement ?? "",
    /^\s+try await requestConfirmation\(result: \.result\(dialog:/,
  );
  assert.match(firstStatement ?? "", /"Pay %1\$@ \(%2\$@\)\?"/);
  assert.match(firstStatement ?? "", /\[String\(amount\), \(note\.map \{ \$0 \} \?\? ""\)\]/);
  assert.ok(
    body.indexOf("requestConfirmation") < body.indexOf("enqueueReactNativeAppIntentURL(url)"),
  );
  assert.match(swift, /private func reactNativeAppIntentsFormat\(/);
});

test("localized confirmation prompts land in the strings table as positional formats", async () => {
  const { result, strings, swift } = await generate(
    '{ en: "Pay {amount}?", fr: "Payer {amount} ?" }',
    true,
  );

  assert.match(
    swift,
    /LocalizedStringResource\("intent\.pay\.confirmation", defaultValue: "Pay %1\$@\?", table: "AppIntents"\)/,
  );
  assert.match(strings, /"intent\.pay\.confirmation" = "Payer %1\$@ \?";/);
  assert.ok(result.diagnostics?.some((d) => d.includes("confirmation is iOS-only")));
});
