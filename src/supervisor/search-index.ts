import { clipTextSafe } from "./cluster-sync-utils.js";

export interface WeightedFieldBucket {
  field: string;
  weight: number;
  values: string[];
}

export interface PreparedFieldValue {
  raw: string;
  lower: string;
  grams?: Set<string>;
}

export interface PreparedFieldBucket {
  field: string;
  weight: number;
  values: PreparedFieldValue[];
}

export interface PreparedSearchDocument {
  buckets: PreparedFieldBucket[];
  combinedLower: string;
}

export interface SearchableDocument<T> {
  item: T;
  buckets?: WeightedFieldBucket[];
  fallbackText: string;
  prepared?: PreparedSearchDocument;
}

const MAX_PERSISTENT_TRIGRAM_CHARS = 512;
const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/;
const thaiWordSegmenter =
  typeof Intl !== "undefined" && typeof (Intl as any).Segmenter === "function"
    ? new Intl.Segmenter("th", { granularity: "word" })
    : null;

export function tokenizeQuery(normalizedLower: string): string[] {
  const rawParts = normalizedLower
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of rawParts) {
    if (thaiWordSegmenter && THAI_SCRIPT_RE.test(part)) {
      const segs: string[] = [];
      for (const seg of thaiWordSegmenter.segment(part)) {
        if (!seg.isWordLike) continue;
        const cleaned = seg.segment.trim();
        if (cleaned.length >= 2) segs.push(cleaned);
      }
      if (segs.length >= 2) {
        out.push(...segs);
        continue;
      }
    }
    out.push(part);
  }
  return Array.from(new Set(out)).slice(0, 16);
}

/** Precompute lowercase strings and combined text so repeated queries skip redundant work. */
export function prepareSearchDocument(buckets: WeightedFieldBucket[]): PreparedSearchDocument {
  const preparedBuckets: PreparedFieldBucket[] = [];
  const parts: string[] = [];
  for (const b of buckets) {
    const vals: PreparedFieldValue[] = [];
    for (const v of b.values) {
      if (!v) continue;
      const lower = v.toLowerCase();
      vals.push({ raw: v, lower });
      parts.push(lower);
    }
    preparedBuckets.push({ field: b.field, weight: b.weight, values: vals });
  }
  return {
    buckets: preparedBuckets,
    combinedLower: parts.join("\n")
  };
}

export interface SearchMatchResult<T> {
  item: T;
  score: number;
  matchedFields: string[];
  snippet: string;
}

/** Extract a clean snippet centered around the first occurrence of needleLower. */
export function extractMatchSnippet(text: string, needleLower: string, maxChars = 160): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  const idx = needleLower ? clean.toLowerCase().indexOf(needleLower) : -1;
  if (idx < 0) return clipTextSafe(clean, maxChars);
  const start = Math.max(0, idx - 48);
  const end = Math.min(clean.length, start + maxChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/** Build character 3-grams for fuzzy/Thai continuous-script matching. */
export function buildTrigrams(rawLower: string): Set<string> {
  const clean = rawLower.replace(/\s+/g, " ").trim();
  const grams = new Set<string>();
  if (clean.length < 3) {
    if (clean.length > 0) grams.add(clean);
    return grams;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    grams.add(clean.slice(i, i + 3));
  }
  return grams;
}

/** Fraction of query trigrams present in target trigrams (0..1). */
export function trigramContainment(queryGrams: Set<string>, targetGrams: Set<string>): number {
  if (queryGrams.size === 0 || targetGrams.size === 0) return 0;
  let hits = 0;
  for (const g of queryGrams) {
    if (targetGrams.has(g)) hits += 1;
  }
  return hits / queryGrams.size;
}

/**
 * Pure-TypeScript BM25-weighted + character-trigram search over weighted document buckets.
 * - Zero external dependencies, works for both English and continuous-script Thai.
 * - Exact substring token matches score highest (BM25 IDF weighted).
 * - When a token (>= 4 chars) misses exact substring (e.g. minor typo or Thai compound variation),
 *   falls back to high-threshold character trigram containment (>= 0.65).
 */
export function searchWeightedDocuments<T>(
  docs: Array<SearchableDocument<T>>,
  rawQuery: string
): Array<SearchMatchResult<T>> {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized || docs.length === 0) return [];

  const tokens = tokenizeQuery(normalized);
  if (tokens.length === 0) return [];

  const tokenTrigrams = new Map<string, Set<string>>();
  for (const tok of tokens) {
    if (tok.length >= 4) {
      tokenTrigrams.set(tok, buildTrigrams(tok));
    }
  }

  // Precompute document frequency (DF) per token for BM25 IDF weighting
  const docCount = docs.length;
  const df = new Map<string, number>();
  for (const tok of tokens) df.set(tok, 0);

  const preparedDocs = docs.map(doc => doc.prepared || prepareSearchDocument(doc.buckets || []));

  for (const prep of preparedDocs) {
    for (const tok of tokens) {
      if (prep.combinedLower.includes(tok)) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
  }

  const idf = new Map<string, number>();
  for (const tok of tokens) {
    const n = df.get(tok) || 0;
    // Standard BM25+ IDF (always positive, rare terms weighted significantly higher)
    idf.set(tok, Math.log(1 + (docCount - n + 0.5) / (n + 0.5)) + 0.5);
  }

  const exactResults: Array<SearchMatchResult<T>> = [];
  const partialCandidates: Array<SearchMatchResult<T>> = [];
  const allowPartialFallback = tokens.length >= 3;
  const minPartialTokens = allowPartialFallback
    ? Math.max(2, Math.ceil(tokens.length * 0.6))
    : tokens.length;

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    const prep = preparedDocs[i];
    const matchedTokens = new Set<string>();
    const matchedFields: string[] = [];
    let score = 0;
    let bestSnippet = "";
    let bestSnippetScore = -1;
    let queryGramsCache: Map<PreparedFieldValue, Set<string>> | null = null;

    for (const bucket of prep.buckets) {
      let bucketMatched = false;
      for (const entry of bucket.values) {
        const lower = entry.lower;
        let valueScore = 0;
        let valueHitNeedle = "";

        for (const tok of tokens) {
          const tokIdf = idf.get(tok) || 1;
          if (lower.includes(tok)) {
            matchedTokens.add(tok);
            // Count occurrences with BM25 TF saturation (k1 = 1.2)
            let tf = 0;
            let pos = 0;
            while ((pos = lower.indexOf(tok, pos)) !== -1 && tf < 10) {
              tf += 1;
              pos += tok.length;
            }
            const tfNorm = (tf * 2.2) / (tf + 1.2);
            const termScore = bucket.weight * tokIdf * tfNorm;
            valueScore += termScore;
            bucketMatched = true;
            if (!valueHitNeedle) valueHitNeedle = tok;
          } else {
            // Trigram fallback for tokens >= 4 chars (handles Thai compound variations & mild typos)
            const qGrams = tokenTrigrams.get(tok);
            if (qGrams && lower.length >= 3) {
              let targetGrams: Set<string>;
              if (lower.length <= MAX_PERSISTENT_TRIGRAM_CHARS) {
                if (!entry.grams) {
                  entry.grams = buildTrigrams(lower);
                }
                targetGrams = entry.grams;
              } else {
                if (!queryGramsCache) queryGramsCache = new Map();
                let tempGrams = queryGramsCache.get(entry);
                if (!tempGrams) {
                  tempGrams = buildTrigrams(lower);
                  queryGramsCache.set(entry, tempGrams);
                }
                targetGrams = tempGrams;
              }
              const sim = trigramContainment(qGrams, targetGrams);
              if (sim >= 0.65) {
                matchedTokens.add(tok);
                valueScore += bucket.weight * tokIdf * sim * 0.6;
                bucketMatched = true;
                if (!valueHitNeedle) {
                  // Pick first matching trigram for snippet centering
                  for (const g of qGrams) {
                    if (lower.includes(g)) {
                      valueHitNeedle = g;
                      break;
                    }
                  }
                }
              }
            }
          }
        }

        // Exact multi-word phrase bonus
        if (tokens.length > 1 && lower.includes(normalized)) {
          valueScore += bucket.weight * 1.5;
          bucketMatched = true;
          valueHitNeedle = normalized;
        }

        if (valueScore > 0) {
          score += valueScore;
          if (valueScore > bestSnippetScore) {
            bestSnippetScore = valueScore;
            bestSnippet = extractMatchSnippet(entry.raw, valueHitNeedle, 160);
          }
        }
      }
      if (bucketMatched) {
        matchedFields.push(bucket.field);
      }
    }

    if (matchedTokens.size === tokens.length) {
      exactResults.push({
        item: doc.item,
        score: Math.round(score * 100) / 100,
        matchedFields,
        snippet: bestSnippet || clipTextSafe(doc.fallbackText, 160)
      });
    } else if (allowPartialFallback && matchedTokens.size >= minPartialTokens) {
      const coverage = matchedTokens.size / tokens.length;
      partialCandidates.push({
        item: doc.item,
        score: Math.round(score * coverage * 0.5 * 100) / 100,
        matchedFields,
        snippet: bestSnippet || clipTextSafe(doc.fallbackText, 160)
      });
    }
  }

  return exactResults.length > 0 ? exactResults : partialCandidates;
}
