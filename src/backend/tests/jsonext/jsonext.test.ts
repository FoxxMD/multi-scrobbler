import { loggerTest } from "@foxxmd/logging";
import chai, { expect } from 'chai';
import asPromised from 'chai-as-promised';
import { http, HttpResponse, delay } from "msw";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cacheable } from "cacheable";
import { describe, it } from 'mocha';
import { initMemoryCache } from "../../common/Cache.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { mbMeta, nameToCredit } from "../../../core/MusicMetadata.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import JsonExtTransformer, { applyCredit, applyCredits, resolveField } from "../../common/transforms/jsonext/JsonExtTransformer.ts";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as z from "zod";
import { projectRootDir } from "../../common/infrastructure/Atomic.ts";
import { toPublicPlay } from "../../../core/PlaySchema.ts";
import { jsonExtErrorSchema, jsonExtRequestSchema, jsonExtResponseSchema, type JsonExtTransformerConfig } from "../../common/transforms/jsonext/JsonExtTransformerUtil.ts";
import { stageSchema } from "../../common/transforms/stageSchemas.ts";
import { SkipTransformStageError, StageTransformError } from "../../common/errors/MSErrors.ts";
import { findCauseByReference } from "../../utils/ErrorUtils.ts";
import { withRequestInterception, withUnhandledLogging } from "../utils/networking.ts";

chai.use(asPromised);

const memorycache = () => new Cacheable({ primary: initMemoryCache({ ttl: '1ms' }) });
const ENDPOINT = 'http://localhost:6006/ms';
const HEALTH = 'http://localhost:6006/health';
const component = { uid: 'lfm1', type: 'lastfm', mode: 'source', dbId: 5 } as const;

const create = async (data: Partial<JsonExtTransformerConfig['data']> = {}, defaults?: JsonExtTransformerConfig['defaults']) => {
    const t = new JsonExtTransformer({ type: 'json-ext', name: 'test', data: { endpoint: ENDPOINT, ...data }, defaults }, { logger: loggerTest, cache: memorycache() });
    const warnings: string[] = [];
    const warn = t.logger.warn.bind(t.logger);
    t.logger.warn = ((...args: any[]) => { warnings.push(String(args[0]?.message ?? args[0])); return (warn as any)(...args); }) as any;
    await t.initialize();
    return { t, warnings };
};

const run = async (t: JsonExtTransformer, stage: object, play: PlayObject) => t.handle(t.parseConfig({ type: 'json-ext', ...stage }), play, { useCachedResult: false, component });

const ALL = { name: true, meta: true, art: true };

describe('JSON External Transformer', function () {

    describe('Applying responses', function () {

        it('resolveField', function () {
            expect(resolveField('a', 'partial')).eql({ op: 'set', value: 'a' });
            expect(resolveField(null, 'partial')).eql({ op: 'delete' });
            expect(resolveField(undefined, 'partial')).eql({ op: 'keep' });
            expect(resolveField(undefined, 'full')).eql({ op: 'delete' });
            expect(resolveField(null, 'full')).eql({ op: 'delete' });
        });

        describe('applyCredit', function () {
            const existing = nameToCredit('Old', mbMeta('mb1', 'recording'));
            existing.image = 'old.png';

            it('sets name, meta, art', function () {
                const r = { name: 'New', image: 'new.png', metadata: [mbMeta('mb2', 'recording')!] };
                expect(applyCredit(existing, r, ALL, 'partial')).eql({ name: 'New', image: 'new.png', metadata: r.metadata });
            });
            it('partial keeps missing, full removes them', function () {
                expect(applyCredit(existing, { image: 'new.png' }, ALL, 'partial')).eql({ name: 'Old', image: 'new.png', metadata: existing.metadata });
                expect(applyCredit(existing, { name: 'Old' }, ALL, 'partial')).eql(existing);
                expect(applyCredit(existing, { name: 'New' }, ALL, 'full')).eql({ name: 'New' });
            });
            it('drops ids on a rename that does not include metadata, even with meta enabled', function () {
                expect(applyCredit(existing, { name: 'New' }, ALL, 'partial')).eql({ name: 'New', image: 'old.png' });
                const metadata = mbMeta('mb2', 'recording') ? [mbMeta('mb2', 'recording')!] : undefined;
                expect(applyCredit(existing, { name: 'New', metadata }, ALL, 'partial')).eql({ name: 'New', image: 'old.png', metadata });
            });
            it('rejects a blank name', function () {
                expect(() => applyCredit(existing, { name: ' ' }, ALL, 'partial')).to.throw('blank');
            });
            it('null removes a part', function () {
                expect(applyCredit(existing, { image: null, metadata: null }, ALL, 'partial')).eql({ name: 'Old' });
            });
            it('missing or null name removes the credit when name is enabled', function () {
                expect(applyCredit(existing, { name: null }, ALL, 'partial')).is.undefined;
                expect(applyCredit(existing, undefined, ALL, 'full')).is.undefined;
                expect(applyCredit(existing, null, ALL, 'partial')).is.undefined;
            });
            it('null parent nulls every child', function () {
                expect(applyCredit(existing, null, { name: false, meta: true, art: true }, 'partial')).eql({ name: 'Old' });
            });
            it('does nothing for disabled rules', function () {
                const r = { name: 'New', image: 'new.png', metadata: [mbMeta('mb2', 'recording')!] };
                expect(applyCredit(existing, r, { name: false, meta: false, art: false }, 'full')).eql(existing);
            });
            it('drops ids of a renamed credit when meta is off, keeps image', function () {
                expect(applyCredit(existing, { name: 'New' }, { name: true, meta: false, art: false }, 'partial')).eql({ name: 'New', image: 'old.png' });
            });
            it('has nothing to attach meta to without a credit', function () {
                expect(applyCredit(undefined, { image: 'x' }, { name: false, meta: true, art: true }, 'partial')).is.undefined;
                expect(applyCredit(undefined, { name: 'New' }, ALL, 'partial')).eql({ name: 'New' });
            });
        });

        describe('applyCredits', function () {
            const existing = [nameToCredit('A', mbMeta('a', 'artist')), nameToCredit('B', mbMeta('b', 'artist'))];

            it('replaces list in response order, keeping base for same names', function () {
                const res = applyCredits(existing, [{ name: 'B' }, { name: 'C', image: 'c.png', metadata: [mbMeta('c', 'artist')!] }], ALL, 'partial');
                expect(res).eql([existing[1], { name: 'C', image: 'c.png', metadata: [mbMeta('c', 'artist')!] }]);
            });
            it('only uses allowed parts for new credits', function () {
                const res = applyCredits(existing, [{ name: 'C', image: 'c.png', metadata: [mbMeta('c', 'artist')!] }], { name: true, meta: false, art: false }, 'partial');
                expect(res).eql([{ name: 'C' }]);
            });
            it('removes on null, and on missing in full', function () {
                expect(applyCredits(existing, null, ALL, 'partial')).is.undefined;
                expect(applyCredits(existing, undefined, ALL, 'full')).is.undefined;
                expect(applyCredits(existing, undefined, ALL, 'partial')).eql(existing);
            });
            it('throws if a listed credit has no name', function () {
                expect(() => applyCredits(existing, [{ image: 'x' }], ALL, 'partial')).to.throw();
                expect(() => applyCredits(existing, [{ name: null }], ALL, 'partial')).to.throw();
            });
            it('applies meta/art by index when name is off', function () {
                const res = applyCredits(existing, [{ name: 'ignored', image: 'a.png' }], { name: false, meta: false, art: true }, 'partial');
                expect(res).eql([{ ...existing[0], image: 'a.png' }, existing[1]]);
                expect(applyCredits(undefined, [{ image: 'a.png' }], { name: false, meta: true, art: true }, 'partial')).is.undefined;
            });
            it('null nulls meta/art of every credit when name is off', function () {
                expect(applyCredits(existing, null, { name: false, meta: true, art: true }, 'partial')).eql([{ name: 'A' }, { name: 'B' }]);
            });
        });
    });

    describe('Endpoint errors', function () {

        const chain = (e: unknown) => {
            const res: string[] = [];
            for (let c = e as Error | undefined; c !== undefined; c = c.cause as Error | undefined) {
                res.push(c.message);
            }
            return res;
        };

        const respond = async (body: string, status = 500) => {
            const { t } = await create();
            let error: unknown;
            await withRequestInterception([http.post(ENDPOINT, () => new HttpResponse(body, { status }))], async () => {
                error = await run(t, {}, generatePlay()).then(() => undefined).catch((e) => e);
            })();
            // drop the outer 'Could not fetch transformer data'
            return chain(error).slice(1);
        };
        const HINT = 'The endpoint responded with a 500 error';

        it('reads the message and reason shape', async function () {
            expect(await respond(JSON.stringify({ error: { message: 'a', reason: 'b' } }))).eql([HINT, 'Response error: a => caused by: b']);
            expect((await respond(JSON.stringify({ error: { message: 'a' } })))[1]).eq('Response error: a');
        });

        it('rebuilds an error chain, up to 5 levels', async function () {
            expect(await respond(JSON.stringify({ message: 'a', cause: { message: 'b' } }))).eql([HINT, 'a', 'b']);
            let deep: object = { message: '7' };
            for (let i = 6; i > 0; i--) {
                deep = { message: `${i}`, cause: deep };
            }
            expect(await respond(JSON.stringify(deep))).eql([HINT, '1', '2', '3', '4', '5']);
        });

        it('gives every error a stack that names it, for the logs', async function () {
            const { t } = await create();
            await withRequestInterception([http.post(ENDPOINT, () => HttpResponse.json({ name: 'A', message: 'a', cause: { message: 'b' } }, { status: 500 }))], async () => {
                const e = await run(t, {}, generatePlay()).then(() => undefined).catch((err) => err);
                const [hint, a, b] = [e.cause, e.cause.cause, e.cause.cause.cause];
                expect(a.stack).eq('A: a');
                expect(b.stack).eq('EndpointError: b');
                expect(hint.stack).match(/^EndpointError: The endpoint responded/);
            })();
        });

        it('does not let a response choose the error class', async function () {
            const { t } = await create();
            await withRequestInterception([http.post(ENDPOINT, () => HttpResponse.json({ name: 'Skip Transform Stage', message: 'a' }, { status: 500 }))], async () => {
                const e = await run(t, {}, generatePlay()).then(() => undefined).catch((err) => err);
                expect(findCauseByReference(e, SkipTransformStageError)).is.undefined;
            })();
        });

        it('falls back to truncated text', async function () {
            expect(await respond('{"error":"a test"}')).eql([HINT, 'Response text: {"error":"a test"}']);
            expect((await respond('x'.repeat(300)))[1]).eq(`Response text: ${'x'.repeat(200)}...`);
        });

        it('only adds the status hint without a body', async function () {
            expect((await respond(''))[0]).eq(HINT);
        });

        it('describes network errors and timeouts', async function () {
            const { t } = await create({ timeout: 20 });
            await withRequestInterception([http.post(ENDPOINT, () => HttpResponse.error())], async () => {
                const e = await run(t, {}, generatePlay()).then(() => undefined).catch((err) => err);
                expect(chain(e)[1]).match(/endpoint/);
            })();
            await withRequestInterception([http.post(ENDPOINT, async () => { await delay(200); return HttpResponse.json({}); })], async () => {
                const e = await run(t, {}, generatePlay()).then(() => undefined).catch((err) => err);
                expect(chain(e)[1]).eq('Timed out waiting for the endpoint to respond');
            })();
        });
    });

    describe('Stage config', function () {
        it('parses through stage schema', function () {
            const res = stageSchema.parse({ type: 'json-ext', responseType: 'full', config: { a: 1 }, art: false });
            expect(res.type).eq('json-ext');
        });

        it('Stage wins over defaults, config is merged', async function () {
            const { t } = await create({}, { responseType: 'full', config: { a: 1, b: 2 } });
            const stage = t.parseConfig({ type: 'json-ext', responseType: 'partial', config: { b: 3 } });
            expect(stage).deep.include({ responseType: 'partial', cacheComponentId: false, config: { a: 1, b: 3 } });
            expect(t.parseConfig({ type: 'json-ext' })).deep.include({ responseType: 'full' });
            expect(t.cacheByComponent(t.parseConfig({ type: 'json-ext', cacheComponentId: true }))).is.true;
        });
    });

    describe('Requests', function () {
        withUnhandledLogging({ loopback: true });

        it('sends the play and requestMeta, with headers', async function () {
            let body: any, auth: string | null = null;
            await withRequestInterception([http.post(ENDPOINT, async ({ request }) => {
                body = await request.json();
                auth = request.headers.get('authorization');
                return new HttpResponse(null, { status: 204 });
            })], async () => {
                const { t } = await create({ headers: { Authorization: 'Bearer abc' } }, { config: { a: 1 } });
                await run(t, { config: { b: 2 } }, generatePlay());
            })();
            expect(jsonExtRequestSchema.safeParse(body).success).is.true;
            expect(body.requestMeta).eql({ stageName: 'test', componentId: 'lfm1', componentType: 'lastfm', componentMode: 'source', config: { a: 1, b: 2 } });
            expect(auth).eq('Bearer abc');
        });

        it('fails on timeout, non-2xx, invalid response and non-json', async function () {
            const { t } = await create({ timeout: 50 });
            const play = generatePlay();
            await withRequestInterception([http.post(ENDPOINT, async () => { await delay(300); return HttpResponse.json({}); })], async () => {
                await expect(run(t, {}, play)).to.be.rejected;
            })();
            await withRequestInterception([http.post(ENDPOINT, () => new HttpResponse(null, { status: 400 }))], async () => {
                await expect(run(t, {}, play)).to.be.rejected;
            })();
            await withRequestInterception([http.post(ENDPOINT, () => HttpResponse.json({ data: { duration: 'x' } }))], async () => {
                await expect(run(t, {}, play)).to.be.rejected;
            })();
            await withRequestInterception([http.post(ENDPOINT, () => HttpResponse.json({ data: null }))], async () => {
                await expect(run(t, {}, play)).to.be.rejected;
            })();
            await withRequestInterception([http.post(ENDPOINT, () => HttpResponse.text('hello'))], async () => {
                await expect(run(t, {}, play)).to.be.rejected;
            })();
        });

        it('retries', async function () {
            const play = generatePlay();
            const counted = async (data: object, responses: number[]) => {
                let count = 0;
                const { t } = await create(data);
                let err: unknown;
                await withRequestInterception([http.post(ENDPOINT, () => new HttpResponse(null, { status: responses[Math.min(count++, responses.length - 1)] }))], async () => {
                    await run(t, {}, play).catch(e => { err = e; });
                })();
                return { count, err };
            };
            expect((await counted({ retries: 2 }, [500, 500, 204])).count).eq(3);
            expect((await counted({ retries: 2 }, [500, 500, 204])).err).is.undefined;
            expect((await counted({ retries: 2 }, [400])).count).eq(1);
            expect((await counted({}, [500])).count).eq(1);
        });

        it('reads a JSON reply sent with a binary content type', async function () {
            const { t } = await create();
            await withRequestInterception([http.post(ENDPOINT, () => new HttpResponse('{"data":{"track":{"name":"Binary"}}}', { headers: { 'content-type': 'application/octet-stream' } }))], async () => {
                expect((await run(t, {}, generatePlay())).data.track?.name).eq('Binary');
            })();
        });

        it('does not retry a reply with broken JSON', async function () {
            const { t } = await create({ retries: 2 });
            let count = 0;
            await withRequestInterception([http.post(ENDPOINT, () => { count++; return new HttpResponse('{bad', { headers: { 'content-type': 'application/json' } }); })], async () => {
                await expect(run(t, {}, generatePlay())).to.be.rejected;
            })();
            expect(count).eq(1);
        });

        it('rejects invalid data when parsing a Stage', async function () {
            for (const endpoint of [undefined, '/run/my app/ms.sock', 'http+unix://%2Frun%2Fmy%20app.sock/ms']) {
                const t = new JsonExtTransformer({ type: 'json-ext', name: 'test', data: { endpoint: endpoint! } }, { logger: loggerTest, cache: memorycache() });
                expect(() => t.parseConfig({ type: 'json-ext' }), String(endpoint)).to.throw(endpoint === undefined ? 'endpoint' : 'Unix socket paths');
            }
        });

        it('reaches a unix socket', async function () {
            const dir = mkdtempSync(join(tmpdir(), 'ms-jsonext-'));
            const sock = join(dir, 'ms.sock');
            const paths: string[] = [];
            const server: Server = createServer((req, res) => {
                paths.push(req.url ?? '');
                req.resume();
                req.on('end', () => {
                    res.setHeader('content-type', 'application/json');
                    res.end(JSON.stringify({ data: { track: { name: 'Via Socket' } } }));
                });
            });
            await new Promise<void>(r => server.listen(sock, r));
            try {
                const { t } = await create({ endpoint: sock, endpointHealth: `http+unix://${encodeURIComponent(sock)}/health` });
                const res = await run(t, {}, generatePlay());
                expect(res.data.track?.name).eq('Via Socket');
                expect(paths).eql(['/health', '/']);
            } finally {
                server.close();
                rmSync(dir, { recursive: true, force: true });
            }
        });
    });

    describe('Responses', function () {
        withUnhandledLogging({ loopback: true });

        const play = () => generatePlay({
            track: nameToCredit('Title', mbMeta('t', 'recording')),
            album: nameToCredit('Album', mbMeta('al', 'release')),
            artists: [nameToCredit('Artist', mbMeta('a', 'artist'))],
            albumArtists: [nameToCredit('AA')],
            duration: 100,
        });

        const respond = async (body: BodyInit | object | null, opts: { stage?: object, data?: object, status?: number } = {}) => {
            const { t, warnings } = await create(opts.data);
            const p = play();
            let res!: PlayObject;
            await withRequestInterception([http.post(ENDPOINT, () => body === null ? new HttpResponse(null, { status: opts.status ?? 204 }) : typeof body === 'string' ? new HttpResponse(body, { status: opts.status ?? 200 }) : HttpResponse.json(body))], async () => {
                res = await run(t, opts.stage ?? {}, p);
            })();
            return { p, res, warnings };
        };

        it('204 and empty body change nothing and do not warn, in full mode', async function () {
            for (const body of [null, '']) {
                const { p, res, warnings } = await respond(body, { stage: { responseType: 'full' } });
                expect(res.data).eql(p.data);
                expect(warnings).length(0);
            }
        });

        it('{} changes nothing and warns', async function () {
            const { p, res, warnings } = await respond({}, { stage: { responseType: 'full' } });
            expect(res.data).eql(p.data);
            expect(warnings.some(x => x.includes('empty object'))).is.true;
        });

        it('empty data, or only a stage, never changes data in full mode', async function () {
            const a = await respond({ data: {} }, { stage: { responseType: 'full' } });
            expect(a.res.data).eql(a.p.data);
            expect(a.warnings).length(0);
            const b = await respond({ stage: { actionResult: 'discard' } }, { stage: { responseType: 'full' } });
            expect(b.res.data).eql(b.p.data);
            expect(b.res.meta.stageOutcome).eql({ actionResult: 'discard' });
            expect(b.warnings).length(0);
        });

        it('full mode removes what is missing from a non-empty data', async function () {
            const { res } = await respond({ data: { track: { name: 'x' } } }, { stage: { responseType: 'full' } });
            expect(res.data.track).eql({ name: 'x' });
            expect(res.data.album).is.undefined;
            expect(res.data.artists).is.undefined;
            expect(res.data.albumArtists).is.undefined;
            expect(res.data.duration).is.undefined;
        });

        it('partial mode only changes what is present, respecting disabled rules', async function () {
            const { p, res } = await respond({ data: { track: { name: 'x' }, album: { name: 'y' }, duration: 200 } }, { stage: { album: false } });
            expect(res.data.track).eql({ name: 'x' });
            expect(res.data.album).eql(p.data.album);
            expect(res.data.duration).eq(200);
            expect(res.data.artists).eql(p.data.artists);
        });

        it('records the response as an input and does not touch the original play', async function () {
            const { p, res } = await respond({ data: { duration: 5 }, stage: { flowResult: 'stop', actionResult: 'review', actionReason: 'why' } });
            expect(res.meta.lifecycleInputs?.[0].type).eq('jsonExtResponse');
            expect(res.meta.stageOutcome).eql({ flowResult: 'stop', actionResult: 'review', actionReason: 'why' });
            expect(p.meta.lifecycleInputs).is.undefined;
            expect(p.meta.stageOutcome).is.undefined;
        });
    });

    describe('Endpoint health', function () {
        withUnhandledLogging({ loopback: true });

        const failingHealth = () => http.get(HEALTH, () => new HttpResponse(null, { status: 503 }));

        it('passes or fails at initialize()', async function () {
            await withRequestInterception([http.get(HEALTH, () => new HttpResponse(null, { status: 200 }))], async () => {
                const { t } = await create({ endpointHealth: HEALTH, onEndpointHealthFail: 'fail' });
                expect(t.isReady()).is.true;
            })();
            await withRequestInterception([failingHealth()], async () => {
                const { t } = await create({ endpointHealth: HEALTH, onEndpointHealthFail: 'fail' }).catch(() => ({ t: undefined }));
                expect(t?.isReady() ?? false).is.false;
            })();
        });

        it('ignore: initialize() succeeds and the stage still posts', async function () {
            let posts = 0;
            await withRequestInterception([failingHealth(), http.post(ENDPOINT, () => { posts++; return new HttpResponse(null, { status: 204 }); })], async () => {
                const { t } = await create({ endpointHealth: HEALTH, onEndpointHealthFail: 'ignore' });
                expect(t.isReady()).is.true;
                await run(t, {}, generatePlay());
            })();
            expect(posts).eq(1);
        });

        for (const mode of ['skip', 'fail'] as const) {
            it(`${mode}: stage does not post, and recovers when the endpoint does`, async function () {
                let posts = 0, healthy = false;
                await withRequestInterception([
                    http.get(HEALTH, () => new HttpResponse(null, { status: healthy ? 200 : 503 })),
                    http.post(ENDPOINT, () => { posts++; return new HttpResponse(null, { status: 204 }); })
                ], async () => {
                    const t = new JsonExtTransformer({ type: 'json-ext', name: 'test', data: { endpoint: ENDPOINT, endpointHealth: HEALTH, onEndpointHealthFail: mode } }, { logger: loggerTest, cache: memorycache() });
                    await t.initialize().catch(() => undefined);
                    (t as any).healthRecheckMs = 0;
                    const err = await run(t, {}, generatePlay()).then(() => undefined).catch((e: unknown) => e);
                    expect(err).is.not.undefined;
                    if (mode === 'skip') {
                        expect(findCauseByReference(err, SkipTransformStageError)).is.not.undefined;
                    } else {
                        expect(findCauseByReference(err, StageTransformError)).is.not.undefined;
                    }
                    expect(posts).eq(0);

                    healthy = true;
                    await run(t, {}, generatePlay());
                    expect(posts).eq(1);
                })();
            });
        }
    });
});

describe('JSON External docs examples', function () {
    const dir = resolve(projectRootDir, 'docsite/src/content/docs/configuration/transforms/_json-ext');
    const read = async (name: string) => JSON.parse(await readFile(resolve(dir, name), 'utf8'));

    it('request example matches schema', async function () {
        const example = await read('request.json');
        expect(z.encode(jsonExtRequestSchema, jsonExtRequestSchema.parse(example))).to.deep.eq(example);
    });

    it('response example matches schema', async function () {
        const example = await read('response.json');
        expect(jsonExtResponseSchema.parse(example)).to.deep.eq(example);
    });

    it('error example matches schema', async function () {
        const example = await read('error.json');
        expect(jsonExtErrorSchema.parse(example)).to.deep.eq(example);
    });

    it('request sent by transformer matches schema', function () {
        const body = JSON.parse(JSON.stringify({ ...toPublicPlay(generatePlay()), requestMeta: { stageName: 'x' } }));
        expect(z.encode(jsonExtRequestSchema, jsonExtRequestSchema.parse(body))).to.deep.eq(body);
    });
});
