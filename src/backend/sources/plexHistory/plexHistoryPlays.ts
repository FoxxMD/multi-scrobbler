import type { Logger } from "@foxxmd/logging";
import dayjs from "dayjs";
import { NO_DEVICE, SCROBBLE_TS_SOC_END, SOURCE_SOT } from "../../../core/Atomic.ts";
import { buildTrackString } from "../../../core/MusicMetadata.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { OWNER_ACCOUNT_ID, type PlexApiClient, type PlexDevice, type PlexHistoryEntry, type PlexItem, PlexRequestError } from "../../common/vendor/plex/PlexApiClient.ts";
import { LOCAL_USER, plexItemToPlay } from "../../common/vendor/plex/plexPlays.ts";
import { baseFormatPlayObj } from "../../utils/PlayTransformUtils.ts";
import { normalizeName } from "./plexHistoryMatching.ts";

/** The track lookup failed but may succeed later */
export const LOOKUP_RETRY = Symbol('retry');

/** A history entry as a play */
export interface PlexHistoryPlay {
    entry: PlexHistoryEntry
    /** history ID, which increases in the order Plex added entries */
    id: number
    play: PlayObject
    /** the library item the entry played, if it was looked up and found */
    item?: PlexItem
}

export const historyEntryId = (entry: PlexHistoryEntry): number => parseInt(entry.historyKey.split('/').pop() ?? '0');

export const describeHistoryPlay = ({id, play}: PlexHistoryPlay): string => `Plex history entry ${id} (${buildTrackString(play, {include: ['time', 'artist', 'track', 'platform']})})`;

export const historyEntryUser = ({accountID}: PlexHistoryEntry, accounts: Map<number, string | undefined>, ownerName: string): string => {
    if(accountID === undefined) {
        return 'Unknown account';
    }
    if(accountID === OWNER_ACCOUNT_ID) {
        return ownerName;
    }
    const name = accounts.get(accountID);
    return name === '' ? LOCAL_USER : name ?? `Unknown account ${accountID}`;
}

/** The user, device, and library of an entry, which only has their IDs */
export interface PlexHistoryContext {
    componentId: number
    user: string
    device?: PlexDevice
    /** the app the device runs, if known */
    app?: string
    library?: string
}

/**
 * Build a play from the entry's own track, album, and artist, which show what was played.
 * `item`, the entry's library item if it is the same track, adds the track artist, duration, guid, and artwork.
 */
export const historyEntryToPlay = (entry: PlexHistoryEntry, item: PlexItem | undefined, {componentId, user, device, app, library}: PlexHistoryContext): PlayObject => {
    const {ratingKey, title, parentTitle, grandparentTitle, type, parentThumb, grandparentThumb, viewedAt} = entry;
    const play = plexItemToPlay({
        ratingKey, title, parentTitle, grandparentTitle, type,
        // the entry's own thumb is left out because it points to the track, which has no image
        thumb: item?.thumb, parentThumb, grandparentThumb,
        originalTitle: item?.originalTitle,
        duration: item?.duration,
        guid: item?.guid,
        librarySectionTitle: library ?? item?.librarySectionTitle,
        User: {title: user},
        Player: {machineIdentifier: device?.clientIdentifier, product: app, title: device?.name},
    }, componentId);
    const playedAt = dayjs.unix(viewedAt);

    // viewedAt is when an offline play ended, or when an online play passed about 50%
    play.data.playDate = playedAt;
    play.data.playDateCompleted = playedAt;
    play.meta.scrobbleTsSOC = SCROBBLE_TS_SOC_END;
    // history times are exact enough to tell a repeated play from a duplicate
    play.meta.sourceSOT = SOURCE_SOT.HISTORY;
    if(device === undefined) {
        play.meta.deviceId = NO_DEVICE;
    }
    return baseFormatPlayObj(entry, play);
}

const isSameTrack = (item: PlexItem, entry: PlexHistoryEntry): boolean =>
    normalizeName(item.title) === normalizeName(entry.title) && normalizeName(item.parentTitle) === normalizeName(entry.parentTitle);

/**
 * Find the library item an entry played, searching the library if the entry's ratingKey points to a missing item
 * or another track with the same guid. `searches` caches the searches, so each title is searched only once per read.
 * Returns LOOKUP_RETRY when Plex couldn't respond, and undefined when nothing matches.
 * */
export const findPlayedItem = async (historyPlay: PlexHistoryPlay, searches: Map<string, Promise<PlexItem[]>>, api: PlexApiClient, logger: Logger): Promise<PlexItem | undefined | typeof LOOKUP_RETRY> => {
    const {entry} = historyPlay;
    const description = describeHistoryPlay(historyPlay);

    /** Undefined when Plex rejects the request, because a retry would fail too */
    const lookUp = async <T>(request: Promise<T>, action: string): Promise<T | undefined | typeof LOOKUP_RETRY> => {
        try {
            return await request;
        } catch (e) {
            logger.debug(new Error(`Couldn't ${action} for ${description}`, {cause: e}));
            return e instanceof PlexRequestError && e.status < 500 ? undefined : LOOKUP_RETRY;
        }
    }

    if(entry.ratingKey !== undefined) {
        const item = await lookUp(api.getItemMetadata(entry.ratingKey), `load item ${entry.ratingKey}`);
        if(item === LOOKUP_RETRY || (item !== undefined && isSameTrack(item, entry))) {
            return item;
        }
        logger.debug(`Searching the library for ${description} because ${item === undefined ? `Plex didn't return its item ${entry.ratingKey}` : `its item ${entry.ratingKey} is a different track ('${item.title}' on '${item.parentTitle}')`}`);
    }
    if(entry.librarySectionID === undefined || entry.title === undefined) {
        return undefined;
    }
    const searchKey = `${entry.librarySectionID}\u0000${entry.title}`;
    let search = searches.get(searchKey);
    if(search === undefined) {
        search = api.searchLibraryTracks(entry.librarySectionID, entry.title);
        searches.set(searchKey, search);
    }
    const items = await lookUp(search, 'search the library');
    if(items === LOOKUP_RETRY) {
        return LOOKUP_RETRY;
    }
    const match = items?.find(x => isSameTrack(x, entry) && normalizeName(x.grandparentTitle) === normalizeName(entry.grandparentTitle));
    if(match === undefined) {
        logger.debug(`Using only the history entry's own fields for ${description} because the library search found no track with its title, album, and artist`);
    }
    return match;
}
