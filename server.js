require("dotenv").config();
const express = require("express");
const mysql = require("mysql2/promise");
const { spawn } = require("child_process");
const crypto = require("crypto");
const net = require("net");
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const YAML = require("yamljs");
const swaggerUi = require("swagger-ui-express");
const Ajv = require("ajv");
const {
  mintEdgeBundle,
  mintSiteToken,
  expUnixFromExpireDate,
} = require("./lib/mint_entitlement");

const app = express();

app.use((req, res, next) => {
  req._reqId = crypto.randomUUID();
  const t0 = Date.now();
  deployLog("info", req._reqId, `-> ${req.method} ${req.originalUrl || req.url}`);
  res.on("finish", () => {
    const ms = Date.now() - t0;
    deployLog("info", req._reqId, `<- ${res.statusCode} in ${ms}ms`);
  });
  next();
});

/**
 * Shared-secret API auth. When LICENSE_SERVER_API_KEY is set, every route except
 * GET /health (including /docs) requires header X-Dorian-Api-Key to match it.
 * When unset, requests are allowed (backward compatibility) and a warning is logged at startup.
 */
const API_KEY = String(process.env.LICENSE_SERVER_API_KEY || "");
const API_KEY_DIGEST = API_KEY ? crypto.createHash("sha256").update(API_KEY, "utf8").digest() : null;

function apiKeyMatches(supplied) {
  if (!API_KEY_DIGEST || typeof supplied !== "string" || supplied === "") return false;
  // Compare fixed-length digests so timingSafeEqual never sees differing lengths.
  const got = crypto.createHash("sha256").update(supplied, "utf8").digest();
  return crypto.timingSafeEqual(got, API_KEY_DIGEST);
}

app.use((req, res, next) => {
  if (!API_KEY_DIGEST) return next();
  if (req.method === "GET" && req.path === "/health") return next();
  if (apiKeyMatches(req.get("X-Dorian-Api-Key"))) return next();
  deployLog("warn", req._reqId, "rejected request: missing or invalid X-Dorian-Api-Key", {
    event: "auth_failed",
    remote: req.socket?.remoteAddress || null,
  });
  return res.status(401).json({ code: 4010, description: "unauthorized", message: "missing or invalid X-Dorian-Api-Key" });
});

// Parse JSON only after auth so unauthenticated callers cannot make us buffer bodies.
app.use(express.json());

const PORT = Number(process.env.PORT || 9090);
const HOST = String(process.env.HOST || "").trim();
const LOG_DIR = process.env.LOG_DIR
  ? path.resolve(process.env.LOG_DIR)
  : "/var/dorian/logs";
const BIN_DIR = path.join(__dirname, "bin");
const MACHINE_ID_BIN = path.join(BIN_DIR, "machine_id");
const GENERATE_LICENSE_SH = path.join(BIN_DIR, "generate_license.sh");
const DEPLOY_SH = path.join(BIN_DIR, "deploy.sh");
const GEODB_MMDB_TAR_GZ = path.join(BIN_DIR, "geodb", "dbip-full-2026-02.mmdb.tar.gz");
/** Edge hosts download GeoIP from this HTTP URL (served from GEODB_MMDB_TAR_GZ on :204). */
const GEODB_DOWNLOAD_URL =
  process.env.GEODB_DOWNLOAD_URL ||
  "http://192.142.44.204/geodb/dbip-full-2026-02.mmdb.tar.gz";
// Supported license_type values and their generation defaults.
// Trial is always auto-generated (3-day duration). L4 / L7 / Unified are auto-generated
// by default but may instead reuse an existing license row when license_string is provided.
const LICENSE_TYPES = {
  trial:   { feature: 7, durationDays: 3,   allowReuse: false },
  l4:      { feature: 1, durationDays: 365, allowReuse: true },
  l7:      { feature: 2, durationDays: 365, allowReuse: true },
  unified: { feature: 3, durationDays: 365, allowReuse: true },
};
const REMOTE_DEPLOY_PREFIX = "/tmp/dorian_deploy";

/** Truncate large strings for log payloads (keeps head+tail for analysis). */
function clipForLog(s, max = 4000) {
  const text = String(s ?? "");
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.35);
  const tail = max - head - 40;
  return `${text.slice(0, head)}\n…[${text.length - head - Math.max(tail, 0)} bytes omitted]…\n${text.slice(-Math.max(tail, 0))}`;
}

function safeLogMeta(meta) {
  if (meta == null || typeof meta !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    if (typeof v === "string" && v.length > 8000) {
      out[k] = clipForLog(v, 8000);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Structured deploy logs (one JSON object per line):
 *  - stdout/stderr for journal / process logs
 *  - JSONL under /var/dorian/logs/deploy_license-YYYY-MM-DD.jsonl for later analysis
 */
function deployLog(level, reqId, msg, meta = null) {
  const ts = new Date().toISOString();
  const day = ts.slice(0, 10);
  const payload = {
    ts,
    level: String(level || "info"),
    component: "license-server",
    event: "log",
    req_id: reqId || null,
    msg: String(msg || ""),
    ...safeLogMeta(meta),
  };
  if (meta?.component) payload.component = meta.component;
  if (meta?.event) payload.event = meta.event;
  if (meta?.step && !payload.step) payload.step = meta.step;

  const line = JSON.stringify(payload);
  if (payload.level === "error") {
    console.error(line);
  } else if (payload.level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }

  const jsonlPath = path.join(LOG_DIR, `deploy_license-${day}.jsonl`);
  fs.mkdir(LOG_DIR, { recursive: true })
    .then(() => fs.appendFile(jsonlPath, `${line}\n`, "utf8"))
    .catch((err) => {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "error",
          component: "license-server",
          event: "log_write_failed",
          path: jsonlPath,
          msg: err.message,
        })
      );
    });
}

async function appendSessionLog(ip, token, event, payload = {}) {
  if (!ip || !token) return;
  await fs.mkdir(LOG_DIR, { recursive: true });
  const safeIp = String(ip).replace(/[^a-zA-Z0-9_.-]/g, "_");
  const safeToken = String(token).replace(/[^a-zA-Z0-9_.-]/g, "_");
  const filePath = path.join(LOG_DIR, `${safeIp}__${safeToken}.log`);
  const entry = {
    ts: new Date().toISOString(),
    event: String(event || "event"),
    ...safeLogMeta(payload),
  };
  for (const k of Object.keys(entry)) {
    if (entry[k] === undefined) delete entry[k];
  }
  await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
}

function sessionFields(logContext = {}) {
  const out = {};
  if (logContext.ip) out.ip = logContext.ip;
  if (logContext.token) out.token = logContext.token;
  if (logContext.op) out.op = logContext.op;
  if (logContext.component) out.component = logContext.component;
  if (logContext.reqId) out.req_id = logContext.reqId;
  return out;
}

/** Ensure error JSON always has a customer-facing `message` (dashboard reads this). */
function withDeployErrorMessage(payload = {}, reqId = null) {
  const p = { ...payload };
  const message = String(
    p.message || p.script_error || p.error || p.description || "deploy failed"
  ).trim();
  p.message = message;
  if (!p.description) p.description = message;
  if (p.code == null) p.code = 5000;
  if (reqId && !p.req_id) p.req_id = reqId;
  if (p.stderr) p.stderr = clipForLog(p.stderr, 8000);
  if (p.stdout) p.stdout = clipForLog(p.stdout, 8000);
  if (p.script_error) p.script_error = clipForLog(p.script_error, 4000);
  return p;
}

function sendDeployError(res, status, payload, reqId = null) {
  return res.status(status).json(withDeployErrorMessage(payload, reqId));
}

/** Redact sshpass -p PASSWORD for logs */
function argvForLog(cmd, args) {
  const parts = [cmd, ...args];
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    if (String(parts[i]) === "-p" && i + 1 < parts.length) {
      out.push("-p", "***");
      i++;
      continue;
    }
    out.push(parts[i]);
  }
  return out.join(" ");
}

const ajv = new Ajv({ allErrors: true, removeAdditional: true });

/**
 * Values that end up in `user@host` for ssh/scp argv and in bin/*.sh. They must never
 * start with '-' (ssh option injection) and must not carry shell/ssh metacharacters.
 */
const SSH_USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i;
const SSH_HOSTNAME_RE = /^[A-Za-z0-9.-]{1,253}$/;

function isValidSshHost(value) {
  const v = String(value ?? "");
  if (!v || v.startsWith("-")) return false;
  if (net.isIP(v)) return true;
  return SSH_HOSTNAME_RE.test(v);
}

function isValidSshPortString(value) {
  if (!/^[0-9]{1,5}$/.test(String(value))) return false;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

ajv.addFormat("ssh_user", { type: "string", validate: (v) => SSH_USER_RE.test(v) });
ajv.addFormat("ssh_host", { type: "string", validate: isValidSshHost });
ajv.addFormat("ssh_port_string", { type: "string", validate: isValidSshPortString });

const SSH_TARGET_PROPS = {
  ip: { type: "string", minLength: 1, maxLength: 253, format: "ssh_host" },
  user: { type: "string", minLength: 1, maxLength: 32, format: "ssh_user" },
  ssh_port: {
    anyOf: [
      { type: "integer", minimum: 1, maximum: 65535 },
      { type: "string", format: "ssh_port_string" },
    ],
  },
};

/** `user@host` for ssh; IPv6 literals are bracketed for scp (`user@[::1]:/path`). */
function sshDestination(user, ip) {
  return `${user}@${ip}`;
}

function scpDestination(user, ip, remotePath) {
  const host = net.isIPv6(String(ip)) ? `[${ip}]` : ip;
  return `${user}@${host}:${remotePath}`;
}

/** POSIX single-quote a value for a remote `sh -c` command string. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

const dbPool = mysql.createPool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "lic",
  waitForConnections: true,
  connectionLimit: 10,
});

const apiSpec = YAML.load(path.join(__dirname, "openapi.yaml"));

const validateCreateServer = ajv.compile({
  type: "object",
  required: ["name", "ip", "user", "ssh_port", "license_type", "token"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1 },
    ...SSH_TARGET_PROPS,
    pass: { type: "string" },
    ssh_key: { type: "string" },
    license_type: { type: "string", minLength: 1 },
    license_string: { type: "string" },
    token: { type: "string", minLength: 1 },
    deploy_mode: { type: "string", enum: ["all", "license_only", "version_only"] },
    version_uuid: { type: "string", minLength: 1 },
    duration_days: { type: "integer", minimum: 1, maximum: 3650 },
    billing_period: { type: "string", enum: ["monthly", "annual"] },
    os: { type: "string", minLength: 1, maxLength: 64 },
  },
});

const validateUpgradeVersion = ajv.compile({
  type: "object",
  required: ["name", "ip", "user", "ssh_port", "token", "version_uuid"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1 },
    ...SSH_TARGET_PROPS,
    pass: { type: "string" },
    ssh_key: { type: "string" },
    token: { type: "string", minLength: 1 },
    version_uuid: { type: "string", minLength: 1 },
    license_type: { type: "string", minLength: 1 },
  },
});

const validateUpgradeLicense = ajv.compile({
  type: "object",
  required: ["name", "ip", "user", "ssh_port", "token", "license_type"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1 },
    ...SSH_TARGET_PROPS,
    pass: { type: "string" },
    ssh_key: { type: "string" },
    token: { type: "string", minLength: 1 },
    license_type: { type: "string", minLength: 1 },
    duration_days: { type: "integer", minimum: 1, maximum: 3650 },
    billing_period: { type: "string", enum: ["monthly", "annual"] },
    os: { type: "string", minLength: 1, maxLength: 64 },
  },
});

/** Resolve license duration: trial stays at type default; paid tiers honor billing_period / duration_days. */
function resolveDurationDays(licenseType, body = {}) {
  const lt = String(licenseType || "").toLowerCase();
  const defaults = LICENSE_TYPES[lt];
  if (!defaults) return null;
  if (lt === "trial") return defaults.durationDays;

  const explicitRaw = body.duration_days;
  const explicit = Number(explicitRaw);
  if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);

  const period = String(body.billing_period || "").toLowerCase();
  if (period === "monthly") return 30;
  if (period === "annual") return 365;
  return defaults.durationDays;
}

async function writeHistory(uuid, description) {
  await dbPool.execute("INSERT INTO history (uuid, description) VALUES (?, ?)", [uuid, description]);
}

function validationError(res, validateFn) {
  return res.status(400).json({
    description: "invalid request payload",
    errors: validateFn.errors || [],
  });
}

/** Normalize DB `expire_date` (Date or string) to ISO for API clients. */
function licenseExpireToIso(value) {
  if (value == null || value === "") return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString();
}

function runCommand(cmd, args, options = {}) {
  const { logContext, ...spawnOpts } = options;
  const t0 = Date.now();
  const step = logContext?.step || "exec";
  const component = logContext?.component || (String(cmd).includes("scp") ? "scp" : "ssh");
  if (logContext?.reqId) {
    deployLog("info", logContext.reqId, `exec start: ${argvForLog(cmd, args)}`, {
      component,
      step,
      ...sessionFields(logContext),
    });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: "pipe",
      ...spawnOpts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      const ms = Date.now() - t0;
      const meta = {
        component,
        step,
        cmd,
        duration_ms: ms,
        error: err.message,
        ...sessionFields(logContext),
      };
      if (logContext?.reqId) {
        deployLog("error", logContext.reqId, `exec spawn error after ${ms}ms: ${err.message}`, meta);
      }
      if (logContext?.ip && logContext?.token) {
        appendSessionLog(logContext.ip, logContext.token, "exec_spawn_error", meta).catch(() => {});
      }
      reject(err);
    });
    child.on("close", (code) => {
      const ms = Date.now() - t0;
      const meta = {
        component,
        step,
        exit_code: code,
        duration_ms: ms,
        stdout_len: stdout.length,
        stderr_len: stderr.length,
        stdout: clipForLog(stdout.trim(), 6000),
        stderr: clipForLog(stderr.trim(), 6000),
        ...sessionFields(logContext),
      };
      if (logContext?.reqId) {
        deployLog(code === 0 ? "info" : "error", logContext.reqId, `exec end code=${code} in ${ms}ms`, meta);
      }
      if (logContext?.ip && logContext?.token) {
        appendSessionLog(
          logContext.ip,
          logContext.token,
          code === 0 ? "exec_ok" : "exec_failed",
          meta
        ).catch(() => {});
      }
      if (code === 0) {
        resolve({ stdout, stderr, durationMs: ms });
        return;
      }
      const err = new Error(stderr.trim() || stdout.trim() || `${cmd} exited with code ${code}`);
      err.code = code;
      err.stdout = stdout;
      err.stderr = stderr;
      err.durationMs = ms;
      reject(err);
    });
  });
}

function runGenerateLicenseScript({ ip, user, auth, sshPort, licenseType, durationDays, feature, logContext }) {
  return new Promise((resolve, reject) => {
    if (logContext?.reqId) {
      deployLog("info", logContext.reqId, "generate_license.sh starting", {
        step: "generate_license",
        ip,
        sshPort,
        licenseType,
        durationDays,
        feature,
      });
    }
    const scriptArgs = [
      GENERATE_LICENSE_SH,
      "--license_type",
      licenseType,
      "--duration",
      String(durationDays),
      "--ip",
      String(ip),
      "--user",
      String(user),
      "--ssh_port",
      String(sshPort),
    ];
    if (auth.pass) {
      scriptArgs.push("--pass", String(auth.pass));
    }
    if (auth.keyFile) {
      scriptArgs.push("--key_file", auth.keyFile);
    }
    if (feature != null) {
      scriptArgs.push("--feature", String(feature));
    }
    const child = spawn(
      "bash",
      scriptArgs,
      {
        cwd: BIN_DIR,
        stdio: "pipe",
      }
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (e) => {
      if (logContext?.reqId) {
        deployLog("error", logContext.reqId, `generate_license spawn error: ${e.message}`, { step: "generate_license" });
      }
      reject(e);
    });
    child.on("close", (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || "";
      if (last.startsWith("success: ")) {
        if (logContext?.reqId) {
          deployLog("info", logContext.reqId, "generate_license.sh success", {
            step: "generate_license",
            licensePath: last.slice("success: ".length).trim(),
          });
        }
        resolve({
          licensePath: last.slice("success: ".length).trim(),
          stdout,
          stderr,
        });
        return;
      }
      if (last.startsWith("error: ")) {
        const scriptError = last.slice("error: ".length).trim();
        const payload = {
          description: "generate_license.sh failed",
          message: scriptError,
          script_error: scriptError,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          exit_code: code,
        };
        if (logContext?.reqId) {
          deployLog("error", logContext.reqId, "generate_license.sh reported error line", payload);
        }
        const err = new Error(payload.script_error);
        err.generateLicensePayload = payload;
        reject(err);
        return;
      }
      const scriptError = stderr.trim() || stdout.trim() || `unexpected exit code ${code}`;
      const payload = {
        description: "generate_license.sh failed",
        message: scriptError,
        script_error: scriptError,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exit_code: code,
      };
      if (logContext?.reqId) {
        deployLog("error", logContext.reqId, "generate_license.sh unexpected exit", payload);
      }
      const err = new Error(payload.script_error);
      err.generateLicensePayload = payload;
      reject(err);
    });
  });
}

function parseMachineIdFromLicensePath(licenseFilePath) {
  const normalized = path.resolve(licenseFilePath);
  const parts = normalized.split(path.sep);
  const idx = parts.lastIndexOf("licenses");
  if (idx >= 0 && parts[idx + 1]) {
    return parts[idx + 1];
  }
  throw new Error("could not parse machine_id from license path");
}

/** Attach signed dorian.v2 edge/node/(sparta|athens) tokens for Angelos /API/license/deploy. */
function attachDorianV2Bundle(responsePayload, { privateKey, machineId, licenseType, expireDateIso, logContext }) {
  try {
    const expUnix = expUnixFromExpireDate(expireDateIso);
    const bundle = mintEdgeBundle({
      privateKeyPem: privateKey,
      machineId,
      licenseType,
      expUnix,
    });
    responsePayload.format = bundle.format;
    responsePayload.edge = bundle.edge;
    responsePayload.components = bundle.components;
    responsePayload.bridge_license = responsePayload.license || "";
    responsePayload.bridge_license_encoding = "plain";
    if (logContext?.reqId) {
      deployLog("info", logContext.reqId, "minted dorian.v2 edge bundle", {
        machineId,
        licenseType,
        expUnix,
        components: Object.keys(bundle.components || {}),
      });
    }
  } catch (e) {
    if (logContext?.reqId) {
      deployLog("error", logContext.reqId, `dorian.v2 mint failed: ${e.message}`, {
        machineId,
        licenseType,
      });
    }
  }
  return responsePayload;
}

/** Split "v1.10.2-rc1" into numeric parts [1,10,2] and a pre-release tail "rc1". */
function parseVersionForSort(v) {
  const text = String(v ?? "").trim().replace(/^v/i, "");
  const m = text.match(/^(\d+(?:\.\d+)*)(?:[-+~_.]?(.*))?$/);
  if (!m) return null;
  return { nums: m[1].split(".").map((x) => Number(x)), pre: m[2] || "" };
}

/** Semantic-ish compare; unparseable versions sort below parseable ones. Returns <0, 0, >0. */
function compareVersions(a, b) {
  const pa = parseVersionForSort(a);
  const pb = parseVersionForSort(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const d = (pa.nums[i] || 0) - (pb.nums[i] || 0);
    if (d !== 0) return d;
  }
  // A release (no tail) outranks a pre-release of the same numbers.
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

function rowTimeMs(row) {
  const t = row.updated instanceof Date ? row.updated.getTime() : Date.parse(String(row.updated ?? ""));
  return Number.isFinite(t) ? t : 0;
}

/**
 * Newest deployable product row. When `targetOs` is known only that OS is considered.
 * Ordered by semantic version, then `updated`, then id.
 */
async function getLatestDorianVersionRow(targetOs = null) {
  const osFilter = String(targetOs ?? "").trim();
  const [rows] = osFilter
    ? await dbPool.execute(
        "SELECT id, uuid, version, os, full_name, path, updated FROM versions WHERE os = ? AND path IS NOT NULL AND path <> ''",
        [osFilter]
      )
    : await dbPool.execute(
        "SELECT id, uuid, version, os, full_name, path, updated FROM versions WHERE path IS NOT NULL AND path <> ''"
      );
  if (!rows.length) {
    const err = new Error(
      osFilter
        ? `no dorian product path found in versions table for os=${osFilter}`
        : "no dorian product path found in versions table"
    );
    err.code = "NO_VERSION";
    throw err;
  }
  const sorted = [...rows].sort(
    (a, b) =>
      compareVersions(b.version, a.version) ||
      rowTimeMs(b) - rowTimeMs(a) ||
      Number(b.id) - Number(a.id)
  );
  if (!osFilter) {
    const oses = new Set(rows.map((r) => r.os ?? ""));
    if (oses.size > 1) {
      deployLog("warn", null, "getLatestDorianVersionRow: target os unknown and versions table has several OS builds; pass os or version_uuid", {
        oses: [...oses],
        picked: { uuid: sorted[0].uuid, version: sorted[0].version, os: sorted[0].os ?? null },
      });
    }
  }
  const { uuid, version, os: rowOs, full_name, path: rowPath } = sorted[0];
  return { uuid, version, os: rowOs, full_name, path: rowPath };
}

async function resolveDorianVersionRow(versionUuid, targetOs = null) {
  const id = String(versionUuid || "").trim();
  if (id) {
    const [rows] = await dbPool.execute(
      "SELECT uuid, version, os, full_name, path FROM versions WHERE uuid = ? LIMIT 1",
      [id]
    );
    if (!rows.length || !rows[0].path) {
      const err = new Error("version_uuid not found in versions table");
      err.code = "VERSION_NOT_FOUND";
      throw err;
    }
    return rows[0];
  }
  return getLatestDorianVersionRow(targetOs);
}

function safeRemoteTokenSegment(token) {
  return String(token)
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
}

/**
 * Unique remote staging dir per run: /tmp/dorian_deploy_<token>_<run>. deploy.sh rm -rf's its own
 * dir on success (it matches /tmp/dorian_deploy_*), so concurrent runs for one token must not share it.
 */
function remoteDeployDir(token, reqId) {
  const run = String(reqId || crypto.randomUUID()).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 36) || crypto.randomUUID();
  return `${REMOTE_DEPLOY_PREFIX}_${safeRemoteTokenSegment(token)}_${run}`;
}

/** Best-effort removal of a failed run's staging dir (deploy.sh only removes it on success). */
async function removeRemoteDeployDir({ ip, user, auth, sshPort, remoteDir, logContext }) {
  if (!remoteDir || !remoteDir.startsWith(`${REMOTE_DEPLOY_PREFIX}_`)) return;
  try {
    await runSsh(
      auth,
      "ssh",
      [...SSH_OPTS, "-p", String(sshPort), "--", sshDestination(user, ip), `rm -rf -- ${shellQuote(remoteDir)}`],
      { logContext: { ...logContext, step: "ssh_cleanup_failed_staging" } }
    );
  } catch (e) {
    deployLog("warn", logContext?.reqId, `could not remove remote staging dir ${remoteDir}: ${e.message}`);
  }
}

const SSH_OPTS = [
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "LogLevel=ERROR",
  "-o",
  "ConnectTimeout=20",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
];

function hasSshCredential(body = {}) {
  return String(body.pass || "") !== "" || String(body.ssh_key || "").trim() !== "";
}

function missingSshCredential(res) {
  return res.status(400).json({
    description: "invalid request payload",
    message: "either pass (SSH password) or ssh_key (SSH private key) is required",
  });
}

/**
 * SSH credentials for one request. A private key is written to a private temp file
 * for `ssh -i`; call close() to remove it. When both are given the key is tried first
 * and sshpass answers a password prompt if the key is rejected.
 */
async function openSshAuth({ pass, ssh_key: sshKey } = {}) {
  const password = String(pass || "");
  const key = String(sshKey || "").trim();
  if (!key) {
    return { pass: password, keyFile: null, close: async () => {} };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "deploy_license-sshkey-"));
  const keyFile = path.join(dir, "id_key");
  await fs.writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  return {
    pass: password,
    keyFile,
    close: () => fs.rm(dir, { recursive: true, force: true }).catch(() => {}),
  };
}

/** Build the command line for ssh/scp with the request's credentials. */
function sshInvocation(auth, tool, args) {
  const keyArgs = auth.keyFile ? ["-i", auth.keyFile, "-o", "IdentitiesOnly=yes"] : [];
  if (auth.pass) {
    return ["sshpass", ["-p", String(auth.pass), tool, ...keyArgs, ...args]];
  }
  return [tool, [...keyArgs, "-o", "BatchMode=yes", ...args]];
}

function runSsh(auth, tool, args, options) {
  const [cmd, argv] = sshInvocation(auth, tool, args);
  return runCommand(cmd, argv, options);
}

async function ensureRemoteDir({ ip, user, auth, sshPort, remoteDir, logContext }) {
  await runSsh(
    auth,
    "ssh",
    [
      ...SSH_OPTS,
      "-p",
      String(sshPort),
      "--",
      sshDestination(user, ip),
      `mkdir -p -- ${shellQuote(remoteDir)}`,
    ],
    { logContext: { ...logContext, step: "ssh_mkdir" } }
  );
}

/** Reuse of remoteDir (e.g. upgrade_version) leaves prior dorian-*.tar.gz; deploy.sh requires exactly one match. */
async function removeRemoteDorianTarballs({ ip, user, auth, sshPort, remoteDir, logContext }) {
  const cmd = `cd -- ${shellQuote(remoteDir)} && rm -f dorian-ddos-firewall-*.tar.gz`;
  await runSsh(
    auth,
    "ssh",
    [
      ...SSH_OPTS,
      "-p",
      String(sshPort),
      "--",
      sshDestination(user, ip),
      cmd,
    ],
    { logContext: { ...logContext, step: "ssh_rm_old_dorian_tarballs" } }
  );
}

async function scpFilesToRemote({ ip, user, auth, sshPort, localFiles, remoteDir, logContext }) {
  if (!localFiles.length) {
    return;
  }
  const dest = scpDestination(user, ip, `${remoteDir}/`);
  const fileMeta = [];
  for (const f of localFiles) {
    try {
      const st = await fs.stat(f);
      fileMeta.push({ name: path.basename(f), bytes: st.size });
    } catch {
      fileMeta.push({ name: path.basename(f), bytes: null });
    }
  }
  await runSsh(
    auth,
    "scp",
    [...SSH_OPTS, "-P", String(sshPort), "--", ...localFiles, dest],
    {
      logContext: {
        ...logContext,
        component: "scp",
        step: "scp_upload",
        fileCount: localFiles.length,
        files: fileMeta,
      },
    }
  );
}

/** True when the remote already has GeoIP MMDB files (skip re-uploading ~480MB). */
async function remoteGeodbInstalled({ ip, user, auth, sshPort, logContext }) {
  try {
    await runSsh(
      auth,
      "ssh",
      [
        ...SSH_OPTS,
        "-p",
        String(sshPort),
        "--",
        sshDestination(user, ip),
        "find /usr/local/share/dorian/athens/nginx/lua/geoip2 -type f -name '*.mmdb' 2>/dev/null | head -1 | grep -q .",
      ],
      { logContext: { ...logContext, step: "ssh_check_geodb" } }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the sync SCP file list. Never includes the ~480MB GeoIP archive —
 * targets download it from GEODB_DOWNLOAD_URL (192.142.44.204) separately.
 * When GeoIP is still needed on the host, set deferGeodb so the caller can
 * schedule a background install after the HTTP response (Cloudflare ~100s).
 */
async function buildRemoteUploadFiles({
  tarballPath,
  productPath,
  includeGeodb,
  ip,
  user,
  auth,
  sshPort,
  logContext,
}) {
  const localFiles = [tarballPath, productPath, DEPLOY_SH].filter(Boolean);
  let deferGeodb = false;
  if (includeGeodb) {
    const already = await remoteGeodbInstalled({ ip, user, auth, sshPort, logContext });
    if (already) {
      deployLog("info", logContext?.reqId, "skipping GeoIP; MMDB already present on remote");
    } else {
      deferGeodb = true;
      deployLog("info", logContext?.reqId, "deferring GeoIP download from mirror", {
        url: GEODB_DOWNLOAD_URL,
      });
    }
  }
  return { localFiles, deferGeodb };
}

/** Background: target curls GeoIP from 192.142.44.204 and extracts it. */
async function installRemoteGeodb({ ip, user, credentials, sshPort, logContext }) {
  const auth = await openSshAuth(credentials);
  try {
    await installRemoteGeodbWithAuth({ ip, user, auth, sshPort, logContext });
  } finally {
    await auth.close();
  }
}

async function installRemoteGeodbWithAuth({ ip, user, auth, sshPort, logContext }) {
  const t0 = Date.now();
  deployLog("info", logContext?.reqId, "background GeoIP download starting", {
    component: "geodb",
    url: GEODB_DOWNLOAD_URL,
    ...sessionFields(logContext),
  });
  if (logContext?.ip && logContext?.token) {
    await appendSessionLog(logContext.ip, logContext.token, "geodb_background_start", {
      component: "geodb",
      url: GEODB_DOWNLOAD_URL,
      req_id: logContext.reqId,
    });
  }
  if (await remoteGeodbInstalled({ ip, user, auth, sshPort, logContext })) {
    deployLog("info", logContext?.reqId, "background GeoIP skipped; MMDB already present", {
      component: "geodb",
      duration_ms: Date.now() - t0,
      ...sessionFields(logContext),
    });
    return;
  }
  const geoDir = "/usr/local/share/dorian/athens/nginx/lua/geoip2";
  const remoteTar = "/tmp/dbip-full-2026-02.mmdb.tar.gz";
  const urlQuoted = shellQuote(GEODB_DOWNLOAD_URL);
  const remoteShell = [
    `mkdir -p -- ${shellQuote(geoDir)}`,
    `if command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 20 --retry 3 -o ${shellQuote(remoteTar)} ${urlQuoted}; ` +
      `elif command -v wget >/dev/null 2>&1; then wget -q -O ${shellQuote(remoteTar)} ${urlQuoted}; ` +
      `else echo "curl/wget required to download GeoIP" >&2; exit 1; fi`,
    `tar -xzf ${shellQuote(remoteTar)} -C ${shellQuote(geoDir)}`,
    `rm -f -- ${shellQuote(remoteTar)}`,
    `echo "geodb_ok files=$(find ${shellQuote(geoDir)} -name '*.mmdb' | wc -l)"`,
  ].join(" && ");
  await runSsh(
    auth,
    "ssh",
    [
      ...SSH_OPTS,
      "-p",
      String(sshPort),
      "--",
      sshDestination(user, ip),
      remoteShell,
    ],
    {
      logContext: {
        ...logContext,
        component: "geodb",
        step: "ssh_download_geodb_background",
      },
    }
  );
  deployLog("info", logContext?.reqId, "background GeoIP install completed", {
    component: "geodb",
    geoDir,
    url: GEODB_DOWNLOAD_URL,
    duration_ms: Date.now() - t0,
    ...sessionFields(logContext),
  });
  if (logContext?.ip && logContext?.token) {
    await appendSessionLog(logContext.ip, logContext.token, "geodb_background_ok", {
      component: "geodb",
      url: GEODB_DOWNLOAD_URL,
      duration_ms: Date.now() - t0,
      req_id: logContext.reqId,
    });
  }
}

function scheduleRemoteGeodbInstall(opts) {
  setImmediate(() => {
    installRemoteGeodb(opts).catch((err) => {
      deployLog("warn", opts.logContext?.reqId, `background GeoIP install failed: ${err.message}`, {
        component: "geodb",
        code: err.code,
        stdout: clipForLog(err.stdout || "", 4000),
        stderr: clipForLog(err.stderr || "", 4000),
        ...sessionFields(opts.logContext || {}),
      });
      if (opts.logContext?.ip && opts.logContext?.token) {
        appendSessionLog(opts.logContext.ip, opts.logContext.token, "geodb_background_failed", {
          component: "geodb",
          error: err.message,
          code: err.code,
          stdout: clipForLog(err.stdout || "", 4000),
          stderr: clipForLog(err.stderr || "", 4000),
          req_id: opts.logContext.reqId,
        }).catch(() => {});
      }
    });
  });
}

/**
 * When remote deploy.sh extracted files but systemctl enable/start failed, stderr contains
 * "Job for <unit>.service failed ...". Treat as soft-success for API consumers.
 * @returns {string|null} user-facing warning, or null if this does not look like a systemd-only failure
 */
function systemdServiceDeployWarning(stderr, stdout) {
  const text = `${stderr || ""}\n${stdout || ""}`;
  const re = /Job for\s+([\w.-]+\.service)\s+failed[^\n]*/gi;
  const units = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    const u = m[1];
    if (!seen.has(u)) {
      seen.add(u);
      units.push(u);
    }
  }
  if (!units.length) {
    return null;
  }
  const names = units.map((u) => u.replace(/\.service$/i, ""));
  if (names.length === 1) {
    return `Deploy done, but ${names[0]} service is not working`;
  }
  if (names.length === 2) {
    return `Deploy done, but ${names[0]} and ${names[1]} services are not working`;
  }
  return `Deploy done, but these services are not working: ${names.join(", ")}`;
}

function deployModeToRemoteFlag(deployMode) {
  const m = deployMode == null || deployMode === "" ? "all" : String(deployMode).toLowerCase();
  if (m === "all") {
    return "--all";
  }
  if (m === "license_only") {
    return "--license-only";
  }
  if (m === "version_only") {
    return "--version-only";
  }
  return null;
}

async function runRemoteDeployScript({ ip, user, auth, sshPort, remoteDir, deployFlag, env = {}, logContext }) {
  const envPrefix = Object.entries(env)
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(" ");
  const remoteShell = `cd -- ${shellQuote(remoteDir)} && ${envPrefix ? `${envPrefix} ` : ""}bash deploy.sh ${deployFlag}`;
  const result = await runSsh(
    auth,
    "ssh",
    [...SSH_OPTS, "-p", String(sshPort), "--", sshDestination(user, ip), remoteShell],
    {
      logContext: {
        ...logContext,
        component: "deploy.sh",
        step: "ssh_remote_deploy",
        deployFlag,
      },
    }
  );
  if (logContext?.ip && logContext?.token) {
    await appendSessionLog(logContext.ip, logContext.token, "remote_deploy_output", {
      component: "deploy.sh",
      deploy_flag: deployFlag,
      remote_dir: remoteDir,
      duration_ms: result.durationMs,
      stdout: clipForLog(result.stdout || "", 12000),
      stderr: clipForLog(result.stderr || "", 4000),
      req_id: logContext.reqId,
    });
  }
  return result;
}

app.get("/get_versions", async (req, res) => {
  const reqId = req._reqId || crypto.randomUUID();
  try {
    const [rows] = await dbPool.execute(
      "SELECT uuid, version, os, full_name, path, updated FROM versions ORDER BY updated DESC, id DESC"
    );
    const versions = (rows || []).map((r) => ({
      uuid: r.uuid,
      version: r.version,
      os: r.os ?? null,
      full_name: r.full_name,
      path: r.path,
      updated:
        r.updated instanceof Date
          ? r.updated.toISOString()
          : r.updated != null
            ? String(r.updated)
            : null,
    }));
    deployLog("info", reqId, "get_versions OK", { count: versions.length });
    return res.status(200).json({ versions });
  } catch (error) {
    deployLog("error", reqId, `get_versions failed: ${error.message}`, {
      code: error.code,
    });
    return res.status(500).json({
      code: 5000,
      description: "get_versions failed",
      error: error.message,
    });
  }
});

async function createLicenseTarball({ machineIdBin, licenseFile, publicKeyPem, token, workDir, logContext }) {
  const bundleDir = path.join(workDir, "license");
  await fs.mkdir(bundleDir, { recursive: true });
  await fs.copyFile(machineIdBin, path.join(bundleDir, "machine_id"));
  await fs.copyFile(licenseFile, path.join(bundleDir, "license.lic"));
  await fs.copyFile(publicKeyPem, path.join(bundleDir, "server_public_key.pem"));
  await fs.writeFile(path.join(bundleDir, "token"), String(token), "utf8");

  const tarPath = path.join(workDir, "license.tar.gz");
  await runCommand("tar", ["-czf", tarPath, "-C", workDir, "license"], {
    logContext: { ...logContext, step: "tar_license_bundle" },
  });
  return tarPath;
}

async function insertGeneratedLicenseRow({
  uuid,
  name,
  ip,
  user,
  sshPort,
  machineId,
  licenseContent,
  pubKey,
  privateKey,
  token,
  durationDays,
}) {
  await dbPool.execute(
    `INSERT INTO license (uuid, name, ip, user, password, ssh_port, machine_id, license, pub_key, private_key, token, expire_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY))`,
    [
      uuid,
      name,
      ip,
      user,
      SSH_PASSWORD_NOT_STORED,
      Number(sshPort),
      machineId,
      licenseContent,
      pubKey,
      privateKey,
      token,
      Number(durationDays),
    ]
  );
}

/**
 * SSH passwords are never read back from the license table: every request
 * carries its own credentials from the panel, which stores them encrypted.
 * The NOT NULL column is kept for schema compatibility but always written empty.
 */
const SSH_PASSWORD_NOT_STORED = "";

async function updateExistingLicenseConnection({ id, name, ip, user, sshPort, token }) {
  await dbPool.execute(
    `UPDATE license SET name = ?, ip = ?, user = ?, password = ?, ssh_port = ?, token = ?, updated = CURRENT_TIMESTAMP WHERE id = ?`,
    [name, ip, user, SSH_PASSWORD_NOT_STORED, Number(sshPort), token, id]
  );
}

/**
 * Replace license material for an existing deployment token (newest row for the token, by id).
 * Used by POST /upgrade_license after generating a new tier-bound license on the host.
 */
async function updateLicenseRowByIdGenerate({
  id,
  name,
  ip,
  user,
  pass,
  sshPort,
  machineId,
  licenseContent,
  pubKey,
  privateKey,
  durationDays,
}) {
  const [result] = await dbPool.execute(
    `UPDATE license SET name = ?, ip = ?, user = ?, password = ?, ssh_port = ?,
     machine_id = ?, license = ?, pub_key = ?, private_key = ?,
     expire_date = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY),
     updated = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      name,
      ip,
      user,
      SSH_PASSWORD_NOT_STORED,
      Number(sshPort),
      machineId,
      licenseContent,
      pubKey,
      privateKey,
      Number(durationDays),
      id,
    ]
  );
  if (!result || result.affectedRows === 0) {
    throw new Error("no license row updated for token");
  }
}

app.post("/upgrade_license", async (req, res) => {
  const { name, ip, user, pass, ssh_port, license_type, token } = req.body;
  const reqId = req._reqId || crypto.randomUUID();
  const logContext = { reqId, ip, token, op: "upgrade_license" };

  if (!validateUpgradeLicense(req.body)) {
    deployLog("warn", reqId, "validation failed for upgrade_license", {
      errors: validateUpgradeLicense.errors,
    });
    return validationError(res, validateUpgradeLicense);
  }
  if (!hasSshCredential(req.body)) {
    deployLog("warn", reqId, "upgrade_license: neither pass nor ssh_key supplied");
    return missingSshCredential(res);
  }

  const lt = String(license_type).toLowerCase();
  const ltConfig = LICENSE_TYPES[lt];
  if (!ltConfig) {
    deployLog("warn", reqId, "invalid license_type", { license_type: lt });
    return res.status(400).json({
      description: `license_type must be one of: ${Object.keys(LICENSE_TYPES).join(", ")}`,
    });
  }

  let workDir;
  let sshAuth;
  let stagedRemoteDir = null;
  try {
    sshAuth = await openSshAuth(req.body);
    const [licRows] = await dbPool.execute(
      "SELECT id, uuid, machine_id FROM license WHERE token = ? ORDER BY id DESC LIMIT 1",
      [token]
    );
    if (!licRows.length) {
      deployLog("warn", reqId, "upgrade_license: token not found", {});
      return res.status(404).json({ description: "no license row for this deployment token" });
    }
    const rowUuid = licRows[0].uuid;
    const rowId = licRows[0].id;

    try {
      await fs.access(MACHINE_ID_BIN);
    } catch {
      deployLog("error", reqId, "missing machine_id binary", { path: MACHINE_ID_BIN });
      return res.status(500).json({
        code: 5000,
        description: `missing machine_id binary at ${MACHINE_ID_BIN}; build from machine_id.c`,
      });
    }
    try {
      await fs.access(DEPLOY_SH);
    } catch {
      deployLog("error", reqId, "missing deploy script", { path: DEPLOY_SH });
      return res.status(500).json({
        code: 5000,
        description: `missing deploy script at ${DEPLOY_SH}`,
      });
    }

    deployLog("info", reqId, "upgrade_license accepted", {
      name,
      ip,
      user,
      ssh_port,
      license_type: lt,
      billing_period: req.body.billing_period || null,
      duration_days: resolveDurationDays(lt, req.body),
    });
    const durationDays = resolveDurationDays(lt, req.body);
    await appendSessionLog(ip, token, "upgrade_license_received", {
      name,
      ssh_port,
      license_type: lt,
      billing_period: req.body.billing_period || null,
      duration_days: durationDays,
    });

    let genOut;
    try {
      genOut = await runGenerateLicenseScript({
        ip,
        user,
        auth: sshAuth,
        sshPort: ssh_port,
        licenseType: lt,
        durationDays,
        feature: ltConfig.feature,
        logContext,
      });
    } catch (e) {
      deployLog("error", reqId, "generate_license failed", { message: e.message });
      await appendSessionLog(ip, token, "upgrade_license_generate_failed", e.generateLicensePayload || { error: e.message });
      if (e.generateLicensePayload) {
        return sendDeployError(res, 500, { code: 5000, ...e.generateLicensePayload });
      }
      return sendDeployError(res, 500, {
        code: 5000,
        description: "generate_license.sh failed",
        message: e.message || "generate_license.sh failed",
        error: e.message,
        stderr: e.stderr,
        stdout: e.stdout,
      });
    }

    const licenseFilePath = path.resolve(genOut.licensePath);
    const workFolder = path.dirname(licenseFilePath);
    const publicKeyPath = path.join(workFolder, "secrets", "server_public_key.pem");
    const privateKeyPath = path.join(workFolder, "secrets", "server_private_key.pem");

    const machineId = parseMachineIdFromLicensePath(licenseFilePath);
    const licenseContent = await fs.readFile(licenseFilePath, "utf8");
    const pubKey = await fs.readFile(publicKeyPath, "utf8");
    const privateKey = await fs.readFile(privateKeyPath, "utf8");

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `deploy_license-upgrade-lic-${lt}-`));

    let versionRow;
    try {
      versionRow = await getLatestDorianVersionRow(req.body.os);
    } catch (e) {
      if (e.code === "NO_VERSION") {
        return res.status(500).json({ code: 5000, description: e.message });
      }
      throw e;
    }
    const productPath = path.resolve(versionRow.path);
    try {
      await fs.access(productPath);
    } catch {
      deployLog("error", reqId, "dorian product path not readable", { productPath });
      return res.status(500).json({
        code: 5000,
        description: "dorian product path from versions table is not readable on this host",
        path: productPath,
      });
    }

    const tarballPath = await createLicenseTarball({
      machineIdBin: MACHINE_ID_BIN,
      licenseFile: licenseFilePath,
      publicKeyPem: publicKeyPath,
      token,
      workDir,
      logContext,
    });

    const remoteDir = remoteDeployDir(token, reqId);
    const effectiveDeployMode = "license_only";
    const remoteDeployFlag = "--license-only";

    deployLog("info", reqId, "upgrade_license remote staging", {
      remoteDir,
      tarball: path.basename(tarballPath),
      product: path.basename(productPath),
    });
    await ensureRemoteDir({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir, logContext });
    stagedRemoteDir = remoteDir;
    const { localFiles: upgradeLicenseFiles } = await buildRemoteUploadFiles({
      tarballPath,
      productPath,
      includeGeodb: false,
      ip,
      user,
      auth: sshAuth,
      sshPort: ssh_port,
      logContext,
    });
    await scpFilesToRemote({
      ip,
      user,
      auth: sshAuth,
      sshPort: ssh_port,
      localFiles: upgradeLicenseFiles,
      remoteDir,
      logContext,
    });

    deployLog("info", reqId, "running remote deploy.sh", { remoteDeployFlag, remoteDir });
    let serviceDeployWarning = null;
    try {
      await runRemoteDeployScript({
        ip,
        user,
        auth: sshAuth,
        sshPort: ssh_port,
        remoteDir,
        deployFlag: remoteDeployFlag,
        logContext,
      });
    } catch (remoteErr) {
      serviceDeployWarning = systemdServiceDeployWarning(remoteErr.stderr, remoteErr.stdout);
      if (!serviceDeployWarning) {
        throw remoteErr;
      }
      deployLog("warn", reqId, "remote deploy.sh exited non-zero; treating as success (artifacts deployed)", {
        warning: serviceDeployWarning,
        exitCode: remoteErr.code,
      });
    }

    // Commit the new keys/expiry only after the host accepted the new license, so a failed
    // deploy never leaves the DB pointing at a license the edge does not have.
    try {
      await updateLicenseRowByIdGenerate({
        id: rowId,
        name,
        ip,
        user,
        pass: pass || "",
        sshPort: ssh_port,
        machineId,
        licenseContent,
        pubKey,
        privateKey,
        durationDays,
      });
    } catch (dbErr) {
      // Edge now runs the new license but the DB still has the old one: make this loud.
      deployLog("error", reqId, `upgrade_license: deployed but DB update failed: ${dbErr.message}`, {
        rowUuid,
        machineId,
        license_path: licenseFilePath,
        ...sessionFields(logContext),
      });
      throw dbErr;
    }
    await writeHistory(
      rowUuid,
      `${lt} license upgraded (feature=${ltConfig.feature}, duration=${durationDays}d) for machine_id=${machineId} ip=${ip}`
    );
    deployLog("info", reqId, "upgrade_license DB row updated", { rowUuid, machineId });

    const [[expireRows]] = await dbPool.execute("SELECT expire_date FROM license WHERE uuid = ? LIMIT 1", [rowUuid]);
    const expireDateIso = licenseExpireToIso(expireRows?.expire_date);

    await appendSessionLog(ip, token, serviceDeployWarning ? "upgrade_license_completed_with_warning" : "upgrade_license_completed", {
      remoteDir,
      version: versionRow.version,
      license_type: lt,
      ...(serviceDeployWarning ? { service_deploy_warning: serviceDeployWarning } : {}),
    });

    const defaultDescription = "License upgraded and pushed (deploy.sh --license-only)";
    const responsePayload = attachDorianV2Bundle(
      {
        description: serviceDeployWarning || defaultDescription,
        license_type: lt,
        version: versionRow.version,
        expire_date: expireDateIso,
        uuid: rowUuid,
        machine_id: machineId,
        // Classic bridge body (also aliased as bridge_license after mint).
        license: licenseContent,
        remote_dir: remoteDir,
        deploy_mode: effectiveDeployMode,
        remote_deploy_flag: remoteDeployFlag,
        uploaded_files: upgradeLicenseFiles.map((f) => path.basename(f)),
        dorian_version: {
          version: versionRow.version,
          full_name: versionRow.full_name,
          uuid: versionRow.uuid,
        },
        ...(serviceDeployWarning ? { service_deploy_warning: serviceDeployWarning } : {}),
      },
      { privateKey, machineId, licenseType: lt, expireDateIso, logContext }
    );
    deployLog("info", reqId, "upgrade_license success", {
      version: versionRow.version,
      format: responsePayload.format || "classic",
    });
    return res.status(200).json(responsePayload);
  } catch (error) {
    if (stagedRemoteDir && sshAuth) {
      await removeRemoteDeployDir({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir: stagedRemoteDir, logContext });
    }
    await appendSessionLog(ip, token, "upgrade_license_failed", { error: error.message, code: error.code });
    deployLog("error", reqId, `upgrade_license failed: ${error.message}`, {
      code: error.code,
    });
    return res.status(500).json({
      code: 5000,
      description: "upgrade_license failed",
      error: error.message,
    });
  } finally {
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    await sshAuth?.close();
  }
});

app.post("/upgrade_version", async (req, res) => {
  const { name, ip, user, pass, ssh_port, token, version_uuid, license_type } = req.body;
  const reqId = req._reqId || crypto.randomUUID();
  const logContext = { reqId, ip, token, op: "upgrade_version" };

  if (!validateUpgradeVersion(req.body)) {
    deployLog("warn", reqId, "validation failed for upgrade_version", {
      errors: validateUpgradeVersion.errors,
    });
    return validationError(res, validateUpgradeVersion);
  }
  if (!hasSshCredential(req.body)) {
    deployLog("warn", reqId, "upgrade_version: neither pass nor ssh_key supplied");
    return missingSshCredential(res);
  }

  let workDir;
  let sshAuth;
  let stagedRemoteDir = null;
  try {
    sshAuth = await openSshAuth(req.body);
    try {
      await fs.access(DEPLOY_SH);
    } catch {
      deployLog("error", reqId, "missing deploy script", { path: DEPLOY_SH });
      return res.status(500).json({
        code: 5000,
        description: `missing deploy script at ${DEPLOY_SH}`,
      });
    }

    const [verRows] = await dbPool.execute(
      "SELECT uuid, version, os, full_name, path FROM versions WHERE uuid = ? LIMIT 1",
      [version_uuid]
    );
    if (!verRows.length) {
      deployLog("warn", reqId, "version_uuid not found", { version_uuid });
      return res.status(404).json({ description: "version not found" });
    }
    const versionRow = verRows[0];
    const productPath = path.resolve(versionRow.path);
    try {
      await fs.access(productPath);
    } catch {
      deployLog("error", reqId, "dorian product path not readable", { productPath });
      return res.status(500).json({
        code: 5000,
        description: "dorian product path from versions table is not readable on this host",
        path: productPath,
      });
    }

    const ltRaw = String(license_type || "trial").toLowerCase();
    const lt = LICENSE_TYPES[ltRaw] ? ltRaw : "trial";

    let rowUuid = "";
    let machineId = null;
    const [licRows] = await dbPool.execute(
      "SELECT id, uuid, machine_id, expire_date FROM license WHERE token = ? ORDER BY id DESC LIMIT 1",
      [token]
    );
    const licRow = licRows[0];
    if (licRow?.uuid) {
      rowUuid = licRow.uuid;
      machineId = licRow.machine_id;
      await dbPool.execute(
        `UPDATE license SET name = ?, ip = ?, user = ?, password = ?, ssh_port = ?, updated = CURRENT_TIMESTAMP WHERE id = ?`,
        [name, ip, user, SSH_PASSWORD_NOT_STORED, Number(ssh_port), licRow.id]
      );
    }

    await appendSessionLog(ip, token, "upgrade_version_received", {
      version_uuid,
      version: versionRow.version,
    });

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "deploy_license-upgrade-"));
    const remoteDir = remoteDeployDir(token, reqId);
    const remoteDeployFlag = "--version-only";
    const effectiveDeployMode = "version_only";

    deployLog("info", reqId, "upgrade_version staging", {
      remoteDir,
      product: path.basename(productPath),
      version: versionRow.version,
    });
    await ensureRemoteDir({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir, logContext });
    stagedRemoteDir = remoteDir;
    await removeRemoteDorianTarballs({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir, logContext });
    await scpFilesToRemote({
      ip,
      user,
      auth: sshAuth,
      sshPort: ssh_port,
      localFiles: [productPath, DEPLOY_SH],
      remoteDir,
      logContext,
    });

    deployLog("info", reqId, "running remote deploy.sh", { remoteDeployFlag, remoteDir });
    let serviceDeployWarning = null;
    try {
      await runRemoteDeployScript({
        ip,
        user,
        auth: sshAuth,
        sshPort: ssh_port,
        remoteDir,
        deployFlag: remoteDeployFlag,
        logContext,
      });
    } catch (remoteErr) {
      serviceDeployWarning = systemdServiceDeployWarning(remoteErr.stderr, remoteErr.stdout);
      if (!serviceDeployWarning) {
        throw remoteErr;
      }
      deployLog("warn", reqId, "remote deploy.sh exited non-zero; treating as success (artifacts deployed)", {
        warning: serviceDeployWarning,
        exitCode: remoteErr.code,
      });
    }

    let expireDateIso = "";
    if (rowUuid) {
      const [expRows] = await dbPool.execute("SELECT expire_date FROM license WHERE uuid = ? LIMIT 1", [rowUuid]);
      expireDateIso = licenseExpireToIso(expRows[0]?.expire_date);
    }

    await appendSessionLog(ip, token, serviceDeployWarning ? "upgrade_version_completed_with_warning" : "upgrade_version_completed", {
      remoteDir,
      version: versionRow.version,
      ...(serviceDeployWarning ? { service_deploy_warning: serviceDeployWarning } : {}),
    });

    if (rowUuid) {
      await writeHistory(rowUuid, `upgrade_version to ${versionRow.version} for ip=${ip}`);
    }

    const defaultDescription = "Dorian version upgraded (deploy.sh --version-only)";
    const responsePayload = {
      description: serviceDeployWarning || defaultDescription,
      license_type: lt,
      version: versionRow.version,
      os: versionRow.os ?? null,
      expire_date: expireDateIso,
      uuid: rowUuid,
      machine_id: machineId,
      remote_dir: remoteDir,
      deploy_mode: effectiveDeployMode,
      remote_deploy_flag: remoteDeployFlag,
      uploaded_files: [path.basename(productPath), path.basename(DEPLOY_SH)],
      dorian_version: {
        version: versionRow.version,
        os: versionRow.os ?? null,
        full_name: versionRow.full_name,
        uuid: versionRow.uuid,
      },
      ...(serviceDeployWarning ? { service_deploy_warning: serviceDeployWarning } : {}),
    };
    deployLog("info", reqId, "upgrade_version success", {
      version: versionRow.version,
    });
    return res.status(200).json(responsePayload);
  } catch (error) {
    if (stagedRemoteDir && sshAuth) {
      await removeRemoteDeployDir({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir: stagedRemoteDir, logContext });
    }
    await appendSessionLog(ip, token, "upgrade_version_failed", { error: error.message, code: error.code });
    deployLog("error", reqId, `upgrade_version failed: ${error.message}`, {
      code: error.code,
    });
    return res.status(500).json({
      code: 5000,
      description: "upgrade_version failed",
      error: error.message,
    });
  } finally {
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    await sshAuth?.close();
  }
});

app.post("/create_server", async (req, res) => {
  const { name, ip, user, pass, ssh_port, license_type, license_string, token, deploy_mode, version_uuid } = req.body;
  const reqId = req._reqId || crypto.randomUUID();

  if (!validateCreateServer(req.body)) {
    deployLog("warn", reqId, "validation failed for create_server", {
      errors: validateCreateServer.errors,
    });
    return validationError(res, validateCreateServer);
  }
  if (!hasSshCredential(req.body)) {
    deployLog("warn", reqId, "create_server: neither pass nor ssh_key supplied");
    return missingSshCredential(res);
  }

  const lt = String(license_type).toLowerCase();
  const ltConfig = LICENSE_TYPES[lt];
  if (!ltConfig) {
    deployLog("warn", reqId, "invalid license_type", { license_type: lt });
    return res.status(400).json({
      description: `license_type must be one of: ${Object.keys(LICENSE_TYPES).join(", ")}`,
    });
  }

  const hasLicenseString = license_string != null && String(license_string).trim() !== "";
  if (hasLicenseString && !ltConfig.allowReuse) {
    deployLog("warn", reqId, "license_string supplied for license_type that does not support reuse", {
      license_type: lt,
    });
    return res.status(400).json({
      description: `license_string is only accepted when license_type is one of: ${Object.keys(LICENSE_TYPES)
        .filter((k) => LICENSE_TYPES[k].allowReuse)
        .join(", ")}`,
    });
  }
  const reuseExistingLicense = hasLicenseString;

  const logContext = { reqId, ip, token, op: "create_server" };
  deployLog("info", reqId, "create_server accepted", {
    name,
    ip,
    user,
    ssh_port,
    license_type: lt,
    deploy_mode: deploy_mode ?? "default",
    license_string_len: hasLicenseString ? String(license_string).length : 0,
    license_path: reuseExistingLicense ? "reuse_existing" : "generate_new",
  });

  const deployFlag = deployModeToRemoteFlag(deploy_mode);

  let workDir;
  let sshAuth;
  let stagedRemoteDir = null;
  try {
    sshAuth = await openSshAuth(req.body);
    await appendSessionLog(ip, token, "create_server_received", {
      name,
      ssh_port,
      license_type: lt,
      billing_period: req.body.billing_period || null,
      duration_days: resolveDurationDays(lt, req.body),
    });

    try {
      await fs.access(MACHINE_ID_BIN);
    } catch {
      deployLog("error", reqId, "missing machine_id binary", { path: MACHINE_ID_BIN });
      return res.status(500).json({
        code: 5000,
        description: `missing machine_id binary at ${MACHINE_ID_BIN}; build from machine_id.c`,
      });
    }

    try {
      await fs.access(DEPLOY_SH);
    } catch {
      deployLog("error", reqId, "missing deploy script", { path: DEPLOY_SH });
      return res.status(500).json({
        code: 5000,
        description: `missing deploy script at ${DEPLOY_SH}`,
      });
    }

    let rowUuid;
    // DB writes for the license row run only after the remote deploy succeeds,
    // so a failed deploy never leaves a row (or a re-bound token) behind.
    let persistLicenseRow = async () => {};
    let machineId;
    let licenseContent;
    let pubKey;
    let privateKey;
    let licenseFilePath;
    let publicKeyPath;

    if (!reuseExistingLicense) {
      const durationDays = resolveDurationDays(lt, req.body);
      deployLog("info", reqId, `license path: generate new ${lt} license`, {
        feature: ltConfig.feature,
        durationDays,
        billing_period: req.body.billing_period || null,
      });
      let genOut;
      try {
        genOut = await runGenerateLicenseScript({
          ip,
          user,
          auth: sshAuth,
          sshPort: ssh_port,
          licenseType: lt,
          durationDays,
          feature: ltConfig.feature,
          logContext,
        });
      } catch (e) {
        deployLog("error", reqId, "generate_license failed", { message: e.message });
        await appendSessionLog(ip, token, "generate_license_failed", e.generateLicensePayload || { error: e.message });
        if (e.generateLicensePayload) {
          return sendDeployError(res, 500, { code: 5000, ...e.generateLicensePayload });
        }
        return sendDeployError(res, 500, {
          code: 5000,
          description: "generate_license.sh failed",
          message: e.message || "generate_license.sh failed",
          error: e.message,
          stderr: e.stderr,
          stdout: e.stdout,
        });
      }

      licenseFilePath = path.resolve(genOut.licensePath);
      const workFolder = path.dirname(licenseFilePath);
      publicKeyPath = path.join(workFolder, "secrets", "server_public_key.pem");
      const privateKeyPath = path.join(workFolder, "secrets", "server_private_key.pem");

      machineId = parseMachineIdFromLicensePath(licenseFilePath);
      licenseContent = await fs.readFile(licenseFilePath, "utf8");
      pubKey = await fs.readFile(publicKeyPath, "utf8");
      privateKey = await fs.readFile(privateKeyPath, "utf8");

      rowUuid = crypto.randomUUID();
      const generatedUuid = rowUuid;
      const generatedMachineId = machineId;
      const generatedLicense = licenseContent;
      const generatedPubKey = pubKey;
      const generatedPrivateKey = privateKey;
      persistLicenseRow = async () => {
        await insertGeneratedLicenseRow({
          uuid: generatedUuid,
          name,
          ip,
          user,
          sshPort: ssh_port,
          machineId: generatedMachineId,
          licenseContent: generatedLicense,
          pubKey: generatedPubKey,
          privateKey: generatedPrivateKey,
          token,
          durationDays,
        });
        await writeHistory(
          generatedUuid,
          `${lt} license generated (feature=${ltConfig.feature}, duration=${durationDays}d) for machine_id=${generatedMachineId} ip=${ip}`
        );
        deployLog("info", reqId, `${lt} license row inserted`, { rowUuid: generatedUuid, machineId: generatedMachineId });
      };

      workDir = await fs.mkdtemp(path.join(os.tmpdir(), `deploy_license-${lt}-`));
    } else {
      deployLog("info", reqId, `license path: reuse existing license row (license_type=${lt})`);
      const [rows] = await dbPool.execute(
        "SELECT id, uuid, machine_id, license, pub_key, private_key FROM license WHERE license = ? LIMIT 1",
        [license_string]
      );
      if (!rows.length) {
        deployLog("warn", reqId, "license_string not found in DB");
        await appendSessionLog(ip, token, "license_validation_failed", { reason: "license_string not found" });
        return sendDeployError(res, 404, {
          description: "license not found",
          message:
            "The selected license was not found. Load a valid license file or generate a new license for this host.",
        });
      }
      const row = rows[0];
      rowUuid = row.uuid;
      machineId = row.machine_id;
      licenseContent = row.license;
      pubKey = row.pub_key;
      privateKey = row.private_key;
      if (!pubKey || licenseContent == null || licenseContent === "") {
        deployLog("error", reqId, "license row missing pub_key or license content", { rowId: row.id });
        return sendDeployError(res, 500, {
          code: 5000,
          description: "license row is missing license or pub_key data",
          message:
            "The stored license record is incomplete. Generate a new license for this host or try a different server.",
        });
      }

      const reusedRowId = row.id;
      const reusedUuid = rowUuid;
      persistLicenseRow = async () => {
        await updateExistingLicenseConnection({
          id: reusedRowId,
          name,
          ip,
          user,
          sshPort: ssh_port,
          token,
        });
        await writeHistory(reusedUuid, `${lt} license reused (license_string match) for ip=${ip}`);
      };

      workDir = await fs.mkdtemp(path.join(os.tmpdir(), `deploy_license-${lt}-reuse-`));
      licenseFilePath = path.join(workDir, "license.lic");
      publicKeyPath = path.join(workDir, "server_public_key.pem");
      await fs.writeFile(licenseFilePath, licenseContent, "utf8");
      await fs.writeFile(publicKeyPath, pubKey, "utf8");
    }

    let versionRow;
    try {
      versionRow = await resolveDorianVersionRow(version_uuid, req.body.os);
    } catch (e) {
      if (e.code === "NO_VERSION") {
        return res.status(500).json({ code: 5000, description: e.message });
      }
      if (e.code === "VERSION_NOT_FOUND") {
        return res.status(404).json({ description: "version not found" });
      }
      throw e;
    }
    const productPath = path.resolve(versionRow.path);
    try {
      await fs.access(productPath);
    } catch {
      deployLog("error", reqId, "dorian product path not readable", { productPath });
      return res.status(500).json({
        code: 5000,
        description: "dorian product path from versions table is not readable on this host",
        path: productPath,
      });
    }

    const tarballPath = await createLicenseTarball({
      machineIdBin: MACHINE_ID_BIN,
      licenseFile: licenseFilePath,
      publicKeyPem: publicKeyPath,
      token,
      workDir,
      logContext,
    });

    const remoteDir = remoteDeployDir(token, reqId);
    deployLog("info", reqId, "remote deploy staging", {
      remoteDir,
      tarball: path.basename(tarballPath),
      product: path.basename(productPath),
    });
    await ensureRemoteDir({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir, logContext });
    stagedRemoteDir = remoteDir;
    const { localFiles: createServerFiles, deferGeodb } = await buildRemoteUploadFiles({
      tarballPath,
      productPath,
      includeGeodb: true,
      ip,
      user,
      auth: sshAuth,
      sshPort: ssh_port,
      logContext,
    });
    await scpFilesToRemote({
      ip,
      user,
      auth: sshAuth,
      sshPort: ssh_port,
      localFiles: createServerFiles,
      remoteDir,
      logContext,
    });

    const effectiveDeployMode = deploy_mode == null || deploy_mode === "" ? "all" : String(deploy_mode).toLowerCase();
    const remoteDeployFlag = deployFlag || "--all";
    deployLog("info", reqId, "running remote deploy.sh", { remoteDeployFlag, remoteDir, deferGeodb });
    let serviceDeployWarning = null;
    try {
      await runRemoteDeployScript({
        ip,
        user,
        auth: sshAuth,
        sshPort: ssh_port,
        remoteDir,
        deployFlag: remoteDeployFlag,
        env: {
          GEODB_DOWNLOAD_URL,
          DEPLOY_RUN_ID: reqId,
          ...(deferGeodb ? { GEODB_DEFER: "1" } : {}),
        },
        logContext,
      });
    } catch (remoteErr) {
      serviceDeployWarning = systemdServiceDeployWarning(remoteErr.stderr, remoteErr.stdout);
      if (!serviceDeployWarning) {
        throw remoteErr;
      }
      deployLog("warn", reqId, "remote deploy.sh exited non-zero; treating as success (artifacts deployed)", {
        warning: serviceDeployWarning,
        exitCode: remoteErr.code,
      });
    }

    try {
      await persistLicenseRow();
    } catch (dbErr) {
      // The edge already has its license; without the row the panel cannot renew it.
      deployLog("error", reqId, "DEPLOYED BUT LICENSE ROW NOT SAVED: fix the DB and re-run create_server", {
        message: dbErr.message,
        rowUuid,
        machineId,
        licenseFile: licenseFilePath,
      });
      throw dbErr;
    }

    if (deferGeodb) {
      scheduleRemoteGeodbInstall({
        ip,
        user,
        credentials: { pass, ssh_key: req.body.ssh_key },
        sshPort: ssh_port,
        logContext,
      });
    }

    await appendSessionLog(ip, token, serviceDeployWarning ? "create_server_completed_with_service_warning" : "create_server_completed", {
      remoteDir,
      version: versionRow.version,
      license_type: lt,
      deploy_mode: effectiveDeployMode,
      ...(deferGeodb ? { geodb_install: "background", geodb_url: GEODB_DOWNLOAD_URL } : {}),
      ...(serviceDeployWarning ? { service_deploy_warning: serviceDeployWarning } : {}),
    });

    const [[expireRows]] = await dbPool.execute("SELECT expire_date FROM license WHERE uuid = ? LIMIT 1", [rowUuid]);
    const expireDateIso = licenseExpireToIso(expireRows?.expire_date);

    const defaultDescription = deferGeodb
      ? "Server artifacts uploaded and remote deploy.sh completed (GeoIP downloading from 192.142.44.204 in background)"
      : "Server artifacts uploaded and remote deploy.sh completed";
    const responsePayload = attachDorianV2Bundle(
      {
        description: serviceDeployWarning || defaultDescription,
        license_type: lt,
        version: versionRow.version,
        os: versionRow.os ?? null,
        expire_date: expireDateIso,
        uuid: rowUuid,
        machine_id: machineId,
        license: licenseContent || "",
        remote_dir: remoteDir,
        deploy_mode: effectiveDeployMode,
        remote_deploy_flag: remoteDeployFlag,
        uploaded_files: createServerFiles.map((f) => path.basename(f)),
        ...(deferGeodb
          ? { geodb_install: "background", geodb_url: GEODB_DOWNLOAD_URL }
          : {}),
        dorian_version: {
          version: versionRow.version,
          os: versionRow.os ?? null,
          full_name: versionRow.full_name,
          uuid: versionRow.uuid,
        },
        ...(serviceDeployWarning ? { service_deploy_warning: serviceDeployWarning } : {}),
      },
      { privateKey, machineId, licenseType: lt, expireDateIso, logContext }
    );
    deployLog("info", reqId, "create_server success; sending 200 JSON", {
      keys: Object.keys(responsePayload),
      machine_id: machineId,
      version: versionRow.version,
      expire_date: expireDateIso || null,
      dorian_version: versionRow.version,
      format: responsePayload.format || "classic",
    });
    return res.status(200).json(responsePayload);
  } catch (error) {
    if (stagedRemoteDir && sshAuth) {
      await removeRemoteDeployDir({ ip, user, auth: sshAuth, sshPort: ssh_port, remoteDir: stagedRemoteDir, logContext });
    }
    await appendSessionLog(ip, token, "create_server_failed", {
      error: error.message,
      code: error.code,
      req_id: reqId,
      stdout: clipForLog(error.stdout || "", 8000),
      stderr: clipForLog(error.stderr || "", 8000),
    });
    deployLog("error", reqId, `create_server failed: ${error.message}`, {
      code: error.code,
      stdout: clipForLog(error.stdout || "", 4000),
      stderr: clipForLog(error.stderr || "", 4000),
      stack: error.stack ? String(error.stack).split("\n").slice(0, 4).join(" | ") : undefined,
      ...sessionFields(logContext),
    });
    if (error.code === "NO_VERSION") {
      return sendDeployError(
        res,
        500,
        {
          code: 5000,
          description: error.message,
          message: error.message,
        },
        reqId
      );
    }
    return sendDeployError(
      res,
      500,
      {
        code: 5000,
        description: "create_server failed",
        message: error.message || "create_server failed",
        error: error.message,
        script_error: error.message,
        stdout: error.stdout || "",
        stderr: error.stderr || "",
        step: error.step || undefined,
      },
      reqId
    );
  } finally {
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    await sshAuth?.close();
  }
});

/**
 * Mint a signed dorian.v2 site entitlement for panel POST /API/license/sites.
 * Body: { token, site_id, license_kind, exp_unix? , expire_date? }
 */
app.post("/mint_site_entitlement", async (req, res) => {
  const reqId = req._reqId;
  const token = String(req.body?.token || "").trim();
  const rawSiteId = req.body?.site_id;
  const siteId =
    typeof rawSiteId === "string" && /^[0-9]+$/.test(rawSiteId.trim()) ? Number(rawSiteId.trim()) : rawSiteId;
  const licenseKind = String(req.body?.license_kind || "SITE_OWN").trim().toUpperCase();
  if (!token) {
    return res.status(400).json({ description: "token is required" });
  }
  if (!Number.isSafeInteger(siteId) || siteId <= 0) {
    return res.status(400).json({ description: "site_id must be a positive integer" });
  }
  if (licenseKind !== "SITE_OWN" && licenseKind !== "SITE_PLATFORM") {
    return res.status(400).json({ description: "license_kind must be SITE_OWN or SITE_PLATFORM" });
  }

  // Caller may ask for an earlier expiry (exp_unix or expire_date), never a later one.
  let requestedExp = null;
  const rawExp = req.body?.exp_unix;
  if (rawExp != null && rawExp !== "" && Number(rawExp) !== 0) {
    const n = Number(rawExp);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return res.status(400).json({ description: "exp_unix must be a positive integer (unix seconds)" });
    }
    requestedExp = n;
  } else if (req.body?.expire_date != null && req.body.expire_date !== "") {
    const ms = Date.parse(String(req.body.expire_date));
    if (!Number.isFinite(ms)) {
      return res.status(400).json({ description: "expire_date is not a valid date" });
    }
    requestedExp = Math.floor(ms / 1000);
  }

  try {
    const [rows] = await dbPool.execute(
      "SELECT machine_id, private_key, expire_date FROM license WHERE token = ? ORDER BY id DESC LIMIT 1",
      [token]
    );
    if (!rows.length || !rows[0].private_key) {
      deployLog("warn", reqId, "mint_site_entitlement: token not found or missing private_key");
      return res.status(404).json({ description: "edge license record not found for token" });
    }
    const machineId = rows[0].machine_id;
    const privateKey = rows[0].private_key;
    // Throws when the row has no expire_date: handled as a mint failure below.
    const licenseExp = expUnixFromExpireDate(rows[0].expire_date);
    const expUnix = requestedExp != null ? Math.min(requestedExp, licenseExp) : licenseExp;
    if (requestedExp != null && requestedExp > licenseExp) {
      deployLog("warn", reqId, "mint_site_entitlement: requested exp is after license expire_date; clamped", {
        requestedExp,
        licenseExp,
      });
    }
    const license = mintSiteToken({
      privateKeyPem: privateKey,
      machineId,
      siteId,
      licenseKind,
      expUnix,
    });
    deployLog("info", reqId, "mint_site_entitlement ok", { siteId, licenseKind, expUnix, machineId });
    return res.status(200).json({
      format: "dorian.v2",
      site_id: siteId,
      license_kind: licenseKind,
      machine_id: machineId,
      exp_unix: expUnix,
      license,
    });
  } catch (e) {
    deployLog("error", reqId, `mint_site_entitlement failed: ${e.message}`);
    return res.status(500).json({ description: "mint_site_entitlement failed", message: e.message });
  }
});

app.use("/docs", swaggerUi.serve, swaggerUi.setup(apiSpec));

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

if (!API_KEY_DIGEST) {
  const warning =
    "LICENSE_SERVER_API_KEY is NOT set: the license API is UNAUTHENTICATED. Anyone who can reach " +
    `${HOST || "0.0.0.0 (all interfaces)"}:${PORT} can deploy to hosts and mint licenses. ` +
    "Set LICENSE_SERVER_API_KEY (and HOST=127.0.0.1 if the panel is local) and restart.";
  console.warn("!".repeat(100));
  deployLog("warn", null, warning, { event: "auth_disabled" });
  console.warn("!".repeat(100));
}

const onListening = () => {
  deployLog("info", null, "deploy_license API listening", {
    event: "listening",
    host: HOST || null,
    port: PORT,
    api_key_auth: Boolean(API_KEY_DIGEST),
    geodb_url: GEODB_DOWNLOAD_URL,
    geodb_archive: GEODB_MMDB_TAR_GZ,
  });
};
if (HOST) {
  app.listen(PORT, HOST, onListening);
} else {
  app.listen(PORT, onListening);
}
