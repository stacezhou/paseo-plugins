import type { PluginClientContext, PluginOpenScreenInput } from "@getpaseo/plugin/client";

/** One fleet page across installations keeps Paseo from adding a second host picker. */
export class FleetScreen {
  private entries = new Map<symbol, { mount: () => () => void; open: PluginClientContext["openScreen"] }>();
  private active: symbol | null = null;
  private unmount: (() => void) | null = null;

  register(mount: () => () => void, open: PluginClientContext["openScreen"]): () => void {
    const token = Symbol();
    this.entries.set(token, { mount, open });
    if (!this.active) this.activate(token);
    return () => {
      if (!this.entries.delete(token) || this.active !== token) return;
      this.unmount?.();
      this.active = null;
      this.unmount = null;
      const next = this.entries.keys().next().value;
      if (next) this.activate(next);
    };
  }

  open(input: PluginOpenScreenInput): void {
    const entry = this.active ? this.entries.get(this.active) : undefined;
    if (!entry) throw new Error("目标页面尚未就绪。");
    entry.open(input);
  }

  private activate(token: symbol): void {
    this.unmount = this.entries.get(token)!.mount();
    this.active = token;
  }
}

const SCREEN = Symbol.for("paseo-issue.fleet-screen.v1");
const shared = globalThis as unknown as Record<symbol, FleetScreen | undefined>;
export const fleetScreen = shared[SCREEN] ?? (shared[SCREEN] = new FleetScreen());
