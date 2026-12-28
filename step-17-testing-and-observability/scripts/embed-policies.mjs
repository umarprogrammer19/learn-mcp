import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { assertValidEmbedding, deterministicEmbedText, EMBEDDING_MODEL, formatPgVector, splitPolicyRules } from "../src/embeddings.ts";

async function embedWithWorkersAi(texts, accountId, apiToken) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    },
  );
  if (!res.ok) {
    throw new Error(`Workers AI request failed: HTTP ${res.status}`);
  }
  const json = await res.json();
  const data = json?.result?.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error("Workers AI returned unexpected embedding payload.");
  }
  return data.map(assertValidEmbedding);
}

export async function embedBatch(texts) {
  const mode = process.env.EMBEDDING_MODE;
  const token = process.env.WORKERS_AI_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  if (mode !== "deterministic" && token && accountId) {
    return embedWithWorkersAi(texts, accountId, token);
  }
  return texts.map((t) => deterministicEmbedText(t));
}

async function seedCompanyPolicies(connectionString, company) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);

    for (const doc of company.documents) {
      const rules = splitPolicyRules(doc.content);
      const vectors = await embedBatch(rules.map((r) => r.content));

      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (org_id, document_id) DO UPDATE
           SET title = EXCLUDED.title, updated_at = now()`,
        [company.orgId, doc.documentId, doc.title],
      );
      await client.query(
        "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
        [company.orgId, doc.documentId],
      );
      for (let i = 0; i < rules.length; i += 1) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line_no, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [company.orgId, doc.documentId, rules[i].lineNo, rules[i].content, formatPgVector(vectors[i])],
        );
      }
      console.log(`Embedded ${rules.length} rules for ${company.companyName} (${doc.documentId}).`);
    }

    const products = (
      await client.query(
        "SELECT product_id, COALESCE(description, name) AS description FROM public.products WHERE org_id = $1",
        [company.orgId],
      )
    ).rows;
    if (products.length > 0) {
      const prodVectors = await embedBatch(products.map((p) => String(p.description)));
      for (let i = 0; i < products.length; i += 1) {
        await client.query(
          "UPDATE public.products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2",
          [company.orgId, products[i].product_id, formatPgVector(prodVectors[i])],
        );
      }
      console.log(`Embedded ${products.length} product descriptions for ${company.companyName}.`);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function main() {
  const policies = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../policies/policies.json"), "utf8"),
  );

  if (process.env.DATABASE_URL) {
    await seedCompanyPolicies(process.env.DATABASE_URL, policies.shared);
  } else {
    console.log("Skipping shared database (DATABASE_URL not set).");
  }

  if (process.env.ENTERPRISE_DATABASE_URL) {
    await seedCompanyPolicies(process.env.ENTERPRISE_DATABASE_URL, policies.enterprise);
  } else {
    console.log("Skipping enterprise database (ENTERPRISE_DATABASE_URL not set).");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Embedding failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
