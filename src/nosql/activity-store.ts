import { MongoServerError, type Collection, type Db, type Document } from 'mongodb';

export const EVENT_TYPES = ['login', 'login_failed', 'payment', 'device_added', 'limit_changed'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Security / activity events for a wallet. Every event type carries different extra data
 * (device, geo, amount, risk signals...), which is awkward as SQL columns and natural as documents.
 */
export interface ActivityEvent {
  walletId: string;
  type: EventType;
  occurredAt: Date;
  amount?: string;
  device?: { id: string; os: string; ip: string };
  geo?: { country: string; city?: string };
  metadata?: Record<string, unknown>;
}

interface EventDocument extends ActivityEvent {
  /** Read by the TTL index: MongoDB deletes the document after this date (data retention policy). */
  expiresAt: Date;
}

/** Denormalized read model: one document per wallet with its latest events embedded. */
interface FeedDocument {
  _id: string;
  recent: { type: EventType; occurredAt: Date; amount?: string; country?: string }[];
  counts: Partial<Record<EventType, number>>;
  updatedAt: Date;
}

const FEED_SIZE = 20;

const eventValidator: Document = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['walletId', 'type', 'occurredAt', 'expiresAt'],
    properties: {
      walletId: { bsonType: 'string', minLength: 1 },
      type: { enum: [...EVENT_TYPES] },
      occurredAt: { bsonType: 'date' },
      expiresAt: { bsonType: 'date' },
      amount: { bsonType: 'string', pattern: '^[0-9]+$' },
      device: { bsonType: 'object', required: ['id'], properties: { id: { bsonType: 'string' } } },
      geo: { bsonType: 'object', required: ['country'], properties: { country: { bsonType: 'string', minLength: 2, maxLength: 2 } } },
    },
  },
};

/**
 * MongoDB side of the data platform. Postgres stays the source of truth for money;
 * MongoDB stores high-volume, flexible activity data with its own retention.
 */
export class ActivityStore {
  readonly events: Collection<EventDocument>;
  readonly feeds: Collection<FeedDocument>;

  constructor(
    private readonly db: Db,
    private readonly retentionDays = 400,
  ) {
    this.events = db.collection<EventDocument>('wallet_events');
    this.feeds = db.collection<FeedDocument>('wallet_feeds');
  }

  /** Idempotent setup: schema validation + indexes. Safe to run on every deploy. */
  async init(): Promise<void> {
    const existing = await this.db.listCollections({ name: 'wallet_events' }).toArray();
    if (existing.length === 0) {
      await this.db.createCollection('wallet_events', { validator: eventValidator, validationLevel: 'strict' });
    } else {
      await this.db.command({ collMod: 'wallet_events', validator: eventValidator, validationLevel: 'strict' });
    }

    await this.events.createIndexes([
      // Wallet history, newest first. Equality field first, then the sort field (same rule as SQL).
      { key: { walletId: 1, occurredAt: -1 }, name: 'wallet_history' },
      // TTL: delete each event when expiresAt passes. Retention without a cron job.
      { key: { expiresAt: 1 }, name: 'retention_ttl', expireAfterSeconds: 0 },
      // Partial index: only failed logins, which the fraud report scans.
      { key: { occurredAt: -1, walletId: 1 }, name: 'failed_logins', partialFilterExpression: { type: 'login_failed' } },
    ]);
  }

  async record(event: ActivityEvent): Promise<void> {
    const doc: EventDocument = { ...event, expiresAt: new Date(event.occurredAt.getTime() + this.retentionDays * 86_400_000) };
    await this.events.insertOne(doc);

    // Keep only the newest FEED_SIZE events embedded, sorted, in a single atomic update.
    const summary: FeedDocument['recent'][number] = { type: event.type, occurredAt: event.occurredAt };
    if (event.amount) summary.amount = event.amount;
    if (event.geo) summary.country = event.geo.country;
    await this.feeds.updateOne(
      { _id: event.walletId },
      {
        $push: { recent: { $each: [summary], $sort: { occurredAt: -1 }, $slice: FEED_SIZE } },
        $inc: { [`counts.${event.type}`]: 1 },
        $set: { updatedAt: new Date() },
      },
      { upsert: true },
    );
  }

  /** Paginated history (keyset on occurredAt), served by the wallet_history index. */
  async history(walletId: string, limit = 50, before?: Date): Promise<ActivityEvent[]> {
    const filter = before ? { walletId, occurredAt: { $lt: before } } : { walletId };
    return this.events
      .find(filter, { projection: { _id: 0, expiresAt: 0 } })
      .sort({ occurredAt: -1 })
      .limit(limit)
      .toArray();
  }

  /** The app's home screen needs one document read, not a query over thousands of events. */
  async feed(walletId: string): Promise<FeedDocument | null> {
    return this.feeds.findOne({ _id: walletId });
  }

  /** Fraud signal: wallets with many failed logins recently, and from how many countries. */
  async suspiciousWallets(since: Date, minFailures = 5) {
    return this.events
      .aggregate<{ walletId: string; failures: number; countries: string[]; lastAttempt: Date }>([
        { $match: { type: 'login_failed', occurredAt: { $gte: since } } },
        {
          $group: {
            _id: '$walletId',
            failures: { $sum: 1 },
            countries: { $addToSet: '$geo.country' },
            lastAttempt: { $max: '$occurredAt' },
          },
        },
        { $match: { failures: { $gte: minFailures } } },
        { $sort: { failures: -1, _id: 1 } },
        { $project: { _id: 0, walletId: '$_id', failures: 1, countries: { $sortArray: { input: '$countries', sortBy: 1 } }, lastAttempt: 1 } },
      ])
      .toArray();
  }

  /** Execution stats for the history query, to prove it uses the index (IXSCAN) and not a COLLSCAN. */
  async explainHistory(walletId: string): Promise<Document> {
    return this.events.find({ walletId }).sort({ occurredAt: -1 }).limit(50).explain('executionStats');
  }
}

/** Mongo error code 121 = the document failed the collection's $jsonSchema validation. */
export const isValidationError = (error: unknown) => error instanceof MongoServerError && error.code === 121;
