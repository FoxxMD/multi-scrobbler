/**
 * Rules for whether Plex history entries are the same listen as each other, or as a saved play.
 * The shared matchers (existingScrobble, genericSourcePlayMatch) don't fit, because an entry's viewedAt is when Plex
 * counted the play rather than when it started, and an entry can name another copy of the track.
 * So these rules match by user, title, and time.
 * */
import type { GetSessionsMetadata } from "@lukehagar/plexjs/sdk/models/operations/getsessions.js";
import type { Dayjs } from "dayjs";
import { SOURCE_SOT } from "../../../../core/Atomic.ts";
import type { PlayObject } from "../../../../core/PlaySchema.ts";
import { LOCAL_USER, OWNER_ACCOUNT_ID, type PlexHistoryEntry } from "./PlexApiClient.ts";

/** A live play covers history entries from this long before it started */
const LIVE_SPAN_BEFORE_SECONDS = 60;
/** A live play covers history entries until this fraction of its duration after its estimated end, up to the max */
const LIVE_SPAN_AFTER_RATIO = 0.25;
const LIVE_SPAN_AFTER_MAX_SECONDS = 300;
/** Used instead of the ratio when the play's duration is unknown */
const LIVE_SPAN_AFTER_NO_DURATION_SECONDS = 60;
/** Entries of a track closer than this fraction of its duration are one listen, not a repeat */
const SAME_LISTEN_DURATION_RATIO = 0.75;
/** Entries of one listen of a track with unknown duration are at most this far apart */
const SAME_LISTEN_NO_DURATION_SECONDS = 2;
/** How far before an entry to search saved plays for a live listen that covers it, allowing for long pauses */
export const LIVE_LOOKBACK_SECONDS = 6 * 60 * 60;
/** How far after an entry to search saved plays for a history play of the same listen */
export const HISTORY_LOOKAHEAD_SECONDS = 60 * 60;

/** When a play was heard, to decide whether a history entry is the same listen */
export interface ListenSpan {
    user: string
    titles: string[]
    playDate: Dayjs
    playDateCompleted?: Dayjs
    /** seconds */
    duration?: number
    /** known from a history entry rather than tracked live */
    fromHistory: boolean
}

export const normalizeHistoryField = (val: string | undefined): string => (val ?? '').trim().toLocaleLowerCase();

export const isSameTrack = (item: GetSessionsMetadata, entry: PlexHistoryEntry): boolean =>
    normalizeHistoryField(item.title) === normalizeHistoryField(entry.title) && normalizeHistoryField(item.parentTitle) === normalizeHistoryField(entry.parentTitle);

/**
 * Identifies a user's listens of a track by title only,
 * since players, history entries, and saved plays can show different copies of the track.
 * */
export const listenKey = (user: string | undefined, title: string | undefined): string => `${normalizeHistoryField(user ?? LOCAL_USER)}\u0000${normalizeHistoryField(title)}`;

/** Whether two times (unix seconds) of one track are closer than a real repeat could be */
const withinOneListen = (a: number, b: number, duration: number | undefined): boolean => {
    const gap = Math.abs(a - b);
    return duration !== undefined ? gap < duration * SAME_LISTEN_DURATION_RATIO : gap <= SAME_LISTEN_NO_DURATION_SECONDS;
}

/** Whether a history entry at `viewedAt` (unix seconds) is part of the listen in `span` */
export const spanCoversEntry = (span: ListenSpan, viewedAt: number, entryDuration: number | undefined): boolean => {
    const start = span.playDate.unix();
    if(span.fromHistory) {
        return withinOneListen(start, viewedAt, entryDuration ?? span.duration);
    }
    const end = Math.max(span.playDateCompleted?.unix() ?? start, start + (span.duration ?? 0));
    const after = span.duration !== undefined ? Math.min(span.duration * LIVE_SPAN_AFTER_RATIO, LIVE_SPAN_AFTER_MAX_SECONDS) : LIVE_SPAN_AFTER_NO_DURATION_SECONDS;
    return viewedAt >= start - LIVE_SPAN_BEFORE_SECONDS && viewedAt <= end + after;
}

/** The users whose plays can match an entry played by `user`. History files Local User plays under the server owner. */
export const historyEntryUsers = (entry: PlexHistoryEntry, user: string | undefined): string[] =>
    entry.accountID === OWNER_ACCOUNT_ID ? [user ?? LOCAL_USER, LOCAL_USER] : [user ?? LOCAL_USER];

export const findCoveringSpan = (spans: ListenSpan[], users: string[], title: string | undefined, viewedAt: number, entryDuration: number | undefined): ListenSpan | undefined => {
    const u = users.map(x => normalizeHistoryField(x));
    const t = normalizeHistoryField(title);
    return spans.find(x => u.includes(x.user) && x.titles.includes(t) && spanCoversEntry(x, viewedAt, entryDuration));
}

/** The listen span of a play. `input` is the play before transforms changed its title. */
export const playToListenSpan = (play: PlayObject, input?: PlayObject): ListenSpan | undefined => {
    const {playDate, playDateCompleted, duration} = play.data;
    if(playDate === undefined) {
        return undefined;
    }
    return {
        user: normalizeHistoryField(play.meta.user ?? LOCAL_USER),
        titles: [...new Set([play.data.track?.name, input?.data.track?.name].filter(x => x !== undefined).map(x => normalizeHistoryField(x)))],
        playDate,
        playDateCompleted,
        duration,
        fromHistory: play.meta.sourceSOT === SOURCE_SOT.HISTORY,
    };
}
