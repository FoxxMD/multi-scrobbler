import type { Logger } from "@foxxmd/logging";
import { parseRegexSingle } from '@foxxmd/regex-buddy-core';
import { creditsToNames, creditsWithIds, mbMeta, namesToCredits, nameToCredit, withImage, withMetadata } from "../../../../core/MusicMetadata.ts";
import type { PlayObject, PlayObjectMinimal } from "../../../../core/PlaySchema.ts";
import { combinePartsToString, truncateStringToLength } from "../../../../core/StringUtils.ts";
import { getFirstNonEmptyString } from "../../../utils.ts";
import { MBID_VARIOUS_ARTISTS } from "../../infrastructure/Atomic.ts";
import { itemMusicBrainzId, type PlexApiClient, type PlexItem, type PlexSession } from "./PlexApiClient.ts";

/** Stands in for the user of plays made without signing in, which Plex reports with no user */
export const LOCAL_USER = 'PLEX_LOCAL_USER';

const THUMB_REGEX = new RegExp(/\/library\/metadata\/(?<ratingkey>\d+)\/thumb\/\d+/)

const shortDeviceId = truncateStringToLength(10, '');

/** Builds a play from a live session or a library item, with artwork served by the component */
export const plexItemToPlay = (item: PlexSession, componentId: number): PlayObjectMinimal => {

    const {
        type,
        viewOffset,
        title: track,
        parentTitle: album,
        grandparentTitle: artist, // OR album artist
        librarySectionTitle: library,
        duration,
        guid,
        sessionKey,
        Player: {
            product,
            title: playerTitle,
            machineIdentifier
        } = {},
        User: {
            title: userTitle,
        } = {},
        // plex returns the track artist as originalTitle (when there is an album artist)
        // otherwise this is undefined
        originalTitle: trackArtist
    } = item;

    const realArtists: string[] = [];
    const albumArtists: string[] = [];

    if(trackArtist !== undefined) {
        realArtists.push(trackArtist);
        if(artist !== undefined) {
            albumArtists.push(artist);
        }
    } else if(artist !== undefined) {
        realArtists.push(artist);
    }

    const play: PlayObjectMinimal = {
        data: {
            artists: namesToCredits(realArtists),
            albumArtists: namesToCredits(albumArtists),
            album: nameToCredit(album),
            track: nameToCredit(track),
            duration: duration !== undefined ? duration / 1000 : undefined
        },
        meta: {
            // If a user does not have to login to Plex (local IP and no Home Management(?)) then the User node is never populated
            // in this case we will use a special constant to signal this is the local user
            user: userTitle ?? LOCAL_USER,
            trackId: guid,
            mediaType: type,
            source: 'Plex',
            library,
            deviceId: combinePartsToString([shortDeviceId(machineIdentifier), product, playerTitle]),
            sessionId: sessionKey,
            trackProgressPosition: viewOffset !== undefined ? viewOffset / 1000 : undefined,
        }
    }

    const thumb = getFirstNonEmptyString([item.thumb, item.parentThumb, item.grandparentThumb]);
    if(thumb !== undefined) {
        const res = parseRegexSingle(THUMB_REGEX, thumb)
        if(res !== undefined) {
            play.data.track = withImage(play.data.track, `/api/components/${componentId}/art?ratingKey=${res.named.ratingkey}`);
        }
    }

    return play;
}

const getMusicBrainzId = async (ratingKey: string | undefined, api: PlexApiClient, logger: Logger): Promise<string | undefined> => {
    if (ratingKey === undefined) {
        return undefined;
    }
    try {
        const item = await api.getItemMetadata(ratingKey);
        return item !== undefined ? itemMusicBrainzId(item) : undefined;
    } catch (e) {
        logger.warn(new Error(`Failed to get MusicBrainz IDs from Plex for item ${ratingKey}`, {cause: e}));
    }
    return undefined;
}

/** Adds the MBIDs of the item's track, album, and album artist to its play */
export const addMusicBrainzIds = async (play: PlayObject, item: PlexItem, api: PlexApiClient, logger: Logger): Promise<void> => {
    const [trackMbId, albumMbId, albumArtistMbId] = await Promise.all([
        getMusicBrainzId(item.ratingKey, api, logger),
        getMusicBrainzId(item.parentRatingKey, api, logger),
        getMusicBrainzId(item.grandparentRatingKey, api, logger),
    ]);

    const playArtists = play.data.artists ?? [];
    const playAlbumArtists = play.data.albumArtists ?? [];
    const albumArtistNames = creditsToNames(playAlbumArtists);

    play.data.track = withMetadata(play.data.track, mbMeta(trackMbId, 'track'));
    play.data.album = withMetadata(play.data.album, mbMeta(albumMbId, 'release'));
    // Plex doesn't store MBIDs for track artists, so we use the
    // album artist MBID instead BUT ONLY if
    // * album artists aren't populated
    // * or artists == albumArtists
    // AND explicitly *do not* allow Various Artists MBID for artists
    // --
    // otherwise we might accidentally set "Various Artists" like MBIDs as actual artist
    if(albumArtistMbId !== undefined
        && albumArtistMbId !== MBID_VARIOUS_ARTISTS
        && (playAlbumArtists.length === 0
            || playArtists.every(y => albumArtistNames.includes(y.name)))) {
        // since we don't get artist and mbid at the same time we only be sure these are actually associated
        // if there is only one of each
        play.data.artists = creditsWithIds(playArtists, [albumArtistMbId], 'musicbrainz', 'artist');
    }

    if(albumArtistMbId !== undefined) {
        // since we don't get albumartist and mbid at the same time we only be sure these are actually associated
        // if there is only one of each
        play.data.albumArtists = creditsWithIds(playAlbumArtists, [albumArtistMbId], 'musicbrainz', 'artist');
    }
}
