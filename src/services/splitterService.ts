import { Subtitle } from "../types/subtitle";
import { normalizeQuotes } from "../utils/textNormalizer";

const API_BASE = "https://api.deepseek.com/v1/chat/completions";
const MAX_SPLIT_ATTEMPTS = 3;
const CJK_CHAR_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const CJK_ANY_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_BOUNDARY_PATTERN = /[\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const REVIEW_ANNOTATION_PATTERN = /\[[^\]\n]*请人工核校\]/g;

const BAD_LINE_END_WORDS = new Set([
  "a", "an", "the", "of", "to", "in", "on", "at", "for", "with", "by", "from",
  "and", "or", "but", "so", "that", "which", "who", "whose", "when", "where",
  "is", "are", "was", "were", "be", "been", "being", "have", "has", "had",
  "can", "could", "will", "would", "shall", "should", "may", "might", "must",
  "this", "these", "those", "it", "they", "we", "you", "he", "she", "i", "there",
  "hundred", "thousand", "million", "billion", "trillion", "degrees",
]);

const GOOD_LINE_START_WORDS = new Set([
  "and", "but", "so", "or", "because", "when", "while", "which", "that", "who",
  "where", "if", "although", "though", "then", "instead", "yet", "as",
  "this", "these", "those", "it", "they", "we", "you", "he", "she", "there",
]);

/**
 * Count "words" for timing/limits: each Chinese char = 1 word, each English
 * word or number = 1 word. Review markers like [名词：xxx，请人工核校] are
 * annotations rather than spoken text, so they do not consume the word limit.
 */
function countWords(text: string): number {
  const protectedText = text.replace(REVIEW_ANNOTATION_PATTERN, " ");
  const chinese = protectedText.match(CJK_CHAR_PATTERN);
  const withoutChinese = protectedText.replace(CJK_CHAR_PATTERN, " ");
  const words = withoutChinese.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu);
  return (chinese ? chinese.length : 0) + (words ? words.length : 0);
}

function getTargetMinWords(maxWords: number): number {
  return Math.max(1, maxWords - 1);
}

function isCjkBoundary(char: string): boolean {
  return CJK_BOUNDARY_PATTERN.test(char);
}

function joinSubtitleLines(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  const lastChar = a.slice(-1);
  const firstChar = b.charAt(0);
  // Chinese text is joined without spaces; English/Latin text is joined with a space.
  return isCjkBoundary(lastChar) && isCjkBoundary(firstChar)
    ? `${a}${b}`
    : `${a} ${b}`;
}

/**
 * Existing single line breaks usually come from source subtitles that are
 * already split into short phrases. Re-flow them into continuous paragraphs
 * so the AI regroups the text by length instead of preserving old boundaries.
 * Blank lines are kept as paragraph boundaries.
 */
function reflowInputText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) =>
      paragraph
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .reduce((acc, line) => (acc ? joinSubtitleLines(acc, line) : line), "")
    )
    .filter(Boolean)
    .join("\n\n");
}

interface WordUnit {
  text: string;
  weight: number;
  leadingSpace: boolean;
  insideQuote: boolean;
  lineBoundary: boolean;
}

interface RawSegment {
  segment: string;
  isWordLike: boolean;
}

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }>;
}

type SegmenterConstructor = new (
  locale?: string,
  options?: { granularity: "word" }
) => SegmenterLike;

function fallbackSegments(text: string): RawSegment[] {
  const matches = text.match(/[\u3400-\u4dbf\u4e00-\u9fff]|[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*|\s+|[^\s]/g) ?? [];
  return matches.map((segment) => ({
    segment,
    isWordLike: !/^\s+$/.test(segment) && /[\p{L}\p{N}]/u.test(segment),
  }));
}

/**
 * Break a piece of text into word-like units (English words, numbers, or
 * Chinese word segments) while keeping punctuation attached to its word.
 */
function tokenizeForWrapping(text: string): WordUnit[] {
  const annotations: string[] = [];
  const protectedText = text.replace(REVIEW_ANNOTATION_PATTERN, (match) => {
    const index = annotations.length;
    annotations.push(match);
    return ` __ANNOT${index}__ `;
  });

  const Segmenter = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter;
  const segmenter = Segmenter
    ? new Segmenter(CJK_ANY_PATTERN.test(protectedText) ? "zh" : "en", { granularity: "word" })
    : null;
  const segments: RawSegment[] = segmenter
    ? Array.from(segmenter.segment(protectedText), (item) => ({
        segment: item.segment,
        isWordLike: !!item.isWordLike,
      }))
    : fallbackSegments(protectedText);

  const units: WordUnit[] = [];
  let pendingSpace = false;
  let pendingPrefix = "";
  let joinNextNoSpace = false;
  const openingPunctuation = new Set(["(", "[", "{", "«", "“", "‘", "¡", "¿"]);

  for (let index = 0; index < segments.length; index++) {
    const { segment, isWordLike } = segments[index];
    if (!segment) continue;

    if (/^\s+$/.test(segment)) {
      pendingSpace = true;
      continue;
    }

    if (isWordLike) {
      if (joinNextNoSpace && units.length > 0) {
        const last = units[units.length - 1];
        last.text += segment;
        last.weight = countWords(last.text);
        joinNextNoSpace = false;
        pendingSpace = false;
        continue;
      }

      units.push({
        text: pendingPrefix + segment,
        weight: /^__ANNOT\d+__$/.test(segment) ? 0 : countWords(segment),
        leadingSpace: units.length > 0 && pendingSpace,
        insideQuote: false,
        lineBoundary: false,
      });
      pendingPrefix = "";
      pendingSpace = false;
      continue;
    }

    const next = segments[index + 1];
    const isHyphen = (segment === "-" || segment === "‐" || segment === "‑") &&
      !pendingSpace &&
      units.length > 0 &&
      !!next?.isWordLike;
    if (isHyphen) {
      const last = units[units.length - 1];
      last.text += segment;
      joinNextNoSpace = true;
      continue;
    }

    const isOpeningQuote =
      (segment === '"' || segment === "'" || segment === "`") &&
      (pendingSpace || units.length === 0);
    if (openingPunctuation.has(segment) || isOpeningQuote) {
      pendingPrefix += segment;
      continue;
    }

    if (units.length > 0) {
      units[units.length - 1].text += segment;
      pendingSpace = false;
    } else {
      pendingPrefix += segment;
    }
  }

  if (pendingPrefix) {
    if (units.length > 0) {
      units[units.length - 1].text += pendingPrefix;
    } else {
      units.push({
        text: pendingPrefix,
        weight: 0,
        leadingSpace: false,
        insideQuote: false,
        lineBoundary: false,
      });
    }
  }

  const restore = (value: string) =>
    value.replace(/__ANNOT(\d+)__/g, (_, index) => annotations[Number(index)] ?? "");

  return units.map((unit) => ({ ...unit, text: restore(unit.text) }));
}

function cleanWordForBoundary(value: string): string {
  return value.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function getBreakPenalty(units: WordUnit[], index: number): number {
  const current = units[index].text.trim();
  const next = units[index + 1]?.text.trim() ?? "";

  if (/[.!?。！？][)"'”’]*$/.test(current) && !units[index].insideQuote) return 0;
  if (/[,;:，；：—–][)"'”’]*$/.test(current)) return 0.3;
  if (units[index].insideQuote) return 40;
  if (units[index].lineBoundary) return 0.25;

  const currentWord = cleanWordForBoundary(current);
  const nextWord = cleanWordForBoundary(next);
  if (BAD_LINE_END_WORDS.has(currentWord)) return 40;
  if (GOOD_LINE_START_WORDS.has(nextWord)) return 0.5;
  if (nextWord === "a" || nextWord === "an" || nextWord === "the") return 30;
  if (CJK_ANY_PATTERN.test(current) && CJK_ANY_PATTERN.test(next)) {
    // Intl.Segmenter sometimes splits common two-character Chinese words into
    // single characters; avoid breaking between two single-character units.
    if (units[index].weight === 1 && units[index + 1].weight === 1) return 25;
    return 8;
  }
  if (CJK_ANY_PATTERN.test(current) || CJK_ANY_PATTERN.test(next)) return 8;
  return 30;
}

/**
 * AI models are unreliable at counting words exactly. This function takes the
 * model's semantic line boundaries and punctuation, then wraps them into lines
 * that never exceed maxWords. Semantics come first: natural sentence/clause
 * boundaries are strongly preferred, and a short complete clause is left as-is
 * instead of being split mid-phrase just to fill the word limit.
 */
function wrapLinesToWordLimit(lines: string[], maxWords: number): string[] {
  if (lines.length === 0) return [];

  // Attach detached review annotations to the previous line.
  const normalizedLines: string[] = [];
  for (const rawLine of lines.map((line) => line.trim()).filter(Boolean)) {
    if (
      /^\[[^\]\n]*请人工核校\][.。]?$/.test(rawLine) &&
      normalizedLines.length > 0
    ) {
      normalizedLines[normalizedLines.length - 1] = joinSubtitleLines(
        normalizedLines[normalizedLines.length - 1],
        rawLine
      );
    } else {
      normalizedLines.push(rawLine);
    }
  }

  const units: WordUnit[] = [];
  for (const line of normalizedLines) {
    const lineUnits = tokenizeForWrapping(line);
    if (lineUnits.length === 0) continue;

    if (units.length > 0) {
      const lastChar = units[units.length - 1].text.slice(-1);
      const firstChar = lineUnits[0].text.charAt(0);
      if (!(isCjkBoundary(lastChar) && isCjkBoundary(firstChar))) {
        lineUnits[0].leadingSpace = true;
      }
    }

    units.push(...lineUnits);
    // The model's line break is a semantic hint, not a hard boundary.
    units[units.length - 1].lineBoundary = true;
  }
  if (units.length === 0) return lines;

  let inQuote = false;
  for (const unit of units) {
    const quoteCount = (unit.text.match(/["“”]/g) ?? []).length;
    if (quoteCount % 2 === 1) inQuote = !inQuote;
    unit.insideQuote = inQuote;
  }

  const targetMin = getTargetMinWords(maxWords);
  const count = units.length;
  const best = new Array<number>(count + 1).fill(Infinity);
  const previous = new Array<number>(count + 1).fill(-1);
  best[0] = 0;

  for (let start = 0; start < count; start++) {
    if (!Number.isFinite(best[start])) continue;

    let weight = 0;
    for (let end = start; end < count; end++) {
      weight += units[end].weight;
      if (weight > maxWords && end > start) break;

      // Length is a soft preference; the break penalty below is intentionally
      // larger than the length penalty so phrases are not torn apart.
      let cost = (maxWords - weight) * 0.6;
      if (weight < targetMin && end < count - 1) {
        cost += (targetMin - weight) * 0.8;
      }
      if (end < count - 1) {
        cost += getBreakPenalty(units, end);
      }

      const candidate = best[start] + cost;
      if (candidate < best[end + 1]) {
        best[end + 1] = candidate;
        previous[end + 1] = start;
      }
    }
  }

  if (!Number.isFinite(best[count])) return lines;

  const ranges: Array<[number, number]> = [];
  for (let end = count; end > 0; end = previous[end]) {
    ranges.unshift([previous[end], end]);
  }

  return ranges.map(([start, end]) =>
    units
      .slice(start, end)
      .map((unit, index) =>
        index === 0 ? unit.text : unit.leadingSpace ? ` ${unit.text}` : unit.text
      )
      .join("")
  );
}

function secondsToSrtTime(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  const ms = Math.round((totalSeconds - Math.floor(totalSeconds)) * 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/**
 * Send text to DeepSeek for semantic subtitle splitting.
 */
export async function splitTextWithAI(
  text: string,
  maxWordsPerLine: number,
  apiKey: string,
  model: string
): Promise<string[]> {
  const preparedText = reflowInputText(text);
  const baseSystemPrompt = `You are a subtitle segmentation expert. Divide the following text into natural semantic units for subtitles.

Rules:
- Treat the input as continuous text. Existing line breaks are NOT boundaries — ignore them and segment from scratch.
- Each unit must be a complete semantic unit: a full sentence, or a natural clause when a sentence is too long.
- Do NOT split just to reach a target length. Do not combine separate sentences into one unit; output each sentence/clause separately so the program can combine short units later when they fit.
- Never break inside a noun phrase, verb phrase, prepositional phrase, number phrase, or quotation.
- Each unit must be at most ${maxWordsPerLine} words (for Chinese, each Chinese character counts as one word). If a sentence is longer, split it only at the most natural clause boundary (comma, conjunction, relative clause, etc.), not mechanically at the limit.
- Keep or restore normal sentence punctuation (periods, question marks, commas) where it is clearly implied by meaning. Do not change the wording or meaning.
- Do NOT translate the text — output in the SAME language as the input. Preserve filler words and hesitations as-is.

Output format: Output ONLY the semantic units, one per line. NO numbering (no "1.", "1)", etc.), NO bullet points (no "-", "*", "•"), NO markdown formatting, NO explanations, NO introductory or closing remarks.`;

  let retryNote = "";
  let bestLines: string[] = [];
  let bestOverlongCount = Infinity;

  for (let attempt = 0; attempt < MAX_SPLIT_ATTEMPTS; attempt++) {
    const systemPrompt = retryNote ? `${baseSystemPrompt}\n\n${retryNote}` : baseSystemPrompt;
    const response = await fetch(API_BASE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: preparedText },
        ],
        temperature: 0.2,
        max_tokens: 4096,
        thinking: { type: "disabled" },
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`AI 分割失败 (${response.status}): ${err}`);
    }

    const data = await response.json();
    const raw: string = data.choices?.[0]?.message?.content ?? "";

    // Parse lines with robust formatting tolerance
    const parsedLines = raw
      .split("\n")
      .map((l) => l.trim())
      // Strip markdown code fences
      .filter((l) => !/^```/.test(l))
      // Strip common numbering prefixes: "1.", "1)", "1、", "1 ", "- ", "* ", "• "
      .map((l) => l.replace(/^\d+[\.\)、\s]\s*/, "").replace(/^[-*•]\s+/, ""))
      .map((l) => normalizeQuotes(l.trim()))
      .filter((l) => l.length > 0);

    if (parsedLines.length === 0) {
      retryNote = `【Retry Instruction — Fix Required】Your previous response was empty. Return the complete split again, one subtitle line per line, with no numbering or explanations.`;
      continue;
    }

    const lines = wrapLinesToWordLimit(parsedLines, maxWordsPerLine);
    const overlongLines = lines.filter((line) => countWords(line) > maxWordsPerLine);
    if (overlongLines.length === 0) return lines;

    if (overlongLines.length < bestOverlongCount) {
      bestLines = lines;
      bestOverlongCount = overlongLines.length;
    }

    retryNote = `【Retry Instruction — Fix Required】These lines exceeded the ${maxWordsPerLine}-word limit: ${overlongLines.map((line) => `"${line}"`).join("; ")}. Split them at natural semantic boundaries without breaking phrases, and keep every line within ${maxWordsPerLine} words. Return the complete split again, one line per line, with no numbering or explanations.`;
  }

  // After all retries, keep the result with the fewest overlong lines.
  return bestLines;
}

/**
 * Generate subtitle array with timestamps from text lines.
 * @param mode "wpm" | "duration"
 */
export function generateTimestamps(
  lines: string[],
  mode: "wpm" | "duration",
  wpm: number,
  totalDurationSeconds?: number
): Subtitle[] {
  const wordCounts = lines.map(countWords);
  const totalWords = wordCounts.reduce((a, b) => a + b, 0);

  // Determine effective WPM
  let effectiveWpm = wpm;
  if (mode === "duration" && totalDurationSeconds && totalDurationSeconds > 0) {
    effectiveWpm = totalWords / (totalDurationSeconds / 60);
  }

  if (effectiveWpm <= 0) effectiveWpm = 100;

  let currentTime = 0;
  return lines.map((text, i) => {
    const wc = wordCounts[i] || 1;
    const duration = Math.max(0.5, (wc / effectiveWpm) * 60);
    const start = secondsToSrtTime(currentTime);
    currentTime += duration;
    const end = secondsToSrtTime(currentTime);
    return { index: i + 1, startTime: start, endTime: end, text };
  });
}
