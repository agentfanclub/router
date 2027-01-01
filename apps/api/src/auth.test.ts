import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { guestApproval } from "./auth";

// Applies the real migrations to in-memory SQLite behind a minimal D1 stand-in.
let sqlite: Database;
const d1 = {
  prepare: (sql: string) => ({
    sql,
    params: [] as unknown[],
    bind(...params: unknown[]) { return { ...this, params }; },
    async first() { return sqlite.query(this.sql).get(...(this.params as never[])) ?? null; },
  }),
} as unknown as D1Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
  const dir = `${import.meta.dir}/../drizzle`;
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
    for (const statement of readFileSync(`${dir}/${file}`, "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
});

describe("guestApproval", () => {
  test("approves Illinois NetID emails without a lookup", async () => {
    expect(await guestApproval(d1)("netid1@illinois.edu")).toBe(true);
    expect(await guestApproval(d1)("someone@cs.illinois.edu")).toBe(false);
  });

  test("approves emails in approved_guest_email, case-insensitively", async () => {
    sqlite.run("INSERT INTO approved_guest_email (email, added_at) VALUES ('guest@example.com', 0)");
    const isApproved = guestApproval(d1);
    expect(await isApproved("guest@example.com")).toBe(true);
    expect(await isApproved("Guest@Example.com")).toBe(true);
    expect(await isApproved("other@example.com")).toBe(false);
  });

  test("still honors the legacy APPROVED_GUEST_EMAILS list", async () => {
    const isApproved = guestApproval(d1, "Legacy@example.com, second@example.com\nthird@example.com");
    expect(await isApproved("legacy@example.com")).toBe(true);
    expect(await isApproved("THIRD@example.com")).toBe(true);
    expect(await isApproved("guest@example.com")).toBe(false);
  });

  test("rejects rows that are not lowercased", () => {
    expect(() => sqlite.run("INSERT INTO approved_guest_email (email, added_at) VALUES ('Guest@example.com', 0)")).toThrow();
  });
});
