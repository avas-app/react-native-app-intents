import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import type { ConfigContext } from "@expo/config";

type EvalConfig = (configFile: string, request: ConfigContext | null) => { config: unknown };

// @expo/config has no public evalConfig, and its exports map (SDK 56+) blocks the deep import.
export function loadEvalConfig(
  packageName = "@expo/config",
  fromUrl: string = import.meta.url,
): EvalConfig {
  const require = createRequire(fromUrl);
  let packageJsonPath: string;

  try {
    packageJsonPath = require.resolve(`${packageName}/package.json`);
  } catch {
    throw new Error(
      `react-native-app-intents' Expo plugin needs ${packageName}. Install expo (SDK 55 or later) in your app.`,
    );
  }

  const evalConfigPath = join(dirname(packageJsonPath), "build", "evalConfig.js");
  let evalConfig: unknown;

  try {
    ({ evalConfig } = require(evalConfigPath) as { evalConfig?: unknown });
  } catch (error) {
    throw new Error(
      `Could not load evalConfig from ${packageName}@${readVersion(require, packageJsonPath)} at ${evalConfigPath}.`,
      { cause: error },
    );
  }

  if (typeof evalConfig !== "function") {
    throw new Error(
      `${packageName}@${readVersion(require, packageJsonPath)} does not export evalConfig from ${evalConfigPath}.`,
    );
  }

  return evalConfig as EvalConfig;
}

function readVersion(require: NodeJS.Require, packageJsonPath: string): string {
  try {
    return (require(packageJsonPath) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}
