import fs from "node:fs";
import path from "node:path";
import { deterministicEmbedText, splitPolicyRules } from "../src/embeddings.ts";
import { embedBatch } from "./embed-policies.mjs";

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function runRetrievalEval(embedFn = (texts) => texts.map(deterministicEmbedText)) {
  const policies = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../policies/policies.json"), "utf8"),
  );
  const evalSpec = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../evals/retrieval.json"), "utf8"),
  );

  const threshold = Number(evalSpec.threshold ?? 0.35);
  const index = {};

  for (const key of ["shared", "enterprise"]) {
    const entries = [];
    for (const doc of policies[key].documents) {
      const rules = splitPolicyRules(doc.content);
      const vecs = await embedFn(rules.map((r) => r.content));
      for (let i = 0; i < rules.length; i += 1) {
        entries.push({
          documentId: doc.documentId,
          lineNo: rules[i].lineNo,
          content: rules[i].content,
          vector: vecs[i],
        });
      }
    }
    index[key] = entries;
  }

  let answerableTotal = 0;
  let answerableHits = 0;
  let abstainTotal = 0;
  let abstainHits = 0;
  const failures = [];

  for (const q of evalSpec.questions) {
    const [qVec] = await embedFn([q.query]);
    const scored = index[q.company]
      .map((entry) => ({
        ...entry,
        similarity: cosineSimilarity(qVec, entry.vector),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const qualified = scored.filter((s) => s.similarity >= threshold);
    if (q.expected === "abstain") {
      abstainTotal += 1;
      if (qualified.length === 0) {
        abstainHits += 1;
      } else {
        failures.push(`${q.id}: expected abstain, got ${qualified[0].documentId}:${qualified[0].lineNo} (${qualified[0].similarity.toFixed(3)})`);
      }
    } else {
      answerableTotal += 1;
      const found = qualified.some(
        (s) => s.documentId === q.expected.documentId && s.lineNo === q.expected.lineNo,
      );
      if (found) {
        answerableHits += 1;
      } else {
        failures.push(`${q.id}: expected ${q.expected.documentId}:${q.expected.lineNo}, got ${JSON.stringify(qualified.map((x) => `${x.documentId}:${x.lineNo}=${x.similarity.toFixed(3)}`))}`);
      }
    }
  }

  return {
    threshold,
    answerableHits,
    answerableTotal,
    abstainHits,
    abstainTotal,
    foundInTopThreeRate: answerableTotal > 0 ? answerableHits / answerableTotal : 0,
    correctAbstentionRate: abstainTotal > 0 ? abstainHits / abstainTotal : 0,
    failures,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const useRealModel =
    process.env.EMBEDDING_MODE !== "deterministic" &&
    Boolean(process.env.WORKERS_AI_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID);
  const result = await runRetrievalEval(
    useRealModel ? embedBatch : (texts) => texts.map(deterministicEmbedText),
  );
  console.log(
    `Retrieval eval (${useRealModel ? "@cf/baai/bge-m3" : "deterministic"}): found-in-top-three=${result.answerableHits}/${result.answerableTotal} (${(result.foundInTopThreeRate * 100).toFixed(1)}%), abstentions=${result.abstainHits}/${result.abstainTotal} (${(result.correctAbstentionRate * 100).toFixed(1)}%), threshold=${result.threshold}`,
  );
  if (result.failures.length > 0) {
    console.error("Failures:\n" + result.failures.join("\n"));
    process.exit(1);
  }
}
