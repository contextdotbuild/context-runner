import { stripVTControlCharacters } from "node:util";

// Keep a bare -p print switch, including when another option follows it.
const secretFlag = /(?<![\w-])(?:--(?:pass(?:word|wd)?|(?:access-|refresh-|auth-)?token|api-?key|secret|client-secret|private-key|auth|bearer|cookie)(?:\s*=\s*|\s+)|-p(?:\s*=\s*|\s+(?![-\s])))/;
const secretField = /["']?\b\w*(?:password|passwd|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key|bearer|cookie|credential|authorization)["']?\s*[:=]\s*/;
const headerName = /(?:proxy\s*-\s*)?authorization|(?:set\s*-\s*)?cookie|x\s*-\s*(?:api\s*-\s*key|(?:auth|access)\s*-\s*token)/;
// Whitespace after the colon includes blank lines up to the first value, even without indentation.
const header = String.raw`(?:(?:--header|-H)(?:\s*=\s*|\s+))?["']?\b(?:${headerName.source})["']?\s*:\s*`;
const scheme = /(?:bearer|basic|token|digest)\s+/;
const credentialPrefix = new RegExp(
  String.raw`(?:(?<header>${header})|${secretFlag.source}|${secretField.source})(?:${scheme.source})?|\b(?:bearer|basic)\s+`,
  "giu",
);
// A trailing path separator in one diagnostic must not hide a credential on the next physical line.
const beforeCredential = new RegExp(String.raw`\\\n(?=${credentialPrefix.source})`, "giu");
const secretValue = /^(?:"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|(?:\\[^\r\n]|[^\s\\])+)/u;
const headerValue = /^[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/u;
// A wrapped cookie can also continue with an unindented name=value pair.
const cookieValue = /^[^\r\n]*(?:\r?\n(?:[ \t]+|(?=[^\s=;:,]+[ \t]*=))[^\r\n]*)*/u;

// Match each prefix before consuming values, so one header cannot swallow the next split flag or header.
function redactFields(text: string) {
  let result = "";
  let offset = 0;
  for (const match of text.matchAll(credentialPrefix)) {
    const start = match.index + match[0].length;
    const rest = text.slice(start);
    const quoted = /^["']/u.test(rest);
    const cookie = /cookie/iu.test(match[0]);
    const compound = cookie || match.groups?.header || /digest/iu.test(match[0]) || (!quoted && match[0].includes(":"));
    // A quoted value can span more lines than the header, or end before the last cookie pair.
    const fieldLength = quoted || !compound ? secretValue.exec(rest)?.[0].length ?? 0 : 0;
    const headerLength = compound ? (cookie ? cookieValue : headerValue).exec(rest)![0].length : 0;
    if (match.index >= offset) result += text.slice(offset, match.index) + "[redacted]";
    offset = Math.max(offset, start + Math.max(fieldLength, headerLength));
  }
  return result + text.slice(offset);
}

const knownToken = /sk-[\w-]{12,}|sk_(?:live|test)_[\w-]+|gh[pousr]_\w+|github_pat_\w+|xox[baprs]-[\w-]+|AIza[\w-]{20,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/gu;

// Older summaries could lose ESC and mask only the first word of a colored, quoted value.
// Keep the first placeholder up to its closing color sequence, even with nested placeholders.
function redactLegacyQuotes(text: string) {
  if (!text.includes("[redacted]")) return text;
  let result = "";
  let offset = 0;
  let start: number | undefined;
  let end: number | undefined;
  const flush = () => {
    if (start !== undefined && end !== undefined) {
      result += text.slice(offset, start) + "[redacted]";
      offset = end;
    }
    start = end = undefined;
  };
  for (const match of text.matchAll(/\[redacted\](?=[ \t])|["']\[[0-9;:]*m|[\r\n]/gu)) {
    if (match[0] === "[redacted]") {
      if (end !== undefined) flush();
      start ??= match.index;
    } else if (match[0].length === 1) {
      flush();
    } else if (start !== undefined) {
      // Nested formatting can close before the outer value. Keep the last terminator.
      end = match.index + match[0].length;
    }
  }
  flush();
  return result + text.slice(offset);
}

export function stripDiagnosticControls(text: string) {
  return redactLegacyQuotes(stripVTControlCharacters(text))
    // Old queued summaries may already have lost the ESC byte of a color sequence.
    .replace(/\[[0-9;:]+m(?!s?\])/gu, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "")
    .replace(/\r\n?/gu, "\n");
}

export function redactDiagnostic(text: string) {
  const normalized = stripDiagnosticControls(text)
    // Older reports masked the option but left its continued value. Restore a
    // credential prefix so the same quoted/unquoted value parser consumes it.
    .replace(/\[redacted\](?=\\\n)/gu, "--password ")
    .replace(beforeCredential, "\n")
    // Reassemble split option names without appending a new sentence to a header value.
    .replace(/(--[a-z]+)-\\?\n[ \t]*(?=\w)/giu, "$1-")
    .replace(/((?:api|access|private)-)\\?\n[ \t]*(?=key["']?\s*[:=])/giu, "$1")
    // A shell removes the backslash and newline, not the next argument's indentation.
    .replace(/\\\n/gu, "");
  return redactContent(normalized);
}

// Source patches, prompts and completed work must keep their original line boundaries.
export function redactContent(text: string) {
  const masked = text
    // The capture limit can cut a key off before the end marker.
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/giu, "[redacted]")
    .replace(/(?<![\w+.-])[a-z][\w+.-]*:\/\/\S*\?\S*/giu, "[redacted]")
    .replace(/:\/\/[^\s/]+@/gu, "://[redacted]@");
  return redactFields(masked)
    .replace(knownToken, "[redacted]")
    // Retain the fallback for opaque values and shorter keys.
    .replace(/\bsk-\S+|[A-Za-z0-9_+-]{32,}/gu, "[redacted]");
}
