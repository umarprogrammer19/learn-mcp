import { describe, expect, it } from "vitest";
import type { Client } from "pg";
import {
  createNeonClient,
  forTenant,
  resolveHyperdriveConnectionString,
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
  it("rejects missing or invalid HYPERDRIVE connectionString without leaking secrets", () => {
    expect(() => resolveHyperdriveConnectionString(undefined)).toThrow(
      "HYPERDRIVE connection string is not configured.",
    );
    expect(() => createNeonClient(fakeHyperdriveEnv(""))).toThrow(
      "HYPERDRIVE connection string is not configured.",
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

  it("ignores legacy DATABASE_URL and requires HYPERDRIVE", () => {
    const legacyOnlyEnv = {
      DATABASE_URL: "postgresql://legacy:secret@old.neon.tech/neondb",
    } as unknown as HyperdriveEnv;
    expect(() => resolveHyperdriveConnectionString(legacyOnlyEnv)).toThrow(
      "HYPERDRIVE connection string is not configured.",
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

    // Enterprise without HYPERDRIVE_ENTERPRISE must fail rather than falling back to HYPERDRIVE
    await expect(
      forTenant(
        fakeHyperdriveEnv("postgresql://shared-user:pw@shared.example.internal/neondb"),
        { orgId: "org-ent", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
        async () => "should-not-run",
      ),
    ).rejects.toThrow("HYPERDRIVE_ENTERPRISE");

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

  it("binds distinct Step 10 Hyperdrive IDs in cloudflare.config.ts without hardcoding Neon credentials", () => {
    const hyperdrive = cloudflareConfig.worker.env?.HYPERDRIVE as {
      type: string;
      id: string;
      dev?: { connectionString?: string };
    };
    const enterprise = cloudflareConfig.worker.env?.HYPERDRIVE_ENTERPRISE as {
      type: string;
      id: string;
      dev?: { connectionString?: string };
    };
    expect(hyperdrive.type).toBe("hyperdrive");
    expect(hyperdrive.id).toMatch(/^[a-f0-9]{32}$/);
    expect(hyperdrive.id).not.toBe("97d28724618342aba43a49d4da1ea35d");
    expect(hyperdrive.dev?.connectionString).toBe("postgres://local:local@127.0.0.1:5432/neondb");
    expect(enterprise.type).toBe("hyperdrive");
    expect(enterprise.id).toMatch(/^[a-f0-9]{32}$/);
    expect(enterprise.id).not.toBe("997e3d03b1b049fdae2124f471c9f4a0");
    expect(enterprise.id).not.toBe(hyperdrive.id);
    expect(enterprise.dev?.connectionString).toBe("postgres://enterprise:enterprise@127.0.0.1:5432/neondb_enterprise");
  });
});
