import assert from "node:assert";
import type {PlayEventSelect, PlayHistoricalNew, PlayHistoricalSelect, PlayNew, PlaySelect, PlaySelectWithQueueStates, QueueStateSelect} from "./drizzleTypes.ts";
import type {PlayInputNew} from "./drizzleTypes.ts";
import type {QueueStateNew} from "./drizzleTypes.ts";
import type {ComponentNew} from "./drizzleTypes.ts";
import type { MarkOptional, MarkRequired } from "ts-essentials";
import type { ErrorLike, LifecycleStep, ParseRecord } from "../../../../core/Atomic.ts";
import type { PlayObject } from "../../../../core/PlaySchema.ts";
import type { PlayerReplayJson } from "../../../../core/PlayerTrackerSchema.ts";
import dayjs, { type Dayjs } from "dayjs";
import { playContentBasicInvariantTransform, playMbidIdentifier } from "../../../utils/PlayComparisonUtils.ts";
import { hashObject } from "../../../utils/StringUtils.ts";
import { PLAY_EVENT_TYPE, playEventSchema, type PlayEvent, type PlayEventDupeCheck, type PlayEventDupeCheckData, type PlayEventPlayStateChange, type PlayEventPlayStateChangeData, type PlayEventQueueStateChange, type PlayEventQueueStateChangeData, type PlayEventScrobbleResult, type PlayEventScrobbleResultData, type PlayEventParse, type PlayEventPlayerReplay, type PlayEventTransform, type PlayEventUpdatePlay, type PlayEventUpdatePlayData } from "../../../../core/PlayEvent.ts";

export const generateComponentEntity = (data: MarkOptional<ComponentNew, 'uid'>): ComponentNew => {
    assert(data.name !== undefined, 'Must provide name');
    return {
        ...data,
        uid: data.uid ?? data.name
    };
}

export type PlayEntityOpts = Partial<Pick<PlayNew, 'seenAt' | 'playedAt' | 'uid' | 'state' | 'parentId' | 'componentId' | 'jobId'>> & { error?: ErrorLike | null };
export type PlayHistoricalEntityOpts = Partial<Pick<PlayHistoricalNew, 'seenAt' | 'playedAt' | 'uid' | 'componentId' | 'mirrorId' | 'origin'>>;

export const generatePlayEntity = (play: PlayObject, opts: PlayEntityOpts = {}): PlayNew => {
    const {
        seenAt = dayjs(),
        state = 'queued',
        playedAt = play.data.playDate,
        ...restOpts
    } = opts;
    let playHash: string | undefined = undefined;
    try {
        playHash = hashObject(playContentBasicInvariantTransform(play).data);
    } catch (e) {
        // swallow
    }
    const data: PlayNew = {
        play,
        playHash,
        state,
        playedAt,
        seenAt: play.meta.seenAt ?? seenAt,
        ...restOpts
    };
    const mbidId = playMbidIdentifier(play);
    if(mbidId !== undefined) {
        data.mbidIdentifier = mbidId;
    }
    return data;
}

export type PlayHydateOptions = 'asPlay' | 'id' | 'uid';

export const hydratePlaySelect = <T extends PlaySelect | PlayHistoricalSelect>(select: T, opts: PlayHydateOptions[] = ['id','uid']): PlayObject => {
    if(opts.length === 0) {
        return select.play;
    }

    const res = select.play;
    // if(opts.includes('asPlay')) {
    //     res = asPlay(res);
    // }
    if(opts.includes('uid')) {
        res.uid = select.uid ?? undefined;
        //res.meta.dbUid = select.uid;
    }
    if(opts.includes('id')) {
        res.id = select.id;
        //res.meta.dbId = select.id;
    }
    return res;
}

export const generateInputEntity = (data: PlayInputNew): PlayInputNew => {
    const {
        playHash = hashObject(playContentBasicInvariantTransform(data.play).data)
    } = data;
    return {...data, playHash};
}

export const generatePlayHistoricalEntity = (play: PlayObject, opts: PlayHistoricalEntityOpts = {}): PlayHistoricalNew => {
    const {
        seenAt = dayjs(),
        playedAt = play.data.playDate,
        ...restOpts
    } = opts;
    const {playHash, mbidIdentifier} = generatePlayEntity(play);
    return {
        play,
        playHash,
        mbidIdentifier,
        playedAt,
        seenAt: play.meta.seenAt ?? seenAt,
        ...restOpts
    };
}

export const generateQueueStateEntity = (data: QueueStateNew): QueueStateNew => {
    return data;
}

export const queueStateToEventData = (qs: QueueStateSelect): PlayEventQueueStateChangeData => {
    const {
        queueName,
        queueStatus,
        error,
        retries
    } = qs;
    return {
        queueName,
        queueStatus,
        error,
        retries
    }
}

export const transformToPlayEvent = (lifecycle: LifecycleStep[]): Omit<PlayEventTransform, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.transform,
    createdAt: dayjs(lifecycle[0].createdAt),
    data: lifecycle
});

export const parseToPlayEvent = (record: ParseRecord, createdAt: Dayjs): Omit<PlayEventParse, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.parse,
    createdAt,
    data: record
});

export const playerReplayToPlayEvent = (replay: PlayerReplayJson, createdAt: Dayjs): Omit<PlayEventPlayerReplay, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.playerReplay,
    createdAt,
    data: replay
});

export const stateChangeToPlayEvent = (partial: PlayEventPlayStateChangeData): Omit<PlayEventPlayStateChange, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.playStateChange,
    createdAt: dayjs(),
    data: partial
})

type QueueStateEventInput = Omit<QueueStateSelect, 'error'> & { error?: ErrorLike | null };

export const queueStateToPlayEvent = (partial: MarkOptional<QueueStateEventInput, 'context'>): Omit<PlayEventQueueStateChange, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.queueStateChange,
    createdAt: dayjs(),
    data: partial
});
export const queueCompletionStateToPlayEvent = (partial: MarkOptional<QueueStateEventInput, 'context' | 'retries'>): Omit<PlayEventQueueStateChange, 'playId'> => {
    const {
        context,
        retries,
        ...rest
    } = partial;
    return {
        eventName: PLAY_EVENT_TYPE.queueStateChange,
        createdAt: dayjs(),
        data: rest
    }
}

export const dupeCheckToPlayEvent = (partial: MarkRequired<Partial<PlayEventDupeCheckData>, 'match'>): Omit<PlayEventDupeCheck, 'playId'> => {
    const {match, ...rest} = partial;
    const data: PlayEventDupeCheckData = {
        match,
        score: match ? 1 : 0,
        breakdowns: [],
        createdAt: dayjs().toISOString(),
        ...rest
    };
    return {
        eventName: PLAY_EVENT_TYPE.dupeCheck,
        createdAt: dayjs(),
        data
    }
}

export const scrobbleToPlayEvent = (data: PlayEventScrobbleResultData): Omit<PlayEventScrobbleResult, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.scrobbleResult,
    createdAt: data.createdAt ?? dayjs(),
    data
});

/** Decode Play Event rows, whose data column is stored as JSON, to Play Events. Throws if an event does not validate. */
export const asPlayEvents = (rows: PlayEventSelect[]): PlayEvent[] =>
    rows.map(({createdAt, ...rest}) => ({...playEventSchema.decode(rest as Parameters<typeof playEventSchema.decode>[0]), createdAt}));

export const entityIsPlayEntity = (obj: object): obj is PlaySelectWithQueueStates => `play` in obj && typeof obj.play === 'object'
    && `componentId` in obj && typeof obj.componentId === 'number'

export const playUpdateToEvent = (data: PlayEventUpdatePlayData): Omit<PlayEventUpdatePlay, 'playId'> => ({
    eventName: PLAY_EVENT_TYPE.updatePlay,
    data
});