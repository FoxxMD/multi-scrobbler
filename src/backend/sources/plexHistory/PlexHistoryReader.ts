import type { Logger } from "@foxxmd/logging";
import dayjs, { type Dayjs } from "dayjs";
import { FixedSizeList } from 'fixed-size-list';
import type { PlayObject } from "../../../core/PlaySchema.ts";
import type { RetentionOptions } from "../../common/infrastructure/config/database.ts";
import type { PlexApiClient, PlexDevice, PlexHistoryEntry, PlexItem } from "../../common/vendor/plex/PlexApiClient.ts";
import { addMusicBrainzIds } from "../../common/vendor/plex/plexPlays.ts";
import { findCoveringSpan, HISTORY_LOOKAHEAD_SECONDS, historyPlayToListen, listenKey, type ListenSpan, LIVE_LOOKBACK_SECONDS, playToSpan } from "./plexHistoryMatching.ts";
import {
    describeHistoryPlay,
    findPlayedItem,
    historyEntryId,
    historyEntryToPlay,
    historyEntryUser,
    LOOKUP_RETRY,
    type PlexHistoryPlay
} from "./plexHistoryPlays.ts";

const HISTORY_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/**
 * Until live tracking polls once after polling starts, an entry waits this long after its track ends,
 * so a live play can cover it.
 * */
const SETTLE_SECONDS = 120;
/** Track duration the settle wait assumes when the duration is unknown */
const UNKNOWN_DURATION_SECONDS = 600;
/**
 * Entries older than the shortest retention period minus this margin aren't queued,
 * because the saved plays that cover them may be deleted.
 * */
const RETENTION_MARGIN_SECONDS = 60 * 60;
/** How long an entry waits for its track lookup to succeed before it's scrobbled with only its own fields */
const LOOKUP_HOLD_SECONDS = 24 * 60 * 60;
/** Live plays to remember while they wait to be queued, which takes up to 10 seconds */
const RECENT_LIVE_PLAYS_MAX = 20;
/** Listens to remember per run */
const LISTENS_MAX = 5000;

/** What the reader needs from the source */
export interface PlexHistoryHost {
    /** Replaced when the source is initialized again */
    api: PlexApiClient
    componentId: number
    /** The server owner's name, since only the owner's token can read history */
    plexUser: string
    /** Whether filters need to know the app each device runs */
    needsDeviceApps: boolean
    findSavedPlays(playedBetween: [Dayjs, Dayjs]): Promise<{play: PlayObject, input?: {play: PlayObject} | null}[]>
    /** The current listen of each player */
    playingNow(): {user: string, title?: string}[]
    /** Whether a play passes the source's filters. `appKnown` is false when plex.tv doesn't list the play's device. */
    accepts(play: PlayObject, opts: {appKnown: boolean}): boolean
    libraryName(sectionId: string | undefined): string | undefined
}

export interface PlexHistoryReadOptions {
    /** Most plays to return from the first read of a new source */
    limit: number
    /** How long the source keeps saved plays */
    deleteAfter: RetentionOptions['deleteAfter']
}

/** Progress through history since polling started. Each polling start begins a new run that checks the whole window. */
interface HistoryRun {
    /** For a new source, the first read returns only the newest plays, like other sources' backlogs */
    limitFirstRead: boolean
    /** When the source was added (unix seconds). Only the source's first read queues entries played before this. */
    playedSince?: number
    /** Entries up to this history ID are handled. Undefined until the first read. */
    cursor?: number
    /** Listens already handled from history, to skip other entries of the same listen */
    listens: FixedSizeList<ListenSpan>
    /** Entries the first read held. Later reads still check them, even if they were played before playedSince. */
    firstReadHeldIds: Set<number>
    liveUpdated: boolean
}

/** One read of history. Its results are saved to the run only if the whole read succeeds. */
interface HistoryRead {
    run: HistoryRun
    /** unix seconds */
    now: number
    /** newest viewedAt first */
    entries: PlexHistoryEntry[]
    accounts: Map<number, string | undefined>
    devices: Map<number, PlexDevice>
    /** App by client identifier, from plex.tv. Only looked up when device filters are set. */
    deviceApps?: Map<string, string>
    /** Listens this read handled */
    listens: ListenSpan[]
    /** Entries left for the next read */
    heldIds: number[]
    /** Of those, when each was first held for a failed track lookup */
    lookupHeldSince: Map<number, number>
}

const newRun = (lastActiveAt?: Dayjs, addedAt?: Dayjs | null): HistoryRun => ({
    limitFirstRead: lastActiveAt === undefined,
    playedSince: addedAt?.unix(),
    listens: new FixedSizeList(LISTENS_MAX),
    firstReadHeldIds: new Set(),
    liveUpdated: false,
});

/** Finds the plays in Plex's play history that live tracking missed. */
export class PlexHistoryReader {

    private run = newRun();
    /**
     * When each entry was first held for a failed track lookup (unix seconds).
     * Kept across polling starts so the 24-hour wait doesn't restart.
     * */
    private lookupHeldSince: Map<number, number> = new Map();
    /** Live plays found recently, including ones that aren't saved yet */
    private recentLivePlays = new FixedSizeList<PlayObject>(RECENT_LIVE_PLAYS_MAX);
    /** Live updates in progress, during which players and discovered plays can be out of sync */
    private liveUpdates: Set<Promise<unknown>> = new Set();

    private logger: Logger;
    private host: PlexHistoryHost;

    constructor(logger: Logger, host: PlexHistoryHost) {
        this.logger = logger;
        this.host = host;
    }

    /** `lastActiveAt` is undefined for a new source */
    startRun = ({lastActiveAt, addedAt}: {lastActiveAt?: Dayjs, addedAt?: Dayjs | null}) => {
        this.run = newRun(lastActiveAt, addedAt);
    }

    /** Runs a poll of live sessions, which reads wait for */
    trackLivePoll = (poll: () => Promise<PlayObject[]>): Promise<PlayObject[]> => this.trackLiveUpdate(async () => {
        const plays = await poll();
        this.run.liveUpdated = true;
        return plays;
    });

    /** Runs the discovery of live plays, which reads wait for, and remembers the plays until they are saved */
    trackDiscovery = (discover: () => Promise<PlayObject[]>): Promise<PlayObject[]> => this.trackLiveUpdate(async () => {
        const plays = await discover();
        for(const play of plays) {
            this.recentLivePlays.add(play);
        }
        return plays;
    });

    private trackLiveUpdate = async <T>(run: () => Promise<T>): Promise<T> => {
        const update = run();
        this.liveUpdates.add(update);
        try {
            return await update;
        } finally {
            this.liveUpdates.delete(update);
        }
    }

    /** Reads history and returns new plays. Changes the reader's state only if it succeeds. */
    read = async (options: PlexHistoryReadOptions): Promise<PlayObject[]> => {
        const read = await this.fetchHistory(this.run);
        const passing = this.filterNewEntries(read);
        const selected = this.selectEntries(read, passing, options);

        // a covered entry stays covered, so covered entries are dropped before their tracks are looked up
        const savedSpans = await this.findSavedSpans(selected);
        const uncovered = selected.filter(x => !this.isHandled(read, x, savedSpans));
        const lookedUp = await this.lookUpTracks(read, uncovered);

        // players and discovered plays can be out of sync during a live update, so once this loop ends, entries are chosen without awaiting
        while(this.liveUpdates.size > 0) {
            await Promise.allSettled(this.liveUpdates);
        }
        const ready = this.holdUndecided(read, lookedUp);
        const missed = this.takeUnhandled(read, ready, savedSpans);

        for(const {play, item} of missed) {
            if(item !== undefined) {
                await addMusicBrainzIds(play, item, this.host.api, this.logger);
            }
        }
        this.commit(read);
        return missed.map(x => x.play);
    }

    private fetchHistory = async (run: HistoryRun): Promise<HistoryRead> => {
        const {api, needsDeviceApps} = this.host;
        const now = dayjs().unix();
        const [entries, accounts, devices, deviceApps] = await Promise.all([
            api.getHistoryEntries(now - HISTORY_WINDOW_SECONDS),
            api.getAccounts(),
            api.getDevices(),
            needsDeviceApps ? this.fetchDeviceApps() : undefined,
        ]);
        return {run, now, entries, accounts, devices, deviceApps, listens: [], heldIds: [], lookupHeldSince: new Map()};
    }

    /** Wraps errors, so plex.tv rejecting the token isn't mistaken for the server refusing access to history */
    private fetchDeviceApps = async (): Promise<Map<string, string>> => {
        try {
            return await this.host.api.getDeviceApps();
        } catch (e) {
            throw new Error("Couldn't get device apps from plex.tv, which device filters require", {cause: e});
        }
    }

    /**
     * The entries added since the last read that pass the source's filters, as plays.
     * Late uploads keep their old viewedAt, so new entries are found by history ID.
     * Filters need only an entry's own fields, so they run before the limit and track lookups.
     * */
    private filterNewEntries = (read: HistoryRead): PlexHistoryPlay[] => {
        const {run: {cursor}, entries} = read;
        const passing: PlexHistoryPlay[] = [];
        for(const entry of cursor === undefined ? entries : entries.filter(x => historyEntryId(x) > cursor)) {
            const id = historyEntryId(entry);
            if(entry.title === undefined || entry.grandparentTitle === undefined) {
                this.logger.debug(`Skipping Plex history entry ${id} because it has no title or artist`);
                continue;
            }
            const historyPlay = {entry, id, play: this.toPlay(read, entry)};
            if(entry.type !== 'track') {
                this.logger.debug(`Skipping ${describeHistoryPlay(historyPlay)} because its type is ${entry.type}, not track`);
                continue;
            }
            if(this.host.accepts(historyPlay.play, {appKnown: this.appOf(read, this.deviceOf(read, entry)) !== undefined})) {
                passing.push(historyPlay);
            }
        }
        return passing;
    }

    /**
     * The entries that may be queued, oldest ID first so the first entry of a listen is the one scrobbled.
     * The rest are recorded, so other entries of their listens aren't queued either.
     * */
    private selectEntries = (read: HistoryRead, historyPlays: PlexHistoryPlay[], {limit, deleteAfter}: PlexHistoryReadOptions): PlexHistoryPlay[] => {
        const {run, now} = read;
        const firstRead = run.cursor === undefined;
        const limited = firstRead && run.limitFirstRead;
        const retentionSince = now - this.queueWindowSeconds(deleteAfter);
        const queueSince = limited ? retentionSince : Math.max(retentionSince, run.playedSince ?? 0);
        if(limited) {
            this.logger.debug(`Checking only the newest ${limit === 1 ? 'play' : `${limit} plays`} in Plex history, because this is a new source`);
        } else if(firstRead) {
            this.logger.debug(`Checking Plex history for plays since ${dayjs.unix(queueSince).local().format()}`);
        }

        const selected: PlexHistoryPlay[] = [];
        for(const historyPlay of historyPlays) {
            // entries held by the first read are limited only by retention, not by playedSince
            const since = run.firstReadHeldIds.has(historyPlay.id) ? retentionSince : queueSince;
            if(historyPlay.entry.viewedAt >= since && (!limited || selected.length < limit)) {
                selected.push(historyPlay);
            } else {
                this.recordListen(read, historyPlay);
            }
        }
        return selected.sort((a, b) => a.id - b.id);
    }

    /**
     * How far back entries may be queued, in seconds.
     * After a restart, only saved plays show an entry was handled, so the window ends before retention deletes them.
     * */
    private queueWindowSeconds = ({completed, duped, failed}: RetentionOptions['deleteAfter']): number => {
        const kept = Math.min(completed.asSeconds(), duped.asSeconds(), failed.asSeconds());
        return Math.max(0, Math.min(HISTORY_WINDOW_SECONDS, kept - RETENTION_MARGIN_SECONDS));
    }

    /** Spans of the source's saved plays that could cover these entries */
    private findSavedSpans = async (historyPlays: PlexHistoryPlay[]): Promise<ListenSpan[]> => {
        if(historyPlays.length === 0) {
            return [];
        }
        const viewedAts = historyPlays.map(x => x.entry.viewedAt);
        const saved = await this.host.findSavedPlays([
            dayjs.unix(Math.min(...viewedAts) - LIVE_LOOKBACK_SECONDS),
            dayjs.unix(Math.max(...viewedAts) + HISTORY_LOOKAHEAD_SECONDS)
        ]);
        return saved.map(x => playToSpan(x.play, x.input?.play)).filter(x => x !== undefined);
    }

    /**
     * Drops handled entries again, because a looked-up duration or a new live play can show that an entry is covered.
     * Records each entry it keeps, so later entries of the same listen are dropped.
     * */
    private takeUnhandled = (read: HistoryRead, historyPlays: PlexHistoryPlay[], savedSpans: ListenSpan[]): PlexHistoryPlay[] => historyPlays.filter(x => {
        if(this.isHandled(read, x, savedSpans)) {
            return false;
        }
        this.recordListen(read, x);
        return true;
    });

    /** Whether the entry is part of a listen already handled. Records the listen if a play covers it. */
    private isHandled = (read: HistoryRead, historyPlay: PlexHistoryPlay, savedSpans: ListenSpan[]): boolean => {
        const listen = historyPlayToListen(historyPlay);
        const recentLiveSpans = this.recentLivePlays.data.map(x => playToSpan(x)).filter(x => x !== undefined);
        const covering = findCoveringSpan([...savedSpans, ...recentLiveSpans], listen);
        if(covering !== undefined) {
            this.logger.debug(`Skipping ${describeHistoryPlay(historyPlay)} because it is part of a listen already ${covering.fromHistory ? 'queued from history' : 'tracked live'}, played at ${covering.playDate.local().format()}`);
            this.recordListen(read, historyPlay, listen.duration ?? covering.duration);
            return true;
        }
        if(findCoveringSpan([...read.run.listens.data, ...read.listens], listen) !== undefined) {
            this.logger.debug(`Skipping ${describeHistoryPlay(historyPlay)} because it duplicates another history entry for the same track and account`);
            return true;
        }
        return false;
    }

    /** Adds library items to the entries, and holds those whose lookup failed until they have waited long enough */
    private lookUpTracks = async (read: HistoryRead, historyPlays: PlexHistoryPlay[]): Promise<PlexHistoryPlay[]> => {
        const lookedUp: PlexHistoryPlay[] = [];
        const searches = new Map<string, Promise<PlexItem[]>>();
        for(const historyPlay of historyPlays) {
            const {entry, id} = historyPlay;
            const item = await findPlayedItem(historyPlay, searches, this.host.api, this.logger);
            if(item === LOOKUP_RETRY) {
                const heldSince = this.lookupHeldSince.get(id) ?? read.now;
                if(read.now - heldSince < LOOKUP_HOLD_SECONDS) {
                    read.lookupHeldSince.set(id, heldSince);
                    this.hold(read, historyPlay, "its track couldn't be looked up");
                    continue;
                }
                this.logger.debug(`Using only the history entry's own fields for ${describeHistoryPlay(historyPlay)} because its track couldn't be looked up for ${LOOKUP_HOLD_SECONDS / 3600} hours`);
            }
            lookedUp.push(item === LOOKUP_RETRY || item === undefined ? historyPlay : {entry, id, item, play: this.toPlay(read, entry, item)});
        }
        return lookedUp;
    }

    /** Holds entries that live tracking may still turn into a play */
    private holdUndecided = (read: HistoryRead, historyPlays: PlexHistoryPlay[]): PlexHistoryPlay[] => {
        const playing = new Set(this.host.playingNow().map(x => listenKey(x.user, x.title)));
        return historyPlays.filter(historyPlay => {
            const {users, title, playedAt, duration = UNKNOWN_DURATION_SECONDS} = historyPlayToListen(historyPlay);
            if(!read.run.liveUpdated && playedAt + duration + SETTLE_SECONDS > read.now) {
                this.hold(read, historyPlay, "live tracking hasn't checked what is playing yet");
                return false;
            }
            // Plex adds an entry at about 50% of an online play, while live tracking still has the listen
            if(users.some(x => playing.has(listenKey(x, title)))) {
                this.hold(read, historyPlay, 'a player is still playing the track');
                return false;
            }
            return true;
        });
    }

    /** Saves the results of the read to the run, so the next read continues from there */
    private commit = ({run, entries, listens, heldIds, lookupHeldSince}: HistoryRead) => {
        for(const listen of listens) {
            run.listens.add(listen);
        }
        if(run.cursor === undefined) {
            run.firstReadHeldIds = new Set(heldIds);
        }
        // held entries are read again next time
        const cursor = heldIds.length > 0
            ? Math.min(...heldIds) - 1
            : entries.reduce((acc, x) => Math.max(acc, historyEntryId(x)), run.cursor ?? 0);
        run.cursor = cursor;
        this.lookupHeldSince = new Map([...this.lookupHeldSince, ...lookupHeldSince].filter(([id]) => id > cursor));
    }

    private hold = (read: HistoryRead, historyPlay: PlexHistoryPlay, reason: string) => {
        this.logger.debug(`Waiting for the next history check to use ${describeHistoryPlay(historyPlay)} because ${reason}`);
        read.heldIds.push(historyPlay.id);
    }

    private recordListen = (read: HistoryRead, {play}: PlexHistoryPlay, duration = play.data.duration) => {
        read.listens.push({...playToSpan(play) as ListenSpan, duration});
    }

    private toPlay = (read: HistoryRead, entry: PlexHistoryEntry, item?: PlexItem): PlayObject => {
        const device = this.deviceOf(read, entry);
        return historyEntryToPlay(entry, item, {
            componentId: this.host.componentId,
            user: historyEntryUser(entry, read.accounts, this.host.plexUser),
            device,
            app: this.appOf(read, device),
            library: this.host.libraryName(entry.librarySectionID),
        });
    }

    private deviceOf = ({devices}: HistoryRead, {deviceID}: PlexHistoryEntry): PlexDevice | undefined => deviceID !== undefined ? devices.get(deviceID) : undefined;

    private appOf = ({deviceApps}: HistoryRead, device: PlexDevice | undefined): string | undefined => device?.clientIdentifier !== undefined ? deviceApps?.get(device.clientIdentifier) : undefined;
}
