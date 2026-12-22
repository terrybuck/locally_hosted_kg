import { pathToFileURL } from "node:url";
import {
  formatMinuteKey,
  matchesCron,
  resolveBackupScheduleConfig,
} from "./backup-scheduler.js";
import {
  resolvePrBackupConfig,
  runPrBackupPass,
  type PrBackupPassSummary,
} from "./github-pr-backup.js";

const DEFAULT_TICK_MS = 15_000;

function logPassSummary(summary: PrBackupPassSummary): void {
  console.log(
    `[kg-backup] Pass complete: total=${summary.total} created=${summary.created} updated=${summary.updated} up_to_date=${summary.up_to_date} conflicts=${summary.conflicts} errors=${summary.errors}`,
  );
  for (const r of summary.results) {
    if (r.status === "pr_created" || r.status === "pr_updated") {
      console.log(`[kg-backup]   ${r.graph} -> ${r.repo} (${r.status} #${r.pr_number}: ${r.pr_url})`);
    } else if (r.status === "skipped_conflict" || r.status === "error") {
      console.error(`[kg-backup]   ${r.graph} -> ${r.repo} (${r.status}): ${r.message}`);
    }
  }
}

export async function startPrBackupSidecar(args: string[] = process.argv.slice(2)): Promise<void> {
  const once = args.includes("--once");
  const cfg = resolvePrBackupConfig(process.env);
  const scheduleCfg = resolveBackupScheduleConfig(process.env);

  if (once) {
    const summary = await runPrBackupPass(cfg);
    logPassSummary(summary);
    if (summary.errors > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (!scheduleCfg.enabled || !scheduleCfg.schedule) {
    console.log("[kg-backup] KG_BACKUP_CRON is disabled; exiting.");
    return;
  }

  const runOnStart = process.env.KG_BACKUP_RUN_ON_START === "true";
  console.log(
    `[kg-backup] Sidecar started (kg=${cfg.kgUrl}, cron="${scheduleCfg.expression}", repos=${cfg.mappings.length}, run_on_start=${runOnStart})`,
  );

  let running = false;
  let lastMinuteKey = "";

  const execute = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runPrBackupPass(cfg);
      logPassSummary(summary);
    } catch (err) {
      console.error("[kg-backup] Backup pass failed:", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };

  if (runOnStart) {
    await execute();
  }

  const schedule = scheduleCfg.schedule;
  const timer = setInterval(() => {
    const now = new Date();
    const key = formatMinuteKey(now);
    if (running || key === lastMinuteKey || !matchesCron(schedule, now)) {
      return;
    }
    lastMinuteKey = key;
    void execute();
  }, DEFAULT_TICK_MS);

  const shutdown = () => {
    console.log("[kg-backup] Shutting down...");
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startPrBackupSidecar().catch((err) => {
    console.error("[kg-backup] Fatal error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
