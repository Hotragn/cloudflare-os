// The resource-URL grammar: which Google resource a caller-supplied URL names, if any.
//
// This is where the gatekeeper decides whether it owns a URL at all, which makes it the check that
// stops a request from being answered with a capability it did not ask for. It lives apart from
// `google.ts` so that decision is a pure function of the URL -- no Durable Object, no account, no
// network -- and can be tested as one.

import type { CalendarAvailabilityMode } from "./calendar-types";

export const BIGQUERY_HOST = "bigquery.googleapis.com";

const MAX_GMAIL_QUERY_BYTES = 4096;

// The longest Gmail label name accepted, matching the address-length bound Gmail itself uses.
const MAX_GMAIL_LABEL_BYTES = 320;

// Rejects a Gmail search whose quotes or grouping delimiters do not balance.
//
// A bound session appends the Gadget's query to its own as `(bound) (theirs)`, so an unbalanced
// delimiter in the second could otherwise close the first and widen the search past the binding.
export function validateGmailQueryForGrouping(query: string): void {
  if (new TextEncoder().encode(query).byteLength > MAX_GMAIL_QUERY_BYTES) {
    throw new Error(`Gmail search query must be at most ${MAX_GMAIL_QUERY_BYTES} bytes.`);
  }
  const stack: string[] = [];
  let quote: string | undefined;
  let escaped = false;
  for (const char of query) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(' || char === '{') {
      stack.push(char);
    } else if (char === ')' || char === '}') {
      const expected = char === ')' ? '(' : '{';
      if (stack.pop() !== expected) throw new Error("Gmail query has mismatched grouping delimiters.");
    }
  }
  if (quote || stack.length > 0) throw new Error("Gmail query has unterminated grouping or quotes.");
}

// Which resource a URL names, and the parts of it the matching gatekeeper needs.
export type GoogleResourceTarget =
  | { kind: "doc"; documentId: string }
  | { kind: "sheets"; spreadsheetId: string }
  | { kind: "calendar"; calendarId: string; availabilityMode: CalendarAvailabilityMode }
  | { kind: "bigquery"; projectId: string; datasetId?: string; tableId?: string }
  | { kind: "gmail"; searchQuery?: string; labelName?: string };

// Percent-decodes one part of a resource URL.
//
// `decodeURIComponent` throws `URIError` on a malformed escape -- a bare `%`, or `%zz`. The URL
// here is caller-supplied, so an unguarded call surfaces as an opaque internal error rather than
// the "that URL is not valid" message the caller needs in order to fix it. `email.ts` and
// `notion-api.ts` already guard theirs the same way.
function decodeUrlPart(part: string, url: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new Error(`Invalid percent-encoding in Google resource URL: ${url}`);
  }
}

// Resolves a resource URL to the resource it names. Throws if this gatekeeper does not own it.
//
// Every arm names the host it accepts. A URL matching none of them is an error rather than
// whatever the last branch happens to be: Gmail is a resource in its own right, not the fallback
// for everything unrecognized. Answering an arbitrary URL with a mailbox capability would hand
// back more authority than the caller asked for, and would record a resource that does not
// describe the URL stored next to it -- which is what admin resource policy and the audit trail
// are read from.
export function parseGoogleResourceUrl(url: string): GoogleResourceTarget {
  const parsed = new URL(url);

  // Every resource this gatekeeper publishes declares an `https://` URL pattern, so a URL on any
  // other scheme matches none of them, whichever host it names.
  if (parsed.protocol !== "https:") {
    throw new Error(`Google resource URLs must use https: ${url}`);
  }

  if (parsed.hostname === "docs.google.com" && parsed.pathname.startsWith("/document/d/")) {
    // Extract document ID from URL path: /document/d/{documentId}/...
    const documentId = parsed.pathname.split("/")[3];
    if (!documentId) {
      throw new Error("Invalid Google Docs URL: no document ID found");
    }
    return { kind: "doc", documentId };
  }

  if (parsed.hostname === "docs.google.com" && parsed.pathname.startsWith("/spreadsheets/d/")) {
    const spreadsheetId = parsed.pathname.split("/")[3];
    if (!spreadsheetId) {
      throw new Error("Invalid Google Sheets URL: no spreadsheet ID found");
    }
    return { kind: "sheets", spreadsheetId };
  }

  if (parsed.hostname === "calendar.google.com" && parsed.pathname.startsWith("/calendar/")) {
    const calendarId = decodeUrlPart(parsed.pathname.split("/")[2] ?? "", url);
    if (!calendarId) {
      throw new Error("Invalid Google Calendar URL: no calendar ID found");
    }
    if (calendarId === "primary") {
      throw new Error(
        "Google Calendar bindings must use a stable calendar ID, not the account-relative " +
        "\"primary\" alias.");
    }
    // Default to the least-privilege scope unless the URL explicitly opts into all calendars.
    const availabilityMode: CalendarAvailabilityMode =
        parsed.searchParams.get("availability") === "allVisible" ? "allVisible" : "thisCalendar";
    return { kind: "calendar", calendarId, availabilityMode };
  }

  if (parsed.hostname === BIGQUERY_HOST) {
    if (parsed.search || parsed.hash) {
      throw new Error("BigQuery resource URLs must not include query strings or fragments.");
    }

    // Synthetic path: /<projectId>/<datasetId>/<tableId> (each segment optional after the first).
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean)
        .map(segment => decodeUrlPart(segment, url));
    if (segments.length > 3) {
      throw new Error(
          "BigQuery resource URLs must be /<projectId>, /<projectId>/<datasetId>, " +
          "or /<projectId>/<datasetId>/<tableId>.");
    }
    const projectId = segments[0] || undefined;
    const datasetId = segments[1] || undefined;
    const tableId = segments[2] || undefined;
    if (!projectId) {
      throw new Error("BigQuery resource URLs must include a project ID.");
    }
    if (tableId && !datasetId) {
      throw new Error("Cannot scope to a table without specifying a dataset.");
    }
    return { kind: "bigquery", projectId, datasetId, tableId };
  }

  if (parsed.hostname !== "mail.google.com") {
    throw new Error(
      `Unsupported Google resource URL: ${url}. Connect a Gmail mailbox, a Google Doc, a Google ` +
      `Sheet, a Google Calendar, or a BigQuery project.`);
  }

  // Parse the URL hash to extract a search or label scope. Keep labels as
  // opaque names; startSession resolves them to Gmail label IDs so label text
  // can never be interpreted as search syntax.
  const hash = parsed.hash;
  if (hash.startsWith("#search/")) {
    // Gmail's own UI encodes spaces in hash searches as `+`, while
    // decodeURIComponent() only decodes `%20`. Normalize both forms.
    const encodedQuery = hash.slice("#search/".length).replace(/\+/g, " ");
    const query = decodeUrlPart(encodedQuery, url);
    validateGmailQueryForGrouping(query);
    return { kind: "gmail", searchQuery: query };
  }
  if (hash.startsWith("#label/")) {
    const labelName = decodeUrlPart(hash.slice("#label/".length), url);
    if (!labelName || new TextEncoder().encode(labelName).byteLength > MAX_GMAIL_LABEL_BYTES) {
      throw new Error(`Gmail label name must be between 1 and ${MAX_GMAIL_LABEL_BYTES} bytes.`);
    }
    return { kind: "gmail", labelName };
  }
  if (hash && hash !== "#inbox") {
    throw new Error(
      "Unsupported Gmail view. Connect the inbox, an explicit search, or an explicit label.");
  }
  return { kind: "gmail" };
}
