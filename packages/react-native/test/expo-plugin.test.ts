import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import { defineAppIntentsConfig, generateAppIntents } from "../src/codegen/index.js";

import {
  applyAndroidExpoSchemeFilters,
  applyEntitlementsAppIntentsConfig,
  applyInfoPlistAppIntentsConfig,
  patchSwiftAppDelegate,
  resolveExpoAppIntentsPluginOptions,
  resolveExpoCodegenConfig,
  withAppIntents,
} from "../src/expo-plugin/index.js";
import { loadEvalConfig } from "../src/expo-plugin/eval-config.js";

test("withAppIntents appends a plugin tuple", () => {
  const config = withAppIntents(
    { name: "example-app" },
    { intents: ["src/**/*.intents.ts"], scheme: "example" },
  );

  assert.deepEqual(config.plugins, [
    ["@avasapp/react-native-app-intents", { intents: ["src/**/*.intents.ts"], scheme: "example" }],
  ]);
});

test("patchSwiftAppDelegate injects quick action forwarding idempotently", () => {
  const source = [
    "import Expo",
    "import UIKit",
    "",
    "@UIApplicationMain",
    "class AppDelegate: ExpoAppDelegate {",
    "  func application(",
    "    _ application: UIApplication,",
    "    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil",
    "  ) -> Bool {",
    "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
    "  }",
    "}",
    "",
  ].join("\n");

  const patched = patchSwiftAppDelegate(source);

  assert.match(patched, /import ReactNativeAppIntents/);
  assert.match(patched, /launchOptions\?\[\.shortcutItem\] as\? UIApplicationShortcutItem/);
  assert.match(patched, /performActionFor shortcutItem: UIApplicationShortcutItem/);
  assert.equal(patchSwiftAppDelegate(patched), patched);
});

test("patchSwiftAppDelegate keeps Expo quick action handlers in AppDelegate", () => {
  const source = [
    "internal import Expo",
    "import React",
    "import ReactAppDependencyProvider",
    "",
    "@main",
    "class AppDelegate: ExpoAppDelegate {",
    "  var window: UIWindow?",
    "",
    "  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?",
    "  var reactNativeFactory: RCTReactNativeFactory?",
    "",
    "  public override func application(",
    "    _ application: UIApplication,",
    "    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil",
    "  ) -> Bool {",
    "    let delegate = ReactNativeDelegate()",
    "    let factory = ExpoReactNativeFactory(delegate: delegate)",
    "    delegate.dependencyProvider = RCTAppDependencyProvider()",
    "",
    "    reactNativeDelegate = delegate",
    "    reactNativeFactory = factory",
    "",
    "    window = UIWindow(frame: UIScreen.main.bounds)",
    "    factory.startReactNative(",
    '      withModuleName: "main",',
    "      in: window,",
    "      launchOptions: launchOptions)",
    "",
    "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
    "  }",
    "}",
    "",
    "class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {",
    "  override func sourceURL(for bridge: RCTBridge) -> URL? {",
    "    bridge.bundleURL ?? bundleURL()",
    "  }",
    "",
    "  override func bundleURL() -> URL? {",
    "    #if DEBUG",
    '    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry")',
    "    #else",
    '    return Bundle.main.url(forResource: "main", withExtension: "jsbundle")',
    "    #endif",
    "  }",
    "}",
    "",
  ].join("\n");

  const output = patchSwiftAppDelegate(source);

  assert.equal(output.match(/import ReactNativeAppIntents/g)?.length, 1);
  assert.match(
    output,
    /if let shortcutItem = launchOptions\?\[\.shortcutItem\] as\? UIApplicationShortcutItem/,
  );
  assert.match(
    output,
    /class AppDelegate[\s\S]*performActionFor shortcutItem: UIApplicationShortcutItem/,
  );
  assert.match(output, /class AppDelegate[\s\S]*private func handleShortcutItem\(/);
  assert.doesNotMatch(output, /class ReactNativeDelegate[\s\S]*private func handleShortcutItem\(/);
  assert.match(
    output,
    /class AppDelegate[\s\S]*private func handleShortcutItem\([\s\S]*class ReactNativeDelegate:/,
  );
});

test("Expo config helpers patch Info.plist and entitlements", () => {
  const options = defineAppIntentsConfig({
    intents: ["src/**/*.intents.ts"],
    scheme: "expoexample",
    ios: {
      output: "ios/AppIntents/GeneratedAppIntents.swift",
      appGroupIdentifier: "group.dev.expo.example",
      siriUsageDescription: "Used to let Siri run app actions.",
    },
  });

  const infoPlist = applyInfoPlistAppIntentsConfig({}, options);
  const entitlements = applyEntitlementsAppIntentsConfig({}, options);

  assert.deepEqual(infoPlist.CFBundleURLTypes, [
    {
      CFBundleURLSchemes: ["expoexample"],
    },
  ]);
  assert.equal(infoPlist.ReactNativeAppIntentsAppGroupIdentifier, "group.dev.expo.example");
  assert.equal(infoPlist.NSSiriUsageDescription, "Used to let Siri run app actions.");
  assert.deepEqual(entitlements["com.apple.security.application-groups"], [
    "group.dev.expo.example",
  ]);
});

test("Expo config helpers preserve existing URL type metadata", () => {
  const options = defineAppIntentsConfig({
    intents: ["src/**/*.intents.ts"],
    scheme: "avas-app",
  });
  const existingInfoPlist = {
    CFBundleURLTypes: [
      {
        CFBundleURLName: "com.example.avas",
        CFBundleTypeRole: "Editor",
        CFBundleURLSchemes: ["avas-app", "exp+avas-app"],
      },
      {
        CFBundleURLName: "com.example.other",
        CFBundleURLSchemes: ["other"],
      },
    ],
  } as Parameters<typeof applyInfoPlistAppIntentsConfig>[0];
  const infoPlist = applyInfoPlistAppIntentsConfig(existingInfoPlist, options);

  assert.deepEqual(infoPlist.CFBundleURLTypes, [
    {
      CFBundleURLName: "com.example.avas",
      CFBundleTypeRole: "Editor",
      CFBundleURLSchemes: ["avas-app", "exp+avas-app"],
    },
    {
      CFBundleURLName: "com.example.other",
      CFBundleURLSchemes: ["other"],
    },
  ]);
});

test("Expo Android scheme helper restores generic scheme filters", () => {
  const manifest = [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    "  <application>",
    '    <activity android:name=".MainActivity" android:launchMode="singleTask">',
    "      <intent-filter>",
    '        <action android:name="android.intent.action.MAIN" />',
    '        <category android:name="android.intent.category.LAUNCHER" />',
    "      </intent-filter>",
    "      <intent-filter>",
    '        <action android:name="android.intent.action.VIEW" />',
    '        <category android:name="android.intent.category.DEFAULT" />',
    '        <category android:name="android.intent.category.BROWSABLE" />',
    '        <data android:scheme="avas-app" android:host="app-intents" />',
    "      </intent-filter>",
    "    </activity>",
    "  </application>",
    "</manifest>",
    "",
  ].join("\n");

  const output = applyAndroidExpoSchemeFilters(manifest, ["avas-app", "exp+avas-app"]);

  assert.match(output, /android:scheme="avas-app" android:host="app-intents"/);
  assert.match(output, /<data android:scheme="avas-app" \/>/);
  assert.match(output, /<data android:scheme="exp\+avas-app" \/>/);
  assert.equal(applyAndroidExpoSchemeFilters(output, ["avas-app", "exp+avas-app"]), output);
});

test("expo plugin auto-loads app-intents.config.ts by default", async () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const cwd = await mkdtemp(join(repoRoot, ".tmp-expo-config-"));

  try {
    await writeFile(
      join(cwd, "app-intents.config.ts"),
      [
        'const intents: string[] = ["src/**/*.intents.ts"];',
        "",
        "export default {",
        "  intents,",
        '  scheme: "expoexample",',
        "  ios: {",
        '    output: "ios/ExpoExample/AppIntents.swift",',
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );

    const options = await resolveExpoAppIntentsPluginOptions(undefined, cwd);

    assert.deepEqual(options.intents, ["src/**/*.intents.ts"]);
    assert.equal(options.scheme, "expoexample");
    assert.equal(options.ios?.output, "ios/ExpoExample/AppIntents.swift");
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

test("expo plugin supports configPath with inline overrides", async () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const cwd = await mkdtemp(join(repoRoot, ".tmp-expo-config-path-"));

  try {
    await mkdir(join(cwd, "config"), { recursive: true });
    await writeFile(
      join(cwd, "config/app-intents.config.ts"),
      [
        "export default {",
        '  intents: "src/**/*.intents.ts",',
        '  scheme: "fromfile",',
        "  ios: {",
        '    output: "ios/FromFile.swift",',
        '    siriUsageDescription: "From file.",',
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );

    const options = await resolveExpoAppIntentsPluginOptions(
      {
        configPath: "config/app-intents.config.ts",
        scheme: "fromplugin",
        ios: { output: "ios/FromPlugin.swift" },
      },
      cwd,
    );

    assert.deepEqual(options.intents, ["src/**/*.intents.ts"]);
    assert.equal(options.scheme, "fromplugin");
    assert.equal(options.ios?.output, "ios/FromPlugin.swift");
    assert.equal(options.ios?.siriUsageDescription, "From file.");
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

for (const packageName of ["@expo/config", "@expo/config-58"]) {
  test(`loadEvalConfig evaluates a TypeScript config with ${packageName}`, async () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const cwd = await mkdtemp(join(repoRoot, ".tmp-expo-eval-config-"));

    try {
      const configFile = join(cwd, "app-intents.config.ts");
      await writeFile(
        configFile,
        'export default ({ config }: { config: object }) => ({ ...config, scheme: "evaluated" });\n',
        "utf8",
      );

      const evalConfig = loadEvalConfig(packageName);
      const { config } = evalConfig(configFile, {
        projectRoot: cwd,
        staticConfigPath: null,
        packageJsonPath: null,
        config: { name: "example-app" },
      });

      assert.deepEqual(config, { name: "example-app", scheme: "evaluated" });
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  });
}

test("loadEvalConfig names the missing package", () => {
  assert.throws(
    () => loadEvalConfig("@expo/config-missing"),
    /needs @expo\/config-missing\. Install expo/,
  );
});

test("expo plugin preserves configured native output paths", () => {
  const options = defineAppIntentsConfig({
    intents: ["src/**/*.intents.ts"],
    scheme: "expoexample",
    ios: {
      output: "ios/Generated/ExpoAppIntents.swift",
      appGroupIdentifier: "group.dev.expo.example",
    },
    android: {
      manifest: "android/custom/AndroidManifest.xml",
      packageName: "dev.expo.example.config",
      shortcutsOutput: "android/custom/res/xml/expo_shortcuts.xml",
      shortcutsStringsOutput: "android/custom/res/values/expo_shortcuts_strings.xml",
    },
  });

  const iosConfig = resolveExpoCodegenConfig(
    {
      name: "expo-app",
      slug: "expo-app",
      ios: { bundleIdentifier: "dev.expo.example" },
    },
    options,
    "/tmp/expo-app",
    "ios",
    "ExpoApp",
  );
  const androidConfig = resolveExpoCodegenConfig(
    {
      name: "expo-app",
      slug: "expo-app",
      android: { package: "dev.expo.example" },
    },
    options,
    "/tmp/expo-app",
    "android",
  );

  assert.equal(iosConfig.ios?.output, "ios/Generated/ExpoAppIntents.swift");
  assert.equal(iosConfig.ios?.bundleIdentifier, "dev.expo.example");
  assert.equal(androidConfig.android?.manifest, "android/custom/AndroidManifest.xml");
  assert.equal(androidConfig.android?.shortcutsOutput, "android/custom/res/xml/expo_shortcuts.xml");
  assert.equal(
    androidConfig.android?.shortcutsStringsOutput,
    "android/custom/res/values/expo_shortcuts_strings.xml",
  );
  assert.equal(androidConfig.android?.packageName, "dev.expo.example.config");
});

test("expo plugin config drives codegen on expo-style paths", async () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const cwd = await mkdtemp(join(repoRoot, ".tmp-expo-"));

  try {
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(cwd, "android/app/src/main"), { recursive: true });
    await writeFile(
      join(cwd, "src/orders.intents.ts"),
      [
        'import { defineIntent, p } from "@avasapp/react-native-app-intents";',
        "",
        "export const openOrder = defineIntent({",
        '  id: "openOrder",',
        '  title: "Open Order",',
        '  phrases: ["Open order ${orderNumber} in ${.applicationName}"],',
        "  params: {",
        '    orderNumber: p.string({ default: "1234" }),',
        "  },",
        "  surfaces: {",
        "    appShortcut: true,",
        "  },",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(cwd, "android/app/src/main/AndroidManifest.xml"),
      [
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
        "  <application>",
        '    <activity android:name=".MainActivity">',
        "    </activity>",
        "  </application>",
        "</manifest>",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = withAppIntents(
      { name: "expo-app" },
      {
        intents: ["src/**/*.intents.ts"],
        scheme: "expoexample",
        ios: { output: "ios/Generated/ExpoAppIntents.swift" },
        android: {
          manifest: "android/app/src/main/AndroidManifest.xml",
          packageName: "dev.expo.example",
          shortcutsOutput: "android/app/src/main/res/xml/expo_shortcuts.xml",
        },
        types: { output: "src/generated/app-intents.d.ts" },
      },
    );
    const pluginEntry = config.plugins?.[0];

    assert.ok(Array.isArray(pluginEntry));

    const result = await generateAppIntents(
      defineAppIntentsConfig(pluginEntry?.[1] as Parameters<typeof defineAppIntentsConfig>[0]),
      { cwd },
    );

    await access(join(cwd, "ios/Generated/ExpoAppIntents.swift"));
    await access(join(cwd, "android/app/src/main/res/values/expo_shortcuts_strings.xml"));
    const generatedTypes = await readFile(join(cwd, "src/generated/app-intents.d.ts"), "utf8");
    const generatedManifest = await readFile(
      join(cwd, "android/app/src/main/AndroidManifest.xml"),
      "utf8",
    );

    assert.equal(result.artifacts.length, 4);
    assert.match(generatedTypes, /GeneratedAppIntentEvent/);
    assert.match(generatedManifest, /android:launchMode="singleTask"/);
    assert.match(generatedManifest, /android:scheme="expoexample"/);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

test("AppFunctions Gradle helpers add KSP and deps once", async () => {
  const {
    applyAppFunctionsAppGradle,
    applyAppFunctionsGradleProperties,
    applyAppFunctionsProjectGradle,
    isReactNativeBelowAppFunctionsMinimum,
  } = await import("../src/expo-plugin/index.js");
  const root = 'buildscript {\n    dependencies {\n        classpath("a:b:1")\n    }\n}\n';
  const app =
    'apply plugin: "com.android.application"\napply plugin: "com.facebook.react"\n\ndependencies {\n    implementation("x:y:1")\n}\n';

  const rootOut = applyAppFunctionsProjectGradle(root);
  assert.match(rootOut, /com\.google\.devtools\.ksp\.gradle\.plugin:/);
  assert.equal(applyAppFunctionsProjectGradle(rootOut), rootOut);

  const appOut = applyAppFunctionsAppGradle(app);
  assert.match(appOut, /apply plugin: "com\.google\.devtools\.ksp"/);
  assert.match(appOut, /implementation\("androidx\.appfunctions:appfunctions:1\.0\.0"\)/);
  assert.match(appOut, /ksp\("androidx\.appfunctions:appfunctions-compiler:1\.0\.0"\)/);
  assert.equal(applyAppFunctionsAppGradle(appOut), appOut);

  const props = applyAppFunctionsGradleProperties([
    { type: "property", key: "android.compileSdkVersion", value: "36" },
  ]);
  assert.deepEqual(props, [{ type: "property", key: "android.compileSdkVersion", value: "37" }]);
  assert.equal(applyAppFunctionsGradleProperties(props).length, 1);

  assert.equal(isReactNativeBelowAppFunctionsMinimum("0.85.3"), true);
  assert.equal(isReactNativeBelowAppFunctionsMinimum("0.88.1"), false);
  assert.equal(isReactNativeBelowAppFunctionsMinimum(undefined), false);
  assert.equal(isReactNativeBelowAppFunctionsMinimum("^0.85.3"), true);
});

test("AppFunctions Gradle edits stay fast on pathological input", async () => {
  const {
    applyAppFunctionsAppGradle,
    applyAppFunctionsProjectGradle,
    isReactNativeBelowAppFunctionsMinimum: belowMinimum,
  } = await import("../src/expo-plugin/index.js");
  const started = Date.now();

  assert.throws(() => applyAppFunctionsProjectGradle("buildscript{{".repeat(50_000)));
  assert.throws(() =>
    applyAppFunctionsProjectGradle(`buildscript{{${"dependencies{{".repeat(50_000)}`),
  );
  assert.throws(() => applyAppFunctionsAppGradle("a/*".repeat(50_000)));
  assert.equal(belowMinimum("9".repeat(50_000)), false);
  assert.ok(Date.now() - started < 1000);
});

test("AppFunctions app Gradle detects the KSP plugin by an apply line, not a comment", async () => {
  const { applyAppFunctionsAppGradle } = await import("../src/expo-plugin/index.js");
  const applyLine = /^apply plugin: "com\.google\.devtools\.ksp"$/gm;
  const strip = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const countApply = (source: string) => strip(source).match(applyLine)?.length ?? 0;
  const deps = "\ndependencies {\n}\n";

  const commented =
    '// apply plugin: "com.google.devtools.ksp"\napply plugin: "com.android.application"\n' + deps;
  assert.equal(countApply(applyAppFunctionsAppGradle(commented)), 1);

  const blockCommented =
    '/*\napply plugin: "com.google.devtools.ksp"\n*/\napply plugin: "com.android.application"\n' +
    deps;
  assert.equal(countApply(applyAppFunctionsAppGradle(blockCommented)), 1);

  const applyAlready = 'apply plugin: "com.google.devtools.ksp"\n' + deps;
  assert.equal(countApply(applyAppFunctionsAppGradle(applyAlready)), 1);

  for (const alreadyApplied of [
    'plugins {\n  id("com.google.devtools.ksp")\n}\n' + deps,
    "plugins {\n  id 'com.google.devtools.ksp'\n}\n" + deps,
    'apply plugin: "com.android.application"\nid "com.google.devtools.ksp"\n' + deps,
  ]) {
    assert.equal(
      countApply(applyAppFunctionsAppGradle(alreadyApplied)),
      0,
      `should not add an apply plugin line for: ${alreadyApplied}`,
    );
  }
});

test("Expo plugin leaves Gradle files alone without android.appFunctions", async () => {
  const { default: plugin } = await import("../src/expo-plugin/index.js");
  const config = plugin(
    { name: "x", slug: "x" } as never,
    { intents: ["src/**/*.intents.ts"], scheme: "x" } as never,
  ) as { mods?: { android?: Record<string, (c: any) => Promise<any>> } };
  const mods = config.mods?.android ?? {};
  const rootSrc = "buildscript {\n    dependencies {\n    }\n}\n";

  for (const [name, source] of [
    ["projectBuildGradle", rootSrc],
    ["appBuildGradle", 'apply plugin: "a"\ndependencies {\n}\n'],
  ] as const) {
    const mod = mods[name];
    assert.ok(mod, `${name} mod registered`);
    const result = await mod({
      modRequest: { projectRoot: process.cwd() },
      modResults: { contents: source },
    });
    assert.equal(result.modResults.contents, source);
  }
});
