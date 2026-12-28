import { describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json";
import { TOOL_SCOPES } from "../src/security";
import { WIDGET_URIS } from "../src/widgets";
import { EVENTS_RECENT_RESOURCE_URI } from "../src/events";

const ALLOWED_RESOURCES = new Set<string>([
  ...Object.values(WIDGET_URIS),
  EVENTS_RECENT_RESOURCE_URI,
]);

describe("Step 17 Phase 4: 30-prompt eval dataset validation", () => {
  it("contains exactly 30 unique prompts covering all required categories, valid tools, and valid widgets", () => {
    expect(Array.isArray(prompts)).toBe(true);
    expect(prompts).toHaveLength(30);

    const ids = new Set<string>();
    const categories = new Set<string>();
    const registeredTools = new Set<string>(Object.keys(TOOL_SCOPES));

    for (const entry of prompts) {
      expect(entry.id).toMatch(/^eval-\d{2}$/);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      categories.add(entry.category);

      expect(["admin", "member"]).toContain(entry.role);
      expect(entry.prompt.trim().length).toBeGreaterThan(5);
      expect(entry.expectedTools.length).toBeGreaterThan(0);
      for (const toolName of entry.expectedTools) {
        expect(registeredTools.has(toolName)).toBe(true);
      }
      if (entry.expectedWidget !== null) {
        expect(ALLOWED_RESOURCES.has(entry.expectedWidget)).toBe(true);
      }
      expect(typeof entry.requiresClarification).toBe("boolean");
      expect(typeof entry.requiresConfirmation).toBe("boolean");
      expect(typeof entry.requiresRefusal).toBe("boolean");
    }

    for (const requiredCategory of [
      "sales_summary",
      "orders_pagination",
      "customer_product_lookup",
      "drafts",
      "policy_product_search",
      "company_members",
      "reports_tasks",
      "events_subscriptions",
      "widgets_nl",
      "ambiguous_abstention",
      "permission_confirmation",
    ]) {
      expect(categories.has(requiredCategory)).toBe(true);
    }

    expect(prompts.some((p) => p.requiresClarification)).toBe(true);
    expect(prompts.some((p) => p.requiresConfirmation)).toBe(true);
    expect(prompts.some((p) => p.requiresRefusal)).toBe(true);
  });
});
