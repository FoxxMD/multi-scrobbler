import { createHash } from "node:crypto";
import * as z from "zod";
import { listenResponseToPlay } from "../../common/vendor/ListenbrainzApiClient.ts";
import type { ListenResponse } from "../../../core/vendor/listenbrainz/interfaces.ts";
import type { ImportRecord } from "../ImportProvider.ts";

const norm = (val: string | undefined) => (val ?? '').trim().toLocaleLowerCase();

/**
 * Key = second played + hash of artist and track name. These are required by Listenbrainz and identical in the API and in every export version,
 * so API and file imports of the same history dedupe against each other.
 *
 * Do NOT use recording_msid / play.meta.playId: the MSID identifies the submitted metadata, not the listen (repeat listens share it),
 * it moved from additional_info to the top level in exports made after Sep 2026, and it may be absent.
 * */
export const lzKey = (artistName: string, trackName: string, uts: number): string => {
    const hash = createHash('sha1').update(`${norm(artistName)}\u0000${norm(trackName)}`).digest('hex').slice(0, 16);
    return `lz:${uts}:${hash}`;
}

/**
 * One line of `listens/<year>/<month>.jsonl` in a Listenbrainz export. Only what the key and parsing need is required.
 * Handles both formats: `recording_msid` inside additional_info or top-level, `inserted_at` int or float, `listened_at` float, `mbid_mapping` null.
 * */
export const LzExportListenSchema = z.looseObject({
    listened_at: z.number(),
    inserted_at: z.number().optional(),
    recording_msid: z.string().optional(),
    track_metadata: z.looseObject({
        artist_name: z.string(),
        track_name: z.string(),
        mbid_mapping: z.unknown().nullish()
    })
});
export type LzExportListen = z.infer<typeof LzExportListenSchema>;

export const lzListenToRecord = (listen: ListenResponse | LzExportListen): ImportRecord => {
    const {track_metadata, ...rest} = listen;
    // listenResponseToPlay destructures mbid_mapping with a default, which does not apply to null
    const clean = {...rest, track_metadata: {...track_metadata, mbid_mapping: track_metadata.mbid_mapping ?? undefined}} as ListenResponse;
    const play = listenResponseToPlay(clean);
    return {play, key: lzKey(clean.track_metadata.artist_name!, clean.track_metadata.track_name!, Math.floor(clean.listened_at))};
}
