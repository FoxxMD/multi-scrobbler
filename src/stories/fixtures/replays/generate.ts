/**
 * Generates the replay fixtures in this folder with the real listen tracker, so stories and tests show what MS actually records.
 *
 *   node src/stories/fixtures/replays/generate.ts
 *
 * Re-run (and commit the result) when the tracker's decisions or the replay shape change.
 * */
import { loggerTest } from "@foxxmd/logging";
import dayjs from "dayjs";
import { writeFileSync } from "node:fs";
import { NO_DEVICE, NO_USER } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { PlayerTracker } from "../../../backend/sources/PlayerTracker/PlayerTracker.ts";
import { createSourceProfile, eventSourceProfile } from "../../../backend/sources/PlayerTracker/profiles.ts";
import type { ListenEnded } from "../../../backend/sources/PlayerTracker/tracker.ts";
import { simulate } from "../../../backend/tests/utils/playerSimulator.ts";

const start = dayjs('2026-01-01T12:00:00Z');
const platformId: [string, string] = [NO_DEVICE, NO_USER];
const outDir = new URL('.', import.meta.url);

/** The replay of the last listen the tracker handed over (once a listen has ended it is no longer the tracker's open listen) */
const write = (name: string, tracker: PlayerTracker, ended: ListenEnded[]) => {
    const replay = tracker.replayFor((ended.at(-1)?.listen ?? tracker.state.listen)!);
    writeFileSync(new URL(`${name}.json`, outDir), JSON.stringify(replay, null, 2) + '\n');
}

const track = (title: string, artist: string, duration: number): PlayObject => generatePlay({duration, track: {name: title}, artists: [{name: artist}]});

// A player that reports positions: the user seeks back, pauses for a while, and the track then loops
const repeatAndSeek = simulate({
    interval: 10,
    until: 200,
    atEnd: 'loop',
    start,
    actions: [
        {at: 0, action: 'play', track: track('Night Drive', 'The Examples', 120)},
        {at: 45, action: 'seek', position: 10},
        {at: 70, action: 'pause'},
        {at: 95, action: 'resume'},
    ],
});
write('repeat-and-seek', repeatAndSeek.tracker, repeatAndSeek.ended);

// A Source that only sends events (WebScrobbler) with inferred progress: now playing, pause, resume, the upstream scrobble, then the track's end
const inferred = new PlayerTracker(loggerTest, platformId, createSourceProfile({...eventSourceProfile({inferProgress: true}), position: 'inferred'}, {interval: 30}), {scrobbleThresholds: {}});
const song = track('Slow Burn', 'The Examples', 200);
const event = (nowPlaying: boolean, status: 'playing' | 'paused') => ({platformId, status, play: {...song, meta: {...song.meta, nowPlaying}}});
const inferredEnded: ListenEnded[] = [];
inferredEnded.push(...inferred.observe(event(true, 'playing'), start));
inferredEnded.push(...inferred.observe(event(true, 'paused'), start.add(60, 's')));
inferredEnded.push(...inferred.observe(event(true, 'playing'), start.add(100, 's')));
inferredEnded.push(...inferred.observe(event(false, 'playing'), start.add(160, 's')));
for (const seconds of [200, 260, 300, 320]) {
    inferredEnded.push(...inferred.tick(start.add(seconds, 's')));
}
write('inferred-webscrobbler', inferred, inferredEnded);

// A polled player that stops answering: it goes stale, then orphaned
const gone = new PlayerTracker(loggerTest, platformId, createSourceProfile({position: 'precise'}, {interval: 30}), {scrobbleThresholds: {}});
const longTrack = track('Ghost Signal', 'The Examples', 300);
const goneEnded: ListenEnded[] = [];
for (const seconds of [0, 30, 60]) {
    goneEnded.push(...gone.observe({platformId, status: 'playing', play: longTrack, position: seconds}, start.add(seconds, 's')));
}
for (const seconds of [100, 160, 220, 300]) {
    goneEnded.push(...gone.tick(start.add(seconds, 's')));
}
write('stale-then-gone', gone, goneEnded);
