/**
 * Checks whether a listen from Plex history was already tracked.
 * Listens are matched by user, title, and time because a history timestamp can be anywhere in the listen,
 * and the album and artist can differ between history and the tracked play.
 * */
import type { Dayjs } from "dayjs";
import { SOURCE_SOT } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { OWNER_ACCOUNT_ID } from "../../common/vendor/plex/PlexApiClient.ts";
import { LOCAL_USER } from "../../common/vendor/plex/plexPlays.ts";
import type { PlexHistoryPlay } from "./plexHistoryPlays.ts";

/** A live play covers listens from this long before it started */
const LIVE_BEFORE_SECONDS = 60;
/** A live play covers listens until this fraction of its duration after its estimated end, up to the max */
const LIVE_AFTER_RATIO = 0.25;
const LIVE_AFTER_MAX_SECONDS = 300;
/** Used instead of the ratio when the live play's duration is unknown */
const LIVE_AFTER_NO_DURATION_SECONDS = 60;
/** History timestamps of a track closer than this fraction of its duration are one listen, not a repeat */
const SAME_LISTEN_RATIO = 0.75;
/** History timestamps of one listen of a track with unknown duration are at most this far apart */
const SAME_LISTEN_NO_DURATION_SECONDS = 2;

// Saved plays outside this range aren't compared, so it must be wider than the limits above allow
/** How far before an entry a live play that covers it can start, allowing for long pauses */
export const LIVE_LOOKBACK_SECONDS = 6 * 60 * 60;
/** How far after an entry a history play of the same listen can be */
export const HISTORY_LOOKAHEAD_SECONDS = 60 * 60;

/** When a play was heard. `user` and `titles` are normalized. */
export interface ListenSpan {
    user: string
    titles: string[]
    playDate: Dayjs
    playDateCompleted?: Dayjs
    /** seconds */
    duration?: number
    /** known from history rather than tracked live */
    fromHistory: boolean
}

/** A listen from history */
export interface HistoryListen {
    /** the users whose plays can be this listen */
    users: string[]
    title?: string
    /** unix seconds */
    playedAt: number
    /** seconds */
    duration?: number
}

/** For comparing names and titles that differ only in case or surrounding spaces */
export const normalizeName = (val: string | undefined): string => (val ?? '').trim().toLocaleLowerCase();

/**
 * Identifies a user's listens of a track by title only,
 * since players, history, and saved plays can show different copies of the track.
 * */
export const listenKey = (user: string | undefined, title: string | undefined): string => `${normalizeName(user)}\u0000${normalizeName(title)}`;

const spanCovers = (span: ListenSpan, {playedAt, duration}: HistoryListen): boolean => {
    const start = span.playDate.unix();
    if(span.fromHistory) {
        const gap = Math.abs(start - playedAt);
        const trackDuration = duration ?? span.duration;
        return trackDuration !== undefined ? gap < trackDuration * SAME_LISTEN_RATIO : gap <= SAME_LISTEN_NO_DURATION_SECONDS;
    }
    const end = Math.max(span.playDateCompleted?.unix() ?? start, start + (span.duration ?? 0));
    const after = span.duration !== undefined ? Math.min(span.duration * LIVE_AFTER_RATIO, LIVE_AFTER_MAX_SECONDS) : LIVE_AFTER_NO_DURATION_SECONDS;
    return playedAt >= start - LIVE_BEFORE_SECONDS && playedAt <= end + after;
}

/** The first span that `listen` is part of */
export const findCoveringSpan = (spans: ListenSpan[], listen: HistoryListen): ListenSpan | undefined => {
    const users = listen.users.map(x => normalizeName(x));
    const title = normalizeName(listen.title);
    return spans.find(x => users.includes(x.user) && x.titles.includes(title) && spanCovers(x, listen));
}

/** The entry's listen, to compare with plays. Plex records Local User plays under the server owner, so an owner entry can belong to either user. */
export const historyPlayToListen = ({entry, play}: PlexHistoryPlay): HistoryListen => {
    const user = play.meta.user ?? LOCAL_USER;
    return {
        users: entry.accountID === OWNER_ACCOUNT_ID ? [user, LOCAL_USER] : [user],
        title: entry.title,
        playedAt: entry.viewedAt,
        duration: play.data.duration,
    };
}

/** The listen span of a play, if it has a play date. `input` is the play before transforms changed its title. */
export const playToSpan = (play: PlayObject, input?: PlayObject): ListenSpan | undefined => {
    const {playDate, playDateCompleted, duration} = play.data;
    if(playDate === undefined) {
        return undefined;
    }
    return {
        user: normalizeName(play.meta.user),
        titles: [...new Set([play.data.track?.name, input?.data.track?.name].filter(x => x !== undefined).map(x => normalizeName(x)))],
        playDate,
        playDateCompleted,
        duration,
        fromHistory: play.meta.sourceSOT === SOURCE_SOT.HISTORY,
    };
}
