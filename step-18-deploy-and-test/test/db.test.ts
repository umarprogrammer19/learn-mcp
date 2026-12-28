import { describe, expect, it } from "vitest";
import type { Client } from "pg";
import {
  createNeonClient,
  forTenant,
  resolveHyperdriveConnectionString,
  resolveTenantHyperdriveConnectionString,
  withNeonExecutor,
  type HyperdriveEnv,
} from "../src/db";
import cloudflareConfig from "../cloudflare.config";

function fakeHyperdriveEnv(connectionString: string): HyperdriveEnv {
  return {
    HYPERDRIVE: {
      connectionString,
      connect: () => {
        throw new Error("Socket connect() is not used by pg.Client.");
      },
    } as unknown as Hyperdrive,
    HYPERDRIVE_ENTERPRISE: undefined as unknown as Hyperdrive,
  };
}

describe("Hyperdrive Neon pg client configuration", () => {
  it("rejects missing or invalid HYPERDRIVE / SHARED_DATABASE_URL connectionString without leaking secrets", () => {
    expect(() => resolveHyperdriveConnectionString(undefined)).toThrow(
      "SHARED_DATABASE_URL connection string is not configured.",
    );
    expect(() => createNeonClient(fakeHyperdriveEnv(""))).toThrow(
      "SHARED_DATABASE_URL connection string is not configured.",
    );

    const badSecret = "http://user:super-secret-password@db.example/app";
    let thrownMessage = "";
    try {
      createNeonClient(fakeHyperdriveEnv(badSecret));
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : "";
    }
    expect(thrownMessage).toBe("HYPERDRIVE connection string must use postgres:// or postgresql://.");
    expect(thrownMessage).not.toContain("super-secret-password");
  });

  it("ignores legacy DATABASE_URL and requires HYPERDRIVE or SHARED_DATABASE_URL", () => {
    const legacyOnlyEnv = {
      DATABASE_URL: "postgresql://legacy:secret@old.neon.tech/neondb",
    } as unknown as HyperdriveEnv;
    expect(() => resolveHyperdriveConnectionString(legacyOnlyEnv)).toThrow(
      "SHARED_DATABASE_URL connection string is not configured.",
    );
  });

  it("creates a pg Client with an attached error listener", async () => {
    const client = createNeonClient(
      fakeHyperdriveEnv("postgresql://mcp_connector:pass@hyperdrive.example.internal/neondb"),
    );
    expect(client.listenerCount("error")).toBeGreaterThanOrEqual(1);
    await client.end().catch(() => {});
  });

  it("runs all forTenant queries on a single pooled connection inside a transaction with set_config", async () => {
    let factoryCalls = 0;
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    let ended = false;

    const fakeFactory = () => {
      factoryCalls += 1;
      return {
        connect: async () => {},
        query: async (sql: string, params?: unknown[]) => {
          executed.push({ sql, params });
          return { rows: [{ ok: true }] };
        },
        end: async () => {
          ended = true;
        },
      } as unknown as Client;
    };

    const result = await forTenant(
      fakeHyperdriveEnv("postgresql://mcp_connector:pass@hyperdrive.example.internal/neondb"),
      { orgId: "org-123", tier: "shared", databaseBinding: "HYPERDRIVE" },
      async (execute) => {
        await execute("SELECT 1", []);
        await execute("SELECT 2", ["x"]);
        return "done";
      },
      fakeFactory,
    );

    expect(result).toBe("done");
    expect(factoryCalls).toBe(1);
    expect(ended).toBe(true);
    expect(executed).toEqual([
      { sql: "BEGIN", params: undefined },
      { sql: "SELECT set_config('app.tenant_id', $1, true)", params: ["org-123"] },
      { sql: "SELECT 1", params: [] },
      { sql: "SELECT 2", params: ["x"] },
      { sql: "COMMIT", params: undefined },
    ]);
  });

  it("rolls back and closes the client when forTenant operation throws", async () => {
    const executed: string[] = [];
    let ended = false;

    const fakeFactory = () =>
      ({
        connect: async () => {},
        query: async (sql: string) => {
          executed.push(sql);
          return { rows: [] };
        },
        end: async () => {
          ended = true;
        },
      }) as unknown as Client;

    await expect(
      forTenant(
        fakeHyperdriveEnv("postgresql://mcp_connector:pass@hyperdrive.example.internal/neondb"),
        { orgId: "org-123", tier: "shared", databaseBinding: "HYPERDRIVE" },
        async () => {
          throw new Error("boom");
        },
        fakeFactory,
      ),
    ).rejects.toThrow("boom");

    expect(executed).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "ROLLBACK",
    ]);
    expect(ended).toBe(true);
  });

  it("rejects empty organizationId in forTenant before opening a connection", async () => {
    let factoryCalls = 0;
    await expect(
      forTenant(
        fakeHyperdriveEnv("postgresql://mcp_connector:pass@hyperdrive.example.internal/neondb"),
        { orgId: "   ", tier: "shared", databaseBinding: "HYPERDRIVE" },
        async () => "nope",
        () => {
          factoryCalls += 1;
          throw new Error("should not connect");
        },
      ),
    ).rejects.toThrow("Verified orgId is required");
    expect(factoryCalls).toBe(0);
  });

  it("routes enterprise tenants strictly to HYPERDRIVE_ENTERPRISE and never falls back to shared", async () => {
    const seenUrls: string[] = [];
    const envBoth = {
      ...fakeHyperdriveEnv("postgresql://shared-user:pw@shared.example.internal/neondb"),
      HYPERDRIVE_ENTERPRISE: {
        connectionString: "postgresql://ent-user:pw@enterprise.example.internal/neondb",
      } as unknown as Hyperdrive,
    };

    await forTenant(
      envBoth,
      { orgId: "org-ent", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      async () => "ok",
      (url) => {
        seenUrls.push(url);
        return {
          connect: async () => {},
          query: async () => ({ rows: [] }),
          end: async () => {},
        } as unknown as Client;
      },
    );
    expect(seenUrls).toEqual(["postgresql://ent-user:pw@enterprise.example.internal/neondb"]);

    // Enterprise without HYPERDRIVE_ENTERPRISE or ENTERPRISE_DATABASE_URL must fail rather than falling back to HYPERDRIVE
    await expect(
      forTenant(
        fakeHyperdriveEnv("postgresql://shared-user:pw@shared.example.internal/neondb"),
        { orgId: "org-ent", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
        async () => "should-not-run",
      ),
    ).rejects.toThrow("ENTERPRISE_DATABASE_URL");

    // Enterprise routes cleanly through ENTERPRISE_DATABASE_URL (hybrid Neon pooled TLS) when HYPERDRIVE_ENTERPRISE is absent
    const directSeen: string[] = [];
    const envHybrid = {
      ...fakeHyperdriveEnv("postgresql://shared-user:pw@shared.example.internal/neondb"),
      ENTERPRISE_DATABASE_URL:
        "postgresql://mcp_connector:pw@ep-example-pooler.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require",
    };
    await forTenant(
      envHybrid,
      { orgId: "org-ent", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      async () => "ok",
      (url) => {
        directSeen.push(url);
        return {
          connect: async () => {},
          query: async () => ({ rows: [] }),
          end: async () => {},
        } as unknown as Client;
      },
    );
    expect(directSeen).toEqual([envHybrid.ENTERPRISE_DATABASE_URL]);

    // Reject Enterprise direct URL missing TLS, invalid URL, or non-pooler Neon host
    for (const badUrl of [
      "not-a-url",
      "http://ep-example-pooler.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require",
      "postgresql://mcp_connector:pw@ep-example-pooler.c-8.us-east-2.aws.neon.tech/neondb",
      "postgresql://mcp_connector:pw@ep-example.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require",
    ]) {
      await expect(
        forTenant(
          {
            ...fakeHyperdriveEnv("postgresql://shared-user:pw@shared.example.internal/neondb"),
            ENTERPRISE_DATABASE_URL: badUrl,
          },
          { orgId: "org-ent", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
          async () => "should-not-run",
        ),
      ).rejects.toThrow();
    }

    // Connection failure on Enterprise direct route closes cleanly without leaking credentials
    await expect(
      forTenant(
        envHybrid,
        { orgId: "org-ent", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
        async () => "should-not-run",
        () =>
          ({
            connect: async () => {
              throw new Error("TLS connection refused");
            },
            query: async () => ({ rows: [] }),
            end: async () => {},
          }) as unknown as Client,
      ),
    ).rejects.toThrow("TLS connection refused");

    // Unknown or mismatched tier/binding must be rejected before connecting
    await expect(
      forTenant(
        envBoth,
        {
          orgId: "org-bad",
          tier: "shared",
          databaseBinding: "HYPERDRIVE_ENTERPRISE" as unknown as "HYPERDRIVE",
        },
        async () => "should-not-run",
      ),
    ).rejects.toThrow();
  });

  it("reuses one connection across multiple queries in withNeonExecutor", async () => {
    let factoryCalls = 0;
    const fakeFactory = () => {
      factoryCalls += 1;
      return {
        connect: async () => {},
        query: async () => ({ rows: [] }),
        end: async () => {},
      } as unknown as Client;
    };

    await withNeonExecutor(
      fakeHyperdriveEnv("postgresql://mcp_connector:pass@hyperdrive.example.internal/neondb"),
      async (execute) => {
        await execute("SELECT 1");
        await execute("SELECT 2");
      },
      fakeFactory,
    );

    expect(factoryCalls).toBe(1);
  });

  it("binds Step 12 Queues and SQLite UserState DO in cloudflare.config.ts without Hyperdrive or hardcoded Neon credentials", () => {
    const prodConfig = cloudflareConfig({ mode: "production", isPreview: false });
    const stagingConfig = cloudflareConfig({ mode: "staging", isPreview: false });
    const devConfig = cloudflareConfig({ mode: "dev", isPreview: false });

    const userStateBinding = prodConfig.worker.env?.USER_STATE as {
      type: string;
      worker: string;
      exportName: string;
    };
    const userStateExport = prodConfig.worker.exports?.UserState as {
      type: string;
      storage: string;
    };
    const queueBinding = prodConfig.worker.env?.ORDER_IMPORTS_QUEUE as {
      type: string;
      name: string;
    };
    expect("HYPERDRIVE" in (prodConfig.worker.env ?? {})).toBe(false);
    expect("HYPERDRIVE_ENTERPRISE" in (prodConfig.worker.env ?? {})).toBe(false);
    expect(userStateBinding).toEqual({
      type: "durable-object",
      worker: "learn-mcp-step-18",
      exportName: "UserState",
    });
    expect(userStateExport).toEqual({ type: "durable-object", storage: "sqlite" });
    expect(queueBinding).toEqual({
      type: "queue",
      name: "learn-mcp-step-18-order-imports",
    });

    // Verify dev, staging, and production environments stay isolated
    expect(new Set([devConfig.worker.name, stagingConfig.worker.name, prodConfig.worker.name]).size).toBe(3);
    expect(
      new Set([
        (devConfig.worker.env?.DB as { id: string }).id,
        (stagingConfig.worker.env?.DB as { id: string }).id,
        (prodConfig.worker.env?.DB as { id: string }).id,
      ]).size,
    ).toBe(3);
    expect(
      new Set([
        (devConfig.worker.env?.KV as { id: string }).id,
        (stagingConfig.worker.env?.KV as { id: string }).id,
        (prodConfig.worker.env?.KV as { id: string }).id,
      ]).size,
    ).toBe(3);
    expect(
      new Set([
        (devConfig.worker.env?.ORDER_IMPORTS_QUEUE as { name: string }).name,
        (stagingConfig.worker.env?.ORDER_IMPORTS_QUEUE as { name: string }).name,
        (prodConfig.worker.env?.ORDER_IMPORTS_QUEUE as { name: string }).name,
      ]).size,
    ).toBe(3);
    expect(
      new Set([
        (devConfig.worker.env?.EVENTS_QUEUE as { name: string }).name,
        (stagingConfig.worker.env?.EVENTS_QUEUE as { name: string }).name,
        (prodConfig.worker.env?.EVENTS_QUEUE as { name: string }).name,
      ]).size,
    ).toBe(3);
    expect(() => cloudflareConfig({ mode: "unknown", isPreview: false })).toThrow(
      /Unsupported Cloudflare mode/,
    );
  });

  it("routes shared tier to SHARED_DATABASE_URL direct TLS when HYPERDRIVE is absent", () => {
    const sharedUrl =
      "postgres://mcp_connector:pw@ep-step12-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require";
    expect(
      resolveTenantHyperdriveConnectionString(
        { SHARED_DATABASE_URL: sharedUrl },
        { tier: "shared", databaseBinding: "HYPERDRIVE" },
      ),
    ).toBe(sharedUrl);
    expect(() =>
      resolveTenantHyperdriveConnectionString(
        { SHARED_DATABASE_URL: "postgres://mcp_connector:pw@ep-step12-pooler.us-east-2.aws.neon.tech/neondb" },
        { tier: "shared", databaseBinding: "HYPERDRIVE" },
      ),
    ).toThrow(/sslmode/i);
  });
});
