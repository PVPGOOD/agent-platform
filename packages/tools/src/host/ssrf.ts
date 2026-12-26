import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // Unique local
    if (
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb")
    )
      return true; // Link-local
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice("::ffff:".length);
      return isIP(mapped) === 4 ? isBlockedIpv4(mapped) : true;
    }
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(
  rawUrl: string,
  resolveDns: (hostname: string) => Promise<string[]> = async (host) =>
    (await lookup(host, { all: true })).map((entry) => entry.address),
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("无效的 URL 格式");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅允许访问 http 或 https 协议的公开网页");
  }
  if (parsed.username || parsed.password) {
    throw new Error("不允许在 URL 中携带凭据");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("禁止访问本地或内网主机地址");
  }
  if (isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) throw new Error("禁止访问私网、回环或保留 IP 地址");
    return parsed;
  }
  const addresses = await resolveDns(hostname);
  if (!addresses.length) throw new Error(`无法解析目标主机：${hostname}`);
  for (const addr of addresses) {
    if (isBlockedIp(addr)) throw new Error("目标域名解析到内网或保留 IP，已拒绝访问");
  }
  return parsed;
}
