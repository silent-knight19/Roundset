import { CodeCandidateSnapshotSchema, CodeReviewCandidateSchema, CodeReviewCueSchema,
  type CodeReviewCue } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';

// Bounded, fixed expressions only; no compilation, evaluation, user-supplied
// regex, parser, prompt, subprocess, or network dependency. Comments and string
// literals can match; absence of a cue is not evidence of absence of a defect.
const rules: Readonly<Record<CodeReviewCue, RegExp>> = Object.freeze({
  LOOP_TOKEN: /\b(?:for|while|do)\b/,
  SORT_TOKEN: /\b(?:sort|sorted|stable_sort)\s*\(/,
  ALLOCATION_TOKEN: /\b(?:new|malloc|calloc|realloc)\b/,
  INDEX_TOKEN: /\[/,
  DIVISION_TOKEN: /(?<![/*])\/(?![/*])|%/,
  NULL_TOKEN: /\b(?:null|nullptr|None|undefined)\b/,
  EXCEPTION_TOKEN: /\b(?:throw|raise|catch|except)\b/,
});

/** Server-authored review questions; not a diagnosis or code-change command.
 * Return no source excerpts, identifiers, arbitrary generated prose or hashes. */
export const CODE_REVIEW_GUIDANCE: Readonly<Record<CodeReviewCue, string>> = Object.freeze({
  LOOP_TOKEN: 'Trace loop bounds and termination. Count iterations and body cost; nested or repeated loops do not automatically imply quadratic time.',
  SORT_TOKEN: 'Identify the actual sorting operation, input size, comparator cost and whether it allocates additional memory.',
  ALLOCATION_TOKEN: 'Account for allocation size, lifetime and repeated allocations when estimating auxiliary space.',
  INDEX_TOKEN: 'Verify index bounds, empty inputs and off-by-one cases against the problem constraints.',
  DIVISION_TOKEN: 'Check divisor nonzero, integer rounding, remainder semantics and numeric range where applicable.',
  NULL_TOKEN: 'Check missing values, initialization and control-flow handling for the language and problem constraints.',
  EXCEPTION_TOKEN: 'Check error paths, cleanup and whether failures preserve the required invariants.',
});

export function reviewCodeCues(raw: unknown) {
  if (process.env.NODE_ENV !== 'test') throw new ServiceUnavailableError('Code review unavailable');
  const parsed = CodeCandidateSnapshotSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.source.trim()) throw new InvalidInputError('Invalid code snapshot');
  const snapshot = parsed.data;
  const lines = snapshot.source.split(/\r\n|\r|\n/);
  const cues = CodeReviewCueSchema.options.flatMap(kind => {
    const first = lines.findIndex(line => rules[kind].test(line));
    return first < 0 ? [] : [{ kind, line: first + 1 }];
  });
  return CodeReviewCandidateSchema.parse({
    schemaVersion: 'CodeReviewCandidate.v1', interviewId: snapshot.interviewId,
    questionId: snapshot.questionId, turnId: snapshot.turnId, sourceRevision: snapshot.revision,
    language: snapshot.language, lineCount: lines.length, cues, method: 'LEXICAL_CUE_ONLY',
    execution: 'NOT_EXECUTED', correctness: 'NOT_ASSESSED', complexity: 'NOT_ASSESSED',
    approach: 'NOT_ASSESSED', ai: 'NOT_RUN',
  });
}
