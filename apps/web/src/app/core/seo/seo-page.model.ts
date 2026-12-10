import type { ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';

/**
 * Types of the data `scripts/generate-seo.mjs` writes to `seo-pages.generated.ts` (PD-207 to PD-209). Portable on purpose (no Angular, no
 * browser API): the server-only prerender app reads this data, and nothing in it may pull a tool binding or `TOOL_DEFINITIONS`.
 */

/** One question and its answer; becomes FAQPage JSON-LD, so only hand-written entries ever appear. */
export interface SeoFaqEntry {
  readonly q: string;
  readonly a: string;
}

/** The public page of one web-capable tool. Copy is hand-written (`seo` in the manifest) or derived; see `handWritten`. */
export interface SeoToolPageData {
  readonly id: string;
  /** The tool's route as the manifest declares it, e.g. `/tools/json`. */
  readonly route: string;
  readonly title: string;
  readonly category: ToolCategory;
  /** The page's H1. */
  readonly headline: string;
  /** The meta description, 50-160 characters. */
  readonly description: string;
  readonly intro: string;
  readonly steps: readonly string[];
  /** Empty for derived pages. */
  readonly faq: readonly SeoFaqEntry[];
  readonly keywords: readonly string[];
  /** Up to 6 ids of other in-scope tools: same category first, then keyword overlap. */
  readonly related: readonly string[];
  /** Notes on what the web build cannot do (only the partly usable tools on the allow-list have any); empty otherwise. */
  readonly desktopNotes: readonly string[];
  /** True when the manifest declares `seo` copy; false when every field is derived. */
  readonly handWritten: boolean;
}

/** A category's browse page. */
export interface SeoCategoryData {
  readonly id: ToolCategory;
  readonly label: string;
  readonly route: string;
  readonly description: string;
  /** In-scope (web) tools in the category. */
  readonly toolCount: number;
}

/** A desktop-only tool: no page of its own, listed on `/desktop` (PD-208). */
export interface SeoDesktopToolData {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly category: ToolCategory;
}

export interface SeoToolCounts {
  readonly total: number;
  readonly web: number;
  readonly desktopOnly: number;
}
