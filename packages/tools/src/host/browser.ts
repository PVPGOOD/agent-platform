import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { assertSafePublicUrl } from "./ssrf.js";

const execFileAsync = promisify(execFile);

function detectCloakBrowserBinaries(): string[] {
  const root = join(homedir(), ".cloakbrowser");
  if (!existsSync(root)) return [];
  try {
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("chromium-"))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    const binaries: string[] = [];
    for (const dir of dirs) {
      if (process.platform === "win32") {
        binaries.push(join(root, dir, "chrome.exe"));
      } else if (process.platform === "darwin") {
        binaries.push(
          join(root, dir, "Chromium.app", "Contents", "MacOS", "Chromium"),
          join(root, dir, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
          join(root, dir, "chrome"),
        );
      } else {
        binaries.push(join(root, dir, "chrome"), join(root, dir, "chromium"));
      }
    }
    return binaries;
  } catch {
    return [];
  }
}

export function detectHeadlessBrowser(customPath?: string): string | null {
  const candidates: string[] = [];
  if (customPath?.trim()) candidates.push(customPath.trim());
  if (process.env.CLOAKBROWSER_PATH?.trim()) candidates.push(process.env.CLOAKBROWSER_PATH.trim());
  if (process.env.BROWSER_PATH?.trim()) candidates.push(process.env.BROWSER_PATH.trim());
  candidates.push(...detectCloakBrowserBinaries());

  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function renderPageWithBrowser(
  url: string,
  options: { browserPath?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const safeUrl = await assertSafePublicUrl(url);
  const browserPath = detectHeadlessBrowser(options.browserPath);
  if (!browserPath) {
    throw new Error("未检测到本机 CloakBrowser / Chrome / Edge 无头浏览器");
  }
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 5_000), 60_000);
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  const profileDir = await mkdtemp(join(tmpdir(), "agent-platform-browser-"));
  const args = [
    "--headless",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-sync",
    "--mute-audio",
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    "--dump-dom",
    safeUrl.href,
  ];
  try {
    const { stdout } = await execFileAsync(browserPath, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return stdout;
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
