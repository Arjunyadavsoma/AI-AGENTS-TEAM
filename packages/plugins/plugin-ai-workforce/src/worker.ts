import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";

const PLUGIN_NAME = "ai-workforce";
const HEALTH_MESSAGE = "AI Workforce Platform foundation ready (phase 2)";

/**
 * Phase 2 worker: lifecycle shell only. Configuration, data-classification
 * policy and database foundations are exported from this package for the
 * later phases to wire into host services; this worker registers no tools,
 * apps or jobs yet, matching the manifest's empty capability list.
 */
const plugin = definePlugin({
  /**
   * Called when the host starts the plugin worker.
   */
  async setup(ctx) {
    ctx.logger.info(`${PLUGIN_NAME} plugin setup complete (phase 2 foundation)`);
  },

  /**
   * Called by the host health probe endpoint.
   */
  async onHealth() {
    return { status: "ok", message: HEALTH_MESSAGE };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
