import { loggerTest } from "@foxxmd/logging";
import { expect } from 'chai';
import EventEmitter from "events";
import { afterEach, describe, it } from 'mocha';
import { http, HttpResponse } from "msw";
import { buffer } from 'node:stream/consumers';
import sinon from 'sinon';
import { AuthError } from "../../common/errors/MSErrors.ts";
import { hasUpstreamError } from "../../common/errors/UpstreamError.ts";
import { hasNodeNetworkException } from "../../common/errors/NodeErrors.ts";
import { PlexApiClient, PlexRequestError } from "../../common/vendor/plex/PlexApiClient.ts";
import PlexSource from "../../sources/PlexSource.ts";
import { normalizeWebAddress } from "../../utils/NetworkUtils.ts";
import { MockNetworkError, withRequestInterception } from "../utils/networking.ts";

const plexUrl = 'http://example.com';
const plexTvUser = 'https://plex.tv/api/v2/user';

const createClient = (url = plexUrl, ignoreInvalidCert = false) =>
    new PlexApiClient('Test', {url: normalizeWebAddress(url), token: '1234', ignoreInvalidCert}, {logger: loggerTest});

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
    try {
        await promise;
    } catch (e) {
        return e as Error;
    }
    throw new Error('Expected the promise to reject');
}

/** Responds to a request by advancing the clock past the client's timeout, and never with a response */
const neverRespond = () => {
    const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    return () => {
        void clock.tickAsync(30000);
        return new Promise<never>(() => undefined);
    };
}

/** Responds to every request at once, with a body that arrives only when the test sends it, or fails when the request is aborted */
const stubSlowBody = (headers: Record<string, string> = {}): ReadableStreamDefaultController<Uint8Array> => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({start: (c) => { controller = c; }});
    sinon.stub(globalThis, 'fetch').callsFake(async (_, init) => {
        init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
        return new Response(body, {headers});
    });
    return controller;
}

describe('Plex API Client', function () {

    afterEach(function () {
        sinon.restore();
    });

    it('keeps the path of the server URL, and sends the token', async function () {
        const requests: Request[] = [];
        await withRequestInterception([
            http.get(`${plexUrl}/plex/`, ({request}) => {
                requests.push(request);
                return HttpResponse.json({MediaContainer: {friendlyName: 'MyServer', version: '1.0'}});
            }),
            http.get(`${plexUrl}/plex/library/metadata/1`, ({request}) => {
                requests.push(request);
                return HttpResponse.json({MediaContainer: {Metadata: [{ratingKey: '1'}]}});
            }),
        ], async () => {
            const client = createClient(`${plexUrl}/plex`);
            expect(await client.getServerInfo()).to.include({friendlyName: 'MyServer', version: '1.0'});
            expect(await client.getItemMetadata('1')).to.eql({ratingKey: '1'});
            expect(requests.map(x => x.headers.get('X-Plex-Token'))).to.eql(['1234', '1234']);
        })();
    });

    it('ignores invalid certificates only for the server', async function () {
        const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async () => Response.json({}));
        const dispatcherFor = async (request: Promise<unknown>) => {
            await request;
            return (fetchStub.lastCall.args[1] as {dispatcher?: unknown}).dispatcher;
        };
        const ignoring = createClient(plexUrl, true);
        expect(await dispatcherFor(ignoring.getServerInfo())).to.not.be.undefined;
        expect(await dispatcherFor(ignoring.getUser())).to.be.undefined;
        expect(await dispatcherFor(createClient().getServerInfo())).to.be.undefined;
    });

    it('throws an error with the status for an HTTP error, even when the body is not JSON', async function () {
        await withRequestInterception([
            http.get(`${plexUrl}/status/sessions`, () => HttpResponse.html('<html>401 Unauthorized</html>', {status: 401})),
        ], async () => {
            const error = await rejection(createClient().getSessions());
            expect(error).to.be.instanceOf(PlexRequestError);
            expect((error as PlexRequestError).status).to.eq(401);
        })();
    });

    it('throws an upstream error when a request times out', async function () {
        await withRequestInterception([
            http.get(`${plexUrl}/status/sessions`, neverRespond()),
        ], async () => {
            expect(hasUpstreamError(await rejection(createClient().getSessions()))).to.be.true;
        })();
    });

    it('throws an upstream error when the body takes longer than the timeout', async function () {
        const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
        stubSlowBody().enqueue(new TextEncoder().encode('{"MediaContainer":'));
        const error = rejection(createClient().getSessions());
        await clock.tickAsync(30000);
        expect(clock.countTimers()).to.eq(0);
        expect(hasUpstreamError(await error)).to.be.true;
    });

    it('keeps the cause of a network error', async function () {
        await withRequestInterception([
            http.get(`${plexUrl}/status/sessions`, () => { throw new MockNetworkError('ECONNREFUSED'); }),
        ], async () => {
            expect(hasNodeNetworkException(await rejection(createClient().getSessions()))).to.be.true;
        })();
    });

    it('caches items and HTTP errors, but not failed requests', async function () {
        const requested: string[] = [];
        let fail = true;
        await withRequestInterception([
            http.get(`${plexUrl}/library/metadata/:ratingKey`, ({params}) => {
                requested.push(params.ratingKey as string);
                if(params.ratingKey === '404') {
                    return new HttpResponse(null, {status: 404});
                }
                return fail ? HttpResponse.error() : HttpResponse.json({MediaContainer: {Metadata: [{ratingKey: '1'}]}});
            }),
        ], async () => {
            const client = createClient();
            for(let i = 0; i < 2; i++) {
                const error = await rejection(client.getItemMetadata('404'));
                expect(error).to.be.instanceOf(PlexRequestError);
                expect((error as PlexRequestError).status).to.eq(404);
            }
            await rejection(client.getItemMetadata('1'));
            fail = false;
            for(let i = 0; i < 2; i++) {
                expect(await client.getItemMetadata('1')).to.eql({ratingKey: '1'});
            }
            expect(requested).to.eql(['404', '1', '1']);
        })();
    });

    it('returns no sessions when nothing is playing', async function () {
        await withRequestInterception([
            http.get(`${plexUrl}/status/sessions`, () => HttpResponse.json({MediaContainer: {size: 0}})),
        ], async () => {
            expect(await createClient().getSessions()).to.eql([]);
        })();
    });

    it('returns libraries only when each has a title, type, and uuid', async function () {
        const music = {title: 'Music', type: 'artist', uuid: 'a', key: '1'};
        let container: object = {Directory: [music]};
        await withRequestInterception([
            http.get(`${plexUrl}/library/sections`, () => HttpResponse.json({MediaContainer: container})),
        ], async () => {
            expect(await createClient().getLibraries()).to.eql([music]);
            for(const malformed of [{}, {Directory: [music, {title: 'Movies', type: 'movie'}]}]) {
                container = malformed;
                expect((await rejection(createClient().getLibraries())).message).to.include('Plex libraries response');
            }
        })();
    });

    describe('Artwork', function () {

        it('requests a small image and returns it with its content type', async function () {
            let requested: URL | undefined;
            await withRequestInterception([
                http.get(`${plexUrl}/library/metadata/123/thumb`, ({request}) => {
                    requested = new URL(request.url);
                    return HttpResponse.arrayBuffer(new Uint8Array([1, 2, 3]).buffer, {headers: {'Content-Type': 'image/png'}});
                }),
            ], async () => {
                const [stream, contentType] = await createClient().getThumb('123');
                expect(contentType).to.eq('image/png');
                expect([...await buffer(stream)]).to.eql([1, 2, 3]);
                expect(Object.fromEntries(requested!.searchParams)).to.eql({width: '250', height: '250', minSize: '1', upscale: '0'});
            })();
        });

        it('lets a download take longer than the timeout once Plex has responded', async function () {
            const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
            const body = stubSlowBody({'Content-Type': 'image/png'});
            const [stream] = await createClient().getThumb('123');
            body.enqueue(new Uint8Array([1]));
            await clock.tickAsync(60000);
            body.enqueue(new Uint8Array([2]));
            body.close();
            expect([...await buffer(stream)]).to.eql([1, 2]);
        });

        it('rejects a ratingKey that is not a number, without a request', async function () {
            const fetchSpy = sinon.spy(globalThis, 'fetch');
            for(const ratingKey of ['../../accounts', '12a', '']) {
                expect((await rejection(createClient().getThumb(ratingKey))).message).to.include('must be a number');
            }
            expect(fetchSpy.called).to.be.false;
        });

        it('rejects a response that is not an image', async function () {
            await withRequestInterception([
                http.get(`${plexUrl}/library/metadata/123/thumb`, () => HttpResponse.html('<html></html>')),
            ], async () => {
                expect((await rejection(createClient().getThumb('123'))).message).to.include('instead of an image');
            })();
        });
    });
});

describe('Plex Authentication', function () {

    afterEach(function () {
        sinon.restore();
    });

    const createSource = async (): Promise<PlexSource> => {
        const source = new PlexSource('Test', {id: `test-${Math.random()}`, data: {url: plexUrl, token: '1234'}, options: {}},
            { localUrl: new URL('http://test'), configDir: 'test', dataDir: 'test', logger: loggerTest, version: 'test' }, new EventEmitter());
        await source.buildInitData();
        return source;
    }

    const serverUrl = `${plexUrl}/`;
    const handlers = [
        http.get(serverUrl, () => HttpResponse.json({MediaContainer: {friendlyName: 'MyServer', version: '1.0'}})),
        http.get(plexTvUser, () => HttpResponse.json({username: 'MyUser', email: 'me@example.com'})),
    ];

    it('uses the username of the plex.tv account, and allows it and the local user by default', async function () {
        await withRequestInterception(handlers, async () => {
            await using source = await createSource();
            expect(await source['doAuthentication']()).to.be.true;
            expect(source.plexUser).to.eq('MyUser');
            expect(source.usersAllow).to.eql(['myuser', 'plex_local_user']);
        })();
    });

    for(const [name, url] of [['the server', serverUrl], ['plex.tv', plexTvUser]]) {

        const authError = async (respond: () => Response | Promise<Response>): Promise<AuthError> => {
            let error!: Error;
            await withRequestInterception([http.get(url, respond), ...handlers], async () => {
                await using source = await createSource();
                error = await rejection(source['doAuthentication']());
            })();
            expect(error).to.be.instanceOf(AuthError);
            return error as AuthError;
        }

        for(const status of [401, 403]) {
            it(`does not retry when ${name} returns ${status}, which means the token is invalid`, async function () {
                const error = await authError(() => new HttpResponse(null, {status}));
                expect(error.unrecoverable).to.be.true;
                expect(error.message).to.include('rejected the token');
            });
        }

        it(`retries when ${name} returns 503`, async function () {
            expect((await authError(() => new HttpResponse(null, {status: 503}))).unrecoverable).to.be.false;
        });

        it(`retries when ${name} times out`, async function () {
            expect((await authError(neverRespond())).unrecoverable).to.be.false;
        });

        it(`retries when ${name} can't be reached`, async function () {
            expect((await authError(() => { throw new MockNetworkError('ECONNREFUSED'); })).unrecoverable).to.be.false;
        });
    }
});
