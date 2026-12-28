import { z } from "zod";
import { formatPgVector, splitPolicyRules } from "./embeddings";
import type { SqlQueryExecutor } from "./sales-queries";

export const DEFAULT_SIMILARITY_THRESHOLD = 0.55;
export const MAX_POLICY_CONTENT_CHARS = 20_000;
export const MAX_POLICY_RULES = 100;

export const SearchPolicyInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(2, "Query must be at least 2 characters.")
      .max(500, "Query must be at most 500 characters.")
      .describe("Natural-language policy question to search by meaning."),
  })
  .strict();

export const FindProductsInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(2, "Query must be at least 2 characters.")
      .max(500, "Query must be at most 500 characters.")
      .describe("Natural-language description of the product you are looking for."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(5)
      .describe("Maximum number of matching products to return (1-10)."),
  })
  .strict();

export const AddPolicyDocumentInputSchema = z
  .object({
    documentId: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[a-z0-9][a-z0-9._-]*$/i, "documentId must be alphanumeric with ., _, or -.")
      .describe("Document identifier (for example discounts.md or returns.md)."),
    title: z
      .string()
      .trim()
      .min(2)
      .max(160)
      .describe("Human-readable policy document title."),
    content: z
      .string()
      .trim()
      .min(5)
      .max(MAX_POLICY_CONTENT_CHARS, `Policy content must be at most ${MAX_POLICY_CONTENT_CHARS} characters.`)
      .describe("Numbered or line-separated policy rules (one rule per line)."),
  })
  .strict();

export class RetrievalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetrievalError";
  }
}

export interface PolicyPassageMatch {
  documentId: string;
  lineNo: number;
  content: string;
  similarity: number;
}

export async function searchSalesPolicy(
  execute: SqlQueryExecutor,
  orgId: string,
  query: string,
  queryVector: number[],
  threshold = DEFAULT_SIMILARITY_THRESHOLD,
) {
  const vectorLiteral = formatPgVector(queryVector);
  const rows = await execute(
    `SELECT document_id,
            line_no,
            content,
            ROUND((1 - (embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM public.policy_passages
     WHERE org_id = $1
     ORDER BY embedding <=> $2::vector ASC
     LIMIT 3`,
    [orgId, vectorLiteral],
  );

  const passages: PolicyPassageMatch[] = rows.map((row) => ({
    documentId: String(row.document_id),
    lineNo: Number(row.line_no),
    content: String(row.content),
    similarity: Number(row.similarity),
  }));

  const qualified = passages.filter((p) => p.similarity >= threshold);
  if (qualified.length === 0) {
    return {
      orgId,
      query,
      threshold,
      abstained: true,
      passages: [] as PolicyPassageMatch[],
      message:
        "The company's sales policies do not cover this question. Tell the user clearly that the policies do not cover it rather than guessing.",
    };
  }

  return {
    orgId,
    query,
    threshold,
    abstained: false,
    passages: qualified,
    message:
      "Cite the matching documentId and lineNo for every rule you use in your answer.",
  };
}

export interface ProductMeaningMatch {
  productId: string;
  name: string;
  categoryId: string;
  description: string;
  catalogPrice: string;
  similarity: number;
}

export async function findProductsByMeaning(
  execute: SqlQueryExecutor,
  orgId: string,
  query: string,
  queryVector: number[],
  limit = 5,
  threshold = DEFAULT_SIMILARITY_THRESHOLD,
) {
  const vectorLiteral = formatPgVector(queryVector);
  const rows = await execute(
    `SELECT product_id,
            name,
            category_id,
            COALESCE(description, name) AS description,
            catalog_price::numeric(12, 2)::text AS catalog_price,
            ROUND((1 - (description_embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM public.products
     WHERE org_id = $1
       AND description_embedding IS NOT NULL
     ORDER BY description_embedding <=> $2::vector ASC
     LIMIT $3`,
    [orgId, vectorLiteral, limit],
  );

  const products: ProductMeaningMatch[] = rows.map((row) => ({
    productId: String(row.product_id),
    name: String(row.name),
    categoryId: String(row.category_id),
    description: String(row.description),
    catalogPrice: String(row.catalog_price),
    similarity: Number(row.similarity),
  }));

  const qualified = products.filter((p) => p.similarity >= threshold);
  if (qualified.length === 0) {
    return {
      orgId,
      query,
      threshold,
      abstained: true,
      products: [] as ProductMeaningMatch[],
      message: "No products matched that description closely enough.",
    };
  }

  return {
    orgId,
    query,
    threshold,
    abstained: false,
    products: qualified,
  };
}

export async function upsertPolicyDocument(
  execute: SqlQueryExecutor,
  orgId: string,
  input: z.infer<typeof AddPolicyDocumentInputSchema>,
  embedFn: (texts: string[]) => Promise<number[][]>,
) {
  const rules = splitPolicyRules(input.content);
  if (rules.length === 0) {
    throw new RetrievalError("Policy document must contain at least one non-empty rule.");
  }
  if (rules.length > MAX_POLICY_RULES) {
    throw new RetrievalError(
      `Policy document has ${rules.length} rules; maximum allowed is ${MAX_POLICY_RULES}.`,
    );
  }

  const vectors = await embedFn(rules.map((r) => r.content));
  if (vectors.length !== rules.length) {
    throw new RetrievalError("Embedding count did not match rule count.");
  }

  await execute(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = EXCLUDED.title,
           updated_at = now()`,
    [orgId, input.documentId, input.title],
  );

  await execute(
    `DELETE FROM public.policy_passages
     WHERE org_id = $1 AND document_id = $2`,
    [orgId, input.documentId],
  );

  for (let i = 0; i < rules.length; i += 1) {
    await execute(
      `INSERT INTO public.policy_passages (org_id, document_id, line_no, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, input.documentId, rules[i].lineNo, rules[i].content, formatPgVector(vectors[i])],
    );
  }

  return {
    orgId,
    documentId: input.documentId,
    title: input.title,
    passageCount: rules.length,
  };
}
