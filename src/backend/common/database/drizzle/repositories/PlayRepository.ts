import { childLogger } from "@foxxmd/logging";
import dayjs, { type Dayjs } from "dayjs";
import { and, asc, count, eq, exists, gt, inArray, isNotNull, isNull, lte, ne, not, or, relationsFilterToSQL, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { EmptyFilter } from "drizzle-orm/relations";
import assert from "node:assert";
import type { MarkOptional, ElementOf } from "ts-essentials";
import { type PlayState, QUEUE_STATUS_QUEUED, SCROBBLE_TS_SOC_END, TA_DEFAULT_ACCURACY, type TemporalAccuracy } from "../../../../../core/Atomic.ts";
import type { PlayObject } from "../../../../../core/PlaySchema.ts";
import { removeUndefinedKeys } from '../../../../../core/DataUtils.ts';
import { shortTodayAwareFormat } from "../../../../../core/TimeUtils.ts";
import { playContentBasicInvariantTransform, playMbidIdentifier } from "../../../../utils/PlayComparisonUtils.ts";
import { hashObject } from "../../../../utils/StringUtils.ts";
import { comparePlayTemporally, getScrobbleTsSOCDateWithContext, getTemporalAccuracyCloseVal, hasAcceptableTemporalAccuracy } from "../../../../utils/TimeUtils.ts";
import { type CompactableProperty, type RetentionOptions, retentionPlayTypes } from "../../../infrastructure/config/database.ts";
import type {ErrorLike, SourceType} from "../../../../../core/Atomic.ts";
import type {FilterValue, FindMany, FindWhere, FindWith, PlayInputNew, PlayNew, PlaySelect, PlaySelectWithQueueStates, PlayWith, QueueStateSelect, WhereClause} from "../drizzleTypes.ts";
import { type DbConcrete, runTransaction } from "../drizzleUtils.ts";
import { generateInputEntity, generatePlayEntity, hydratePlaySelect, stateChangeToPlayEvent, type PlayEntityOpts, type PlayHydateOptions } from "../entityUtils.ts";
import { playEvents, playInputs, plays, queueStates, relations, type TSchema } from "../schema/schema.ts";
import { buildDateCompare, type ComponentConstrainedRepoOpts, DrizzleBaseRepository, type DrizzleRepositoryOpts } from "./BaseRepository.ts";
import type {CompareDateOp, PaginatedResponse, playWhereOptsSchema, queryPlaysOptsSchema, queueCriteriaSchema, WITH_PLAY_RELATIONS} from "../../../../../core/Api.ts";
import type * as z from "zod";
import type {PaginatedQueryResponse} from "../../../../../core/Api.ts";
import type { PlayEventTransform } from "../../../../../core/PlayEvent.ts";

/**
 * Where filter for plays that have a matching queue state, as `id IN (SELECT playId ...)`.
 * The relational `queueStates` filter compiles to EXISTS, so SQLite walks every play of the component (slow once a component has many plays).
 * This form reads play_queue_state_component_idx instead. It also filters plays by `componentId`, so callers must not.
 * */
/** @param q.dupeChecked only plays that will be dupe checked (not queued with dupeCheck: false) */
const inQueue = (q: {componentId?: number | SQLWrapper, queueName: string | SQLWrapper, status: QueueStateSelect['queueStatus'] | SQLWrapper, retries?: number | SQLWrapper, dupeChecked?: boolean}) => (t: typeof plays): SQL => {
    const conds = [
        q.componentId === undefined ? undefined : eq(queueStates.componentId, q.componentId),
        eq(queueStates.queueName, q.queueName),
        eq(queueStates.queueStatus, q.status),
        q.retries === undefined ? undefined : lte(queueStates.retries, q.retries),
        q.dupeChecked === true ? sql`coalesce(json_extract(${queueStates.context}, '$.dupeCheck'), 1) != 0` : undefined,
    ];
    const inQueueSql = sql`${t.id} in (select ${queueStates.playId} from ${queueStates} where ${and(...conds)})`;
    // unary + stops SQLite from scanning a plays componentId index, so it looks up the subquery ids by rowid instead
    return q.componentId === undefined ? inQueueSql : sql`+${t.componentId} = ${q.componentId} and ${inQueueSql}`;
}

// https://github.com/drizzle-team/drizzle-orm/issues/695 may be useful for typing models with relations?

export type QueueCriteria = z.output<typeof queueCriteriaSchema>;
export type PlayWhereOpts = z.output<typeof playWhereOptsSchema>;
export type WithPlayRelation = ElementOf<typeof WITH_PLAY_RELATIONS>;
export type QueryPlaysOpts = z.output<typeof queryPlaysOptsSchema>;

export interface HydrateOpts {
   hydrate?: PlayHydateOptions[] 
}

export type RepositoryCreatePlayOpts = PlayEntityOpts
    & {
        input: MarkOptional<PlayInputNew, 'playId' | 'play'>
    }
    & Pick<PlayNew, 'play' | 'componentId'>;

type PlayIdentifierPrimitiveMap = {
  uid: string;
  id: number;
};
const identifierExtractor: { [K in keyof PlayIdentifierPrimitiveMap]: (play: {id: number, uid: string}) => PlayIdentifierPrimitiveMap[K] } = {
  id: (play) => play.id,
  uid: (play) => play.uid,
};
const COMPACT_BATCH = 1000;
/** Ids per delete statement. Keeps each statement under SQLite's bound variable limit (32766 by default) */
const DELETE_BATCH = 1000;

export interface JobPlayFilter {
    componentId: number
    /** undefined => plays of any job, including deleted ones */
    jobId?: number
    /** true => only plays in a queue (queued or failed with retries left), false => only plays not in one */
    inQueue?: boolean
    /** only plays not fully compacted (input and transform) */
    uncompacted?: boolean
    /** only plays of deleted jobs. Ignored with jobId */
    orphaned?: boolean
}

export class DrizzlePlayRepository extends DrizzleBaseRepository<'plays'> {

    protected hasQueueNextPrepared?: ReturnType<typeof this.prepareHasQueueNext>
    protected getQueueNextPrepared?: ReturnType<typeof this.prepareGetQueueNext>
    protected getQueuedScrobbleRangePrepared?: ReturnType<typeof this.prepareGetQueuedScrobbleRange>

    constructor(db: DbConcrete, opts: DrizzleRepositoryOpts = {}) {
        super(db, 'plays', 'Plays', opts);
    }

    findByUid = async (uid: string, opts: HydrateOpts & Pick<QueryPlaysOpts, 'with'> & ComponentConstrainedRepoOpts = {}): Promise<PlaySelectWithQueueStates | undefined> => {
        const res = await this.db.query.plays.findFirst({
            where: {
                uid,
                componentId: opts.componentId ?? this.componentId ?? EmptyFilter
            },
            with: buildPlayWith([...(opts.with ?? []), 'queues'])
        });
        if(res === undefined) {
            return undefined;
        }
        res.play = hydratePlaySelect(res, opts.hydrate);
        return res as PlaySelectWithQueueStates;
    }

    findByIdWith = async <K extends keyof TSchema['plays']["relations"]>(id: number, args: WithPlayRelation[]): Promise<PlayWith<K> | undefined> => {
        const res = await this.db.query.plays.findFirst({
            where: {
                id
            },
            with: buildPlayWith(args)
        });
        return res as unknown as PlayWith<K> | undefined;
    }

    findByUidWith = async <K extends keyof TSchema['plays']["relations"]>(uid: string, args: WithPlayRelation[]): Promise<PlayWith<K> | undefined> => {
        const res = await this.db.query.plays.findFirst({
            where: {
                uid
            },
            with: buildPlayWith(args)
        });
        return res as unknown as PlayWith<K> | undefined;
    }

    createPlays = async (entitiesOpts: RepositoryCreatePlayOpts[], opts: HydrateOpts = {}): Promise<PlayWith<'input'>[]> => {

        const {
            hydrate
        } = opts;
        let playRows!: PlayWith<'input'>[];

        await runTransaction(this.db, async () => {

            const entitiesData = entitiesOpts.map((data) => {
                const {
                    play,
                    input,
                    ...rest
                } = data;
                return generatePlayEntity(play, { componentId: this.componentId, ...rest });
            });

            const nakedPlays = await this.db.insert(plays).values(entitiesData).returning();

            const inputDatas = nakedPlays.map((x, index) => {
                const {
                    play,
                    input,
                } = entitiesOpts[index];
                const {
                    play: inputPlay = play,
                    ...restInput
                } = input;

                return generateInputEntity({ play: inputPlay, playId: x.id, ...restInput });
            });

            const inputRows = await this.db.insert(playInputs).values(inputDatas).returning();

            playRows = nakedPlays.map((x, index) => ({...x, play: hydratePlaySelect(x, hydrate), input: inputRows[index]}));
        });

        return playRows;
    }

    findPlays = async (args: QueryPlaysOpts, opts: HydrateOpts & ComponentConstrainedRepoOpts = {}): Promise<PlaySelect[]> => {
        const {
            hydrate,
            componentId = this.componentId
        } = opts;
        // this does not work as type for query variable
        // it erases the result type for some reason
        //
        // Parameters<typeof this.db.query.plays.findMany>[0]
        
        // this does work but it is also integrated into FindWith
        //let withQuery: Parameters<typeof this.db.query.plays.findMany>[0]['with'] = undefined;

        let query: FindMany<'plays'> = {
            limit: args.limit,
            offset: args.offset
        };

        query.where = buildPlayWhere({componentId: componentId,  ...args});

        if (args.sort !== undefined) {
            query.orderBy = {
                [args.sort]: args.order ?? 'desc'
            }
        } else {
            query.orderBy = {
                id: 'asc'
            }
        }

        if(args.with !== undefined) {
            query.with = {};
            for(const w of args.with) {
                switch (w) {
                    case 'input':
                        query.with.input = true;
                        break;
                    case 'parent':
                        query.with.parent = true;
                        break;
                    case 'parent-input':
                        query.with.parent = {
                            with: {
                                input: true
                            }
                        };
                        break;
                    case 'queues':
                        query.with.queueStates = true;
                        break;
                    case 'events':
                        query.with.events = true;
                        break;
                    default:
                        throw new Error(`Unknown relation ${w}`);
                }
            }
        }
        query = removeUndefinedKeys(query, false);
        const results = await this.db.query.plays.findMany(query);
        return results.map((x) => ({...x, play: hydratePlaySelect(x, hydrate)}));
    }

    findPlayIds = async (args: QueryPlaysOpts, opts: ComponentConstrainedRepoOpts = {}): Promise<number[]> => {
        const {
            componentId = this.componentId
        } = opts;

        let query: FindMany<'plays'> = {
            limit: args.limit,
            offset: args.offset,
        };

        query.where = buildPlayWhere({componentId: componentId,  ...args});

        if (args.sort !== undefined) {
            query.orderBy = {
                [args.sort]: args.order ?? 'desc'
            }
        } else {
            query.orderBy = {
                id: 'asc'
            }
        }

        query = removeUndefinedKeys(query, false);
        const results = await this.db.query.plays.findMany({
            ...query,
            limit: args.limit,
            offset: args.offset,
            columns: {id: true},
            orderBy: args.sort !== undefined ? {[args.sort]: args.order ?? 'desc'} : {id: 'asc'},
        });
        return results.map((x) => x.id);
    }

    findPlayIdentifiers = async <T extends keyof PlayIdentifierPrimitiveMap>(args: QueryPlaysOpts, identifier: T, opts: ComponentConstrainedRepoOpts = {}): Promise<PlayIdentifierPrimitiveMap[T][]> => {
        const {
            componentId = this.componentId,
        } = opts;

        const results = await this.db.query.plays.findMany({
            limit: args.limit,
            offset: args.offset,
            columns: {id: true, uid: true},
            orderBy: args.sort !== undefined ? {[args.sort]: args.order ?? 'desc'} : {id: 'asc'},
            where: buildPlayWhere({componentId: componentId,  ...args})
        });

        // we getting fancy now
        return results.map(identifierExtractor[identifier]);
    }

    /** K is the relations loaded by args.with, which the caller must keep in sync */
    findPlaysPaginated = async <K extends keyof TSchema['plays']['relations'] = never>(args: QueryPlaysOpts, opts: HydrateOpts & ComponentConstrainedRepoOpts = {}): Promise<PaginatedResponse<PlayWith<K>> & {meta: {total: number}}> => {
        const {
            limit = 100,
            offset = 0,
            ...rest
        } = args;
        const clampedLimit = Math.min(limit, 100);
        const res = await this.findPlays({limit: clampedLimit, offset, ...rest}, opts) as PlayWith<K>[];

        
        const where = buildPlayWhere({componentId: args.componentId ?? this.componentId,  ...rest});
  
        // https://github.com/drizzle-team/drizzle-orm/issues/5218#issuecomment-3854900241
        const filter = relationsFilterToSQL(plays,
            // @ts-expect-error don't have a good way to type this yet
            where,
            relations.plays.relations,
            relations,
            new Map());
        // https://github.com/drizzle-team/drizzle-orm/discussions/3119#discussioncomment-16379557
        const count = await this.db.$count(plays, filter);

        return {data: res, meta: {limit: clampedLimit, offset, total: count}};
    }

    // async updateById(id: number, data: Partial<PlayNew>): Promise<void> {
    //     if(data.play !== undefined) {
    //         data.play = withoutDbAwareness(data.play);
    //     }
    //     super.updateById(id, data);
    // }

    setStateById = async (state: PlayNew['state'], ids: number[]): Promise<void> => {
        const validIds = ids.filter(x => x !== undefined && x !== null);
        assert(validIds.length > 0, `Should not pass empty array of ids, after filtering, to update state. Original ids list: ${ids}`);
        await this.db.update(plays).set({state}).where(inArray(plays.id, ids));
    }

    deletePlays = async (playsData: (Pick<PlaySelect, 'id'> | number)[]) => {
        const ids = playsData.map(x => typeof x === 'number' ? x : x.id);
        for(let i = 0; i < ids.length; i += DELETE_BATCH) {
            await this.db.delete(plays).where(inArray(plays.id, ids.slice(i, i + DELETE_BATCH)));
        }
    }

    findPurgablePlayIds = async (olderThanDate: Dayjs, opts: { states?: PlaySelect['state'][], compacted?: string, dateComparer?: 'updatedAt' | 'seenAt' } & ComponentConstrainedRepoOpts = {}): Promise<number[]> => {

        const {
            states,
            compacted,
            componentId = this.componentId,
            dateComparer = 'updatedAt'
        } = opts;

        const where: FindWhere<'plays'> = {
            component: {
                id: componentId ?? EmptyFilter
            },
            [dateComparer]: {
                lte: olderThanDate
            },
            // false = relation absent (not exists)
            children: false
        };

        if (states !== undefined) {
            where.state = {
                in: states
            }
        }

        if(compacted !== undefined) {
            where.compacted = {
                OR: [
                    {
                        isNull: true
                    },
                    {
                        NOT: {
                            eq: compacted
                        }
                    }
                ]
            }
        }

        const rows = await this.db.query.plays.findMany({
            columns: {
                id: true
            },
            where,
            orderBy: {
                id: 'asc'
            }
        });

        return rows.map(x => x.id);
    }

    /**
     * Replace raw data of plays with a removal note: upstream input data ('input') and inputs used by transform stages ('transform').
     * Marks each play with the compacted types.
     * */
    public compactPlays = async (ids: number[], types: CompactableProperty[]) => {
        if(ids.length === 0 || types.length === 0) {
            return;
        }
        const compacted = (['input', 'transform'] as CompactableProperty[]).filter(x => types.includes(x)).join('-');
        // bounded so the IN list stays under sqlite's variable limit
        for(let i = 0; i < ids.length; i += COMPACT_BATCH) {
            await this.compactBatch(ids.slice(i, i + COMPACT_BATCH), types, compacted);
        }
    }

    protected compactBatch = async (ids: number[], types: CompactableProperty[], compacted: string) => {
        await runTransaction(this.db, async () => {
            if(types.includes('input')) {
                await this.db.update(playInputs).set({
                    data: {removedReason: 'Removed by compaction'}
                }).where(inArray(playInputs.playId, ids));
            }
            if(types.includes('transform')) {
                const events = await this.db.select().from(playEvents).where(and(inArray(playEvents.playId, ids), eq(playEvents.eventName, 'transform')));
                for(const ev of events) {
                    const transformEvent = ev as PlayEventTransform;
                    let compactedInput = false;
                    const data = transformEvent.data.map(x => {
                        if(x.inputs !== undefined && x.inputs.length > 0) {
                            compactedInput = true;
                            return {...x, inputs: x.inputs.map((y) => ({type: y.type, input: 'Removed by compaction'}))};
                        }
                        return x;
                    });
                    if(compactedInput) {
                        await this.db.update(playEvents).set({data}).where(eq(playEvents.id, ev.id));
                    }
                }
            }
            await this.db.update(plays).set({compacted}).where(inArray(plays.id, ids));
        });
    }

    protected jobPlayConditions = (args: JobPlayFilter) => {
        const {componentId, jobId, inQueue, uncompacted = false, orphaned = false} = args;
        const conditions: SQL[] = [eq(plays.componentId, componentId)];
        if (jobId !== undefined) {
            conditions.push(eq(plays.jobId, jobId));
        } else if (orphaned) {
            conditions.push(isNull(plays.jobId), sql`json_extract(${plays.play}, '$.meta.jobId') IS NOT NULL`);
        } else {
            // job plays keep meta.jobId after their job is deleted (and plays.jobId is nulled)
            conditions.push(or(isNotNull(plays.jobId), sql`json_extract(${plays.play}, '$.meta.jobId') IS NOT NULL`)!);
        }
        if (inQueue !== undefined) {
            const queued = exists(this.db.select({id: queueStates.id}).from(queueStates).where(eq(queueStates.playId, plays.id)));
            conditions.push(inQueue ? queued : not(queued)!);
        }
        if (uncompacted) {
            conditions.push(or(isNull(plays.compacted), ne(plays.compacted, 'input-transform'))!);
        }
        return conditions;
    }

    /**
     * Ids of a component's job plays, ascending, after `afterId`.
     * Without jobId, every job play of the component is included, also those of deleted jobs.
     * */
    findJobPlayIds = async (args: JobPlayFilter & {afterId?: number, limit: number}): Promise<number[]> => {
        const conditions = this.jobPlayConditions(args);
        if (args.afterId !== undefined) {
            conditions.push(gt(plays.id, args.afterId));
        }
        const rows = await this.db.select({id: plays.id}).from(plays).where(and(...conditions)).orderBy(asc(plays.id)).limit(args.limit);
        return rows.map(x => x.id);
    }

    /** Plays per job and state among these ids. Plays without a job are left out */
    countStatesByJob = async (ids: number[]): Promise<Map<number, Partial<Record<string, number>>>> => {
        const rows = ids.length === 0 ? [] : await this.db.select({jobId: plays.jobId, state: plays.state, count: count()}).from(plays).where(inArray(plays.id, ids)).groupBy(plays.jobId, plays.state);
        const byJob = new Map<number, Partial<Record<string, number>>>();
        for (const r of rows) {
            if (r.jobId === null) {
                continue;
            }
            byJob.set(r.jobId, {...byJob.get(r.jobId), [r.state]: r.count});
        }
        return byJob;
    }

    countJobPlays = async (args: JobPlayFilter): Promise<number> => {
        const [row] = await this.db.select({count: count()}).from(plays).where(and(...this.jobPlayConditions(args)));
        return row?.count ?? 0;
    }

    public retentionCleanup = async (componentType: string, retentionOpts: RetentionOptions & ComponentConstrainedRepoOpts) => {

        const loggerDel = childLogger(this.logger, ['Retention', 'Delete']);
        const loggerCom = childLogger(this.logger, ['Retention', 'Compact']);
        const summaryDelStates: string[] = [];
        const summaryCompactStates: string[] = [];

        loggerDel.debug('Starting cleanup...');
        for(const retentionType of retentionPlayTypes) {
            try {
                const date = dayjs().subtract(retentionOpts.deleteAfter[retentionType].asMilliseconds());
                let state: PlaySelect['state'];
                if(retentionType === 'completed') {
                    state = componentType === 'source' ? 'discovered' : 'scrobbled';
                } else {
                    state = retentionType;
                }
                loggerDel.trace(`Finding '${retentionType}' plays older than ${shortTodayAwareFormat(date)}...`);
                const ids = await this.findPurgablePlayIds(date, {states: [state], componentId: retentionOpts.componentId});
                loggerDel.trace(`Found ${ids.length} '${retentionType}' plays`);
                if(ids.length === 0) {
                    summaryDelStates.push(`No '${retentionType}' Plays older than ${shortTodayAwareFormat(date)}`);
                } else {
                    loggerDel.trace(`Deleting ${ids.length} '${retentionType}' plays`);
                    await this.deletePlays(ids);
                    loggerDel.trace(`'${retentionType}' plays deleted!`);
                    summaryDelStates.push(`${ids.length} '${retentionType}' Plays older than ${shortTodayAwareFormat(date)}`)
                }
            } catch (e) {
                loggerDel.warn(new Error(`Failed to perform retention cleanup on '${retentionType}' type`, {cause: e}));
            }
        }
        loggerDel.verbose(`Cleanup done! Summary:\n${summaryDelStates.join(' | ')}`);

        if(retentionOpts.playerReplayAfter !== false) {
            try {
                // replays are large debug data, removed long before the plays they belong to
                const date = dayjs().subtract(retentionOpts.playerReplayAfter.asMilliseconds());
                const componentId = retentionOpts.componentId ?? this.componentId;
                const conditions = [eq(playEvents.eventName, 'playerReplay'), lte(playEvents.createdAt, date)];
                if(componentId !== undefined) {
                    conditions.push(inArray(playEvents.playId, this.db.select({id: plays.id}).from(plays).where(eq(plays.componentId, componentId))));
                }
                const removed = await this.db.delete(playEvents).where(and(...conditions)).returning({id: playEvents.id});
                loggerDel.verbose(`Removed ${removed.length} player replays older than ${shortTodayAwareFormat(date)}`);
            } catch (e) {
                loggerDel.warn(new Error('Failed to remove old player replays', {cause: e}));
            }
        }

        if(retentionOpts.compact.length === 0) {
            loggerCom.debug('Compacting is disabled, skipping cleanup.');
            return;
        }

        const compactTypes = retentionOpts.compact;
        const compactedFlags: CompactableProperty[] = [];
        if(compactTypes.includes('input')) {
            compactedFlags.push('input');
        }
        if(compactTypes.includes('transform')) {
            compactedFlags.push('transform');
        }

        loggerCom.debug('Starting cleanup...');
        for(const retentionType of retentionPlayTypes) {
            if(retentionOpts.compactAfter[retentionType] === false) {
                summaryCompactStates.push(`Skipped ${retentionType}`);
                continue;
            }
            try {
                const date = dayjs().subtract(retentionOpts.compactAfter[retentionType].asMilliseconds());
                let state: PlaySelect['state'];
                if(retentionType === 'completed') {
                    state = componentType === 'source' ? 'discovered' : 'scrobbled';
                } else {
                    state = retentionType;
                }
                loggerCom.trace(`Finding '${retentionType}' plays older than ${shortTodayAwareFormat(date)}...`);
                const ids = await this.findPurgablePlayIds(date, {compacted: compactedFlags.join('-'), states: [state], dateComparer: 'seenAt', componentId: retentionOpts.componentId});
                loggerCom.trace(`Found ${ids.length} '${retentionType}' plays`);
                if(ids.length === 0) {
                    summaryCompactStates.push(`No '${retentionType}' Plays older than ${shortTodayAwareFormat(date)}`);
                } else {
                    await this.compactPlays(ids, compactedFlags);
                    loggerCom.trace(`Compacted ${ids.length} '${retentionType}' plays`);
                    summaryCompactStates.push(`${ids.length} '${retentionType}' Plays older than ${shortTodayAwareFormat(date)}`)
                }
            } catch (e) {
                loggerCom.warn(new Error(`Failed to perform retention cleanup on '${retentionType}' type`, {cause: e}));
            }
        }

        loggerCom.verbose(`Cleanup done! Summary:\n${summaryCompactStates.join(' | ')}`);
    }

    protected prepareGetQueueNext = () => this.db.query.plays.findFirst({
        // https://stackoverflow.com/a/78551796
        // cannot bind arrays in sqlite
        where: {
            RAW: inQueue({componentId: sql.placeholder('componentId'), queueName: sql.placeholder('queueName'), status: sql.placeholder('status'), retries: sql.placeholder('retries')}),
        },
        with: {
            queueStates: {
                orderBy: {
                    updatedAt: 'asc'
                }
            },
            events: true
        },
        // orderBy: {
        //     seenAt: 'asc'
        // },
    }).prepare()

    public getQueueNext = async (queueName: string, opts: {order?: 'asc' | 'desc', retries?: number, notIds?: number[], status?: QueueStateSelect['queueStatus']} & ComponentConstrainedRepoOpts = {}): Promise<PlayWith<'queueStates' | 'events'> | undefined> => {
        const {
            retries = 1000,
            notIds,
            order = 'asc',
            status = QUEUE_STATUS_QUEUED,
            componentId = this.componentId
        } = opts;

        let res: PlayWith<'queueStates' | 'events'>  | undefined;

        if (notIds === undefined) {
            if (this.getQueueNextPrepared === undefined) {
                this.getQueueNextPrepared = this.prepareGetQueueNext();
            }

            res = await this.getQueueNextPrepared.execute({ queueName, retries, componentId, status });
        } else {
            // cannot bind arrays in sqlite so this has to be non-prepared
            res = await this.db.query.plays.findFirst({
                where: {
                    id: {
                        notIn: notIds
                    },
                    RAW: inQueue({componentId, queueName, status, retries}),
                },
                with: {
                    queueStates: {
                        orderBy: {
                            updatedAt: 'asc'
                        }
                    },
                    events: true
                },
                // orderBy: {
                //     seenAt: 'asc'
                // },
            });
        }
 
        if(res === undefined) {
            return undefined;
        }
        res.play = hydratePlaySelect(res); // asPlay(res.play);
        return res;
    }

    protected prepareHasQueueNext = () => this.db.query.plays.findFirst({
        columns: {
                    id: true
        },
        where: {
            // ranges are only fetched for dupe checks
            RAW: inQueue({componentId: this.componentId, queueName: sql.placeholder('queueName'), status: 'queued', retries: sql.placeholder('retries'), dupeChecked: true}),
        }
    }).prepare()

    public hasQueueNext = async (queueName: string, retries: number = 0): Promise<boolean> => {
        if(this.hasQueueNextPrepared === undefined) {
            this.hasQueueNextPrepared = this.prepareHasQueueNext();
        }
        const nextId = await this.hasQueueNextPrepared.execute({queueName, retries});
        return nextId !== undefined;
    }

    protected prepareGetQueuedScrobbleRange = () => this.db.query.plays.findMany({
        where: {
            // ranges are only fetched for dupe checks
            RAW: inQueue({componentId: this.componentId, queueName: sql.placeholder('queueName'), status: 'queued', retries: sql.placeholder('retries'), dupeChecked: true}),
        },
        orderBy: {
            seenAt: 'asc',
        },
        limit: sql.placeholder('limit')
    }).prepare()

    public getQueuedScrobbleRange = async (queueName: string, opts: {retries?: number, limit?: number} = {}): Promise<PlayObject[]> => {
        if(this.getQueuedScrobbleRangePrepared === undefined) {
            this.getQueuedScrobbleRangePrepared = this.prepareGetQueuedScrobbleRange();
        }
        const res = await this.getQueuedScrobbleRangePrepared.execute({queueName, retries: opts.retries ?? 0, limit: opts.limit ?? 30});
        return res.map(x => x.play);
    }

    public getQueued = async (queueName: string, opts: {
        order?: 'asc' | 'desc',
        limit?: number,
        offset?: number,
        retries?: number,
    } & ComponentConstrainedRepoOpts & HydrateOpts = {}
    ): Promise<{data: PlaySelect[], meta: PaginatedQueryResponse}> => {
        const {
            order = 'asc',
            limit = 100,
            offset = 0,
            retries,
            componentId = this.componentId,
            hydrate
        } = opts;
        const where: FindWhere<'plays'> = {
            RAW: inQueue({componentId, queueName, status: 'queued', retries}),
        }
        const res = await this.db.query.plays.findMany({
            where,
            orderBy: {
                seenAt: order
            },
            limit,
            offset
        });
        return {data: res.map(x => ({...x, play: hydratePlaySelect(x, hydrate)})), meta: {limit, offset}};
    }

    public checkExisting = async (play: PlayObject, opts: {
        queueName?: string,
        states?: PlaySelect['state'][],
        taAccuracy?: TemporalAccuracy[],
        inputHash?: string | PlayObject,
        notId?: number
        seenAt?: PlayWhereOpts['seenAt']
        parentId?: number
    } & ComponentConstrainedRepoOpts = {}): Promise<PlayWith<'queueStates' | 'parent'> | undefined> => {
        const {
            queueName,
            componentId = this.componentId,
            taAccuracy = TA_DEFAULT_ACCURACY,
            states,
            inputHash,
            notId,
            seenAt,
            parentId,
        } = opts;
        const hash = hashObject(playContentBasicInvariantTransform(play).data);

        // we get all plays with a play date between playdate - (source accuracy) AND (playDateCompleted or playDate) + (source accuracy)
        // which we can then use with temporal comparison to make sure we are comparing the correct dates
        //
        // this isn't as fast as just comparing playDate directly but its still much faster/cheaper than paginating plays and doing everything in-memory
        // const dateGranularity = getTemporalAccuracyCloseVal(play.meta.source as SourceType);
        // let endRange: Dayjs;
        // if(play.data.playDateCompleted !== undefined) {
        //     // this will be present if source reports it
        //     // or we tracked it live with MemorySource
        //     endRange = play.data.playDateCompleted.add(dateGranularity, 's');
        // } else {
        //     endRange = play.data.playDate.add(dateGranularity, 's');
        // }
        const where: FindWhere<'plays'> = {
            componentId: componentId ?? EmptyFilter,
            playedAt: buildDateCompare(getTemporallyCloseDateCompareOp(play, {useDuration: true})),
        };

        if(notId !== undefined) {
            where.NOT = {
                id: notId
            }
        }

        if(seenAt !== undefined) {
            where.seenAt = buildDateCompare(seenAt)
        }
        
        if(queueName !== undefined) {
            where.queueStates = {
                queueName,
                queueStatus: 'queued'
            }
        }
        if(states !== undefined) {
            where.state = {
                in: states
            }
        }

        /**
        * this is the crux of checkExisting
        *
        * we store hashed play `data` as a column for all plays that (should) always be updated
        * so we can effectively compare if a play's essential data (for scrobbling) is the same against any row's play
        * without needing to compare/deserialize the play json column
        *
        * all where condition before this are just narrowing down the context/component for the play
        * and everything below is how we actually match the play
        *
        * `playHashOr` is a giant OR that is AND'd to the above where conditions
        * we *must* have at least one of the play hash values match from existing rows
        * against our candidate play hash. if one matches then we know we have an exact match (dupe)
        *
        * this is a "cheaper" version of the full dupe match we do in queue processing
        * since this is "all-or-nothing" (matching by hash rather than score)
        * but its a good first line of defense against dupes that are obviousl copies
        * 
        * it's also how we ignore exact plays from history-polling sources
        * since those plays are always the same
        */
        const playHashOrConds: FilterValue<ElementOf<FilterValue<typeof where.AND>>['OR']> = [
            {
                playHash: hash
            }
        ];
        const playHashOr: ElementOf<FilterValue<typeof where.AND>> = {
            OR: playHashOrConds
        };

        const mbidId = playMbidIdentifier(play);
        if (mbidId !== undefined || inputHash !== undefined) {
            // }];
            if (mbidId !== undefined) {
                playHashOrConds.push({ mbidIdentifier: mbidId });
            }
            if (inputHash !== undefined) {
                playHashOrConds.push({ input: { playHash: typeof inputHash === 'string' ? inputHash : hashObject(playContentBasicInvariantTransform(inputHash).data) } });
            }
        }

        /**
        * if a parent id is provided we are likely trying to find
        * a parent *source* play that is now being queued for a *client*
        *
        * we can check if a parent final play hash (frozen after preCompare)
        * matches the incoming play hash which lets us determine if any existing client plays
        * match against a (potentially) duped source play without needing to worry about transformed
        * precompare plays from the client since the source hash is frozen
        * 
        * IT IS IMPORTANT to be aware that play data matching is not exhaustive when determining
        * if a play returned from checkExisting matches a candidate, due to this condition,
        * because the returned play may have been transformed later in its lifecycle but we matched
        * on the frozen source play SO if using this in the context of a client we must either:
        * 
        * * do not data checking and assume returned play is a match or
        * * do data checking only if there is no parent or
        * * do data checking and include parent in data checking context
        */

        if (parentId !== undefined) {
            playHashOrConds.push({
                parent: {
                    id: parentId,
                    playHash: hash
                }
            });
        }
        
        where.AND = [playHashOr];

        const res = await this.db.query.plays.findMany({
            where,
            with: {
                queueStates: true,
                input: true,
                parent: true
            }
        });
        if(res.length === 0) {
            return undefined;
        }
        /**
         * This is the only acceptable data matching we can do
         * because main play may have been transformed and we matched on frozen parent
         * 
         * but the *playedAt* date will still be the same since that is something we don't ever transform
         */
        return res.map(x => ({...x, play: hydratePlaySelect(x)})).find(x => {
            const temporalComparison = comparePlayTemporally(x.play, play, {logger: this.logger});
            return hasAcceptableTemporalAccuracy(temporalComparison.match, taAccuracy)
        })
    }

    /**
     * A play of the job, played at exactly the same ms, made from the same mirror play. For job plays queued without a dupe check:
     * burst plays a second apart all match each other in checkExisting, this only matches the same mirror play queued again.
     *
     * Matches on the mirror row id in `meta.mirrorPlayId`, so mirror twins (same data, same ms, distinct uids) are both kept.
     * Plays queued before the id existed, or without one, match on the hash of the untransformed mirror play instead.
     * Mirror ids change if the mirror rows are deleted and re-imported, the cursor only re-reads the current page so this only matters for the page in flight.
     * */
    public findJobPlayExact = async (play: PlayObject, opts: {jobId: number, input: PlayObject, notStates?: PlaySelect['state'][]} & ComponentConstrainedRepoOpts): Promise<PlayWith<'queueStates' | 'parent'> | undefined> => {
        const {componentId = this.componentId, jobId, input, notStates} = opts;
        if(play.data.playDate === undefined) {
            return undefined;
        }
        const playHash = hashObject(playContentBasicInvariantTransform(input).data);
        const mirrorPlayId = play.meta?.mirrorPlayId;
        const where: FindWhere<'plays'> = {
            componentId: componentId ?? EmptyFilter,
            jobId,
            playedAt: {eq: play.data.playDate},
            state: notStates === undefined ? EmptyFilter : {notIn: notStates},
        };
        if(mirrorPlayId === undefined) {
            where.input = {playHash};
        } else {
            where.RAW = (t) => sql`(json_extract(${t.play}, '$.meta.mirrorPlayId') = ${mirrorPlayId} or (json_extract(${t.play}, '$.meta.mirrorPlayId') is null and ${t.id} in (select ${playInputs.playId} from ${playInputs} where ${playInputs.playHash} = ${playHash})))`;
        }
        const res = await this.db.query.plays.findFirst({where, with: {queueStates: true, parent: true}});
        return res === undefined ? undefined : {...res, play: hydratePlaySelect(res)} as PlayWith<'queueStates' | 'parent'>;
    }

    public getTemporallyClosePlays = async (play: PlayObject, opts: {states?: PlaySelect['state'][], bufferTime?: number} & { with?: WithPlayRelation[], notId?: number } & ComponentConstrainedRepoOpts = {}): Promise<PlayWith<'queueStates'>[]> => {
        const {
            componentId = this.componentId,
            bufferTime,
            states,
            with: qWith,
            notId
        } = opts;

        const query: FindMany<'plays'> = {};

        const where: FindWhere<'plays'> = {
            componentId: componentId ?? EmptyFilter,
            playedAt: buildDateCompare(getTemporallyCloseDateCompareOp(play, {bufferTime})),
        };
        if(states !== undefined) {
            where.state = {
                in: states
            }
        }
        if(notId !== undefined) {
            where.id = {
                NOT: notId
            }
        }
        query.where = where;

        return ((await this.db.query.plays.findMany({
            where,
            with: buildPlayWith(qWith)
        })) as PlayWith<'queueStates'>[]).map(x => ({...x, play: hydratePlaySelect(x)}));
    }

    protected requireComponentId = (componentId?: number): number => {
        const cid = componentId ?? this.componentId;
        if(cid === undefined) {
            throw new Error('A componentId must be provided when repository has no default componentId');
        }
        return cid;
    }

    public getComponentPlayCountForStates = async (states: string[], componentId?: number): Promise<number> => (
        await this.db.$count(plays, and(
            eq(plays.componentId, this.requireComponentId(componentId)),
            inArray(plays.state, states as PlaySelect['state'][])
        ))
    )

    public getComponentFailedNoRetryCount = async (componentId?: number): Promise<number> => {


        // gets all plays that are in failed state
        // without any queueState relations
        //
        // these are plays that will not be retried at all
        const entitiesWithoutRelationSubquery = this.db
        .select({ id: plays.id })
        .from(plays)
        .leftJoin(queueStates, eq(plays.id, queueStates.playId))
        .where(
            and(
            eq(plays.componentId, this.requireComponentId(componentId)),
            eq(plays.state, 'failed'),
            isNull(queueStates.id)
        )
        )
        .as('entities_without_relation');

        const count = await this.db.$count(entitiesWithoutRelationSubquery);

        return count;
}

    public getComponentPlayCountByState = async (componentId?: number): Promise<{state: PlayState, 'count(*)': number}[]> => {

        const res = await this.db.all(sql`select state, count(*) from plays p
where componentId = ${componentId ?? this.componentId}
group by state;`);
        return res as {state: PlayState, 'count(*)': number}[];
    }

    public getPlayCountByState = async () => {

        const res = await this.db.all<{state: string, componentId: number, 'count(*)': number}>(sql`select state,componentId, count(*) from plays p
group by state,componentId;`);
        return res;
    }

    public getCompactedPlayCountByComponent = async () => {

        const res = await this.db.all<{componentId: number, compacted: string, 'count(*)': number}>(sql`select componentId,compacted,count(*) from plays p
where compacted IS NOT NULL
group by componentId,compacted;`);
        return res;
    }

    async updateById(id: number, data: Partial<PlayNew> & {event?: boolean, reason?: string, error?: ErrorLike | null}): Promise<typeof this.table.$inferSelect> {
        if(data.play !== undefined) {
            data.playHash = hashObject(playContentBasicInvariantTransform(data.play).data);
            data.mbidIdentifier = playMbidIdentifier(data.play);
        }
        const res = await super.updateById(id, data) as PlaySelect;
        if(data.event === true) {
            if(data.state !== undefined) {
                try {
                    await this.db.insert(playEvents).values({...stateChangeToPlayEvent(removeUndefinedKeys({state: data.state, reason: data.reason, error: data.error}, false)), playId: id});
                } catch (e) {
                    this.logger.warn(new Error(`Failed to create Play Event for state change ${data.state} on Play ${id}`));
                }
            }
        }
        return res;
    }

    async deleteById(id: number): Promise<void> {
        await runTransaction(this.db, async () => {
            await this.db.delete(playInputs).where(eq(playInputs.playId, id));
            await this.db.delete(playEvents).where(eq(playEvents.playId, id));
            await this.db.delete(queueStates).where(eq(queueStates.playId, id));
            await this.db.update(plays).set({parentId: null}).where(eq(plays.parentId, id));
            await this.db.delete(plays).where(eq(plays.id, id));
        });
    }
    async deleteByIds(ids: number[]): Promise<void> {
        await runTransaction(this.db, async () => {
            for(let i = 0; i < ids.length; i += DELETE_BATCH) {
                const batch = ids.slice(i, i + DELETE_BATCH);
                await this.db.delete(playInputs).where(inArray(playInputs.playId, batch));
                await this.db.delete(playEvents).where(inArray(playEvents.playId, batch));
                await this.db.delete(queueStates).where(inArray(queueStates.playId, batch));
                await this.db.update(plays).set({parentId: null}).where(inArray(plays.parentId, batch));
            }
            for(let i = 0; i < ids.length; i += DELETE_BATCH) {
                await this.db.delete(plays).where(inArray(plays.id, ids.slice(i, i + DELETE_BATCH)));
            }
        });
    }
}

export const getTemporallyCloseDateCompareOp = (play: PlayObject, opts: {bufferTime?: number, useCompleted?: boolean, useDuration?: boolean} = {}): CompareDateOp => {
    const {
        // use either provided arg or default to using source granularity
        bufferTime = getTemporalAccuracyCloseVal(play.meta.source as SourceType),
        useCompleted,
        useDuration,
    } = opts;
        // we get all plays with a play date between playdate - (buffer) AND (playDateCompleted or playDate) + (buffer)
        let startRange: Dayjs,
        endRange: Dayjs;

        // make sure we use the 
        const [sotPlayDate, SOT] = getScrobbleTsSOCDateWithContext(play);
        const {playDate} = play.data;

        // if play has no playDate fallback to using SOT date (which defaults to now)
        if(useDuration && play.data.duration !== undefined && playDate !== undefined) {
            if(SOT === SCROBBLE_TS_SOC_END) {
                endRange = playDate.add(bufferTime, 's');
                startRange = playDate.subtract(play.data.duration + bufferTime,'s')
            } else {
                endRange = playDate.add(play.data.duration + bufferTime, 's');
                startRange = playDate.subtract(bufferTime,'s')
            }
        } else if(play.data.playDateCompleted !== undefined && useCompleted && playDate !== undefined) {
            startRange = playDate.subtract(bufferTime, 's');
            // this will be present if source reports it
            // or we tracked it live with MemorySource
            endRange = play.data.playDateCompleted.add(bufferTime, 's');
        } else {
            startRange = sotPlayDate.subtract(bufferTime, 's');
            endRange = sotPlayDate.add(bufferTime, 's');
        }
        return {
            type: 'between',
            range: [startRange, endRange]
        }
}

export const buildPlayWith = (args: WithPlayRelation[] | undefined): FindWith<'plays'> | undefined => {
    if(args === undefined) {
        return undefined;
    }
    const qWith: FindWith<'plays'> = {};
    for(const w of args) {
        switch (w) {
            case 'input':
                qWith.input = true;
                break;
            case 'parent':
                qWith.parent = true;
                break;
            case 'parent-input':
                qWith.parent = {
                    with: {
                        input: true
                    }
                };
                break;
            case 'queues':
                qWith.queueStates = true;
                break;
            case 'events':
                qWith.events = true;
                break;
            case 'children':
                qWith.children = true;
                break;
            default:
                throw new Error(`Unknown relation ${w}`);
        }
    }
    return qWith;
}

export const buildPlayWhere = (args: PlayWhereOpts): WhereClause<'plays'> => {
    // old way
    // let where: Parameters<(ReturnType<typeof getDb>)['query']['plays']['findMany']>[0]['where'] = {
    // };
    const where: FindWhere<'plays'> = {
        componentId: args.componentId ?? EmptyFilter
    };
    if (args.state !== undefined) {
        where.state = {
            in: args.state
        }
    }
    if(args.stateNot !== undefined) {
        where.state = {
            NOT: {
                in: args.stateNot
            }
        }
    }
    if (args.seenAt !== undefined) {
        where.seenAt = buildDateCompare(args.seenAt);
    }
    if (args.playedAt !== undefined) {
        where.playedAt = buildDateCompare(args.playedAt);
    }
    if (args.jobId !== undefined) {
        where.jobId = args.jobId === null ? {isNull: true} : args.jobId;
    }
    if(args.uid !== undefined) {
        where.uid = {
            in: args.uid
        }
    }
    const {
        queues = []
    } = args;
    if(queues.length > 0) {
        // need to do this optimistically even if we overwrite with only 1 condition later
        where.queueStates = {
            OR: []
        }
        // so that we can use this type
        // or else assigning an array to OR using only `typeof where.queueStates` causes a type error
        const queueWhere: FilterValue<typeof where.queueStates.OR>[0][] = [];
        for(const q of queues) {
            const qWhereCriteria: FilterValue<typeof where.queueStates.OR>[0] =  {
                queueName: q.queueName,
                queueStatus: typeof q.queueStatus === 'string' ? q.queueStatus : {
                    in: q.queueStatus
                }
            };
            if(q.retries !== undefined) {
                qWhereCriteria.retries = {
                    lte: q.retries
                }
            }
            queueWhere.push(qWhereCriteria);
            // queueWhere.push(
            //     {
            //         queueName: q.queueName,
            //         queueStatus: typeof q.queueStatus === 'string' ? q.queueStatus : {
            //             in: q.queueStatus
            //         }
            //     }
            // )
        }
        if(queueWhere.length === 1) {
            where.queueStates = queueWhere[0];
        } else {
            where.queueStates = {
                OR: queueWhere
            }
        }
    }

    if(args.text !== undefined && args.text.length > 0) {
        
        where.AND = [
            {
                OR: []
            }
        ];
        const textWhere: typeof where.RAW[] = [];
        for(const t of args.text) {
            textWhere.push((p) => sql`lower(json_extract(${p.play}, '$.data.track.name')) LIKE '%' || ${t.toLocaleLowerCase()} || '%'`)
            textWhere.push((p) => sql`lower(json_extract(${p.play}, '$.data.artists')) LIKE '%' || ${t.toLocaleLowerCase()} || '%'`)
            textWhere.push((p) => sql`lower(json_extract(${p.play}, '$.data.album.name')) LIKE '%' || ${t.toLocaleLowerCase()} || '%'`)
        }
        where.AND = [
            {
                OR: textWhere.map(x => ({RAW: x}))
            }
        ]
    }

    return where;
}

export const playToRepositoryCreatePlayOpts = (data: MarkOptional<RepositoryCreatePlayOpts, 'input' | 'componentId'>): RepositoryCreatePlayOpts => {
    const {
        play: {
            original: {
                play: playOriginal,
                data: playData
            } = {},
            ...playRest
        },
        ...rest
    } = data;

    return {
        play: {
            ...playRest,
        },
        ...rest,
        input: {
            play: playOriginal,
            data: playData
        }
    }
}
