import { randomUUID } from 'node:crypto';
import { Schema, Types, type Connection, type Model } from 'mongoose';
import { NotFoundError, ServiceUnavailableError } from '../../core/errors.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import type { EntitlementService } from '../entitlements/service.js';
import { GROQ_ENDPOINT, GROQ_MODEL_ID } from '../ai/providers/groqProtocol.js';

export interface StudyPlanItem {
  topic: string;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  currentScore: number | null;
  targetScore: number;
  completed: boolean;
  actionItems: string[];
}

export interface StudyPlanDoc {
  userId: Types.ObjectId;
  items: StudyPlanItem[];
  updatedAt: Date;
}

export interface MultiRoundItem {
  roundIndex: number;
  kind: 'TECHNICAL' | 'CODING' | 'BEHAVIORAL';
  durationMinutes: number;
  interviewId: string | null;
  status: 'PENDING' | 'ACTIVE' | 'COMPLETED';
  score: number | null;
}

export interface MultiRoundDoc {
  sessionId: string;
  userId: Types.ObjectId;
  role: string;
  level: string;
  track: string;
  rounds: MultiRoundItem[];
  status: 'IN_PROGRESS' | 'COMPLETED';
  createdAt: Date;
  completedAt: Date | null;
}

const studyPlanSchema = new Schema<StudyPlanDoc>(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    items: { type: [Schema.Types.Mixed] as unknown as StudyPlanItem[], required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'coachingStudyPlans', strict: 'throw', autoCreate: false, autoIndex: false },
);
studyPlanSchema.index({ userId: 1 }, { unique: true });

const multiRoundSchema = new Schema<MultiRoundDoc>(
  {
    sessionId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    role: { type: String, required: true },
    level: { type: String, required: true },
    track: { type: String, required: true },
    rounds: { type: [Schema.Types.Mixed] as unknown as MultiRoundItem[], required: true },
    status: { type: String, required: true, enum: ['IN_PROGRESS', 'COMPLETED'] },
    createdAt: { type: Date, required: true },
    completedAt: { type: Date, default: null },
  },
  { collection: 'multiRoundSessions', strict: 'throw', autoCreate: false, autoIndex: false },
);
multiRoundSchema.index({ sessionId: 1 }, { unique: true });
multiRoundSchema.index({ userId: 1, createdAt: -1 });

export class CoachingAndMultiRoundService {
  private readonly studyPlans: Model<StudyPlanDoc>;
  private readonly multiRounds: Model<MultiRoundDoc>;
  private initialized = false;

  constructor(
    private readonly connection: Connection,
    private readonly entitlements: EntitlementService,
    private readonly groqApiKey?: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.studyPlans =
      (connection.models.CoachingStudyPlan as Model<StudyPlanDoc> | undefined) ??
      connection.model<StudyPlanDoc>('CoachingStudyPlan', studyPlanSchema);
    this.multiRounds =
      (connection.models.MultiRoundSession as Model<MultiRoundDoc> | undefined) ??
      connection.model<MultiRoundDoc>('MultiRoundSession', multiRoundSchema);
  }

  async initialize(): Promise<void> {
    if (this.connection.readyState !== 1) throw new ServiceUnavailableError('Coaching service unavailable');
    await Promise.all([this.studyPlans.createCollection(), this.multiRounds.createCollection()]);
    await Promise.all([this.studyPlans.createIndexes(), this.multiRounds.createIndexes()]);
    this.initialized = true;
  }

  private assertInit() {
    if (!this.initialized || !this.connection.db) throw new ServiceUnavailableError('Coaching service unavailable');
  }

  async getAnalyticsOverview(claims: AccessTokenPayload) {
    this.assertInit();
    const userId = new Types.ObjectId(claims.sub);
    const db = this.connection.db!;
    const interviews = await db
      .collection('interviews')
      .find({ userId })
      .sort({ createdAt: 1 })
      .limit(100)
      .toArray();
    const evals = await db
      .collection('evaluations')
      .find({ userId: claims.sub, questionId: '__aggregate__' })
      .toArray();
    const evalMap = new Map<string, Record<string, unknown>>();
    for (const e of evals) {
      evalMap.set(String(e.interviewId), e);
    }

    const cohorts = new Map<string, Array<{ interviewId: string; date: string; score: number; topics: string[] }>>();
    const topicTotals = new Map<string, { sum: number; count: number }>();

    for (const row of interviews) {
      if (row.status !== 'COMPLETED') continue;
      const ev = evalMap.get(String(row.interviewId));
      const score = (ev?.result as { overallScore?: number } | undefined)?.overallScore;
      if (typeof score !== 'number') continue;

      const cfg = (row.config ?? {}) as { track?: string; mode?: string; topics?: string[] };
      const cohortKey = `${cfg.track ?? 'general'} · ${cfg.mode ?? 'PRACTICE'}`;
      const list = cohorts.get(cohortKey) ?? [];
      const topics = Array.isArray(cfg.topics) ? cfg.topics.map(String) : [];
      list.push({
        interviewId: String(row.interviewId),
        date: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date().toISOString(),
        score,
        topics,
      });
      cohorts.set(cohortKey, list);

      for (const topic of topics) {
        const cur = topicTotals.get(topic) ?? { sum: 0, count: 0 };
        cur.sum += score;
        cur.count += 1;
        topicTotals.set(topic, cur);
      }
    }

    const topicBreakdown = [...topicTotals.entries()]
      .map(([topic, { sum, count }]) => ({
        topic,
        averageScore: Math.round((sum / count) * 10) / 10,
        sessions: count,
      }))
      .sort((a, b) => a.averageScore - b.averageScore);

    const weakAreas = topicBreakdown.filter((t) => t.averageScore < 7.5).slice(0, 4);

    return {
      totalInterviews: interviews.length,
      completedInterviews: interviews.filter((i) => i.status === 'COMPLETED').length,
      cohorts: [...cohorts.entries()].map(([cohort, points]) => ({ cohort, points })),
      topicBreakdown,
      weakAreas,
    };
  }

  async getStudyPlan(claims: AccessTokenPayload) {
    this.assertInit();
    const doc = await this.studyPlans.findOne({ userId: new Types.ObjectId(claims.sub) }).lean().exec();
    return {
      items: doc?.items ?? [],
      updatedAt: doc?.updatedAt ? doc.updatedAt.toISOString() : null,
    };
  }

  async generateStudyPlan(claims: AccessTokenPayload) {
    this.assertInit();
    const analytics = await this.getAnalyticsOverview(claims);
    const now = this.now();
    const topics =
      analytics.weakAreas.length > 0
        ? analytics.weakAreas
        : analytics.topicBreakdown.length > 0
          ? analytics.topicBreakdown.slice(0, 3)
          : [
              { topic: 'api_design', averageScore: null, sessions: 0 },
              { topic: 'concurrency', averageScore: null, sessions: 0 },
              { topic: 'data_modeling', averageScore: null, sessions: 0 },
            ];

    const items: StudyPlanItem[] = topics.map((t) => ({
      topic: t.topic,
      priority: t.averageScore !== null && t.averageScore < 6 ? 'HIGH' : 'MEDIUM',
      currentScore: t.averageScore,
      targetScore: 8.5,
      completed: false,
      actionItems: [
        `Review core invariants and edge cases for ${t.topic.replace(/_/g, ' ')}.`,
        `Complete one focused 15-minute practice session on ${t.topic.replace(/_/g, ' ')}.`,
        `Practice articulating trade-offs, failure modes, and concrete verification steps.`,
      ],
    }));

    await this.studyPlans
      .updateOne(
        { userId: new Types.ObjectId(claims.sub) },
        { $set: { userId: new Types.ObjectId(claims.sub), items, updatedAt: now } },
        { upsert: true },
      )
      .exec();

    return { items, updatedAt: now.toISOString() };
  }

  async toggleMilestone(claims: AccessTokenPayload, topic: string, completed: boolean) {
    this.assertInit();
    const doc = await this.studyPlans.findOne({ userId: new Types.ObjectId(claims.sub) }).exec();
    if (!doc) throw new NotFoundError('Study plan not found');
    const items = doc.items.map((item) => (item.topic === topic ? { ...item, completed } : item));
    doc.items = items;
    doc.updatedAt = this.now();
    await doc.save();
    return { items: doc.items, updatedAt: doc.updatedAt.toISOString() };
  }

  async retryAnswer(
    claims: AccessTokenPayload,
    input: { questionText: string; originalAnswer: string; revisedAnswer: string },
  ) {
    this.assertInit();
    const scoreHeuristic = (text: string) => {
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      const hasStructure = /\b(because|trade-off|invariant|atomic|retry|idempoten|index|latency|error)\b/i.test(text);
      const base = Math.min(8.5, 3.5 + Math.min(words / 18, 3.5) + (hasStructure ? 1.5 : 0));
      return Math.round(base * 10) / 10;
    };

    const groqConfigured =
      Boolean(this.groqApiKey) && !this.groqApiKey!.includes('placeholder') && this.groqApiKey!.startsWith('gsk_');

    if (groqConfigured) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          const resp = await fetch(GROQ_ENDPOINT, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.groqApiKey}`,
            },
            body: JSON.stringify({
              model: GROQ_MODEL_ID,
              temperature: 0.2,
              max_tokens: 450,
              response_format: { type: 'json_object' },
              messages: [
                {
                  role: 'system',
                  content:
                    'You are an interview coach. Compare originalAnswer vs revisedAnswer for questionText. Return strict JSON: { "originalScore": number(0-10), "revisedScore": number(0-10), "improvements": string[], "nextStep": string }.',
                },
                {
                  role: 'user',
                  content: JSON.stringify(input),
                },
              ],
            }),
          });
          if (resp.ok) {
            const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
            const raw = data.choices?.[0]?.message?.content;
            if (raw) {
              const parsed = JSON.parse(raw) as {
                originalScore?: number;
                revisedScore?: number;
                improvements?: string[];
                nextStep?: string;
              };
              if (typeof parsed.originalScore === 'number' && typeof parsed.revisedScore === 'number') {
                return {
                  originalScore: Math.min(10, Math.max(0, Math.round(parsed.originalScore * 10) / 10)),
                  revisedScore: Math.min(10, Math.max(0, Math.round(parsed.revisedScore * 10) / 10)),
                  improvements: Array.isArray(parsed.improvements) ? parsed.improvements.slice(0, 4).map(String) : [],
                  nextStep: typeof parsed.nextStep === 'string' ? parsed.nextStep : 'Practice another follow-up.',
                  source: 'GROQ_COACH',
                };
              }
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fall through to deterministic rubric comparison
      }
    }

    const originalScore = scoreHeuristic(input.originalAnswer);
    const revisedScore = scoreHeuristic(input.revisedAnswer);
    return {
      originalScore,
      revisedScore,
      improvements: [
        revisedScore > originalScore
          ? 'Your revised answer provides stronger technical specificity and clearer reasoning.'
          : 'Add concrete invariants, failure handling, and complexity trade-offs to raise your score.',
      ],
      nextStep: 'Keep practicing concise, evidence-backed answers.',
      source: 'LOCAL_RUBRIC',
    };
  }

  async createMultiRound(
    claims: AccessTokenPayload,
    input: {
      role: string;
      level: string;
      track: string;
      rounds: Array<{ kind: 'TECHNICAL' | 'CODING' | 'BEHAVIORAL'; durationMinutes: number }>;
    },
  ) {
    this.assertInit();
    await runAuthTransaction(this.connection, async (tx) => {
      await this.entitlements.requirePremium(claims, tx);
    });
    const now = this.now();
    const sessionId = randomUUID();
    const doc: MultiRoundDoc = {
      sessionId,
      userId: new Types.ObjectId(claims.sub),
      role: input.role,
      level: input.level,
      track: input.track,
      rounds: input.rounds.map((r, idx) => ({
        roundIndex: idx,
        kind: r.kind,
        durationMinutes: r.durationMinutes,
        interviewId: null,
        status: idx === 0 ? 'ACTIVE' : 'PENDING',
        score: null,
      })),
      status: 'IN_PROGRESS',
      createdAt: now,
      completedAt: null,
    };
    await this.multiRounds.create(doc);
    return this.projectMultiRound(doc);
  }

  async listMultiRounds(claims: AccessTokenPayload) {
    this.assertInit();
    const rows = await this.multiRounds
      .find({ userId: new Types.ObjectId(claims.sub) })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean()
      .exec();
    return rows.map((r) => this.projectMultiRound(r));
  }

  async getMultiRound(claims: AccessTokenPayload, sessionId: string) {
    this.assertInit();
    const doc = await this.multiRounds
      .findOne({ sessionId, userId: new Types.ObjectId(claims.sub) })
      .exec();
    if (!doc) throw new NotFoundError('Multi-round session not found');

    const db = this.connection.db!;
    let changed = false;
    for (let i = 0; i < doc.rounds.length; i++) {
      const round = doc.rounds[i]!;
      if (!round.interviewId) continue;
      const interview = await db
        .collection('interviews')
        .findOne({ interviewId: round.interviewId, userId: new Types.ObjectId(claims.sub) });
      if (interview?.status === 'COMPLETED' && round.status !== 'COMPLETED') {
        const ev = await db
          .collection('evaluations')
          .findOne({ interviewId: round.interviewId, userId: claims.sub, questionId: '__aggregate__' });
        const score = (ev?.result as { overallScore?: number } | undefined)?.overallScore ?? null;
        round.status = 'COMPLETED';
        round.score = typeof score === 'number' ? score : null;
        if (i + 1 < doc.rounds.length && doc.rounds[i + 1]!.status === 'PENDING') {
          doc.rounds[i + 1]!.status = 'ACTIVE';
        }
        changed = true;
      }
    }
    if (doc.rounds.every((r) => r.status === 'COMPLETED') && doc.status !== 'COMPLETED') {
      doc.status = 'COMPLETED';
      doc.completedAt = this.now();
      changed = true;
    }
    if (changed) {
      doc.markModified('rounds');
      await doc.save();
    }
    return this.projectMultiRound(doc);
  }

  async linkRoundInterview(claims: AccessTokenPayload, sessionId: string, roundIndex: number, interviewId: string) {
    this.assertInit();
    const doc = await this.multiRounds
      .findOne({ sessionId, userId: new Types.ObjectId(claims.sub) })
      .exec();
    if (!doc || !doc.rounds[roundIndex]) throw new NotFoundError('Multi-round round not found');
    doc.rounds[roundIndex]!.interviewId = interviewId;
    doc.rounds[roundIndex]!.status = 'ACTIVE';
    doc.markModified('rounds');
    await doc.save();
    return this.projectMultiRound(doc);
  }

  private projectMultiRound(doc: MultiRoundDoc) {
    const scored = doc.rounds.map((r) => r.score).filter((s): s is number => typeof s === 'number');
    const overallScore = scored.length > 0 ? Math.round((scored.reduce((a, b) => a + b, 0) / scored.length) * 10) / 10 : null;
    return {
      sessionId: doc.sessionId,
      role: doc.role,
      level: doc.level,
      track: doc.track,
      rounds: doc.rounds,
      status: doc.status,
      overallScore,
      createdAt: doc.createdAt.toISOString(),
      completedAt: doc.completedAt ? doc.completedAt.toISOString() : null,
    };
  }
}
