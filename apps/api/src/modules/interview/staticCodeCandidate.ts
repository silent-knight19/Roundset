import { CodeCandidateSnapshotSchema } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';

/** Bounded descriptive facts, not a parser, execution harness, correctness
 * judgment, complexity inference or AI evaluation. No source text returned. */
export function describeStaticCode(raw: unknown) {
  if (process.env.NODE_ENV !== 'test') throw new ServiceUnavailableError('Code review unavailable');
  const parsed = CodeCandidateSnapshotSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidInputError('Invalid code snapshot');
  const snapshot = parsed.data;
  const lines = snapshot.source.split(/\r\n|\r|\n/);
  const nonBlank = lines.filter(line => line.trim().length > 0);
  return {
    schemaVersion: 'CodeStaticFactsCandidate.v1' as const,
    interviewId: snapshot.interviewId, questionId: snapshot.questionId, turnId: snapshot.turnId,
    sourceRevision: snapshot.revision, language: snapshot.language,
    utf8Bytes: new TextEncoder().encode(snapshot.source).byteLength,
    lines: snapshot.source.length === 0 ? 0 : lines.length,
    nonBlankLines: nonBlank.length,
    execution: 'NOT_EXECUTED' as const,
    correctness: 'NOT_ASSESSED' as const,
    complexity: 'NOT_ASSESSED' as const,
    note: 'Descriptive source metrics only. No compiler, tests, or AI analysis were run.',
  };
}
