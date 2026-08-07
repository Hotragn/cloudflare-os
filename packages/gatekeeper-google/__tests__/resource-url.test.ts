import { describe, expect, it } from "vitest";

import { parseGoogleResourceUrl } from "../src/resource-url.js";

describe("recognized resources", () => {
  it("reads a document ID out of a Docs URL", () => {
    expect(parseGoogleResourceUrl("https://docs.google.com/document/d/abc123/edit"))
      .toEqual({ kind: "doc", documentId: "abc123" });
  });

  it("reads a spreadsheet ID out of a Sheets URL", () => {
    expect(parseGoogleResourceUrl("https://docs.google.com/spreadsheets/d/sheet1/edit#gid=0"))
      .toEqual({ kind: "sheets", spreadsheetId: "sheet1" });
  });

  it("defaults a calendar to the least-privilege availability scope", () => {
    // `allVisible` reaches every calendar the account can see, so it has to be asked for.
    expect(parseGoogleResourceUrl("https://calendar.google.com/calendar/team%40example.com"))
      .toEqual({ kind: "calendar", calendarId: "team@example.com", availabilityMode: "thisCalendar" });
    expect(parseGoogleResourceUrl(
      "https://calendar.google.com/calendar/team%40example.com?availability=allVisible"))
      .toEqual({ kind: "calendar", calendarId: "team@example.com", availabilityMode: "allVisible" });
  });

  it("reads the three BigQuery granularities", () => {
    expect(parseGoogleResourceUrl("https://bigquery.googleapis.com/proj"))
      .toEqual({ kind: "bigquery", projectId: "proj", datasetId: undefined, tableId: undefined });
    expect(parseGoogleResourceUrl("https://bigquery.googleapis.com/proj/ds/tbl"))
      .toEqual({ kind: "bigquery", projectId: "proj", datasetId: "ds", tableId: "tbl" });
  });

  it("reads the Gmail inbox, an explicit search, and an explicit label", () => {
    expect(parseGoogleResourceUrl("https://mail.google.com/mail/u/0/#inbox"))
      .toEqual({ kind: "gmail" });
    // Gmail's own UI writes spaces in a hash search as `+`, which `decodeURIComponent` leaves
    // alone, so both spellings have to arrive as the same query.
    expect(parseGoogleResourceUrl("https://mail.google.com/mail/u/0/#search/from%3Aa+b"))
      .toEqual({ kind: "gmail", searchQuery: "from:a b" });
    expect(parseGoogleResourceUrl("https://mail.google.com/mail/u/0/#label/Work%2FUrgent"))
      .toEqual({ kind: "gmail", labelName: "Work/Urgent" });
  });
});

describe("URLs this gatekeeper does not own", () => {
  // Gmail used to be the default arm rather than a host-checked one, so anything that matched no
  // other branch came back as a mailbox capability. That is more authority than the caller asked
  // for, and it records a resource that does not describe the URL stored beside it -- which is
  // what admin resource policy and the audit trail are read from.
  it("rejects a host belonging to nobody", () => {
    expect(() => parseGoogleResourceUrl("https://evil.example/resource"))
      .toThrow(/Unsupported Google resource URL/);
  });

  it("rejects a Google host with no resource on it", () => {
    expect(() => parseGoogleResourceUrl("https://drive.google.com/drive/my-drive"))
      .toThrow(/Unsupported Google resource URL/);
    expect(() => parseGoogleResourceUrl("https://docs.google.com/document/not-a-document-id"))
      .toThrow(/Unsupported Google resource URL/);
  });

  it("rejects a non-https URL, since every published resource pattern is https", () => {
    expect(() => parseGoogleResourceUrl("http://mail.google.com/mail/u/0/#inbox"))
      .toThrow(/must use https/);
  });

  it("rejects a Gmail view that is neither the inbox, a search, nor a label", () => {
    expect(() => parseGoogleResourceUrl("https://mail.google.com/mail/u/0/#sent"))
      .toThrow(/Unsupported Gmail view/);
  });

  it("still rejects the account-relative calendar alias", () => {
    // `primary` means a different calendar per account, so a binding to it is not a binding to
    // anything in particular.
    expect(() => parseGoogleResourceUrl("https://calendar.google.com/calendar/primary"))
      .toThrow(/stable calendar ID/);
  });
});

describe("malformed percent-escapes", () => {
  // `decodeURIComponent` throws `URIError` on a bare `%`. Every one of these paths used to call it
  // unguarded, so the caller got an opaque internal error instead of a message naming the problem
  // with the URL they supplied.
  const malformed = [
    "https://calendar.google.com/calendar/%",
    "https://bigquery.googleapis.com/%zz",
    "https://mail.google.com/mail/u/0/#search/%",
    "https://mail.google.com/mail/u/0/#label/%E0%A4%A",
  ];

  for (const url of malformed) {
    it(`reports rather than throws URIError for ${url}`, () => {
      let caught: unknown;
      try {
        parseGoogleResourceUrl(url);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(URIError);
      expect((caught as Error).message).toMatch(/Invalid percent-encoding/);
    });
  }

  it("leaves a well-formed escape alone", () => {
    expect(parseGoogleResourceUrl("https://mail.google.com/mail/u/0/#label/caf%C3%A9"))
      .toEqual({ kind: "gmail", labelName: "café" });
  });
});
