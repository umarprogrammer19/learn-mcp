import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  assertValidEmbedding,
  deterministicEmbedText,
  embedTexts,
  formatPgVector,
  splitPolicyRules,
} from "../src/embeddings";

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

describe("Step 08 embeddings & vector validation", () => {
  it("validates 1024-dimension vectors and fails loudly on mismatches or non-finite values", () => {
    const valid = deterministicEmbedText("10% introductory discount for new customers");
    expect(valid).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(assertValidEmbedding(valid)).toHaveLength(1024);
    expect(formatPgVector(valid).startsWith("[")).toBe(true);

    expect(() => assertValidEmbedding(new Array(768).fill(0.1))).toThrow("Expected 1024-dimensional");
    const bad = [...valid];
    bad[5] = Number.NaN;
    expect(() => assertValidEmbedding(bad)).toThrow("non-finite");
  });

  it("deterministic embedder preserves semantic similarity and rejects missing/invalid AI responses", async () => {
    const q = deterministicEmbedText("Can I give a discount to a new customer?");
    const match = deterministicEmbedText("1. New customers receive a 10% introductory discount.");
    const offTopic = deterministicEmbedText("What is the office guest WiFi password?");

    expect(cosine(q, match)).toBeGreaterThan(0.5);
    expect(cosine(q, offTopic)).toBeLessThan(0.2);

    await expect(embedTexts(["hello"], { mode: "ai" })).rejects.toThrow("Workers AI binding");
    await expect(
      embedTexts(["hello"], {
        mode: "ai",
        ai: { run: async () => ({ data: [[1, 2, 3]] }) },
      }),
    ).rejects.toThrow("Expected 1024-dimensional");
  });

  it("splits policy documents into numbered lines ignoring blank and heading lines", () => {
    const rules = splitPolicyRules("# Discounts\n\n1. Rule one\n2. Rule two\n");
    expect(rules).toEqual([
      { lineNo: 1, content: "1. Rule one" },
      { lineNo: 2, content: "2. Rule two" },
    ]);
  });
});
