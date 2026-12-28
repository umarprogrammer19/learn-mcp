export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface WorkersAiBinding {
  run(
    model: string,
    input: { text: string[] },
  ): Promise<{ data?: number[][] } | number[][]>;
}

export interface EmbedOptions {
  mode?: "ai" | "deterministic";
  ai?: WorkersAiBinding;
  embeddingModeEnv?: string;
}

export interface PolicyRule {
  lineNo: number;
  content: string;
}

export function assertValidEmbedding(vector: unknown): number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    const actual = Array.isArray(vector) ? vector.length : typeof vector;
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dimensional embedding vector from ${EMBEDDING_MODEL}, got ${actual}.`,
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== "number" || !Number.isFinite(vector[i])) {
      throw new Error(`Invalid non-finite embedding value at index ${i}.`);
    }
  }
  return vector as number[];
}

export function formatPgVector(vector: number[]): string {
  const valid = assertValidEmbedding(vector);
  return `[${valid.join(",")}]`;
}

export function splitPolicyRules(content: string): PolicyRule[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  return lines.map((line, index) => ({
    lineNo: index + 1,
    content: line,
  }));
}

// Semantic concept clusters for deterministic offline/CI embeddings.
// Maps related words to shared dimensions so paraphrase queries match rules
// while unrelated topics remain orthogonal below threshold.
const CONCEPT_GROUPS: ReadonlyArray<readonly string[]> = [
  ["discount", "discounts", "markdown", "rebate", "percent", "percentage", "off", "promo", "price", "new", "bulk", "wholesale"],
  ["return", "returns", "refund", "refunds", "exchange", "opened", "unopened", "damaged", "defective", "restocking", "days", "receipt"],
  ["credit", "terms", "net", "invoice", "invoices", "payment", "due", "overdue", "late", "limit", "billing", "po", "purchase"],
  ["cold", "vaccine", "vaccines", "refrigerated", "temperature", "chilled", "freezer", "storage", "telemetry", "insulated", "cooling"],
  ["scanner", "barcode", "pos", "checkout", "counter", "terminal", "receipt", "register"],
  ["shelf", "shelving", "rack", "rfid", "pallet", "gate", "warehouse", "inventory", "tracking", "stockroom"],
  ["shipping", "delivery", "freight", "dispatch", "express", "same", "overnight", "courier"],
  ["warranty", "guarantee", "repair", "replacement", "replaced", "failures", "support", "maintenance", "fast", "same"],
];

function fnv1a(text: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

export function deterministicEmbedText(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  for (const token of tokens) {
    // Concept-cluster dimensions (0..127)
    for (let g = 0; g < CONCEPT_GROUPS.length; g += 1) {
      if (CONCEPT_GROUPS[g].includes(token)) {
        const base = g * 8;
        for (let k = 0; k < 8; k += 1) {
          vec[base + k] += 2.5;
        }
      }
    }

    // Exact token dimensions (128..1023)
    const idx1 = 128 + (fnv1a(token, 2166136261) % (EMBEDDING_DIMENSIONS - 128));
    const idx2 = 128 + (fnv1a(token, 16777619) % (EMBEDDING_DIMENSIONS - 128));
    vec[idx1] += 1.0;
    vec[idx2] += 0.6;
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    normSq += vec[i] * vec[i];
  }
  if (normSq === 0) {
    vec[0] = 1;
    return vec;
  }
  const norm = Math.sqrt(normSq);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    vec[i] = Number((vec[i] / norm).toFixed(6));
  }
  return assertValidEmbedding(vec);
}

export async function embedTexts(
  texts: string[],
  options?: EmbedOptions,
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const useDeterministic =
    options?.mode === "deterministic" ||
    options?.embeddingModeEnv === "deterministic";

  if (useDeterministic) {
    return texts.map((t) => deterministicEmbedText(t));
  }

  if (!options?.ai) {
    throw new Error("Workers AI binding (env.AI) is required when EMBEDDING_MODE is not deterministic.");
  }

  const raw = await options.ai.run(EMBEDDING_MODEL, { text: texts });
  const vectors = Array.isArray(raw) ? raw : raw?.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned ${Array.isArray(vectors) ? vectors.length : 0} vectors for ${texts.length} inputs.`,
    );
  }
  return vectors.map(assertValidEmbedding);
}

export async function embedQuery(
  query: string,
  options?: EmbedOptions,
): Promise<number[]> {
  const [vector] = await embedTexts([query], options);
  return assertValidEmbedding(vector);
}
