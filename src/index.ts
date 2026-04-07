#!/usr/bin/env node

// Suppress the experimental warning for node:sqlite
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && w.message.includes("SQLite")) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

// ─── DB Setup ────────────────────────────────────────────────────────────────

function getDbPath(): string {
  const envPath = process.env.TEMPORAL_MCP_DB_PATH;
  if (envPath) {
    return envPath.startsWith("~")
      ? path.join(os.homedir(), envPath.slice(1))
      : envPath;
  }
  return path.join(os.homedir(), ".temporal-mcp", "history.db");
}

function initDb(): DatabaseSync {
  const dbPath = getDbPath();
  const dbDir = path.dirname(dbPath);

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE IF NOT EXISTS task_records (
      id          TEXT PRIMARY KEY,
      task_type   TEXT NOT NULL,
      complexity  TEXT NOT NULL DEFAULT 'medium',
      duration_s  REAL NOT NULL,
      metadata    TEXT,
      recorded_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_task_type_complexity ON task_records(task_type, complexity);
    CREATE INDEX IF NOT EXISTS idx_recorded_at ON task_records(recorded_at);
  `);

  return db;
}

const db = initDb();

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Complexity = "low" | "medium" | "high";
type TimeUnit = "seconds" | "minutes" | "hours";
type TimeFormat = "iso8601" | "unix" | "human";

const COMPLEXITY_DEFAULTS_SECONDS: Record<Complexity, number> = {
  low: 60,
  medium: 300,
  high: 1200,
};

function toSeconds(value: number, unit: TimeUnit): number {
  switch (unit) {
    case "seconds":
      return value;
    case "minutes":
      return value * 60;
    case "hours":
      return value * 3600;
  }
}

function fromSeconds(value: number, unit: TimeUnit): number {
  switch (unit) {
    case "seconds":
      return value;
    case "minutes":
      return value / 60;
    case "hours":
      return value / 3600;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function average(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function isValidComplexity(c: string): c is Complexity {
  return ["low", "medium", "high"].includes(c);
}

function isValidTimeUnit(u: string): u is TimeUnit {
  return ["seconds", "minutes", "hours"].includes(u);
}

function isValidFormat(f: string): f is TimeFormat {
  return ["iso8601", "unix", "human"].includes(f);
}

function generateRecordId(): string {
  const now = new Date();
  const datePart = now
    .toISOString()
    .replace(/[-:T]/g, "")
    .slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `rec_${datePart}_${rand}`;
}

// ─── Tool: get_current_time ───────────────────────────────────────────────────

function getCurrentTime(
  timezone?: string | null,
  format: TimeFormat = "iso8601"
): object {
  let resolvedTz: string;

  if (timezone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
      resolvedTz = timezone;
    } catch {
      return {
        error: `Invalid timezone: ${timezone}`,
        suggestion:
          'Use a valid IANA timezone string such as "UTC", "Asia/Taipei", or "America/New_York".',
      };
    }
  } else {
    resolvedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  let now: Date;
  try {
    now = new Date();
    if (isNaN(now.getTime())) {
      return { error: "System clock unavailable" };
    }
  } catch {
    return { error: "System clock unavailable" };
  }

  const unixTimestamp = Math.floor(now.getTime() / 1000);

  // Compute UTC offset for the given timezone
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTz,
    timeZoneName: "shortOffset",
  });
  const parts = formatter.formatToParts(now);
  const tzNamePart = parts.find((p) => p.type === "timeZoneName");
  const tzNameRaw = tzNamePart?.value ?? "GMT";

  let utcOffset = "+00:00";
  const offsetMatch = tzNameRaw.match(/GMT([+-]\d+(?::\d+)?)?/);
  if (offsetMatch && offsetMatch[1]) {
    const raw = offsetMatch[1];
    const [hourStr, minStr = "00"] = raw.split(":");
    const h = parseInt(hourStr, 10);
    const m = parseInt(minStr, 10);
    const sign = h >= 0 ? "+" : "-";
    utcOffset = `${sign}${String(Math.abs(h)).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  let datetimeStr: string | number;

  if (format === "unix") {
    datetimeStr = unixTimestamp;
  } else if (format === "human") {
    datetimeStr = new Intl.DateTimeFormat("en-US", {
      timeZone: resolvedTz,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(now);
  } else {
    // iso8601
    const localFormatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: resolvedTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const timeFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: resolvedTz,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const datePart = localFormatter.format(now);
    const rawTime = timeFormatter.format(now);
    // Normalize "24:xx:xx" edge case to "00:xx:xx"
    const timePart = rawTime.replace(/^24/, "00");
    datetimeStr = `${datePart}T${timePart}${utcOffset}`;
  }

  return {
    datetime: datetimeStr,
    timezone: resolvedTz,
    unix_timestamp: unixTimestamp,
    utc_offset: utcOffset,
  };
}

// ─── Tool: estimate_task_duration ────────────────────────────────────────────

function estimateTaskDuration(
  taskType: string,
  complexity: Complexity = "medium",
  unit: TimeUnit = "minutes"
): object {
  if (!taskType || taskType.trim() === "") {
    return { error: "task_type is required" };
  }

  const rows = db
    .prepare(
      `SELECT duration_s FROM task_records WHERE task_type = ? AND complexity = ? ORDER BY recorded_at DESC`
    )
    .all(taskType.trim(), complexity) as { duration_s: number }[];

  const durations = rows.map((r) => r.duration_s);
  const sampleCount = durations.length;

  let estimatedSeconds: number;
  let confidence: "high" | "medium" | "low";
  let dataSource: "historical" | "default";
  let note: string;

  if (sampleCount >= 5) {
    estimatedSeconds = median(durations);
    confidence = "high";
    dataSource = "historical";
    const medianMin = (median(durations) / 60).toFixed(1);
    const sorted = [...durations].sort((a, b) => a - b);
    const p90Idx = Math.min(Math.floor(sampleCount * 0.9), sampleCount - 1);
    const p90Min = (sorted[p90Idx] / 60).toFixed(1);
    note = `Based on ${sampleCount} historical records. Median: ${medianMin} min, P90: ${p90Min} min.`;
  } else if (sampleCount >= 1) {
    estimatedSeconds = average(durations);
    confidence = "medium";
    dataSource = "historical";
    const avgMin = (estimatedSeconds / 60).toFixed(1);
    note = `Based on ${sampleCount} historical record(s). Average: ${avgMin} min. More records needed for higher confidence.`;
  } else {
    estimatedSeconds = COMPLEXITY_DEFAULTS_SECONDS[complexity];
    confidence = "low";
    dataSource = "default";
    note = `No historical records found for task_type "${taskType.trim()}" with complexity "${complexity}". Using default estimate. Record completions to improve accuracy.`;
  }

  const estimatedDuration = fromSeconds(estimatedSeconds, unit);

  return {
    task_type: taskType.trim(),
    complexity,
    estimated_duration: Math.round(estimatedDuration * 100) / 100,
    unit,
    confidence,
    data_source: dataSource,
    sample_count: sampleCount,
    note,
  };
}

// ─── Tool: record_task_completion ────────────────────────────────────────────

function recordTaskCompletion(
  taskType: string,
  actualDuration: number,
  complexity: Complexity = "medium",
  durationUnit: TimeUnit = "minutes",
  metadata?: Record<string, unknown>
): object {
  if (!taskType || taskType.trim() === "") {
    return { error: "task_type is required" };
  }

  if (typeof actualDuration !== "number" || actualDuration <= 0) {
    return { error: "actual_duration must be positive" };
  }

  const durationSeconds = toSeconds(actualDuration, durationUnit);
  const MAX_SECONDS = 72 * 3600;
  let warning: string | undefined;
  if (durationSeconds > MAX_SECONDS) {
    warning = "Unusually long duration recorded. Please verify.";
  }

  const id = generateRecordId();
  const recordedAt = Math.floor(Date.now() / 1000);
  const metadataStr = metadata ? JSON.stringify(metadata) : null;

  db.prepare(
    `INSERT INTO task_records (id, task_type, complexity, duration_s, metadata, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, taskType.trim(), complexity, durationSeconds, metadataStr, recordedAt);

  // Auto-prune: keep only the most recent 500 records if total > 1000
  const countResult = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM task_records WHERE task_type = ? AND complexity = ?`
    )
    .get(taskType.trim(), complexity) as { cnt: number };

  if (countResult.cnt > 1000) {
    db.prepare(
      `DELETE FROM task_records
       WHERE task_type = ? AND complexity = ?
         AND id NOT IN (
           SELECT id FROM task_records
           WHERE task_type = ? AND complexity = ?
           ORDER BY recorded_at DESC
           LIMIT 500
         )`
    ).run(taskType.trim(), complexity, taskType.trim(), complexity);
  }

  // Recount after pruning
  const totalRecords = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM task_records WHERE task_type = ? AND complexity = ?`
      )
      .get(taskType.trim(), complexity) as { cnt: number }
  ).cnt;

  // Compute updated median estimate
  const allRows = db
    .prepare(
      `SELECT duration_s FROM task_records WHERE task_type = ? AND complexity = ? ORDER BY recorded_at DESC`
    )
    .all(taskType.trim(), complexity) as { duration_s: number }[];
  const allDurations = allRows.map((r) => r.duration_s);

  const updatedMedianSeconds =
    allDurations.length >= 1 ? median(allDurations) : durationSeconds;
  const updatedMedianInUnit =
    Math.round(fromSeconds(updatedMedianSeconds, durationUnit) * 100) / 100;

  const result: Record<string, unknown> = {
    recorded: true,
    record_id: id,
    task_type: taskType.trim(),
    complexity,
    actual_duration: actualDuration,
    unit: durationUnit,
    total_records_for_type: totalRecords,
    updated_median_estimate: updatedMedianInUnit,
  };

  if (warning) {
    result.warning = warning;
  }

  return result;
}

// ─── MCP Server ───────────────────────────────────────────────────────────────

const server = new Server(
  {
    name: "temporal-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const TOOLS: Tool[] = [
  {
    name: "get_current_time",
    description:
      "Get the current date and time. Supports IANA timezones and multiple output formats (iso8601, unix timestamp, human-readable).",
    inputSchema: {
      type: "object",
      properties: {
        timezone: {
          type: "string",
          description:
            "IANA timezone string, e.g. 'Asia/Taipei', 'UTC', 'America/New_York'. Omit to use system timezone.",
        },
        format: {
          type: "string",
          enum: ["iso8601", "unix", "human"],
          description:
            "Output format. iso8601 = '2026-04-08T14:30:00+08:00'; unix = 1744086600; human = 'Tuesday, April 8, 2026, 2:30 PM CST'",
          default: "iso8601",
        },
      },
      required: [],
    },
  },
  {
    name: "estimate_task_duration",
    description:
      "Estimate how long a task will take based on historical records. Uses statistical median when enough data exists, falling back to sensible defaults. Confidence increases with more recorded completions.",
    inputSchema: {
      type: "object",
      properties: {
        task_type: {
          type: "string",
          description:
            "Task type label, e.g. 'web_scraping', 'pdf_summarization', 'code_review'. Used to look up historical records.",
        },
        complexity: {
          type: "string",
          enum: ["low", "medium", "high"],
          description:
            "Task complexity level. Affects baseline estimate and historical matching.",
          default: "medium",
        },
        unit: {
          type: "string",
          enum: ["seconds", "minutes", "hours"],
          description: "Output time unit.",
          default: "minutes",
        },
      },
      required: ["task_type"],
    },
  },
  {
    name: "record_task_completion",
    description:
      "Record the actual time taken to complete a task. This data improves future estimates via self-calibration. Call this after every task to make the estimator smarter over time.",
    inputSchema: {
      type: "object",
      properties: {
        task_type: {
          type: "string",
          description:
            "Same task type label used in estimate_task_duration, e.g. 'web_scraping'.",
        },
        actual_duration: {
          type: "number",
          description: "Actual time taken (must be positive).",
        },
        complexity: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "Complexity level of the task.",
          default: "medium",
        },
        duration_unit: {
          type: "string",
          enum: ["seconds", "minutes", "hours"],
          description: "Unit of actual_duration.",
          default: "minutes",
        },
        metadata: {
          type: "object",
          description:
            'Optional additional context, e.g. {"model": "claude-3-5", "input_tokens": 4200}.',
          additionalProperties: true,
        },
      },
      required: ["task_type", "actual_duration"],
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    let result: object;

    switch (name) {
      case "get_current_time": {
        const timezone =
          typeof args.timezone === "string" ? args.timezone : null;
        const format =
          typeof args.format === "string" && isValidFormat(args.format)
            ? args.format
            : "iso8601";
        result = getCurrentTime(timezone, format);
        break;
      }

      case "estimate_task_duration": {
        const taskType =
          typeof args.task_type === "string" ? args.task_type : "";
        let complexity: Complexity = "medium";
        if (
          typeof args.complexity === "string" &&
          isValidComplexity(args.complexity)
        ) {
          complexity = args.complexity;
        }
        const unit: TimeUnit =
          typeof args.unit === "string" && isValidTimeUnit(args.unit)
            ? args.unit
            : "minutes";
        result = estimateTaskDuration(taskType, complexity, unit);
        break;
      }

      case "record_task_completion": {
        const taskType =
          typeof args.task_type === "string" ? args.task_type : "";
        const actualDuration =
          typeof args.actual_duration === "number" ? args.actual_duration : -1;
        let complexity: Complexity = "medium";
        if (
          typeof args.complexity === "string" &&
          isValidComplexity(args.complexity)
        ) {
          complexity = args.complexity;
        }
        const durationUnit: TimeUnit =
          typeof args.duration_unit === "string" &&
          isValidTimeUnit(args.duration_unit)
            ? args.duration_unit
            : "minutes";
        const metadata =
          args.metadata && typeof args.metadata === "object"
            ? (args.metadata as Record<string, unknown>)
            : undefined;
        result = recordTaskCompletion(
          taskType,
          actualDuration,
          complexity,
          durationUnit,
          metadata
        );
        break;
      }

      default:
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `Unknown tool: ${name}` }),
            },
          ],
          isError: true,
        };
    }

    const hasError = "error" in result;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
      isError: hasError,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: `Internal error: ${message}` }),
        },
      ],
      isError: true,
    };
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err}\n`);
  process.exit(1);
});
