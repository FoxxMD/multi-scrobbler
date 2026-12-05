import { loggerTest } from "@foxxmd/logging";
import { expect } from 'chai';
import clone from 'clone';
import dayjs from "dayjs";
import EventEmitter from "events";
import MockDate from 'mockdate';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { http, HttpResponse } from "msw";
import { SCROBBLE_TS_SOC_END } from "../../../core/Atomic.ts";
import { creditsToNames, nameToCredit, namesToCredits } from "../../../core/MusicMetadata.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { envSchemas, type PlexApiSourceConfig } from "../../common/infrastructure/config/source/plex.ts";
import { LOCAL_USER, type PlexHistoryEntry } from "../../common/vendor/plex/PlexApiClient.ts";
import PlexApiSource from "../../sources/PlexApiSource.ts";
import { sleep } from "../../utils.ts";
import { withRequestInterception } from "../utils/networking.ts";
import { transientDb } from "../utils/TransientTestUtils.ts";
import fixture from './history.json' with { type: "json" };
import sinon from 'sinon';
import type { SimpleIntervalJob } from "toad-scheduler";
import { TestScrobbler } from "../scrobbler/TestScrobbler.ts";

const plexUrl = 'http://example.com';

type FixtureTrack = {ratingKey: string, title: string, parentTitle: string, grandparentTitle: string, duration?: number, librarySectionID?: number};
const metadata = fixture.metadata as Record<string, FixtureTrack>;

interface FakePlex {
    history: PlexHistoryEntry[]
    historyStatus?: number
    historyRequests: URL[]
    /** devices on the token's plex.tv account, the fixture's by default */
    plexTvDevices?: {clientIdentifier: string, product: string, name: string}[]
    plexTvStatus?: number
    plexTvRequests?: Request[]
    /** live sessions, in the server's JSON shape */
    sessions?: object[]
    /** respond to item lookups and library searches with a network error */
    lookupsFail?: boolean
    searchRequests?: URL[]
}

const plexHandlers = (fake: FakePlex) => [
    http.get(`${plexUrl}/status/sessions/history/all`, ({request}) => {
        const url = new URL(request.url);
        fake.historyRequests.push(url);
        if(fake.historyStatus !== undefined) {
            return new HttpResponse(null, {status: fake.historyStatus});
        }
        const since = parseInt(url.searchParams.get('viewedAt>') ?? '0');
        const start = parseInt(url.searchParams.get('X-Plex-Container-Start') ?? '0');
        const size = parseInt(url.searchParams.get('X-Plex-Container-Size') ?? '100000');
        const matching = fake.history.filter(x => x.viewedAt >= since).sort((a, b) => b.viewedAt - a.viewedAt);
        const page = matching.slice(start, start + size);
        return HttpResponse.json({MediaContainer: {size: page.length, totalSize: matching.length, offset: start, Metadata: page}});
    }),
    http.get(`${plexUrl}/accounts`, () => HttpResponse.json({MediaContainer: {size: fixture.accounts.length, Account: fixture.accounts}})),
    http.get(`${plexUrl}/devices`, () => HttpResponse.json({MediaContainer: {size: fixture.devices.length, Device: fixture.devices}})),
    http.get('https://plex.tv/api/v2/devices', ({request}) => {
        fake.plexTvRequests?.push(request);
        if(fake.plexTvStatus !== undefined) {
            return new HttpResponse(null, {status: fake.plexTvStatus});
        }
        return HttpResponse.json(fake.plexTvDevices ?? fixture.plexTvDevices);
    }),
    http.get(`${plexUrl}/status/sessions`, () => HttpResponse.json({MediaContainer: {size: fake.sessions?.length ?? 0, Metadata: fake.sessions ?? []}})),
    http.get(`${plexUrl}/library/sections/:section/all`, ({params, request}) => {
        const url = new URL(request.url);
        fake.searchRequests?.push(url);
        if(fake.lookupsFail) {
            return HttpResponse.error();
        }
        const title = (url.searchParams.get('title') ?? '').toLocaleLowerCase();
        const items = Object.values(metadata).filter(x => String(x.librarySectionID) === params.section && x.title.toLocaleLowerCase().includes(title));
        return HttpResponse.json({MediaContainer: {size: items.length, Metadata: items}});
    }),
    http.get(`${plexUrl}/library/metadata/:ratingKey`, ({params}) => {
        if(fake.lookupsFail) {
            return HttpResponse.error();
        }
        const item = metadata[params.ratingKey as string];
        if(item === undefined) {
            // Plex responds to a missing item with an HTML page, even when JSON is requested
            return HttpResponse.html('<html><head><title>Not Found</title></head><body><h1>404 Not Found</h1></body></html>', {status: 404});
        }
        return HttpResponse.json({MediaContainer: {size: 1, Metadata: [item]}});
    }),
];

const withPlex = (fake: FakePlex, test: () => Promise<void>) => withRequestInterception(plexHandlers(fake), test)();

const sourceArgs = (id: string, data: Partial<PlexApiSourceConfig['data']>, options: PlexApiSourceConfig['options']): ConstructorParameters<typeof PlexApiSource> => [
    'Test',
    {id, data: {url: plexUrl, token: '1234', ...data}, options},
    { localUrl: new URL('http://test'), configDir: 'test', dataDir: 'test', logger: loggerTest, version: 'test' },
    new EventEmitter()
];

/** Set what doAuthentication and buildLibraryInfo would set */
const prepareSource = async <T extends PlexApiSource>(source: T, data: Partial<PlexApiSourceConfig['data']>): Promise<T> => {
    source.libraries = [
        {name: 'Music', collectionType: 'artist', uuid: 'a', key: '1'},
        {name: 'Study Music', collectionType: 'artist', uuid: 'b', key: '4'},
    ];
    source['buildLibraryInfo'] = async () => undefined;
    source.plexUser = 'MyUser';
    await source.buildInitData();
    if(source.usersAllow.length === 0 && data.usersAllow !== true) {
        source.usersAllow.push('myuser', LOCAL_USER.toLocaleLowerCase());
    }
    return source;
}

let sharedDb: Awaited<ReturnType<typeof transientDb>>;

/** Uses its own database if set, else sharedDb, so a new instance for the same component ID acts like a restart */
class DbPlexSource extends PlexApiSource {
    override queueIdleMs: number = 1;
    override stopPollingWaitInterval: number = 10;
    ownDb?: Awaited<ReturnType<typeof transientDb>>;
    protected override async getDatabase() {
        return this.ownDb ?? sharedDb;
    }
    protected override async doCheckConnection(): Promise<true> {
        return true;
    }
    protected override doAuthentication = async (): Promise<boolean> => true;
}

/**
 * Start polling as production does, for a source that was last active at `lastActiveAt` (undefined if it has never been active)
 * and whose component was created at `addedAt` (else when it was first started)
 * */
const startPolling = async (source: DbPlexSource, opts: {lastActiveAt?: dayjs.Dayjs, addedAt?: dayjs.Dayjs} = {}) => {
    if(opts.addedAt !== undefined) {
        await source['componentRepo'].updateById(source['dbComponent'].id, {createdAt: opts.addedAt});
        source['dbComponent'].createdAt = opts.addedAt;
    }
    if(opts.lastActiveAt !== undefined) {
        await source['updateDates']({lastActiveAt: opts.lastActiveAt, force: true});
    }
    await source.onPollPostAuthCheck();
}

/**
 * A source with its own database, not initialized, that started polling without polling sessions yet.
 * It was added a month ago and last active an hour ago, unless `newSource` is set.
 * */
const createSource = async (data: Partial<PlexApiSourceConfig['data']> = {}, options: PlexApiSourceConfig['options'] = {}, {newSource = false} = {}): Promise<DbPlexSource> => {
    const source = new DbPlexSource(...sourceArgs(`test-${Date.now()}-${Math.random()}`, data, options));
    source.ownDb = await transientDb();
    await source.buildDatabase();
    await prepareSource(source, data);
    await startPolling(source, newSource ? {} : {lastActiveAt: dayjs().subtract(1, 'hour'), addedAt: dayjs().subtract(30, 'day')});
    return source;
}

const getBackloggedPlays = (source: PlexApiSource, limit = 100): Promise<PlayObject[]> => source['getBackloggedPlays']({limit});

let nextId = 200000;
/** A history entry for a fixture track, with fields from its metadata unless overridden */
const entry = (ratingKey: string | undefined, viewedAt: number | dayjs.Dayjs, overrides: Partial<PlexHistoryEntry> & {id?: number} = {}): PlexHistoryEntry => {
    const {id = nextId++, ...rest} = overrides;
    const item = ratingKey !== undefined ? metadata[ratingKey] : undefined;
    return {
        historyKey: `/status/sessions/history/${id}`,
        ratingKey,
        librarySectionID: '1',
        title: item?.title,
        parentTitle: item?.parentTitle,
        grandparentTitle: item?.grandparentTitle,
        type: 'track',
        viewedAt: typeof viewedAt === 'number' ? viewedAt : viewedAt.unix(),
        accountID: 1,
        deviceID: 350,
        ...rest
    };
}

const trackNames = (plays: PlayObject[]) => plays.map(x => x.data.track?.name);

/** An entry for a track without item metadata */
const other = (id: number, title: string, viewedAt: number) => entry('99999', viewedAt, {id, title, parentTitle: title, grandparentTitle: 'Other Artist'});
const ride = (at: dayjs.Dayjs) => entry('99999', at, {title: 'ride', parentTitle: 'ride', grandparentTitle: 'food house'});
const summerFling = (historyId: number) => ({...clone(fixture.dec4History[0]), historyKey: `/status/sessions/history/${historyId}`});

/** Plays from the owner on the iPhone, Guest, and the local user on the MacBook */
const filterHistory = () => [
    entry('18521', DEC4_NOW.subtract(4, 'hour'), {accountID: 1}),
    entry('18518', DEC4_NOW.subtract(3, 'hour'), {accountID: 2}),
    entry('18260', DEC4_NOW.subtract(2, 'hour'), {accountID: 0, deviceID: 328}),
];

const IPHONE_ID = fixture.devices.find(x => x.id === 350)!.clientIdentifier;
const FIREFOX_ID = fixture.devices.find(x => x.id === 423)!.clientIdentifier;

/** Summer Fling on Dec 4 as live tracking recorded it */
const liveSummerFling = (): PlayObject => {
    const liveStart = dayjs('2026-12-04T18:11:54Z');
    const liveEnd = dayjs('2026-12-04T18:15:55Z');
    return generatePlay({
        track: nameToCredit('Summer Fling'),
        artists: namesToCredits(['leroy']),
        album: nameToCredit('status update music'),
        duration: 241.958,
        playDate: liveStart,
        playDateCompleted: liveEnd,
        listenedFor: 241,
        listenRanges: [{start: {timestamp: liveStart}, end: {timestamp: liveEnd}}]
    }, {source: 'Plex', scrobbleTsSOC: SCROBBLE_TS_SOC_END, newFromSource: true, user: 'MyUser'});
}

/** A live session for a fixture track, in the server's JSON shape, played by MyUser in Plexamp on the iPhone */
const session = (ratingKey: string, position: number, state: 'playing' | 'paused' = 'playing') => ({
    ...metadata[ratingKey],
    librarySectionID: String(metadata[ratingKey].librarySectionID),
    viewOffset: Math.round(position * 1000),
    sessionKey: '1',
    Player: {address: '10.0.0.2', machineIdentifier: IPHONE_ID, model: 'iPhone', platform: 'iOS', product: 'Plexamp', state, title: 'iPhone', local: true, relayed: false, secure: true, userID: 1},
    User: {id: '1', title: 'MyUser'},
    Session: {id: 'session-1', bandwidth: 1000, location: 'lan'},
});

/** A live session of the Local User, playing in Plex Web in Firefox without signing in, which has no user */
const localUserSession = (ratingKey: string, position: number) => ({
    ...session(ratingKey, position),
    Player: {address: '10.0.0.3', machineIdentifier: FIREFOX_ID, platform: 'Firefox', product: 'Plex Web', state: 'playing', title: 'Firefox', local: true, relayed: false, secure: true},
    User: {},
});

/** Poll live sessions at a time, and queue the plays live tracking discovers, as polling does */
const livePoll = async (source: PlexApiSource, fake: FakePlex, at: dayjs.Dayjs, sessions: object[]): Promise<PlayObject[]> => {
    MockDate.set(at.toDate());
    fake.sessions = sessions;
    const plays = await source.getRecentlyPlayed();
    if(plays.length > 0) {
        await source.queuePlay(plays);
    }
    return plays;
}

/** Poll every `step` seconds from `from` until `to`, with the sessions `at` returns for each time */
const livePolls = async (source: PlexApiSource, fake: FakePlex, from: dayjs.Dayjs, to: dayjs.Dayjs, at: (t: dayjs.Dayjs) => object[], step = 5): Promise<PlayObject[]> => {
    const plays: PlayObject[] = [];
    for(let t = from; !t.isAfter(to); t = t.add(step, 's')) {
        plays.push(...await livePoll(source, fake, t, at(t)));
    }
    return plays;
}

/** Live tracking of one listen: played from `start` for `seconds`, then the session ends */
const playLive = async (source: PlexApiSource, fake: FakePlex, ratingKey: string, start: dayjs.Dayjs, seconds: number) => {
    const end = start.add(seconds, 's');
    await livePolls(source, fake, start, end, (t) => [session(ratingKey, t.diff(start, 's'))]);
    // live tracking discovers the listen once the player goes stale
    return livePolls(source, fake, end.add(5, 's'), end.add(150, 's'), () => []);
}

const startDbSource = async (id: string, data: Partial<PlexApiSourceConfig['data']> = {}, options: PlexApiSourceConfig['options'] = {}): Promise<DbPlexSource> => {
    const source = await prepareSource(new DbPlexSource(...sourceArgs(id, data, options)), data);
    await source.initialize();
    await source.startDiscoveryQueue();
    return source;
}

/**
 * Start a source with the component for `id`, and start polling, as after a restart.
 * @param opts.lastActiveAt the last active time the source saved, if it has been active
 * @param opts.addedAt when the component was created, else when it is first started
 * @param opts.options source options
 * */
const restart = async (id: string, opts: {lastActiveAt?: dayjs.Dayjs, addedAt?: dayjs.Dayjs, options?: PlexApiSourceConfig['options']} = {}) => {
    const source = await startDbSource(id, {}, opts.options);
    await startPolling(source, opts);
    return source;
}

const processedPlays = async (source: PlexApiSource, count: number) => {
    for(let i = 0; i < 200; i++) {
        const plays = await source.playRepo.findPlays({});
        if(plays.length >= count && plays.every(x => x.state !== 'queued')) {
            return plays;
        }
        await sleep(10);
    }
    throw new Error('Plays were not processed in time');
}

// after every Dec 4 fixture entry has had time to finish playing
const DEC4_NOW = dayjs('2026-12-04T19:00:00Z');

describe('Plex History Backlog', function () {

    afterEach(function () {
        MockDate.reset();
    });

    describe('Dec 4 session with offline playback', function () {

        it('returns one play per listen, timestamped at viewedAt', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: clone(fixture.dec4History), historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                const plays = await getBackloggedPlays(source);

                // the two Faster entries (online at ~50%, then offline at the end) collapse to the first one
                expect(trackNames(plays)).to.eql(['Summer Fling', "If You Don't Know by Now", 'Faster']);
                const faster = plays[2];
                expect(faster.data.playDateCompleted?.toISOString()).to.eq('2026-12-04T18:32:02.000Z');
                expect(faster.data.playDate?.toISOString()).to.eq('2026-12-04T18:32:02.000Z');
                expect(faster.meta.scrobbleTsSOC).to.eq(SCROBBLE_TS_SOC_END);
                expect(faster.data.duration).to.be.closeTo(216.378, 0.001);
                expect(creditsToNames(faster.data.artists)).to.eql(['Frost Children']);
                expect(faster.data.album?.name).to.eq('Tweaker Poem');
                expect(faster.meta.user).to.eq('MyUser');
                expect(faster.meta.library).to.eq('Music');
                expect(faster.meta.deviceId).to.include('iPhone');
                expect(faster.data.track?.metadata?.some(x => x.id === 'd2f6137f-394e-40ee-a0f8-1dc287a77dff')).to.be.true;
            });
        });
    });

    describe('Track data', function () {

        it('searches the library for the track when the ratingKey points to a different track', async function () {
            // a play of "#04 [glacial meadow]" filed under the item for "#02 [midnight wilderness]"
            const viewedAt = dayjs('2026-12-02T06:04:59Z');
            MockDate.set(viewedAt.add(1, 'hour').toDate());
            const history = [entry('6172', viewedAt, {id: 168851, title: '#04 [glacial meadow]', parentTitle: 'soft sounds for hard times #04', grandparentTitle: 'As Seas Exhale'})];
            const fake: FakePlex = {history, historyRequests: [], searchRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                const [play] = await getBackloggedPlays(source);
                expect(play.data.track?.name).to.eq('#04 [glacial meadow]');
                expect(play.data.album?.name).to.eq('soft sounds for hard times #04');
                expect(creditsToNames(play.data.artists)).to.eql(['As Seas Exhale']);
                // from item 6312, the track that was played
                expect(play.data.duration).to.eq(1791.75);
                expect(play.data.playDate?.unix()).to.eq(viewedAt.unix());
                const search = fake.searchRequests![0];
                expect(search.pathname).to.eq('/library/sections/1/all');
                expect(Object.fromEntries(search.searchParams)).to.eql({type: '10', title: '#04 [glacial meadow]', includeGuids: '1'});
            });
        });

        it('searches the library for the track when the ratingKey points to another release of it', async function () {
            // played from the album "Day and Night", filed under the single
            const viewedAt = dayjs('2026-12-04T18:55:36Z');
            MockDate.set(viewedAt.add(1, 'hour').toDate());
            const history = [entry('18397', viewedAt, {id: 169238, parentTitle: 'Day and Night'})];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                const [play] = await getBackloggedPlays(source);
                expect(play.data.track?.name).to.eq("Don't Leave Me on the Dance Floor");
                expect(play.data.album?.name).to.eq('Day and Night');
                expect(play.data.duration).to.eq(192.52);
                // MBID of the album track, not of the single
                const mbids = play.data.track?.metadata?.map(x => x.id);
                expect(mbids).to.include('73955d0b-da29-4427-86c9-a196d1d3f326');
                expect(mbids).to.not.include('c11908f0-4ad2-4dea-ac58-299ce998a7db');
            });
        });

        it('searches the library for the track when its ratingKey has no item, using the track artist it finds', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const history = [entry('99999', DEC4_NOW.subtract(1, 'hour'), {title: 'Lifeline', parentTitle: 'PC Music, Vol. 3', grandparentTitle: 'PC Music'})];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                const [play] = await getBackloggedPlays(source);
                expect(creditsToNames(play.data.artists)).to.eql(['A. G. Cook']);
                expect(creditsToNames(play.data.albumArtists)).to.eql(['PC Music']);
                expect(play.data.duration).to.be.closeTo(246.466, 0.001);
            });
        });

        it("uses the entry's own fields when no library item matches", async function () {
            MockDate.set(DEC4_NOW.toDate());
            const history = [entry('99999', DEC4_NOW.subtract(1, 'hour'), {title: 'ride', parentTitle: 'ride', grandparentTitle: 'food house'})];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                const plays = await getBackloggedPlays(source);
                expect(trackNames(plays)).to.eql(['ride']);
                expect(creditsToNames(plays[0].data.artists)).to.eql(['food house']);
                expect(plays[0].data.duration).to.be.undefined;
                expect(plays[0].meta.library).to.eq('Music');
            });
        });

        it('builds a play for an entry without a ratingKey, and skips entries without a title or that are not tracks', async function () {
            const viewedAt = dayjs('2026-11-12T20:08:19Z');
            MockDate.set(viewedAt.add(1, 'hour').toDate());
            const history = [
                entry(undefined, viewedAt, {id: 166411, title: 'might be crazy', parentTitle: 'Frailty', grandparentTitle: 'Jane Remover'}),
                entry(undefined, viewedAt.subtract(10, 'minute'), {parentTitle: 'Frailty', grandparentTitle: 'Jane Remover'}),
                entry('18521', viewedAt.subtract(20, 'minute'), {type: 'episode'}),
            ];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                const plays = await getBackloggedPlays(source);
                expect(trackNames(plays)).to.eql(['might be crazy']);
                expect(creditsToNames(plays[0].data.artists)).to.eql(['Jane Remover']);
            });
        });
    });

    describe('Duplicate entries', function () {

        it('collapses a retry storm interleaved with other plays across runs', async function () {
            const stormViewedAt = 1788706223;
            const storm = (id: number) => entry('18521', stormViewedAt, {id});
            MockDate.set(dayjs.unix(stormViewedAt).add(15, 'minute').toDate());
            const fake: FakePlex = {history: [storm(160549), storm(160550), storm(160551), other(160552, 'ride', 1788706316), storm(160553)], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses', 'ride']);

                fake.history.push(storm(160554), storm(160555), other(160558, 'Believe', 1788706518), storm(160559), storm(160573));
                MockDate.set(dayjs.unix(stormViewedAt).add(30, 'minute').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Believe']);
            });
        });

        it('collapses an identical copy uploaded days later', async function () {
            const viewedAt = 1788541120;
            const lifeline = (id: number) => entry('5375', viewedAt, {id});
            MockDate.set(dayjs.unix(viewedAt).add(1, 'hour').toDate());
            const fake: FakePlex = {history: [160432, 160433, 160434, 160435, 160436, 160437, 160438, 160439].map(x => lifeline(x)), historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Lifeline']);

                fake.history.push(lifeline(160753));
                MockDate.set(dayjs.unix(viewedAt).add(102, 'hour').toDate());
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('collapses entries of one listen filed under a copy with another album and artist, in one read or across reads', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const first = entry('18521', DEC4_NOW.subtract(2, 'hour'));
            const copy = entry('18521', DEC4_NOW.subtract(2, 'hour').add(100, 's'), {ratingKey: '99999', parentTitle: 'Another Album', grandparentTitle: 'Another Artist'});
            await withPlex({history: [first, copy], historyRequests: []}, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);
            });
            const fake: FakePlex = {history: [first], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);
                fake.history.push(copy);
                MockDate.set(DEC4_NOW.add(15, 'minute').toDate());
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('keeps different songs filed under the same ratingKey', async function () {
            MockDate.set(dayjs('2026-12-05T12:00:00Z').toDate());
            const history = [
                entry('6172', dayjs('2026-12-05T07:39:52Z'), {title: '#04 [glacial meadow]', parentTitle: 'soft sounds for hard times #04', grandparentTitle: 'As Seas Exhale'}),
                entry('6172', dayjs('2026-12-05T07:39:53Z'), {title: '#05 [dusk plains]', parentTitle: 'soft sounds for hard times #05', grandparentTitle: 'As Seas Exhale'}),
            ];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['#04 [glacial meadow]', '#05 [dusk plains]']);
            });
        });

        it('collapses entries of a track with unknown duration only when they are at most 2 s apart', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const viewedAt = DEC4_NOW.subtract(1, 'hour');
            const history = [ride(viewedAt), ride(viewedAt.add(2, 's')), ride(viewedAt.add(60, 's'))];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                expect(await getBackloggedPlays(source)).to.have.lengthOf(2);
            });
        });
    });

    it('requests the last 7 days of history newest first, one page at a time', async function () {
        MockDate.set(DEC4_NOW.toDate());
        const fake: FakePlex = {history: Array.from({length: 250}, (_, i) => entry('18521', DEC4_NOW.subtract(1, 'day').subtract(i * 300, 's'))), historyRequests: []};
        await withPlex(fake, async () => {
            await using source = await createSource();
            await getBackloggedPlays(source);
            expect(fake.historyRequests.map(x => x.searchParams.get('X-Plex-Container-Start'))).to.eql(['0', '200']);
            const first = fake.historyRequests[0];
            expect(first.searchParams.get('sort')).to.eq('viewedAt:desc');
            expect(first.searchParams.get('viewedAt>')).to.eq(DEC4_NOW.subtract(7, 'day').unix().toString());
            expect(first.search).to.include('viewedAt%3E=');
            // every entry was examined
            expect(await getBackloggedPlays(source)).to.be.empty;
        });
    });

    describe('Reconcile', function () {

        it('returns entries added since the last run, including late uploads with an old viewedAt', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('18521', DEC4_NOW.subtract(1, 'hour'))], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);

                // Plexamp uploads a play made offline 4 days ago, after a newer play was added
                fake.history.push(entry('18518', DEC4_NOW.subtract(30, 'minute')));
                fake.history.push(entry('18260', DEC4_NOW.subtract(4, 'day')));
                expect(trackNames(await getBackloggedPlays(source))).to.eql(["If You Don't Know by Now", 'Faster']);

                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('ignores the limit after the first run, and does not return older entries the limit left out', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('17768', DEC4_NOW.subtract(2, 'hour')), entry('18521', DEC4_NOW.subtract(1, 'hour'))], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource({}, {}, {newSource: true});
                expect(trackNames(await getBackloggedPlays(source, 1))).to.eql(['Roses']);

                // a duplicate of the left out entry is not scrobbled either
                fake.history.push(entry('17768', DEC4_NOW.subtract(2, 'hour')));
                fake.history.push(entry('18518', DEC4_NOW.add(10, 'minute')));
                fake.history.push(entry('18260', DEC4_NOW.add(20, 'minute')));
                MockDate.set(DEC4_NOW.add(30, 'minute').toDate());
                expect(trackNames(await getBackloggedPlays(source, 1))).to.eql(["If You Don't Know by Now", 'Faster']);
            });
        });

        it('applies the first run limit to plays that pass the filters', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const history = [
                entry('17768', DEC4_NOW.subtract(3, 'hour')),
                entry('18521', DEC4_NOW.subtract(2, 'hour')),
                entry('18518', DEC4_NOW.subtract(1, 'hour'), {accountID: 2}),
            ];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource({}, {}, {newSource: true});
                expect(trackNames(await getBackloggedPlays(source, 1))).to.eql(['Roses']);
            });
        });

        it('ignores the limit on the first read of a source that has been active before', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const history = [entry('17768', DEC4_NOW.subtract(3, 'hour')), entry('18518', DEC4_NOW.subtract(2, 'hour')), entry('18521', DEC4_NOW.subtract(1, 'hour'))];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source, 1))).to.eql(['Summer Fling', "If You Don't Know by Now", 'Roses']);
            });
        });

        it('before live tracking has checked sessions, waits to use an entry until its track would have finished playing', async function () {
            MockDate.set(DEC4_NOW.toDate());
            // Plex added this entry at ~50% of a track that may still be playing, which no player shows yet
            const playing = entry('18521', DEC4_NOW.subtract(60, 's'));
            const finished = entry('18518', DEC4_NOW.subtract(1, 'hour'));
            const fake: FakePlex = {history: [playing, finished], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(["If You Don't Know by Now"]);

                MockDate.set(DEC4_NOW.add(15, 'minute').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('once live tracking has checked sessions, uses an entry whose track no player has', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('18521', DEC4_NOW.subtract(60, 's'))], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                await livePoll(source, fake, DEC4_NOW, []);
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);
            });
        });
    });

    describe('Filters', function () {

        it('scrobbles the token owner and the local user by default, without asking plex.tv for apps', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: filterHistory(), historyRequests: [], plexTvRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                const plays = await getBackloggedPlays(source);
                expect(trackNames(plays)).to.eql(['Roses', 'Faster']);
                expect(plays.map(x => x.meta.user)).to.eql(['MyUser', LOCAL_USER]);
                expect(plays[0].meta.deviceId).to.eq(`${IPHONE_ID.slice(0, 10)}-iPhone`);
                expect(fake.plexTvRequests).to.be.empty;
            });
        });

        it('uses usersAllow and usersBlock with account names', async function () {
            MockDate.set(DEC4_NOW.toDate());
            await withPlex({history: filterHistory(), historyRequests: []}, async () => {
                const allow = await createSource({usersAllow: ['Guest']});
                expect(trackNames(await getBackloggedPlays(allow))).to.eql(["If You Don't Know by Now"]);
                await allow.destroy();

                await using block = await createSource({usersAllow: true, usersBlock: ['MyUser']});
                expect(trackNames(await getBackloggedPlays(block))).to.eql(["If You Don't Know by Now", 'Faster']);
            });
        });

        it('matches devicesAllow by app or device name, with apps from plex.tv', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: filterHistory(), historyRequests: [], plexTvRequests: []};
            await withPlex(fake, async () => {
                const byApp = await createSource({devicesAllow: ['plexamp']});
                const plays = await getBackloggedPlays(byApp);
                expect(trackNames(plays)).to.eql(['Roses']);
                expect(plays[0].meta.deviceId).to.eq(`${IPHONE_ID.slice(0, 10)}-Plexamp-iPhone`);
                await byApp.destroy();

                const request = fake.plexTvRequests![0];
                expect(request.headers.get('X-Plex-Token')).to.eq('1234');
                expect(request.headers.get('Accept')).to.eq('application/json');

                // plex.tv doesn't list the iPhone, so only its name can match
                fake.plexTvDevices = [];
                const byName = await createSource({devicesAllow: ['iphone']});
                expect(trackNames(await getBackloggedPlays(byName))).to.eql(['Roses']);
                await byName.destroy();
                await using byMissingApp = await createSource({devicesAllow: ['plexamp']});
                expect(await getBackloggedPlays(byMissingApp)).to.be.empty;
            });
        });

        it('with devicesBlock set, skips plays from devices plex.tv does not list', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: filterHistory(), historyRequests: []};
            await withPlex(fake, async () => {
                const blocked = await createSource({devicesBlock: ['plexamp']});
                expect(trackNames(await getBackloggedPlays(blocked))).to.eql(['Faster']);
                await blocked.destroy();

                fake.plexTvDevices = fixture.plexTvDevices.filter(x => x.name !== 'iPhone');
                await using unlisted = await createSource({devicesBlock: ['chromecast']});
                expect(trackNames(await getBackloggedPlays(unlisted))).to.eql(['Faster']);
            });
        });

        it('with devicesBlock set, scrobbles an offline play uploaded later from a device plex.tv lists', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource({devicesBlock: ['chromecast']});
                expect(await getBackloggedPlays(source)).to.be.empty;

                // Plexamp on the iPhone uploads a play made offline 2 days ago, before the iPhone plays anything live
                fake.history.push(entry('18517', DEC4_NOW.subtract(2, 'day')));
                const plays = await getBackloggedPlays(source);
                expect(trackNames(plays)).to.eql(['Snowburn']);
                expect(plays[0].meta.deviceId).to.eq(`${IPHONE_ID.slice(0, 10)}-Plexamp-iPhone`);
            });
        });

        it('logs each filter reason once at the logFilterFailure level', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [...filterHistory(), entry('18517', DEC4_NOW.subtract(5, 'hour'), {accountID: 2})], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource({devicesAllow: ['iphone']});
                const warn = sinon.spy(source.logger, 'warn');
                await getBackloggedPlays(source);
                // the fixture has no album or artist items, so MusicBrainz lookups also warn
                expect(warn.args.map(x => x[0]).filter(x => typeof x === 'string')).to.eql([
                    'Plays from Plex history are being dropped because devicesAllow does not include a phrase found in aaaaaaaa-1-Plex Web-MacBook',
                    'Plays from Plex history are being dropped because usersAllow does not include user Guest',
                ]);
            });
        });

        it('uses the library from librarySectionID', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const history = [
                entry('18521', DEC4_NOW.subtract(2, 'hour')),
                entry('18518', DEC4_NOW.subtract(1, 'hour'), {librarySectionID: '4'}),
            ];
            await withPlex({history, historyRequests: []}, async () => {
                const allowed = await createSource({librariesAllow: ['study music']});
                const plays = await getBackloggedPlays(allowed);
                expect(trackNames(plays)).to.eql(["If You Don't Know by Now"]);
                expect(plays[0].meta.library).to.eq('Study Music');
                await allowed.destroy();

                await using blocked = await createSource({librariesBlock: ['study music']});
                expect(trackNames(await getBackloggedPlays(blocked))).to.eql(['Roses']);
            });
        });
    });

    describe('History read failures', function () {

        it('stops reading history when Plex rejects the token', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: clone(fixture.dec4History), historyStatus: 401, historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                const warn = sinon.spy(source.logger, 'warn');
                expect(source.scheduler.existsById('reconcile')).to.be.true;
                expect(await getBackloggedPlays(source)).to.be.empty;
                expect(warn.firstCall.args[0]).to.eq("Plex rejected the token (HTTP 401 for /status/sessions/history/all), so Plex history won't be checked until polling restarts.");
                expect(source.warnings).to.be.empty;
                expect(source.scheduler.existsById('reconcile')).to.be.false;
                expect(await getBackloggedPlays(source)).to.be.empty;
                expect(fake.historyRequests).to.have.lengthOf(1);
            });
        });

        it('shows a warning on the dashboard while the token is refused history', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: clone(fixture.dec4History), historyStatus: 403, historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                source['buildLibraryInfo'] = async () => undefined;
                const updates = sinon.spy(source, 'emitComponentUpdate');
                expect(await getBackloggedPlays(source)).to.be.empty;
                expect(source.scheduler.existsById('reconcile')).to.be.false;
                expect(source.warnings.map(x => x.message)).to.eql([
                    "This Plex token can't read the server's play history (HTTP 403 for /status/sessions/history/all), usually because it isn't the server owner's token, so plays from Plex history won't be scrobbled. To scrobble them, use the owner's token and list your Plex user in usersAllow. To stop this warning, set scrobbleBacklog to false."
                ]);

                await source.onPollPostAuthCheck();
                await getBackloggedPlays(source);
                expect(source.warnings).to.have.lengthOf(1);

                fake.historyStatus = undefined;
                await source.onPollPostAuthCheck();
                expect(await getBackloggedPlays(source)).to.have.lengthOf(3);
                expect(source.warnings).to.be.empty;
                expect(updates.args.map(x => x[0] as {warnings?: unknown[]}).filter(x => x.warnings !== undefined).map(x => x.warnings!.length)).to.eql([1, 0]);
            });
        });

        it('keeps its state and retries on the next run when history fails for another reason', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: clone(fixture.dec4History), historyStatus: 500, historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(await getBackloggedPlays(source)).to.be.empty;

                fake.historyStatus = undefined;
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Summer Fling', "If You Don't Know by Now", 'Faster']);
            });
        });

        it('keeps its state when device filters are set and plex.tv fails', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: clone(fixture.dec4History), historyRequests: [], plexTvStatus: 503};
            await withPlex(fake, async () => {
                await using source = await createSource({devicesAllow: ['plexamp']});
                const warn = sinon.spy(source.logger, 'warn');
                expect(await getBackloggedPlays(source)).to.be.empty;
                expect(warn.args.map(x => x[0])).to.eql([
                    "Couldn't check Plex history for missed plays (Couldn't get device apps from plex.tv, which device filters require => Plex returned HTTP 503 for https://plex.tv/api/v2/devices). Live plays will still be scrobbled, and history will be checked again in 15 minutes."
                ]);

                fake.plexTvStatus = undefined;
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Summer Fling', "If You Don't Know by Now", 'Faster']);
            });
        });

        it('reads history afresh, and turns it back on, when polling starts again', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: clone(fixture.dec4History), historyStatus: 401, historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await createSource();
                source['buildLibraryInfo'] = async () => undefined;
                await getBackloggedPlays(source);

                expect(source.scheduler.existsById('reconcile')).to.be.false;

                fake.historyStatus = undefined;
                await source.onPollPostAuthCheck();
                expect(source.scheduler.existsById('reconcile')).to.be.true;
                expect(await getBackloggedPlays(source)).to.have.lengthOf(3);

                // plays from an interrupted start are returned again
                await source.onPollPostAuthCheck();
                expect(await getBackloggedPlays(source)).to.have.lengthOf(3);
            });
        });
    });

    describe('Item metadata', function () {

        it('caches responses, including missing items, but not failed requests', async function () {
            let requests = 0;
            let fail = true;
            await withRequestInterception([
                http.get(`${plexUrl}/library/metadata/:ratingKey`, ({params}) => {
                    requests++;
                    if(params.ratingKey === '18521' && fail) {
                        return HttpResponse.error();
                    }
                    const item = metadata[params.ratingKey as string];
                    return item === undefined ? HttpResponse.html('<html>404 Not Found</html>', {status: 404}) : HttpResponse.json({MediaContainer: {size: 1, Metadata: [item]}});
                }),
            ], async () => {
                await using source = await createSource();
                expect(await source.getMusicBrainzId('99999')).to.be.undefined;
                expect(await source.getMusicBrainzId('99999')).to.be.undefined;
                expect(requests).to.eq(1);

                expect(await source.getMusicBrainzId('18521')).to.be.undefined;
                fail = false;
                expect(await source.getMusicBrainzId('18521')).to.eq('85bace8d-c87f-44fa-9ec4-fa8716d278ab');
                expect(await source.getMusicBrainzId('18521')).to.eq('85bace8d-c87f-44fa-9ec4-fa8716d278ab');
                expect(requests).to.eq(3);
            })();
        });
    });

    describe('Polling', function () {

        it('keeps polling live sessions when history fails at startup', async function () {
            this.timeout(10000);
            for(const status of [401, 500]) {
                sharedDb = await transientDb();
                let sessionRequests = 0;
                await withRequestInterception([
                    http.get(`${plexUrl}/status/sessions`, () => {
                        sessionRequests++;
                        return HttpResponse.json({MediaContainer: {size: 0}});
                    }),
                    ...plexHandlers({history: [], historyStatus: status, historyRequests: []}),
                ], async () => {
                    await using source = await startDbSource(`test-poll-${status}-${Math.random()}`, {interval: 1});
                    source['buildLibraryInfo'] = async () => undefined;
                    await source.poll();
                    await sleep(1500);
                    expect(source.polling, `HTTP ${status}`).to.be.true;
                    expect(sessionRequests, `HTTP ${status}`).to.be.greaterThan(1);
                })();
            }
        });
    });

    describe('Through the discovery queue', function () {

        beforeEach(async function () {
            sharedDb = await transientDb();
        });

        it('discovers both plays of a back-to-back repeat, in one run or across runs', async function () {
            // Snowburn is 218.4 s long, entries are 218 s apart
            const first = entry('18517', 1793363678, {id: 165014});
            const second = entry('18517', 1793363896, {id: 165015});

            MockDate.set(dayjs('2026-10-30T13:00:00Z').toDate());
            await withPlex({history: [first, second], historyRequests: []}, async () => {
                await using source = await startDbSource(`test-db-${Math.random()}`);
                await source['processBacklog'](new AbortController().signal);
                expect((await processedPlays(source, 2)).map(x => x.state)).to.eql(['discovered', 'discovered']);
            });

            sharedDb = await transientDb();
            const fake: FakePlex = {history: [first], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await startDbSource(`test-db-${Math.random()}`);
                await source['processBacklog'](new AbortController().signal);
                await processedPlays(source, 1);
                fake.history.push(second);
                MockDate.set(dayjs('2026-10-30T13:15:00Z').toDate());
                await source['processBacklog'](new AbortController().signal, 'Reconcile');
                expect((await processedPlays(source, 2)).map(x => x.state)).to.eql(['discovered', 'discovered']);
            });
        });

        it('does not queue the history play of a saved live listen, with either live timestamp', async function () {
            for(const scrobbleTsSOC of [SCROBBLE_TS_SOC_END, undefined]) {
                sharedDb = await transientDb();
                MockDate.set(DEC4_NOW.toDate());
                await withPlex({history: [clone(fixture.dec4History[0])], historyRequests: []}, async () => {
                    await using source = await startDbSource(`test-db-${Math.random()}`);
                    const live = liveSummerFling();
                    live.meta.scrobbleTsSOC = scrobbleTsSOC;
                    await source.queuePlay([live]);
                    await processedPlays(source, 1);
                    await source['processBacklog'](new AbortController().signal);
                    await sleep(50);
                    expect((await processedPlays(source, 1)).map(x => x.state), `scrobbleTsSOC ${scrobbleTsSOC}`).to.eql(['discovered']);
                });
            }
        });

        it('marks a history play duplicate of a saved live play by another user name as duped, since the play matcher still runs', async function () {
            sharedDb = await transientDb();
            MockDate.set(DEC4_NOW.toDate());
            await withPlex({history: [clone(fixture.dec4History[0])], historyRequests: []}, async () => {
                await using source = await startDbSource(`test-db-${Math.random()}`);
                const live = liveSummerFling();
                live.meta.user = 'Someone Else';
                await source.queuePlay([live]);
                await processedPlays(source, 1);
                await source['processBacklog'](new AbortController().signal);
                expect((await processedPlays(source, 2)).map(x => x.state)).to.eql(['discovered', 'duped']);
            });
        });
    });

    describe('Live plays', function () {

        it('holds an entry while a player has the track, then skips it when live tracking discovered the listen', async function () {
            // Summer Fling: Plex adds the entry at 18:13:57 (~51%), then the listener pauses for 20 minutes
            const start = dayjs('2026-12-04T18:11:54Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                await livePolls(source, fake, start, start.add(156, 's'), (t) => [session('17768', t.diff(start, 's'))]);
                await livePolls(source, fake, start.add(160, 's'), dayjs('2026-12-04T18:20:00Z'), () => [session('17768', 156, 'paused')]);

                fake.history.push(clone(fixture.dec4History[0]));
                expect(await getBackloggedPlays(source)).to.be.empty;

                await livePolls(source, fake, dayjs('2026-12-04T18:20:05Z'), dayjs('2026-12-04T18:34:30Z'), () => [session('17768', 156, 'paused')], 30);
                const resumed = dayjs('2026-12-04T18:34:35Z');
                await livePolls(source, fake, resumed, resumed.add(85, 's'), (t) => [session('17768', 156 + t.diff(resumed, 's'))]);
                const discovered = await livePolls(source, fake, resumed.add(90, 's'), resumed.add(240, 's'), () => []);
                expect(trackNames(discovered)).to.eql(['Summer Fling']);

                expect(await getBackloggedPlays(source)).to.be.empty;
                expect(await source.playRepo.findPlays({})).to.have.lengthOf(1);
            });
        });

        it("holds and skips the owner's entry of a listen live tracking has as the Local User", async function () {
            // Plex files the Local User's play of "Point A" (98.6 s) under the owner's account in history, 20 s after it started
            const start = dayjs('2026-12-05T21:31:19Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                await livePolls(source, fake, start, start.add(25, 's'), (t) => [localUserSession('16126', t.diff(start, 's'))]);
                fake.history.push(entry('16126', dayjs('2026-12-05T21:31:39Z'), {id: 169390, accountID: 1, deviceID: 423}));
                expect(await getBackloggedPlays(source)).to.be.empty;

                await livePolls(source, fake, start.add(30, 's'), start.add(98, 's'), (t) => [localUserSession('16126', t.diff(start, 's'))]);
                const discovered = await livePolls(source, fake, start.add(103, 's'), start.add(250, 's'), () => []);
                expect(discovered.map(x => [x.data.track?.name, x.meta.user])).to.eql([['Point A', LOCAL_USER]]);

                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('skips the end entry of a long track tracked live past the threshold, then finished offline', async function () {
            // "#04 [glacial meadow]" is 1,791.75 s long: tracked live for 4.5 minutes, then Plexamp finished it offline
            const start = dayjs('2026-12-04T18:00:00Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                expect(trackNames(await playLive(source, fake, '6312', start, 270))).to.eql(['#04 [glacial meadow]']);
                fake.history.push(entry('6312', start.add(1792, 's')));
                // a back-to-back repeat finished offline is a new listen
                fake.history.push(entry('6312', start.add(1792 * 2, 's')));
                MockDate.set(start.add(2, 'hour').toDate());
                const plays = await getBackloggedPlays(source);
                expect(plays.map(x => x.data.playDate?.unix())).to.eql([start.add(1792 * 2, 's').unix()]);
            });
        });

        it('skips the end entry of a listen finished offline after a short pause', async function () {
            // Snowburn (218.4 s) tracked live past 50%, then finished offline after a 40 s pause
            const start = dayjs('2026-12-04T18:00:00Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                expect(await playLive(source, fake, '18517', start, 150)).to.have.lengthOf(1);
                fake.history.push(entry('18517', start.add(218 + 40, 's')));
                MockDate.set(start.add(1, 'hour').toDate());
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('uses the entry of a listen live tracking dropped (#409)', async function () {
            // If You Don't Know by Now was tracked live for a minute before Plexamp went offline and finished it
            const start = dayjs('2026-12-04T18:16:00Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                expect(await playLive(source, fake, '18518', start, 60)).to.be.empty;
                fake.history.push(clone(fixture.dec4History[1]));
                MockDate.set(dayjs('2026-12-04T18:35:00Z').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(["If You Don't Know by Now"]);
            });
        });

        it('skips the entry of a live listen when the entry has another album and artist', async function () {
            // Lifeline by A. G. Cook, filed under a missing item, and under another release with the album artist
            for(const overrides of [
                {ratingKey: '99999', parentTitle: 'PC Music, Vol. 3', grandparentTitle: 'PC Music'},
                {parentTitle: 'Some Other Compilation', grandparentTitle: 'Various Artists'},
            ]) {
                const start = dayjs('2026-12-04T18:11:54Z');
                const fake: FakePlex = {history: [], historyRequests: []};
                await withPlex(fake, async () => {
                    MockDate.set(start.toDate());
                    await using source = await createSource();
                    expect(trackNames(await playLive(source, fake, '5375', start, 246))).to.eql(['Lifeline']);
                    fake.history.push(entry('5375', start.add(123, 's'), overrides));
                    MockDate.set(start.add(1, 'hour').toDate());
                    expect(await getBackloggedPlays(source), JSON.stringify(overrides)).to.be.empty;
                });
            }
        });

        it('keeps a back-to-back repeat finished offline after a live listen', async function () {
            // repeats of Snowburn (218.4 s) and Pest (274.9 s) end 0.97 to 1 x duration after the previous listen ended
            for(const [ratingKey, gap] of [['18517', 218], ['18447', 267]] as [string, number][]) {
                const duration = metadata[ratingKey].duration! / 1000;
                const start = dayjs('2026-12-04T18:00:00Z');
                const fake: FakePlex = {history: [], historyRequests: []};
                await withPlex(fake, async () => {
                    MockDate.set(start.toDate());
                    await using source = await createSource();
                    expect(await playLive(source, fake, ratingKey, start, duration)).to.have.lengthOf(1);
                    // the live listen's own entry at ~50%, and the repeat's end entry
                    fake.history.push(entry(ratingKey, start.add(Math.round(duration / 2), 's')));
                    fake.history.push(entry(ratingKey, start.add(Math.round(duration) + gap, 's')));
                    MockDate.set(start.add(1, 'hour').toDate());
                    const plays = await getBackloggedPlays(source);
                    expect(plays.map(x => x.data.playDate?.unix()), ratingKey).to.eql([start.add(Math.round(duration) + gap, 's').unix()]);
                });
            }
        });

        it('skips an entry covered by a saved live play whose title a transform changed', async function () {
            MockDate.set(DEC4_NOW.toDate());
            await withPlex({history: [clone(fixture.dec4History[0])], historyRequests: []}, async () => {
                await using source = await createSource({}, {playTransform: {preCompare: {type: 'user', title: [{search: 'Summer Fling', replace: 'Summer Fling (Live)'}]}}});
                await source.buildTransformRules();
                await source.startDiscoveryQueue();
                await source.queuePlay([liveSummerFling()]);
                expect(trackNames((await processedPlays(source, 1)).map(x => x.play))).to.eql(['Summer Fling (Live)']);
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('skips an entry covered by a live play that is discovered but not saved yet', async function () {
            const start = dayjs('2026-12-04T18:00:00Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                source.queuePlay = async () => [];
                expect(await playLive(source, fake, '18521', start, 208)).to.have.lengthOf(1);
                expect(await source.playRepo.findPlays({})).to.be.empty;
                fake.history.push(entry('18521', start.add(105, 's')));
                MockDate.set(start.add(1, 'hour').toDate());
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('skips an entry covered by a live play that player cleanup discovered, before it is saved', async function () {
            const start = dayjs('2026-12-04T18:00:00Z');
            const fake: FakePlex = {history: [], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(start.toDate());
                await using source = await createSource();
                source.queuePlay = async () => [];
                await livePolls(source, fake, start, start.add(150, 's'), (t) => [session('18517', t.diff(start, 's'))]);
                // polling stopped, so only the cleanup task lets time pass for the player
                const discovered: PlayObject[] = [];
                for(const seconds of [170, 200, 260]) {
                    MockDate.set(start.add(seconds, 's').toDate());
                    for(const key of [...source.players.keys()]) {
                        discovered.push(...await source['tickPlayer'](key));
                    }
                }
                expect(trackNames(discovered)).to.eql(['Snowburn']);
                fake.history.push(entry('18517', start.add(109, 's')));
                MockDate.set(start.add(1, 'hour').toDate());
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('waits for a live update in progress before deciding', async function () {
            const fake: FakePlex = {history: [entry('18521', DEC4_NOW.subtract(1, 'hour'))], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(DEC4_NOW.toDate());
                await using source = await createSource();
                await livePoll(source, fake, DEC4_NOW, []);
                const update = Promise.withResolvers<void>();
                source.liveUpdates.add(update.promise);
                let done = false;
                const read = getBackloggedPlays(source).then((plays) => { done = true; return plays; });
                await sleep(50);
                expect(done).to.be.false;
                source.liveUpdates.delete(update.promise);
                update.resolve();
                expect(trackNames(await read)).to.eql(['Roses']);
            });
        });
    });

    describe('Track lookups', function () {

        it('collapses the ~50% and end entries of a track found by library search', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const at = DEC4_NOW.subtract(1, 'hour');
            const lifeline = {title: 'Lifeline', parentTitle: 'PC Music, Vol. 3', grandparentTitle: 'PC Music'};
            await withPlex({history: [entry('99999', at, lifeline), entry('99999', at.add(100, 's'), lifeline)], historyRequests: []}, async () => {
                await using source = await createSource();
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Lifeline']);
            });
        });

        it('holds an entry while its track lookup fails, then uses the track', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('5375', DEC4_NOW.subtract(1, 'hour'))], historyRequests: [], lookupsFail: true};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(await getBackloggedPlays(source)).to.be.empty;

                fake.lookupsFail = false;
                MockDate.set(DEC4_NOW.add(15, 'minute').toDate());
                const plays = await getBackloggedPlays(source);
                expect(plays.map(x => creditsToNames(x.data.artists))).to.eql([['A. G. Cook']]);
                expect(plays[0].data.duration).to.be.closeTo(246.466, 0.001);
            });
        });

        it("uses the entry's own fields once its track lookup has failed for 24 hours", async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('5375', DEC4_NOW.subtract(1, 'hour'))], historyRequests: [], lookupsFail: true};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(await getBackloggedPlays(source)).to.be.empty;
                MockDate.set(DEC4_NOW.add(23, 'hour').toDate());
                expect(await getBackloggedPlays(source)).to.be.empty;
                MockDate.set(DEC4_NOW.add(24, 'hour').toDate());
                const plays = await getBackloggedPlays(source);
                expect(plays.map(x => creditsToNames(x.data.artists))).to.eql([['PC Music']]);
                expect(plays[0].data.duration).to.be.undefined;
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('keeps counting the 24 hours across a polling restart', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('5375', DEC4_NOW.subtract(1, 'hour'))], historyRequests: [], lookupsFail: true};
            await withPlex(fake, async () => {
                await using source = await createSource();
                expect(await getBackloggedPlays(source)).to.be.empty;
                MockDate.set(DEC4_NOW.add(12, 'hour').toDate());
                await source.onPollPostAuthCheck();
                await livePoll(source, fake, DEC4_NOW.add(12, 'hour'), []);
                expect(await getBackloggedPlays(source)).to.be.empty;
                MockDate.set(DEC4_NOW.add(24, 'hour').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Lifeline']);
            });
        });

        it('holds an entry when Plex returns a server error for its item', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('5375', DEC4_NOW.subtract(1, 'hour'))], historyRequests: []};
            let status = 503;
            await withRequestInterception([
                http.get(`${plexUrl}/library/metadata/:ratingKey`, () => new HttpResponse(null, {status})),
                ...plexHandlers(fake),
            ], async () => {
                await using source = await createSource();
                expect(await getBackloggedPlays(source)).to.be.empty;
                status = 404;
                MockDate.set(DEC4_NOW.add(15, 'minute').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Lifeline']);
            })();
        });
    });

    describe('Checking again at polling start', function () {

        // a source that existed before these tests' plays
        const ADDED_AT = DEC4_NOW.subtract(30, 'day');
        const TWO_DAYS = 2 * 24 * 60 * 60;

        beforeEach(async function () {
            sharedDb = await transientDb();
        });

        it('checks the past 7 days at the first start of a source that has been active before', async function () {
            // upgrading: Summer Fling was played 3 days ago, before multi-scrobbler read history
            MockDate.set(DEC4_NOW.add(3, 'day').toDate());
            const fake: FakePlex = {history: [clone(fixture.dec4History[0]), entry('18521', DEC4_NOW.add(3, 'day').subtract(1, 'hour'))], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await restart(`test-db-${Math.random()}`, {lastActiveAt: DEC4_NOW.add(3, 'day').subtract(10, 'minute'), addedAt: ADDED_AT});
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Summer Fling', 'Roses']);
            });
        });

        it('scrobbles a play uploaded while multi-scrobbler was down, when every earlier entry was covered by live plays', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Math.random()}`;
            const fake: FakePlex = {history: [clone(fixture.dec4History[0])], historyRequests: []};
            await withPlex(fake, async () => {
                const first = await restart(id, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT});
                await first.queuePlay([liveSummerFling()]);
                await processedPlays(first, 1);
                expect(await getBackloggedPlays(first)).to.be.empty;
                await first.destroy();

                // the phone reconnects while multi-scrobbler is down, and uploads a play made offline 2 days ago
                fake.history.push(entry('18521', DEC4_NOW.subtract(2, 'day')));
                MockDate.set(DEC4_NOW.add(30, 'minute').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW});
                expect(trackNames(await getBackloggedPlays(second))).to.eql(['Roses']);
            });
        });

        it('does not scrobble again a listen whose live play retention deleted', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Math.random()}`;
            const options = {retention: {deleteAfter: TWO_DAYS}};
            const fake: FakePlex = {history: [clone(fixture.dec4History[0])], historyRequests: []};
            await withPlex(fake, async () => {
                const first = await restart(id, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT, options});
                await first.queuePlay([liveSummerFling()]);
                await processedPlays(first, 1);
                expect(await getBackloggedPlays(first)).to.be.empty;
                await first.destroy();

                MockDate.set(DEC4_NOW.add(3, 'day').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW.add(3, 'day').subtract(10, 'minute'), options});
                await second.retentionCleanup();
                expect(await second.playRepo.findPlays({})).to.be.empty;
                expect(await getBackloggedPlays(second)).to.be.empty;
            });
        });

        it('with a retention shorter than 7 days, scrobbles only plays from that far back, on every check', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const fake: FakePlex = {history: [entry('18518', DEC4_NOW.subtract(3, 'day')), entry('18521', DEC4_NOW.subtract(1, 'day'))], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await restart(`test-db-${Math.random()}`, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT, options: {retention: {deleteAfter: TWO_DAYS}}});
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);

                // Plexamp uploads plays made offline 4 days and 1 day ago
                fake.history.push(entry('18260', DEC4_NOW.subtract(4, 'day')), entry('5375', DEC4_NOW.subtract(1, 'day').add(1, 'hour')));
                MockDate.set(DEC4_NOW.add(15, 'minute').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Lifeline']);
            });
        });

        it('does not scrobble a copy, arriving after a restart, of a listen whose play retention deleted', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Math.random()}`;
            const options = {retention: {deleteAfter: TWO_DAYS}};
            const viewedAt = DEC4_NOW.subtract(1, 'hour');
            const fake: FakePlex = {history: [entry('5375', viewedAt, {id: 300001})], historyRequests: []};
            await withPlex(fake, async () => {
                const first = await restart(id, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT, options});
                await first['processBacklog'](new AbortController().signal);
                await processedPlays(first, 1);
                await first.destroy();

                MockDate.set(DEC4_NOW.add(3, 'day').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW.add(3, 'day').subtract(10, 'minute'), options});
                await second.retentionCleanup();
                expect(await second.playRepo.findPlays({})).to.be.empty;
                expect(await getBackloggedPlays(second)).to.be.empty;

                // Plexamp uploads an identical copy of the listen
                fake.history.push(entry('5375', viewedAt, {id: 300050}));
                MockDate.set(DEC4_NOW.add(3, 'day').add(15, 'minute').toDate());
                expect(await getBackloggedPlays(second)).to.be.empty;
            });
        });

        it('does not scrobble the entry of a listen whose other entry is older than retention keeps plays', async function () {
            MockDate.set(DEC4_NOW.toDate());
            // Lifeline is 246 s long. Its ~50% entry is just older than the 2-day retention less its 1-hour margin, its end entry just newer.
            const bound = DEC4_NOW.subtract(TWO_DAYS, 's').add(1, 'hour');
            const fake: FakePlex = {history: [entry('5375', bound.subtract(60, 's')), entry('5375', bound.add(60, 's'))], historyRequests: []};
            await withPlex(fake, async () => {
                await using source = await restart(`test-db-${Math.random()}`, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT, options: {retention: {deleteAfter: TWO_DAYS}}});
                expect(await getBackloggedPlays(source)).to.be.empty;
            });
        });

        it('does not scrobble again the entries handled before a restart', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Math.random()}`;
            // Summer Fling is tracked live, If You Don't Know by Now is queued from history, the two Faster entries collapse, and the guest's play is filtered
            const history = [...clone(fixture.dec4History), entry('18518', DEC4_NOW.subtract(3, 'hour'), {accountID: 2})];
            await withPlex({history, historyRequests: []}, async () => {
                const first = await restart(id, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT});
                await first.queuePlay([liveSummerFling()]);
                await processedPlays(first, 1);
                await first['processBacklog'](new AbortController().signal);
                expect(trackNames((await processedPlays(first, 3)).map(x => x.play))).to.have.members(['Summer Fling', "If You Don't Know by Now", 'Faster']);
                await first.destroy();

                MockDate.set(DEC4_NOW.add(1, 'day').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW});
                const searches = sinon.spy(second.api, 'searchLibraryTracks');
                const lookups = sinon.spy(second.api, 'getItemMetadata');
                expect(await getBackloggedPlays(second)).to.be.empty;
                // entries that saved plays cover are skipped before their tracks are looked up
                expect(lookups.callCount + searches.callCount).to.eq(0);
                await second['processBacklog'](new AbortController().signal);
                await sleep(50);
                expect(await second.playRepo.findPlays({})).to.have.lengthOf(3);
            });
        });

        it('checks again an entry that was held when multi-scrobbler stopped', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Math.random()}`;
            // Roses may still be playing at the first run, so it is held while Faster, added later, is queued
            const roses = entry('18521', DEC4_NOW.subtract(60, 's'));
            const faster = entry('18260', DEC4_NOW.subtract(1, 'hour'));
            const fake: FakePlex = {history: [roses, faster], historyRequests: []};
            await withPlex(fake, async () => {
                const first = await restart(id, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: ADDED_AT});
                await first['processBacklog'](new AbortController().signal);
                expect(trackNames((await processedPlays(first, 1)).map(x => x.play))).to.eql(['Faster']);
                await first.destroy();

                MockDate.set(DEC4_NOW.add(10, 'minute').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW});
                expect(trackNames(await getBackloggedPlays(second))).to.eql(['Roses']);
            });
        });

        it('for a new source, scrobbles an entry its first read held, although played before the source was added', async function () {
            // Roses (208 s) started 150 s before the source was added, and Plex wrote its ~50% entry 45 s before
            const start = DEC4_NOW.subtract(150, 's');
            const fake: FakePlex = {history: [entry('18521', start.add(105, 's'))], historyRequests: []};
            await withPlex(fake, async () => {
                MockDate.set(DEC4_NOW.toDate());
                await using source = await restart(`test-db-${Math.random()}`);
                await livePolls(source, fake, DEC4_NOW, DEC4_NOW.add(10, 's'), (t) => [session('18521', t.diff(start, 's'))]);
                expect(await getBackloggedPlays(source)).to.be.empty;
                // live tracking sees only the last 58 s, which doesn't meet the threshold
                await livePolls(source, fake, DEC4_NOW.add(15, 's'), start.add(208, 's'), (t) => [session('18521', t.diff(start, 's'))]);
                expect(await livePolls(source, fake, start.add(213, 's'), start.add(900, 's'), () => [], 15)).to.be.empty;

                MockDate.set(DEC4_NOW.add(16, 'minute').toDate());
                expect(trackNames(await getBackloggedPlays(source))).to.eql(['Roses']);
            });
        });

        it('for a new source, scrobbles only the newest plays, and later starts leave out plays from before it was added', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Math.random()}`;
            const fake: FakePlex = {history: [entry('17768', DEC4_NOW.subtract(3, 'hour')), entry('18518', DEC4_NOW.subtract(2, 'hour')), entry('18521', DEC4_NOW.subtract(1, 'hour'))], historyRequests: []};
            await withPlex(fake, async () => {
                const first = await restart(id);
                const plays = await getBackloggedPlays(first, 1);
                expect(trackNames(plays)).to.eql(['Roses']);
                await first.queuePlay(plays);
                await processedPlays(first, 1);
                await first.destroy();

                // a play made offline before the source was added, and a play after it
                fake.history.push(entry('18260', DEC4_NOW.subtract(4, 'hour')), entry('17768', DEC4_NOW.add(20, 'minute')));
                MockDate.set(DEC4_NOW.add(1, 'hour').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW});
                expect(trackNames(await getBackloggedPlays(second, 1))).to.eql(['Summer Fling']);
            });
        });
    });

    describe('Client scrobble history', function () {

        it('does not treat the second play of a back-to-back repeat as already scrobbled', async function () {
            MockDate.set(dayjs('2026-10-30T13:00:00Z').toDate());
            const history = [entry('18517', 1793363678, {id: 165014}), entry('18517', 1793363896, {id: 165015})];
            await withPlex({history, historyRequests: []}, async () => {
                await using source = await createSource();
                const [first, second] = await getBackloggedPlays(source);
                await using scrobbler = new TestScrobbler();
                await scrobbler.initialize();
                // the client's own record of the first scrobble, and the scrobble as its service returns it
                await scrobbler.addScrobbled([first]);
                scrobbler.testRecentScrobbles = [generatePlay({track: nameToCredit('Snowburn'), artists: namesToCredits(['After']), album: nameToCredit('Fell Asleep in the Sun'), duration: 218, playDate: first.data.playDateCompleted})];

                expect((await scrobbler.alreadyScrobbled(first))[0]).to.be.true;
                expect((await scrobbler.alreadyScrobbled(second))[0]).to.be.false;
            });
        });
    });

    describe('Identical copies after a restart', function () {

        beforeEach(async function () {
            sharedDb = await transientDb();
        });

        it('does not queue an identical copy of a play that duplicated a live play', async function () {
            MockDate.set(DEC4_NOW.toDate());
            const id = `test-db-${Date.now()}-${Math.random()}`;
            const fake: FakePlex = {history: [summerFling(169228)], historyRequests: []};
            await withPlex(fake, async () => {
                const first = await restart(id, {lastActiveAt: DEC4_NOW.subtract(1, 'hour'), addedAt: DEC4_NOW.subtract(30, 'day')});
                const live = liveSummerFling();
                live.meta.user = 'Someone Else';
                await first.queuePlay([live]);
                await processedPlays(first, 1);
                await first['processBacklog'](new AbortController().signal);
                expect((await processedPlays(first, 2)).map(x => x.state).sort()).to.eql(['discovered', 'duped']);
                await first.destroy();

                fake.history = [summerFling(169500)];
                MockDate.set(DEC4_NOW.add(1, 'day').toDate());
                await using second = await restart(id, {lastActiveAt: DEC4_NOW});
                expect(await getBackloggedPlays(second)).to.be.empty;
            });
        });
    });
});

describe('Plex History Reconcile Task', function () {

    beforeEach(function () {
        // initTasks also adds the heartbeat task, which runs immediately and would call Plex
        sinon.stub(PlexApiSource.prototype as any, 'heartbeatTask').resolves(true);
    });

    afterEach(function () {
        sinon.restore();
    });

    it('checks history every 15 minutes by default', async function () {
        await using source = new DbPlexSource(...sourceArgs(`test-${Math.random()}`, {}, {}));
        source.initTasks();
        const job = source.scheduler.getById('reconcile') as SimpleIntervalJob;
        expect((job as any).schedule).to.deep.equal({minutes: 15, runImmediately: false});

        const processBacklog = sinon.stub(source as any, 'processBacklog').resolves();
        sinon.stub(source, 'isReady').returns(true);
        await (job as any).task.executeAsync();
        expect(processBacklog.firstCall.args[1]).to.eq('Reconcile');
    });

    it('does not check history on an interval when scrobbleBacklog is false', async function () {
        await withPlex({history: [], historyRequests: []}, async () => {
            await using source = await createSource({}, {scrobbleBacklog: false});
            source.initTasks();
            expect(source.scheduler.existsById('reconcile')).to.be.false;
        });
    });
});

describe('Plex History Config', function () {

    it('parses PLEX_SCROBBLE_BACKLOG from ENV', function () {
        const parsed = envSchemas.toConfig(envSchemas.env.parse({PLEX_URL: plexUrl, PLEX_TOKEN: '1234', PLEX_SCROBBLE_BACKLOG: 'false'}));
        expect(parsed.options?.scrobbleBacklog).to.be.false;
    });
});
