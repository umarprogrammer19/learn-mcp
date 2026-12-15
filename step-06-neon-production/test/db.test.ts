import { describe, expect, it } from "vitest";
import { createNeonClient } from "../src/db";

describe("Neon pg client configuration", () => {
  it("rejects missing or invalid DATABASE_URL without leaking secret strings", () => {
    expect(() => createNeonClient({ DATABASE_URL: "" })).toThrow(
      "DATABASE_URL is not configured.",
    );

    const badSecret = "http://user:super-secret-password@db.example/app";
    let thrownMessage = "";
    try {
      createNeonClient({ DATABASE_URL: badSecret });
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : "";
    }
    expect(thrownMessage).toBe("DATABASE_URL must use postgres:// or postgresql://.");
    expect(thrownMessage).not.toContain("super-secret-password");
  });

  it("creates a pg Client with an attached error listener", async () => {
    const client = createNeonClient({
      DATABASE_URL: "postgresql://user:pass@ep-test.aws.neon.tech/neondb?sslmode=require",
    });
    expect(client.listenerCount("error")).toBeGreaterThanOrEqual(1);
    await client.end().catch(() => {});
  });
});
