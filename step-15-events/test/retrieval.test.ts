import { describe, expect, it } from "vitest";
import evalSpec from "../evals/retrieval.json";
import policies from "../policies/policies.json";
import { deterministicEmbedText, splitPolicyRules } from "../src/embeddings";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  RetrievalError,
  findProductsByMeaning,
  searchSalesPolicy,
  upsertPolicyDocument,
} from "../src/retrieval";

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

describe("Step 08 pgvector retrieval, citations, abstention, and tenant isolation", () => {
  it("returns cited passages above threshold and abstains below threshold", async () => {
    const qVec = deterministicEmbedText("What is our returns rule for opened items?");

    const hitRes = await searchSalesPolicy(
      async (sql, params) => {
        expect(sql).toContain("WHERE org_id = $1");
        expect(params?.[0]).toBe("org-axora");
        return [
          {
            document_id: "returns.md",
            line_no: 2,
            content: "2. Opened items are non-refundable unless defective.",
            similarity: 0.78,
          },
        ];
      },
      "org-axora",
      "What is our returns rule for opened items?",
      qVec,
    );
    expect(hitRes.abstained).toBe(false);
    expect(hitRes.passages).toHaveLength(1);
    expect(hitRes.passages[0].documentId).toBe("returns.md");
    expect(hitRes.passages[0].lineNo).toBe(2);

    const missRes = await searchSalesPolicy(
      async () => [
        {
          document_id: "credit-terms.md",
          line_no: 1,
          content: "1. Net 15 terms.",
          similarity: DEFAULT_SIMILARITY_THRESHOLD - 0.2,
        },
      ],
      "org-axora",
      "What is the office guest WiFi password?",
      deterministicEmbedText("What is the office guest WiFi password?"),
    );
    expect(missRes.abstained).toBe(true);
    expect(missRes.passages).toEqual([]);
  });

  it("never returns another company's passages when scoped by org_id", async () => {
    const storedPassages = [
      {
        org_id: "org-axora",
        document_id: "discounts.md",
        line_no: 1,
        content: "1. Axora max discount is 10%.",
        similarity: 0.85,
      },
      {
        org_id: "org-enterprise",
        document_id: "discounts.md",
        line_no: 1,
        content: "1. Enterprise max discount is 20%.",
        similarity: 0.92,
      },
    ];

    const res = await searchSalesPolicy(
      async (_sql, params) => storedPassages.filter((r) => r.org_id === params?.[0]),
      "org-axora",
      "What is the max discount?",
      deterministicEmbedText("What is the max discount?"),
    );
    expect(res.abstained).toBe(false);
    expect(res.passages.map((p) => p.content)).toEqual(["1. Axora max discount is 10%."]);
  });

  it("finds products by meaning and enforces add_policy_document validation & replacement", async () => {
    const prodRes = await findProductsByMeaning(
      async (_sql, params) => {
        expect(params?.[0]).toBe("org-enterprise");
        return [
          {
            product_id: "ENT-PROD-3",
            name: "Cold-Chain Telemetry Hub",
            category_id: "ENT-NET",
            description: "Insulated cold-chain storage monitor for vaccines.",
            catalog_price: "3000.00",
            similarity: 0.72,
          },
        ];
      },
      "org-enterprise",
      "something for keeping vaccines cold",
      deterministicEmbedText("something for keeping vaccines cold"),
    );
    expect(prodRes.abstained).toBe(false);
    expect(prodRes.products[0].productId).toBe("ENT-PROD-3");

    const queries: string[] = [];
    const saved = await upsertPolicyDocument(
      async (sql) => {
        queries.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
        return [];
      },
      "org-axora",
      {
        documentId: "discounts.md",
        title: "Discounts",
        content: "1. Max 10% off.\n2. Manager approval above 10%.",
      },
      async (texts) => texts.map(deterministicEmbedText),
    );
    expect(saved.passageCount).toBe(2);
    expect(queries[0]).toContain("INSERT INTO public.policy_documents");
    expect(queries[1]).toContain("DELETE FROM public.policy_passages");

    await expect(
      upsertPolicyDocument(
        async () => [],
        "org-axora",
        { documentId: "empty.md", title: "Empty", content: "# Just a heading\n   " },
        async (texts) => texts.map(deterministicEmbedText),
      ),
    ).rejects.toThrow(RetrievalError);
  });

  it("evals/retrieval.json passes 100% found-in-top-three and abstentions in deterministic mode", () => {
    const threshold = evalSpec.threshold;
    const byCompany: Record<"shared" | "enterprise", Array<{ documentId: string; lineNo: number; vec: number[] }>> = {
      shared: [],
      enterprise: [],
    };
    for (const key of ["shared", "enterprise"] as const) {
      for (const doc of policies[key].documents) {
        for (const rule of splitPolicyRules(doc.content)) {
          byCompany[key].push({
            documentId: doc.documentId,
            lineNo: rule.lineNo,
            vec: deterministicEmbedText(rule.content),
          });
        }
      }
    }

    let answerableHits = 0;
    let answerableTotal = 0;
    let abstainHits = 0;
    let abstainTotal = 0;

    for (const q of evalSpec.questions) {
      const qVec = deterministicEmbedText(q.query);
      const top3 = byCompany[q.company as "shared" | "enterprise"]
        .map((e) => ({ ...e, similarity: cosine(qVec, e.vec) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 3)
        .filter((e) => e.similarity >= threshold);

      if (q.expected === "abstain") {
        abstainTotal += 1;
        if (top3.length === 0) abstainHits += 1;
      } else {
        answerableTotal += 1;
        const expected = q.expected as { documentId: string; lineNo: number };
        if (top3.some((e) => e.documentId === expected.documentId && e.lineNo === expected.lineNo)) {
          answerableHits += 1;
        }
      }
    }

    expect(answerableTotal).toBe(10);
    expect(abstainTotal).toBe(2);
    expect(answerableHits).toBe(10);
    expect(abstainHits).toBe(2);
  });
});
