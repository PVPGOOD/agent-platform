export interface ResponseSegmentConfig {
  enabled: boolean;
  startDelimiter: string;
  endDelimiter: string;
  splitDeliveries: boolean;
}

export const DEFAULT_RESPONSE_SEGMENT: ResponseSegmentConfig = {
  enabled: true,
  startDelimiter: "<msg>",
  endDelimiter: "</msg>",
  splitDeliveries: true,
};

export interface StreamingSegmentParseResult {
  completed: string[];
  currentText: string;
  pending: boolean;
  fallbackText: string | null;
}

const FALLBACK_THRESHOLD_CHARS = 80;

function stripDelimiters(text: string, start: string, end: string): string {
  return text.split(start).join("").split(end).join("").trim();
}

function trimTrailingPartialDelimiter(text: string, delimiter: string): string {
  const maxCheck = Math.min(text.length, delimiter.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (text.endsWith(delimiter.slice(0, len))) {
      return text.slice(0, text.length - len);
    }
  }
  return text;
}

/**
 * Parses a live streaming buffer into completed delimited segments plus the
 * currently-streaming segment text (with partial tags stripped). If the model
 * forgets the delimiters on long contexts, falls back smoothly once enough
 * plain text has arrived.
 */
export function parseStreamingSegments(
  raw: string,
  config: ResponseSegmentConfig,
): StreamingSegmentParseResult {
  if (!config.enabled) {
    const trimmed = raw.trim();
    return {
      completed: [],
      currentText: "",
      pending: false,
      fallbackText: trimmed || null,
    };
  }

  const start = config.startDelimiter;
  const end = config.endDelimiter;
  const completed: string[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const openIndex = raw.indexOf(start, cursor);
    if (openIndex === -1) break;
    const bodyStart = openIndex + start.length;
    const closeIndex = raw.indexOf(end, bodyStart);
    if (closeIndex === -1) {
      const liveBody = trimTrailingPartialDelimiter(raw.slice(bodyStart), end).trimStart();
      return { completed, currentText: liveBody, pending: true, fallbackText: null };
    }
    const body = raw.slice(bodyStart, closeIndex).trim();
    if (body) completed.push(body);
    cursor = closeIndex + end.length;
  }

  const tail = raw.slice(cursor);
  const trimmedTail = tail.trim();
  const maybePartialStart =
    trimmedTail.length > 0 && trimmedTail.length < start.length && start.startsWith(trimmedTail);

  if (completed.length > 0) {
    return {
      completed,
      currentText: "",
      pending: maybePartialStart || trimmedTail.length > 0,
      fallbackText: null,
    };
  }

  if (maybePartialStart) {
    return { completed: [], currentText: "", pending: true, fallbackText: null };
  }

  if (trimmedTail.length >= FALLBACK_THRESHOLD_CHARS) {
    return {
      completed: [],
      currentText: "",
      pending: false,
      fallbackText: stripDelimiters(raw, start, end) || null,
    };
  }

  return {
    completed: [],
    currentText: "",
    pending: trimmedTail.length > 0,
    fallbackText: null,
  };
}

/**
 * Finalizes a completed model output into clean, deliverable message segments.
 * Never leaks raw delimiters and never drops unclosed trailing text.
 */
export function finalizeSegments(raw: string, config?: ResponseSegmentConfig): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (!config?.enabled) return [trimmed];

  const start = config.startDelimiter;
  const end = config.endDelimiter;
  const segments: string[] = [];
  let cursor = 0;
  let foundAnyDelimiter = false;

  while (cursor < raw.length) {
    const openIndex = raw.indexOf(start, cursor);
    if (openIndex === -1) break;
    foundAnyDelimiter = true;
    const bodyStart = openIndex + start.length;
    const closeIndex = raw.indexOf(end, bodyStart);
    if (closeIndex === -1) {
      const rest = stripDelimiters(raw.slice(bodyStart), start, end);
      if (rest) segments.push(rest);
      cursor = raw.length;
      break;
    }
    const body = raw.slice(bodyStart, closeIndex).trim();
    if (body) segments.push(body);
    cursor = closeIndex + end.length;
  }

  if (!foundAnyDelimiter) {
    const cleaned = stripDelimiters(raw, start, end);
    return cleaned ? [cleaned] : [];
  }

  if (cursor < raw.length) {
    const trailing = stripDelimiters(raw.slice(cursor), start, end);
    if (trailing) segments.push(trailing);
  }

  return segments;
}

/**
 * Re-wraps archived plain-text assistant replies in the configured segment
 * delimiters before sending conversation history to the model, preventing
 * multi-turn history from acting as negative few-shot examples that cause
 * the model to drop `<msg>...</msg>` tags.
 */
export function wrapHistoryAssistantSegments(text: string, config?: ResponseSegmentConfig): string {
  const trimmed = text.trim();
  if (!trimmed || !config?.enabled) return text;
  const { startDelimiter: start, endDelimiter: end } = config;
  if (trimmed.includes(start) && trimmed.includes(end)) return trimmed;
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (paragraphs.length <= 1) return `${start}${trimmed}${end}`;
  return paragraphs.map((part) => `${start}${part}${end}`).join("\n");
}
