import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resourcePolicySchema, type DriverInfo } from "../../shared/contracts.ts";
import { agentSessionDriver } from "./agent-session.ts";
import { genericDriver } from "./generic.ts";
import { gitBranchDriver } from "./git-branch.ts";
import type { ResourceDriver } from "./types.ts";

interface RegisteredEntry {
  driver: ResourceDriver;
  external: boolean;
}

export class DriverRegistry {
  private readonly entries = new Map<string, RegisteredEntry>();

  constructor(initialDrivers: readonly ResourceDriver[] = [genericDriver, gitBranchDriver, agentSessionDriver]) {
    for (const driver of initialDrivers) {
      this.register(driver, false);
    }
  }

  register(driver: ResourceDriver, external = false) {
    if (!driver?.type || typeof driver.type !== "string") {
      throw new Error("Resource driver must declare a non-empty `type`.");
    }
    resourcePolicySchema.parse(driver.defaultPolicy);
    this.entries.set(driver.type, { driver, external });
  }

  get(type: string): ResourceDriver | null {
    return this.entries.get(type)?.driver ?? null;
  }

  require(type: string): ResourceDriver {
    const found = this.entries.get(type)?.driver;
    if (!found) throw new Error(`未注册的资源类型插件：${type}`);
    return found;
  }

  listInfo(): DriverInfo[] {
    return [...this.entries.values()].map(({ driver, external }) => ({
      type: driver.type,
      label: driver.label,
      description: driver.description,
      external,
      defaultPolicy: driver.defaultPolicy,
    }));
  }

  /** Dynamically loads external custom ResourceDriver plugins (`export default { type, label, defaultPolicy, ... }`) from `~/.paseo/mission/drivers/*.mjs`. */
  async loadExternalDirectory(dirPath: string): Promise<{ loaded: string[]; errors: string[] }> {
    const loaded: string[] = [];
    const errors: string[] = [];
    let files: string[];
    try {
      files = (await readdir(dirPath)).filter((name) => /\.(mjs|js)$/.test(name) && !name.startsWith(".")).sort();
    } catch {
      return { loaded, errors };
    }

    for (const file of files) {
      const fullPath = join(dirPath, file);
      try {
        const mod = (await import(`${pathToFileURL(fullPath).href}?t=${Date.now()}`)) as { default?: unknown };
        const candidate = mod.default as ResourceDriver | undefined;
        if (!candidate || typeof candidate !== "object" || typeof candidate.type !== "string" || typeof candidate.label !== "string") {
          throw new Error("Default export must be a ResourceDriver object with `type`, `label`, and `defaultPolicy`.");
        }
        this.register(candidate, true);
        loaded.push(candidate.type);
      } catch (err) {
        errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { loaded, errors };
  }
}
