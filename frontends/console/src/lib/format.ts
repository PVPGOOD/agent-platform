export const number = (value: number): string => new Intl.NumberFormat("zh-CN").format(value);
const oneDecimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const tokenUnits = ["", "k", "m", "b"] as const;
export function formatTokens(value: number): string {
  let unit = 0;
  while (value >= 999.95 && unit < tokenUnits.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${oneDecimal.format(value)}${tokenUnits[unit]}`;
}
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
export const formatPercent = (ratio: number): string => percent.format(ratio);
export const formatDuration = (milliseconds: number | undefined): string => {
  if (milliseconds === undefined) return "未记录";
  return milliseconds < 1000
    ? `${number(milliseconds)} ms`
    : `${oneDecimal.format(milliseconds / 1000)} s`;
};
export const dateTime = (value: string): string =>
  new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  }).format(new Date(value));
export const time = (value: string): string =>
  new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  }).format(new Date(value));

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}
