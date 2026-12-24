#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const home = os.homedir();
const workspace = path.resolve(
  process.env.PW_WATCHDOG_WORKSPACE || findPlaywrightWorkspace(path.dirname(scriptPath)) || process.cwd(),
);
const baseDir = process.env.PW_WATCHDOG_LOG_DIR || path.join(home, "Library/Logs/playwright-watchdog");
const incidentsDir = path.join(baseDir, "incidents");
const logFile = path.join(baseDir, "watchdog.log");
const pidFile = path.join(baseDir, "watchdog.pid");
const chromeDir = path.join(home, "Library/Application Support/Google/Chrome");
const devtoolsPortFile = path.join(chromeDir, "DevToolsActivePort");
const daemonRoot = path.join(home, "Library/Caches/ms-playwright/daemon");
const chromeApp = "Google Chrome";
const browserName = "chrome";
const chromeProcessNeedle = "/Google Chrome.app/Contents/MacOS/Google Chrome";
const daemonNeedle = "cliDaemon.js";
const cdpTarget = "remote-debugging://chrome";
const intervalMs = positiveInt(process.env.PW_WATCHDOG_INTERVAL_MS, 10_000);
const attachTimeoutMs = 45_000;
const initialBackoffMs = 15_000;
const maxBackoffMs = 300_000;
const failThreshold = 2;
const maxIncidentDirs = 30;

function pickBin(preferred, fallback) {
  return fs.existsSync(preferred) ? preferred : fallback;
}

const nodeBinDir = path.dirname(process.execPath);
const localBinDir = path.join(home, ".local/node/bin");
const envPath = [nodeBinDir, localBinDir, process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin"].join(":");
const pwCli = process.env.PLAYWRIGHT_CLI || pickBin(path.join(localBinDir, "playwright-cli"), "playwright-cli");
const peekaboo = process.env.PEEKABOO_CLI || pickBin(path.join(localBinDir, "peekaboo"), "peekaboo");

const promptPattern = /(要\s*允许[\s\S]{0,12}远程调试|(?<!不)允许[\s\S]{0,12}远程调试|allow\s+remote\s+debugging|remote\s+debugging\s+permission)/i;
const allowButtonLabels = new Set(["允许", "允许远程调试", "allow", "allowremotedebugging"]);

let stopping = false;
let currentAttach = null;

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function findPlaywrightWorkspace(startDir) {
  let dir = startDir;
  while (true) {
    if (fs.existsSync(path.join(dir, ".playwright"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function ensureDirs() {
  fs.mkdirSync(incidentsDir, { recursive: true });
}

function timestamp() {
  return new Date().toISOString();
}

function log(level, event, fields) {
  ensureDirs();
  const suffix = fields === undefined ? "" : ` ${JSON.stringify(fields)}`;
  const line = `[${timestamp()}] ${level.toUpperCase()} ${event}${suffix}`;
  fs.appendFileSync(logFile, line + "\n");
  if (!process.env.PW_WATCHDOG_DETACHED) {
    console.error(line);
  }
}

function rotateLog() {
  try {
    if (fs.statSync(logFile).size <= 5 * 1024 * 1024) return;
  } catch {
    return;
  }
  try {
    fs.rmSync(logFile + ".1", { force: true });
    fs.renameSync(logFile, logFile + ".1");
  } catch {}
}

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || workspace,
    encoding: "utf8",
    timeout: options.timeout || 8_000,
    killSignal: "SIGTERM",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PATH: envPath },
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error ? String(result.error.message || result.error) : "",
  };
}

function parseJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile() {
  try {
    const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function processCommand(pid) {
  const result = runSync("ps", ["-p", String(pid), "-o", "command="], { timeout: 3_000 });
  return result.ok ? result.stdout.trim() : "";
}

function runningWatchdogPid() {
  const pid = readPidFile();
  if (!pid || !isPidAlive(pid)) return null;
  const command = processCommand(pid);
  if (!command.includes(path.basename(scriptPath))) return null;
  return pid;
}

function findChromeMainPids() {
  const result = runSync("ps", ["-axo", "pid=,command="], { timeout: 3_000 });
  if (!result.ok) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(chromeProcessNeedle) && !line.includes("--type="))
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => Number.isInteger(pid));
}

function findDaemonPids() {
  const result = runSync("ps", ["-axo", "pid=,command="], { timeout: 3_000 });
  if (!result.ok) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(daemonNeedle) && line.includes(` ${browserName} `) && line.includes(cdpTarget))
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => Number.isInteger(pid));
}

function readDevtoolsPort() {
  try {
    const firstLine = fs.readFileSync(devtoolsPortFile, "utf8").trim().split(/\r?\n/)[0];
    const port = Number.parseInt(firstLine, 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function isPortOpen(port) {
  if (!port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(600, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function daemonConnectedTo(pid, port) {
  if (!port) return false;
  const result = runSync("lsof", ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fn"], {
    timeout: 4_000,
  });
  return result.ok && result.stdout.split("\n").some((line) => line.startsWith("n") && line.includes("->"));
}

function readPlaywrightSession() {
  const result = runSync(pwCli, ["list", "--json"], { timeout: 8_000 });
  const parsed = result.ok ? parseJson(result.stdout) : null;
  const browser = parsed?.browsers?.find((item) => item.name === browserName) || null;
  return {
    ok: result.ok,
    browser: browser
      ? {
          name: browser.name,
          status: browser.status,
          attached: browser.attached === true,
          workspace: browser.workspace,
        }
      : null,
    error: result.ok ? "" : (result.error || result.stderr || result.stdout).trim().slice(0, 500),
  };
}

async function checkHealth() {
  const chromePids = findChromeMainPids();
  const chromeRunning = chromePids.length > 0;
  const port = readDevtoolsPort();
  const cdpReachable = chromeRunning ? await isPortOpen(port) : false;
  let daemonPid = null;
  if (chromeRunning && cdpReachable) {
    daemonPid = findDaemonPids().find((pid) => daemonConnectedTo(pid, port)) || null;
  }
  return {
    healthy: chromeRunning && cdpReachable && daemonPid !== null,
    chromeRunning,
    chromePids,
    port,
    cdpReachable,
    daemonPid,
  };
}

function copyIfExists(source, destination) {
  try {
    fs.copyFileSync(source, destination);
    return true;
  } catch {
    return false;
  }
}

function snapshotDaemonLogs(incidentDir, prefix) {
  let entries = [];
  try {
    entries = fs.readdirSync(daemonRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const name of ["chrome.err", "chrome.session"]) {
      const source = path.join(daemonRoot, entry.name, name);
      if (fs.existsSync(source)) {
        copyIfExists(source, path.join(incidentDir, `${prefix}-${entry.name}-${name}`));
      }
    }
  }
}

function pruneIncidents() {
  try {
    const dirs = fs
      .readdirSync(incidentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const name of dirs.slice(maxIncidentDirs)) {
      fs.rmSync(path.join(incidentsDir, name), { recursive: true, force: true });
    }
  } catch {}
}

function createIncident(reason, health) {
  ensureDirs();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const incidentDir = path.join(incidentsDir, stamp);
  fs.mkdirSync(incidentDir, { recursive: true });
  fs.writeFileSync(
    path.join(incidentDir, "event.json"),
    JSON.stringify({ at: timestamp(), reason, workspace, health }, null, 2) + "\n",
  );

  const listResult = runSync(pwCli, ["list", "--json"], { timeout: 8_000 });
  fs.writeFileSync(
    path.join(incidentDir, "playwright-list.txt"),
    `ok=${listResult.ok} status=${listResult.status} error=${listResult.error}\n${listResult.stdout}\n${listResult.stderr}\n`,
  );

  const psResult = runSync("ps", ["-axo", "pid=,ppid=,command="], { timeout: 4_000 });
  const psLines = psResult.stdout
    .split("\n")
    .filter((line) => /cliDaemon\.js|Google Chrome\.app|playwright-watchdog/.test(line))
    .join("\n");
  fs.writeFileSync(path.join(incidentDir, "processes.txt"), psLines + "\n");

  const port = health.port || readDevtoolsPort() || 9222;
  const lsofResult = runSync("lsof", ["-nP", `-iTCP:${port}`], { timeout: 4_000 });
  fs.writeFileSync(
    path.join(incidentDir, "lsof-cdp.txt"),
    `ok=${lsofResult.ok} status=${lsofResult.status} error=${lsofResult.error}\n${lsofResult.stdout}\n${lsofResult.stderr}\n`,
  );

  copyIfExists(devtoolsPortFile, path.join(incidentDir, "DevToolsActivePort"));
  snapshotDaemonLogs(incidentDir, "before");
  pruneIncidents();
  return incidentDir;
}

function normalizeLabel(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[?？:：….]+$/g, "")
    .toLowerCase();
}

function listChromeWindows() {
  const result = runSync(peekaboo, ["window", "list", "--app", chromeApp, "--json"], { timeout: 6_000 });
  const parsed = result.ok ? parseJson(result.stdout) : null;
  const windows = parsed?.data?.windows;
  return Array.isArray(windows) ? windows : [];
}

function isSmallWindow(win) {
  const width = Number(win?.bounds?.width || 0);
  const height = Number(win?.bounds?.height || 0);
  return width >= 150 && height >= 60 && width <= 1000 && height <= 700;
}

function observeWindow(win) {
  const result = runSync(
    peekaboo,
    ["see", "--app", chromeApp, "--window-id", String(win.window_id), "--json", "--no-screenshot", "--tree", "--timeout", "5s"],
    { timeout: 7_000 },
  );
  if (!result.ok) return null;
  const parsed = parseJson(result.stdout);
  return parsed?.success === false ? null : parsed?.data || null;
}

function findAllowButton(elements) {
  for (const element of elements) {
    const role = String(element.ax_role || element.role || "").toLowerCase();
    if (role !== "axbutton" && role !== "button") continue;
    if (element.is_enabled === false || !element.id) continue;
    const label = normalizeLabel(element.label || element.title || element.value || element.description);
    if (allowButtonLabels.has(label)) return element;
  }
  return null;
}

function detectAndAllowPermissionPopup() {
  const windows = listChromeWindows();
  const candidates = windows
    .filter((win) => win?.window_id)
    .filter((win) => win.is_on_screen === true)
    .filter((win) => isSmallWindow(win) || promptPattern.test(String(win.window_title || "")))
    .sort((a, b) => {
      const area = (win) => Number(win?.bounds?.width || 0) * Number(win?.bounds?.height || 0);
      return area(a) - area(b);
    });

  for (const win of candidates) {
    const data = observeWindow(win);
    if (!data) continue;
    const elements = Array.isArray(data.ui_elements) ? data.ui_elements : [];
    const allText = [
      data.window_title || "",
      ...elements.flatMap((element) =>
        Object.values(element || {}).filter((value) => typeof value === "string"),
      ),
    ].join("\n");
    const promptMatched = promptPattern.test(allText);
    if (!promptMatched) continue;
    if (data.is_dialog !== true && !isSmallWindow(win)) continue;
    const allowButton = findAllowButton(elements);
    if (!allowButton || !data.snapshot_id) continue;

    const clickResult = runSync(
      peekaboo,
      [
        "click",
        "--app",
        chromeApp,
        "--window-id",
        String(win.window_id),
        "--on",
        allowButton.id,
        "--snapshot",
        data.snapshot_id,
        "--no-auto-focus",
        "--json",
      ],
      { timeout: 8_000 },
    );
    const clickJson = clickResult.ok ? parseJson(clickResult.stdout) : null;
    const clicked = clickResult.ok && clickJson?.success !== false;
    return {
      clicked,
      windowId: win.window_id,
      windowTitle: data.window_title || win.window_title || "",
      buttonId: allowButton.id,
      buttonLabel: allowButton.label || allowButton.title || allowButton.value || "",
      error: clicked ? "" : (clickResult.error || clickResult.stderr || clickResult.stdout).trim().slice(0, 500),
    };
  }
  return { clicked: false };
}

function sleep(ms) {
  const end = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      if (stopping || Date.now() >= end) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(500, end - Date.now()));
    };
    tick();
  });
}

function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function appendCapped(current, chunk, cap = 128 * 1024) {
  const combined = current + chunk.toString();
  return combined.length > cap ? combined.slice(combined.length - cap) : combined;
}

async function reconnect(health, incidentDir) {
  const attachArgs = ["attach", `--cdp=${cdpTarget}`, "--idle-timeout=0"];
  const attemptStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const attemptLog = path.join(incidentDir || baseDir, `attach-${attemptStamp}.log`);
  log("INFO", "reattach_start", { args: attachArgs, incidentDir: incidentDir || null });

  const child = spawn(pwCli, attachArgs, {
    cwd: workspace,
    env: { ...process.env, PATH: envPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  currentAttach = child;
  let output = "";
  let exitInfo = null;
  let spawnError = "";
  child.stdout.on("data", (chunk) => {
    output = appendCapped(output, chunk);
  });
  child.stderr.on("data", (chunk) => {
    output = appendCapped(output, chunk);
  });
  child.once("error", (error) => {
    spawnError = String(error?.message || error);
    exitInfo = { code: null, signal: null, error: spawnError };
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal, error: spawnError };
  });

  const startedAt = Date.now();
  let popupClicks = 0;
  while (!exitInfo && !stopping && Date.now() - startedAt < attachTimeoutMs) {
    await sleep(1_000);
    if (exitInfo || stopping) break;
    if (popupClicks >= 2) continue;
    const popup = detectAndAllowPermissionPopup();
    if (popup.clicked) {
      popupClicks += 1;
      log("INFO", "permission_popup_allowed", popup);
    } else if (popup.error) {
      log("WARN", "permission_popup_click_failed", popup);
    }
  }

  let timedOut = false;
  if (!exitInfo) {
    timedOut = true;
    child.kill("SIGTERM");
    await waitForChildExit(child, 2_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    exitInfo = { code: child.exitCode, signal: child.signalCode, error: "timeout" };
  }
  currentAttach = null;

  let after = await checkHealth();
  if (!after.healthy && !stopping) {
    for (let i = 0; i < 4 && !after.healthy; i++) {
      await sleep(500);
      after = await checkHealth();
    }
  }
  const recovered = exitInfo.code === 0 && after.healthy;
  fs.writeFileSync(
    attemptLog,
    [
      `at=${timestamp()}`,
      `args=${JSON.stringify(attachArgs)}`,
      `exit=${JSON.stringify(exitInfo)}`,
      `timedOut=${timedOut}`,
      `popupClicks=${popupClicks}`,
      `recovered=${recovered}`,
      `healthBefore=${JSON.stringify(health)}`,
      `healthAfter=${JSON.stringify(after)}`,
      "--- attach output ---",
      output,
    ].join("\n") + "\n",
  );
  if (incidentDir && !recovered) snapshotDaemonLogs(incidentDir, `after-${attemptStamp}`);
  return { recovered, exit: exitInfo, timedOut, popupClicks, after, attachLog: attemptLog };
}

async function monitorLoop() {
  let state = null;
  let consecutiveFailures = 0;
  let backoffMs = initialBackoffMs;
  let nextAttemptAt = 0;
  let incidentDir = null;

  while (!stopping) {
    const health = await checkHealth();
    if (stopping) break;

    if (!health.chromeRunning) {
      if (state !== "waiting_chrome") {
        log("INFO", "chrome_not_running_waiting", { previousState: state });
      }
      state = "waiting_chrome";
      consecutiveFailures = 0;
      backoffMs = initialBackoffMs;
      nextAttemptAt = 0;
      incidentDir = null;
      await sleep(intervalMs);
      continue;
    }

    if (health.healthy) {
      if (state !== "healthy") {
        log("INFO", "playwright_session_healthy", {
          previousState: state,
          daemonPid: health.daemonPid,
          chromePids: health.chromePids,
          port: health.port,
        });
      }
      state = "healthy";
      consecutiveFailures = 0;
      backoffMs = initialBackoffMs;
      nextAttemptAt = 0;
      incidentDir = null;
      await sleep(intervalMs);
      continue;
    }

    consecutiveFailures += 1;
    if (consecutiveFailures < failThreshold) {
      await sleep(intervalMs);
      continue;
    }

    if (Date.now() < nextAttemptAt) {
      await sleep(Math.min(intervalMs, Math.max(500, nextAttemptAt - Date.now())));
      continue;
    }

    if (state !== "disconnected") {
      log("WARN", "playwright_disconnect_detected", { health, consecutiveFailures });
      try {
        incidentDir = createIncident("playwright_disconnect_detected", health);
        log("INFO", "incident_saved", { incidentDir });
      } catch (error) {
        incidentDir = null;
        log("WARN", "incident_save_failed", { error: String(error?.message || error) });
      }
    }
    state = "disconnected";

    const result = await reconnect(health, incidentDir);
    if (result.recovered) {
      log("INFO", "playwright_reconnected", {
        popupClicks: result.popupClicks,
        attachLog: result.attachLog,
        health: result.after,
      });
      state = "healthy";
      consecutiveFailures = 0;
      backoffMs = initialBackoffMs;
      nextAttemptAt = 0;
      incidentDir = null;
    } else {
      const nextDelay = backoffMs;
      nextAttemptAt = Date.now() + nextDelay;
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      log("ERROR", "playwright_reconnect_failed", {
        exit: result.exit,
        timedOut: result.timedOut,
        popupClicks: result.popupClicks,
        attachLog: result.attachLog,
        nextRetryMs: nextDelay,
      });
    }
    await sleep(intervalMs);
  }
}

function cleanupPidFile() {
  try {
    if (readPidFile() === process.pid) fs.rmSync(pidFile, { force: true });
  } catch {}
}

async function runForeground() {
  ensureDirs();
  rotateLog();
  try {
    fs.writeFileSync(pidFile, String(process.pid) + "\n", { flag: "wx" });
  } catch {
    const existing = runningWatchdogPid();
    if (existing) {
      console.error(`watchdog already running (pid ${existing})`);
      process.exitCode = 1;
      return;
    }
    fs.rmSync(pidFile, { force: true });
    fs.writeFileSync(pidFile, String(process.pid) + "\n", { flag: "wx" });
  }

  const onSignal = () => {
    stopping = true;
    if (currentAttach) currentAttach.kill("SIGTERM");
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("exit", cleanupPidFile);

  log("INFO", "watchdog_started", {
    pid: process.pid,
    workspace,
    intervalMs,
    playwrightCli: pwCli,
    peekaboo,
  });

  try {
    await monitorLoop();
  } catch (error) {
    log("ERROR", "watchdog_crashed", { error: String(error?.stack || error) });
    process.exitCode = 1;
  } finally {
    cleanupPidFile();
    log("INFO", "watchdog_stopped", { pid: process.pid });
  }
}

async function startBackground() {
  ensureDirs();
  const existing = runningWatchdogPid();
  if (existing) {
    console.log(`watchdog 已在运行，pid ${existing}`);
    console.log(`日志: ${logFile}`);
    return;
  }
  fs.rmSync(pidFile, { force: true });
  const child = spawn(process.execPath, [scriptPath, "run"], {
    cwd: workspace,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PW_WATCHDOG_DETACHED: "1" },
  });
  child.unref();

  let pid = null;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    pid = runningWatchdogPid();
    if (pid) break;
  }
  if (!pid) {
    console.error(`watchdog 启动失败，请查看日志: ${logFile}`);
    process.exitCode = 1;
    return;
  }
  console.log(`watchdog 已启动，pid ${pid}`);
  console.log(`日志: ${logFile}`);
  console.log(`断线现场: ${incidentsDir}`);
}

async function stopBackground() {
  const pid = runningWatchdogPid();
  if (!pid) {
    fs.rmSync(pidFile, { force: true });
    console.log("watchdog 未运行");
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    if (!isPidAlive(pid)) break;
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  if (readPidFile() === pid) fs.rmSync(pidFile, { force: true });
  console.log(`watchdog 已停止，pid ${pid}`);
}

async function printStatus() {
  const pid = runningWatchdogPid();
  const health = await checkHealth();
  const session = readPlaywrightSession();
  console.log(`watchdog: ${pid ? `运行中 (pid ${pid})` : "未运行"}`);
  console.log(`workspace: ${workspace}`);
  console.log(`log: ${logFile}`);
  console.log(`incidents: ${incidentsDir}`);
  console.log(
    `health: ${health.healthy ? "healthy" : "unhealthy"} (chrome=${health.chromeRunning ? health.chromePids.join(",") : "none"}, cdp=${health.port || "none"}/${health.cdpReachable ? "reachable" : "unreachable"}, daemon=${health.daemonPid || "none"})`,
  );
  console.log(
    `session: ${session.browser ? `${session.browser.name} status=${session.browser.status} attached=${session.browser.attached}` : "none"}${session.error ? ` error=${session.error}` : ""}`,
  );
}

const command = process.argv[2] || "status";
if (command === "run") {
  await runForeground();
} else if (command === "start") {
  await startBackground();
} else if (command === "stop") {
  await stopBackground();
} else if (command === "status") {
  await printStatus();
} else {
  console.error("Usage: playwright-watchdog.mjs <start|stop|status|run>");
  process.exitCode = 2;
}
