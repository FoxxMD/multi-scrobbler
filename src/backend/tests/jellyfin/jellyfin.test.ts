import { creditMbid, playImage } from "../../../core/MusicMetadata.ts";
import { loggerTest } from "@foxxmd/logging";
import { expect } from 'chai';
import EventEmitter from "events";
import { describe, it } from 'mocha';
import { http, HttpResponse } from 'msw';
import type { JsonPlayObject, PlayMeta } from "../../../core/PlaySchema.ts";

import JellyfinApiSource from "../../sources/JellyfinApiSource.ts";
import { AuthError, isAuthError } from "../../common/errors/MSErrors.ts";
import { withRequestInterception } from "../utils/networking.ts";
import validSessionJson from './validSession.json' with { type: "json" };
import type {JellyApiData} from "../../common/infrastructure/config/source/jellyfin.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { faker } from "@faker-js/faker";
import type {
    SessionInfoDto,
    BaseItemDto,
} from "@jellyfin/sdk/lib/generated-client/index.js";
import { getImageApi } from "@jellyfin/sdk/lib/utils/api/index.js";
import type {PlayerStateDataMaybePlay} from "../../common/infrastructure/Atomic.ts";

const validSession = validSessionJson as SessionInfoDto;

const dataAsFixture = (data: any): TestFixture => {
    return data as TestFixture;
}

interface TestFixture {
    data: any
    expected: JsonPlayObject
}

const createJfApi = (data: JellyApiData): JellyfinApiSource => {
    const jf = new JellyfinApiSource('Test', {
        id: `test-${Date.now()}`,
        data,
        options: {}
    }, { localUrl: new URL('http://test'), configDir: 'test', dataDir: 'test', logger: loggerTest, version: 'test' }, new EventEmitter());
    jf.libraries = [{name: 'music', paths: ['/data/allmusic'], collectionType: 'music'}];
    return jf;
}

const defaultJfApiCreds = {url: 'http://example.com', user: 'MyUser', apiKey: '1234'};
const defaultJfUserCreds = {url: 'http://example.com', user: 'MyUser', password: 'secret'};

const createJfUser = (data: JellyApiData): JellyfinApiSource => {
    const jf = new JellyfinApiSource('Test', {
        id: `test-user-${Date.now()}`,
        data,
        options: {}
    }, { localUrl: new URL('http://test'), configDir: 'test', dataDir: 'test', logger: loggerTest, version: 'test' }, new EventEmitter());
    jf.libraries = [{name: 'music', paths: [], id: '1234', collectionType: 'music'}];
    return jf;
}

const initMockedApi = async (jf: JellyfinApiSource, baseUrl: string): Promise<void> => {
    await jf.buildInitData();
    jf.address = baseUrl;
    jf.api = jf.client.createApi(baseUrl);
    jf.imageApi = getImageApi(jf.api);
};

const validPlayerState: PlayerStateDataMaybePlay = {
    platformId: ['1234', 'MyUser'],
    play: generatePlay({}, {mediaType: 'Audio', user: 'MyUser', deviceId: '1234'})
}
const playWithMeta = (meta: PlayMeta): PlayerStateDataMaybePlay => {
    const {user, deviceId} = meta;
    const platformId = validPlayerState.platformId;
    return {
    ...validPlayerState,
    platformId: [deviceId ?? platformId[0], user ?? platformId[1]],
    play: {
        ...validPlayerState.play!,
        meta: {
            ...validPlayerState.play?.meta,
            ...meta
        }
    }
}}// ({...validPlayerState, meta: {...validPlayerState.meta, ...meta}});

const nowPlayingSession = (data: object): SessionInfoDto => ({...validSession, NowPlayingItem: {...validSession.NowPlayingItem, ...data}}) as SessionInfoDto;

describe("Jellyfin API Source", function() {
    describe('Parses config allow/block correctly', function () {
    
        it('Should parse users, devices, and libraries, and library types as lowercase from config', async function () {
            const jf = createJfApi({
                usersAllow: ['MyUser', 'AnotherUser'],
                usersBlock: ['SomeUser'],
                devicesAllow: ['Web Player'],
                devicesBlock: ['Bad Player'],
                librariesAllow: ['MuSiCoNe'],
                librariesBlock: ['MuSiCbAd'],
                additionalAllowedLibraryTypes: ['TVShowS'],
                allowMediaTypes: ['Unknown'],
                ...defaultJfApiCreds});
            await jf.buildInitData();

            expect(jf.usersAllow).to.be.eql(['myuser', 'anotheruser']);
            expect(jf.usersBlock).to.be.eql(['someuser']);
            expect(jf.devicesAllow).to.be.eql(['web player']);
            expect(jf.devicesBlock).to.be.eql(['bad player']);
            expect(jf.librariesAllow).to.be.eql(['musicone']);
            expect(jf.librariesBlock).to.be.eql(['musicbad']);
            expect(jf.allowedLibraryTypes).to.be.eql(['music','tvshows']);
            expect(jf.allowedMediaTypes).to.be.eql(['Unknown']);
            await jf.destroy();
        });

        it('Should include authenticating user as allowed when no others are set', async function () {
            const jf = createJfApi({...defaultJfApiCreds});
            await jf.buildInitData();

            expect(jf.usersAllow).to.be.eql(['myuser']);
            await jf.destroy();
        });

        it('Should set allowed users to empty array (allow all) when usersAllow is true', async function () {
            const jf = createJfApi({...defaultJfApiCreds, usersAllow: true});
            await jf.buildInitData();

            expect(jf.usersAllow).to.be.empty;
            await jf.destroy();
        });

        it('Should set allowed users to empty array (allow all) when usersAllow is an array with only one value equal to true', async function () {
            const jf = createJfApi({...defaultJfApiCreds, usersAllow: ['true']});
            await jf.buildInitData();

            expect(jf.usersAllow).to.be.empty;
            await jf.destroy();
        });
    });

    describe('Parses and replaces frontendUrlOverride correctly if set', function () {

        const item: BaseItemDto = {
            Name: 'A Track',
            Album: 'An Album',
            AlbumId: '123',
            AlbumPrimaryImageTag: 'Primary',
            ParentId: '456',
            ServerId: '789',
        };
        const sourceUrl = 'http://192.168.10.11:8096';
        const frontendUrlOverride = 'https://myjellyfin.com';

        it('Should use default url if frontendUrlOverride unset', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl});
            await jf.buildInitData();
            jf.address = sourceUrl;
            jf.api = jf.client.createApi(jf.address);
            jf.imageApi = getImageApi(jf.api);

            expect(playImage(jf.formatPlayObjAware(item).data, ['album', 'track'])).to.be.eql(`${sourceUrl}/Items/123/Images/Primary?maxHeight=500`);
            expect(jf.formatPlayObjAware(item).meta.url!.web).to.be.eql(`${sourceUrl}/web/#/details?id=456&serviceId=789`);

            await jf.destroy();
        });

        it('Should parse and replace frontendUrlOverride correctly', async function () {
            const jf = createJfApi({...defaultJfApiCreds, frontendUrlOverride: frontendUrlOverride, url: sourceUrl});
            await jf.buildInitData();
            jf.address = sourceUrl;
            jf.api = jf.client.createApi(jf.address);
            jf.imageApi = getImageApi(jf.api);

            expect(playImage(jf.formatPlayObjAware(item).data, ['album', 'track'])).to.be.eql(`${frontendUrlOverride}/Items/123/Images/Primary?maxHeight=500`);
            expect(jf.formatPlayObjAware(item).meta.url!.web).to.be.eql(`${frontendUrlOverride}/web/#/details?id=456&serviceId=789`);

            await jf.destroy();
        });
    });

    describe('Correctly replaces URLs with frontendUrlOverride', function () {

        const sourceUrl = 'http://192.168.10.11:8096';
        const frontendUrlOverride = 'https://myjellyfin.com';

        it('Should return original URL when frontendUrlOverride is not set', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl});
            await jf.buildInitData();

            const testUrl = `${sourceUrl}/Items/123/Images/Primary`;
            expect(jf.replaceUrlIfNeeded(testUrl)).to.be.eql(testUrl);

            await jf.destroy();
        });

        it('Should return original URL when frontendUrlOverride is empty string', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl, frontendUrlOverride: ''});
            await jf.buildInitData();

            const testUrl = `${sourceUrl}/Items/123/Images/Primary`;
            expect(jf.replaceUrlIfNeeded(testUrl)).to.be.eql(testUrl);

            await jf.destroy();
        });

        it('Should replace source URL with frontendUrlOverride when set', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl, frontendUrlOverride: frontendUrlOverride});
            await jf.buildInitData();

            const testUrl = `${sourceUrl}/Items/123/Images/Primary`;
            const expectedUrl = `${frontendUrlOverride}/Items/123/Images/Primary`;
            expect(jf.replaceUrlIfNeeded(testUrl)).to.be.eql(expectedUrl);

            await jf.destroy();
        });

        it('Should return original URL when input URL is undefined', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl, frontendUrlOverride: frontendUrlOverride});
            await jf.buildInitData();

            expect(jf.replaceUrlIfNeeded(undefined!)).to.be.undefined;

            await jf.destroy();
        });

        it('Should return original URL when input URL is empty string', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl, frontendUrlOverride: frontendUrlOverride});
            await jf.buildInitData();

            expect(jf.replaceUrlIfNeeded('')).to.be.eql('');

            await jf.destroy();
        });

        it('Should not replace URL when source URL is not present', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl, frontendUrlOverride: frontendUrlOverride});
            await jf.buildInitData();

            const testUrl = 'https://some-other-domain.com/Items/123/Images/Primary';
            expect(jf.replaceUrlIfNeeded(testUrl)).to.be.eql(testUrl);

            await jf.destroy();
        });

        it('Should not replace multiple occurrences of source URL', async function () {
            const jf = createJfApi({...defaultJfApiCreds, url: sourceUrl, frontendUrlOverride: frontendUrlOverride});
            await jf.buildInitData();

            const testUrl = `${sourceUrl}/redirect?url=${sourceUrl}/Items/123`;
            const expectedUrl = `${frontendUrlOverride}/redirect?url=${sourceUrl}/Items/123`;
            expect(jf.replaceUrlIfNeeded(testUrl)).to.be.eql(expectedUrl);

            await jf.destroy();
        });
    });

    describe('Correctly detects activity as valid/invalid', function() {

        describe('Filters from Configuration', function() {

            it('Should allow activity based on user allow', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(playWithMeta({user: 'SomeOtherUser'}), validSession)).to.not.be.true;
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                expect(jf.isActivityValid(playWithMeta({user: 'myuser'}), validSession)).to.be.true;
                await jf.destroy();
            });
    
            it('Should disallow activity based on user block', async function () {
                const jf = createJfApi({...defaultJfApiCreds, usersBlock: ['BadUser']});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(playWithMeta({user: 'BadUser'}), validSession)).to.not.be.true;
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                expect(jf.isActivityValid(playWithMeta({user: 'myuser'}), validSession)).to.be.true;
                await jf.destroy();
            });
    
            it('Should allow activity based on devices allow', async function () {
                const jf = createJfApi({...defaultJfApiCreds, devicesAllow: ['WebPlayer']});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(validPlayerState, validSession)).to.not.be.true;
                expect(jf.isActivityValid(playWithMeta({deviceId: 'WebPlayer'}), validSession)).to.be.true;
                await jf.destroy();
            });
    
            it('Should disallow activity based on devices block', async function () {
                const jf = createJfApi({...defaultJfApiCreds, devicesBlock: ['WebPlayer']});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                expect(jf.isActivityValid(playWithMeta({deviceId: 'WebPlayer'}), validSession)).to.not.be.true;
                await jf.destroy();
            });

            it('Should allow activity based on additional libraries typed allowed', async function () {
                const jf = createJfApi({...defaultJfApiCreds, additionalAllowedLibraryTypes: ['musicvideos']});
                await jf.buildInitData();
                jf.libraries.push({name: 'CoolVideos', paths: ['/data/someOtherFolder'], collectionType: 'musicvideos'});
    
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({Path: '/data/someOtherFolder/myMusic.mp3'}))).to.be.true;
                await jf.destroy();
            });

            it('Should allow activity based on libraries allow', async function () {
                const jf = createJfApi({...defaultJfApiCreds, librariesAllow: ['music']});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({Path: '/data/someOtherFolder/myMusic.mp3'}))).to.not.be.true;
                await jf.destroy();
            });

            it('Should allow activity based on libraries allow with library id only', async function () {
                const jf = createJfUser({...defaultJfUserCreds, librariesAllow: ['music']});
                await jf.buildInitData();

                expect(jf.isActivityValid(validPlayerState, validSession)).to.not.be.true;
                jf.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '1234'});
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({}))).to.be.true;
                await jf.destroy();
            });

            it('Should disallow activity when library id is missing or false without paths', async function () {
                const jf = createJfUser({...defaultJfUserCreds});
                await jf.buildInitData();

                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.a('string');
                jf.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: false});
                expect(jf.isActivityValid(validPlayerState, validSession)).to.equal('No CollectionFolder (library) was found for media');
                await jf.destroy();
            });

            it('Should allow activity based on libraries allow and override library type restriction', async function () {
                const jf = createJfApi({...defaultJfApiCreds, librariesAllow: ['CoolVideos','music']});
                await jf.buildInitData();
                jf.libraries.push({name: 'CoolVideos', paths: ['/data/someOtherFolder'], collectionType: 'musicvideos'});
    
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({Path: '/data/someOtherFolder/myMusic.mp3'}))).to.be.true;
                await jf.destroy();
            });
    
            it('Should disallow activity based on libraries block', async function () {
                const jf = createJfApi({...defaultJfApiCreds, librariesBlock: ['music']});
                await jf.buildInitData();
                jf.libraries.push({name: 'CoolMusic', paths: ['/data/someOtherFolder'], collectionType: 'music'});
    
                expect(jf.isActivityValid(validPlayerState, validSession)).to.not.be.true;
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({Path: '/data/someOtherFolder/myMusic.mp3'}))).to.be.true;
                await jf.destroy();
            });

            it('Should disallow activity based on libraries block with library id only', async function () {
                const jf = createJfUser({...defaultJfUserCreds, librariesBlock: ['music']});
                await jf.buildInitData();
                jf.libraries.push({name: 'CoolMusic', paths: [], id: '4567', collectionType: 'music'});

                jf.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '4567'});
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                jf.mediaIdLibrary.reset();
                jf.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '1234'});
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({}))).to.not.be.true;
                await jf.destroy();
            });

            it('Should enforce library type restriction with library id only', async function () {
                const jf = createJfUser({...defaultJfUserCreds});
                await jf.buildInitData();
                jf.libraries.push({name: 'CoolVideos', paths: [], id: '9999', collectionType: 'musicvideos'});

                jf.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '9999'});
                expect(jf.isActivityValid(validPlayerState, validSession)).to.not.be.true;
                jf.mediaIdLibrary.reset();
                jf.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '1234'});
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                await jf.destroy();
            });

            it('Should allow activity with library id only when librariesAllow overrides library type or additionalAllowedLibraryTypes includes it', async function () {
                const jfAllow = createJfUser({...defaultJfUserCreds, librariesAllow: ['CoolVideos']});
                await jfAllow.buildInitData();
                jfAllow.libraries.push({name: 'CoolVideos', paths: [], id: '9999', collectionType: 'musicvideos'});
                jfAllow.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '9999'});
                expect(jfAllow.isActivityValid(validPlayerState, nowPlayingSession({Path: ''}))).to.be.true;
                await jfAllow.destroy();

                const jfExtraType = createJfUser({...defaultJfUserCreds, additionalAllowedLibraryTypes: ['musicvideos']});
                await jfExtraType.buildInitData();
                jfExtraType.libraries.push({name: 'CoolVideos', paths: [], id: '9999', collectionType: 'musicvideos'});
                jfExtraType.mediaIdLibrary.add({id: '7648c5d1a50b1e03f225a2ce76baef07', libraryId: '9999'});
                expect(jfExtraType.isActivityValid(validPlayerState, nowPlayingSession({Path: ''}))).to.be.true;
                await jfExtraType.destroy();
            });

            it('Should reject cleanly when no libraries were loaded', async function () {
                const jf = createJfUser({...defaultJfUserCreds});
                jf.libraries = [];
                await jf.buildInitData();

                expect(jf.isActivityValid(validPlayerState, validSession)).to.equal('No libraries were found on the server');
                await jf.destroy();
            });

        });

        describe('Detection by Session/Media/Library Type', function() {

            it('Should allow activity with valid MediaType and valid Library', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(validPlayerState, validSession)).to.be.true;
                await jf.destroy();
            });

            it('Should disallow activity with invalid library type', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                await jf.buildInitData();
                jf.libraries.push({name: 'CoolVideos', paths: ['/data/someOtherFolder'], collectionType: 'musicvideos'});
    
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({Path: '/data/someOtherFolder/myMusic.mp3'}))).to.not.be.true;
                await jf.destroy();
            });

            it('Should disallow NowPlayingItem that is not valid Type', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({Type: 'Book'}))).to.not.be.true;
                await jf.destroy();
            });
    
            it('Should disallow Play that is not valid MediaType', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(playWithMeta({mediaType: 'Video'}), validSession)).to.not.be.true;
                expect(jf.isActivityValid(playWithMeta({mediaType: 'Unknown'}), validSession)).to.not.be.true;
                await jf.destroy();
            });
    
            it('Should allow Play with unknown mediaType if specified in deprecated allowUnknown option', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                jf.config.data.allowUnknown = true;
                await jf.buildInitData();
    
                expect(jf.isActivityValid(playWithMeta({mediaType: 'Unknown'}), validSession)).to.be.true;
                await jf.destroy();
            });

            it('Should allow Play with unknown mediaType if specified in allowMediaTypes option', async function () {
                const jf = createJfApi({...defaultJfApiCreds, allowMediaTypes: ['Unknown','Audio']});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(playWithMeta({mediaType: 'Unknown'}), validSession)).to.be.true;
                await jf.destroy();
            });
    
            it('Should disallow NowPlayingItem that is a theme song (ExtraType)', async function () {
                const jf = createJfApi({...defaultJfApiCreds});
                await jf.buildInitData();
    
                expect(jf.isActivityValid(validPlayerState, nowPlayingSession({ExtraType: 'ThemeSong'}))).to.not.be.true;
                await jf.destroy();
            });

        });
    });

    describe('Play Data Formatting', function() {

        it('Should handle artists as strings or objects', async function () {
            const itemStr: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                Artists: [faker.word.words({count: {min: 1, max: 3}})]
            };

            const playStr = JellyfinApiSource.formatPlayObj(itemStr);

            expect(playStr.data.artists).length(1);
            expect(playStr.data.artists![0].name).eq(itemStr.Artists![0]);

            const itemObj: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                // may be because of different version of jellyfin being used as a source but
                // @ts-expect-error can be both NameGuidPair and string
                Artists: [{Name: faker.word.words({count: {min: 1, max: 3}})}]
            };

            const playObj = JellyfinApiSource.formatPlayObj(itemObj);

            expect(playObj.data.artists).length(1);
            // @ts-expect-error can be both NamedGuidPair and string
            expect(playObj.data.artists![0].name).eq(itemObj.Artists![0].Name);

            // but we know that ArtistItems should only be NameGuidPair
            const itemArtistItems: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                ArtistItems: [{Name: faker.word.words({count: {min: 1, max: 3}})}]
            };

            const playObjArtistItems = JellyfinApiSource.formatPlayObj(itemArtistItems);

            expect(playObjArtistItems.data.artists).length(1);
            expect(playObjArtistItems.data.artists![0].name).eq(itemArtistItems.ArtistItems![0].Name);
        });

        it('Should handle album artists as strings or objects', async function () {
            const itemStr: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                Artists: [faker.word.words({count: {min: 1, max: 3}})],
                // may be because of different version of jellyfin being used as a source but
                // @ts-expect-error can be both NameGuidPair and string
                AlbumArtists: [faker.word.words({count: {min: 1, max: 3}})]
            };

            const playStr = JellyfinApiSource.formatPlayObj(itemStr);

            expect(playStr.data.albumArtists).length(1);
            expect(playStr.data.albumArtists![0].name).eq(itemStr.AlbumArtists![0]);

            const itemObj: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                Artists: [faker.word.words({count: {min: 1, max: 3}})],
                AlbumArtists: [{Name: faker.word.words({count: {min: 1, max: 3}})}]
            };

            const playObj = JellyfinApiSource.formatPlayObj(itemObj);

            expect(playObj.data.albumArtists).length(1);
            expect(playObj.data.albumArtists![0].name).eq(itemObj.AlbumArtists![0].Name);
        });

        describe('singular and multiple album artists', function() {

            it('Should handle singular album artists', async function () {
                // uses singular album artist when available
                const itemSingular: BaseItemDto = {
                    Name: faker.word.words({count: {min: 1, max: 3}}),
                    Artists: [faker.word.words({count: {min: 1, max: 3}})],
                    AlbumArtist: faker.word.words({count: {min: 1, max: 3}})
                };

                const playSingular = JellyfinApiSource.formatPlayObj(itemSingular);

                expect(playSingular.data.albumArtists).length(1);
                expect(playSingular.data.albumArtists![0].name).eq(itemSingular.AlbumArtist);
            });

            it('combines singular and multiple album artists when both are present', async function () {
                const itemMulti: BaseItemDto = {
                    Name: faker.word.words({count: {min: 1, max: 3}}),
                    Artists: [faker.word.words({count: {min: 1, max: 3}})],
                    AlbumArtist: faker.word.words({count: {min: 1, max: 3}}),
                    AlbumArtists: [{Name: faker.word.words({count: {min: 1, max: 3}})}]
                };

                const playObj = JellyfinApiSource.formatPlayObj(itemMulti);

                expect(playObj.data.albumArtists!.map(x => x.name)).members([itemMulti.AlbumArtist,...(itemMulti.AlbumArtists!.map(x => x.Name))]);
            });

            it('consolidates singular and multiple album artists when both are present and have identical names', async function () {
                const aa = [{Name: faker.word.words({count: {min: 1, max: 3}})}];
                const itemMulti: BaseItemDto = {
                    Name: faker.word.words({count: {min: 1, max: 3}}),
                    Artists: [faker.word.words({count: {min: 1, max: 3}})],
                    AlbumArtist: aa[0].Name,
                    AlbumArtists: aa
                };

                const consolidated = Array.from(new Set([itemMulti.AlbumArtist, ...(itemMulti.AlbumArtists!.map(x => x.Name))]));

                const playObj = JellyfinApiSource.formatPlayObj(itemMulti);
                expect(playObj.data.albumArtists).length(consolidated.length);
                expect(playObj.data.albumArtists!.map(x => x.name)).members(consolidated);
            });

        });



        it('Should add mbids to artist props', async function () {
            const itemStr: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                Artists: [faker.word.words({count: {min: 1, max: 3}})],
                AlbumArtists: [{Name: faker.word.words({count: {min: 1, max: 3}})}],
                ProviderIds: {
                    MusicBrainzArtist: 'foo',
                    MusicBrainzAlbumArtist: 'bar'
                }
            };

            const playStr = JellyfinApiSource.formatPlayObj(itemStr);

            expect(creditMbid(playStr.data.artists![0], 'artist')).eq(itemStr.ProviderIds!.MusicBrainzArtist);
            expect(creditMbid(playStr.data.albumArtists![0], 'artist')).eq(itemStr.ProviderIds!.MusicBrainzAlbumArtist);
        });

        it('Does not add mbids to artist props if there are multiple artists', async function () {
            const itemStr: BaseItemDto = {
                Name: faker.word.words({count: {min: 1, max: 3}}),
                Artists: [faker.word.words({count: {min: 1, max: 3}}), faker.word.words({count: {min: 1, max: 3}})],
                AlbumArtists: [{Name: faker.word.words({count: {min: 1, max: 3}})},{Name: faker.word.words({count: {min: 1, max: 3}})}],
                ProviderIds: {
                    MusicBrainzArtist: 'foo',
                    MusicBrainzAlbumArtist: 'bar'
                }
            };

            const playStr = JellyfinApiSource.formatPlayObj(itemStr);

            expect(creditMbid(playStr.data.artists![0], 'artist')).is.undefined;
            expect(creditMbid(playStr.data.albumArtists![0], 'artist')).is.undefined;
        });

    });

    describe('Authentication and Library Discovery', function() {
        const baseUrl = 'http://jellyfin.test';

        it('Authenticates non-admin user with password and loads libraries via UserViews without calling VirtualFolders', async function () {
            let virtualFoldersCalls = 0;
            await withRequestInterception([
                http.post(`${baseUrl}/Users/AuthenticateByName`, async ({ request }) => {
                    const body = await request.json() as { Username?: string; Pw?: string };
                    expect(body).to.deep.equal({ Username: 'TestUser', Pw: 'TestPassword' });
                    return HttpResponse.json({
                        User: { Id: 'user-nonadmin', Name: 'TestUser', Policy: { IsAdministrator: false } },
                        AccessToken: 'session-token-nonadmin'
                    });
                }),
                http.get(`${baseUrl}/Library/VirtualFolders`, () => {
                    virtualFoldersCalls++;
                    return new HttpResponse(null, { status: 403 });
                }),
                http.get(`${baseUrl}/UserViews`, ({ request }) => {
                    expect(request.headers.get('authorization')).to.include('Token="session-token-nonadmin"');
                    const params = new URL(request.url).searchParams;
                    expect(params.get('userId')).to.equal('user-nonadmin');
                    expect(params.get('includeHidden')).to.equal('true');
                    return HttpResponse.json({
                        Items: [
                            { Id: 'lib-music', Name: 'Music', CollectionType: 'music' },
                            { Id: 'lib-movies', Name: 'Movies', CollectionType: 'movies' }
                        ]
                    });
                })
            ], async function () {
                const jf = createJfUser({ url: baseUrl, user: 'TestUser', password: 'TestPassword' });
                jf.libraries = [];
                try {
                    await initMockedApi(jf, baseUrl);
                    await jf.testAuth();
                    expect(jf.api.accessToken).to.equal('session-token-nonadmin');

                    const ready = await jf.onPollPostAuthCheck();
                    expect(ready).to.be.true;
                    expect(virtualFoldersCalls).to.equal(0);
                    expect(jf.libraries).to.deep.equal([
                        { name: 'Music', id: 'lib-music', paths: [], collectionType: 'music' },
                        { name: 'Movies', id: 'lib-movies', paths: [], collectionType: 'movies' }
                    ]);
                } finally {
                    await jf.destroy();
                }
            })();
        });

        it('Falls back to UserViews if VirtualFolders returns 403 for an admin password user', withRequestInterception([
            http.post(`${baseUrl}/Users/AuthenticateByName`, () => HttpResponse.json({
                User: { Id: 'user-admin', Name: 'AdminUser', Policy: { IsAdministrator: true } },
                AccessToken: 'session-token-admin'
            })),
            http.get(`${baseUrl}/Library/VirtualFolders`, () => new HttpResponse(null, { status: 403 })),
            http.get(`${baseUrl}/UserViews`, ({ request }) => {
                expect(request.headers.get('authorization')).to.include('Token="session-token-admin"');
                return HttpResponse.json({
                    Items: [{ Id: 'lib-music', Name: 'Music', CollectionType: 'music' }]
                });
            })
        ], async function () {
            const jf = createJfUser({ url: baseUrl, user: 'AdminUser', password: 'AdminPassword' });
            jf.libraries = [];
            try {
                await initMockedApi(jf, baseUrl);
                await jf.testAuth();
                const ready = await jf.onPollPostAuthCheck();
                expect(ready).to.be.true;
                expect(jf.libraries).to.deep.equal([
                    { name: 'Music', id: 'lib-music', paths: [], collectionType: 'music' }
                ]);
            } finally {
                await jf.destroy();
            }
        }));

        it('Uses VirtualFolders with paths for admin password users when accessible', withRequestInterception([
            http.post(`${baseUrl}/Users/AuthenticateByName`, () => HttpResponse.json({
                User: { Id: 'user-admin', Name: 'AdminUser', Policy: { IsAdministrator: true } },
                AccessToken: 'session-token-admin'
            })),
            http.get(`${baseUrl}/Library/VirtualFolders`, ({ request }) => {
                expect(request.headers.get('authorization')).to.include('Token="session-token-admin"');
                return HttpResponse.json([
                    { Name: 'Music', ItemId: 'lib-music', Locations: ['/data/allmusic'], CollectionType: 'music' }
                ]);
            })
        ], async function () {
            const jf = createJfUser({ url: baseUrl, user: 'AdminUser', password: 'AdminPassword' });
            jf.libraries = [];
            try {
                await initMockedApi(jf, baseUrl);
                await jf.testAuth();
                const ready = await jf.onPollPostAuthCheck();
                expect(ready).to.be.true;
                expect(jf.libraries).to.deep.equal([
                    { name: 'Music', id: 'lib-music', paths: ['/data/allmusic'], collectionType: 'music' }
                ]);
            } finally {
                await jf.destroy();
            }
        }));

        it('Preserves API Key authentication and VirtualFolders path discovery', withRequestInterception([
            http.get(`${baseUrl}/Users`, ({ request }) => {
                expect(request.headers.get('authorization')).to.include('Token="api-key-123"');
                return HttpResponse.json([{ Id: 'user-1', Name: 'MyUser' }]);
            }),
            http.get(`${baseUrl}/Library/VirtualFolders`, ({ request }) => {
                expect(request.headers.get('authorization')).to.include('Token="api-key-123"');
                return HttpResponse.json([
                    { Name: 'Music', ItemId: 'lib-music', Locations: ['/data/allmusic'], CollectionType: 'music' }
                ]);
            })
        ], async function () {
            const jf = createJfApi({ url: baseUrl, user: 'MyUser', apiKey: 'api-key-123', password: '   ' });
            jf.libraries = [];
            try {
                await initMockedApi(jf, baseUrl);
                await jf.testAuth();
                const ready = await jf.onPollPostAuthCheck();
                expect(ready).to.be.true;
                expect(jf.libraries).to.deep.equal([
                    { name: 'Music', id: 'lib-music', paths: ['/data/allmusic'], collectionType: 'music' }
                ]);
            } finally {
                await jf.destroy();
            }
        }));

        it('Fails onPollPostAuthCheck on non-403 VirtualFolders errors', withRequestInterception([
            http.get(`${baseUrl}/Users`, () => HttpResponse.json([{ Id: 'user-1', Name: 'MyUser' }])),
            http.get(`${baseUrl}/Library/VirtualFolders`, () => new HttpResponse(null, { status: 500 }))
        ], async function () {
            const jf = createJfApi({ url: baseUrl, user: 'MyUser', apiKey: 'api-key-123' });
            jf.libraries = [];
            try {
                await initMockedApi(jf, baseUrl);
                await jf.testAuth();
                const ready = await jf.onPollPostAuthCheck();
                expect(ready).to.be.false;
            } finally {
                await jf.destroy();
            }
        }));

        it('Marks 401 password auth failure as unrecoverable with User/Password message', withRequestInterception([
            http.post(`${baseUrl}/Users/AuthenticateByName`, () => new HttpResponse(null, { status: 401 }))
        ], async function () {
            const jf = createJfUser({ url: baseUrl, user: 'TestUser', password: 'WrongPassword' });
            try {
                await initMockedApi(jf, baseUrl);
                let caught: unknown;
                try {
                    await jf.testAuth();
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceOf(Error);
                const cause = (caught as Error).cause;
                expect(cause).to.be.instanceOf(AuthError);
                expect(isAuthError(cause as Error)).to.be.true;
                expect((cause as AuthError).unrecoverable).to.be.true;
                expect((cause as AuthError).message).to.equal('User/Password failed to authenticate');
                expect((cause as AuthError).message).to.not.include('WrongPassword');
            } finally {
                await jf.destroy();
            }
        }));

        it('Marks 500 password auth failure as recoverable', withRequestInterception([
            http.post(`${baseUrl}/Users/AuthenticateByName`, () => new HttpResponse(null, { status: 500 }))
        ], async function () {
            const jf = createJfUser({ url: baseUrl, user: 'TestUser', password: 'TestPassword' });
            try {
                await initMockedApi(jf, baseUrl);
                let caught: unknown;
                try {
                    await jf.testAuth();
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceOf(Error);
                const cause = (caught as Error).cause as AuthError;
                expect(cause).to.be.instanceOf(AuthError);
                expect(cause.unrecoverable).to.be.false;
            } finally {
                await jf.destroy();
            }
        }));

        it('Rejects password auth response missing an AccessToken or with whitespace token and clears stale token', withRequestInterception([
            http.post(`${baseUrl}/Users/AuthenticateByName`, () => HttpResponse.json({
                User: { Id: 'user-nonadmin', Name: 'TestUser', Policy: { IsAdministrator: false } },
                AccessToken: '   '
            }))
        ], async function () {
            const jf = createJfUser({ url: baseUrl, user: 'TestUser', password: 'TestPassword' });
            try {
                await initMockedApi(jf, baseUrl);
                let caught: unknown;
                try {
                    await jf.testAuth();
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceOf(Error);
                expect(jf.authed).to.be.false;
                expect(jf.api.accessToken).to.equal('');
            } finally {
                await jf.destroy();
            }
        }));

        it('Rejects password auth response with null User and clears AccessToken', withRequestInterception([
            http.post(`${baseUrl}/Users/AuthenticateByName`, () => HttpResponse.json({
                User: null,
                AccessToken: 'should-be-cleared'
            }))
        ], async function () {
            const jf = createJfUser({ url: baseUrl, user: 'TestUser', password: 'TestPassword' });
            try {
                await initMockedApi(jf, baseUrl);
                let caught: unknown;
                try {
                    await jf.testAuth();
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceOf(Error);
                expect(jf.authed).to.be.false;
                expect(jf.api.accessToken).to.equal('');
            } finally {
                await jf.destroy();
            }
        }));
    });

    describe('Polling and Ancestor Resolution', function() {
        const baseUrl = 'http://jellyfin.test';

        it('Resolves and caches CollectionFolder via getAncestors for non-admin password users and ignores stopped sessions', async function () {
            let ancestorCalls = 0;
            await withRequestInterception([
                http.get(`${baseUrl}/Sessions`, () => HttpResponse.json([
                    {
                        ...validSession,
                        UserId: 'user-nonadmin',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-1',
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    },
                    {
                        ...validSession,
                        UserId: 'user-nonadmin',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-stopped',
                        NowPlayingItem: undefined
                    }
                ])),
                http.get(`${baseUrl}/Items/:itemId/Ancestors`, ({ params, request }) => {
                    ancestorCalls++;
                    expect(params.itemId).to.equal('7648c5d1a50b1e03f225a2ce76baef07');
                    expect(new URL(request.url).searchParams.get('userId')).to.equal('user-nonadmin');
                    return HttpResponse.json([
                        { Id: 'album-1', Type: 'MusicAlbum' },
                        { Id: '1234', Type: 'CollectionFolder', Name: 'music' }
                    ]);
                })
            ], async function () {
                const jf = createJfUser({ ...defaultJfUserCreds, url: baseUrl });
                try {
                    await initMockedApi(jf, baseUrl);
                    jf.user = {
                        Id: 'user-nonadmin',
                        Name: 'MyUser',
                        Policy: {
                            IsAdministrator: false,
                            AuthenticationProviderId: 'default',
                            PasswordResetProviderId: 'default'
                        }
                    };

                    await jf.getRecentlyPlayed();
                    expect(ancestorCalls).to.equal(1);
                    expect(jf.players.size).to.equal(1);

                    // Second poll must reuse cached libraryId instead of calling getAncestors again
                    await jf.getRecentlyPlayed();
                    expect(ancestorCalls).to.equal(1);
                } finally {
                    await jf.destroy();
                }
            })();
        });

        it('Does not call getAncestors for API-key users when path-based libraries are present', async function () {
            let ancestorCalls = 0;
            await withRequestInterception([
                http.get(`${baseUrl}/Sessions`, () => HttpResponse.json([
                    {
                        ...validSession,
                        UserId: 'user-admin',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-1',
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    }
                ])),
                http.get(`${baseUrl}/Items/:itemId/Ancestors`, () => {
                    ancestorCalls++;
                    return HttpResponse.json([]);
                })
            ], async function () {
                const jf = createJfApi({ ...defaultJfApiCreds, url: baseUrl });
                try {
                    await initMockedApi(jf, baseUrl);
                    jf.user = { Id: 'user-admin', Name: 'MyUser' };

                    await jf.getRecentlyPlayed();
                    expect(ancestorCalls).to.equal(0);
                    expect(jf.players.size).to.equal(1);
                } finally {
                    await jf.destroy();
                }
            })();
        });

        it('Falls back to getAncestors for API-key sessions when NowPlayingItem Path is empty', async function () {
            let ancestorCalls = 0;
            await withRequestInterception([
                http.get(`${baseUrl}/Sessions`, () => HttpResponse.json([
                    {
                        ...validSession,
                        UserId: 'user-other',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-empty-path',
                        NowPlayingItem: { ...validSession.NowPlayingItem, Path: '' },
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    }
                ])),
                http.get(`${baseUrl}/Items/:itemId/Ancestors`, ({ request }) => {
                    ancestorCalls++;
                    expect(new URL(request.url).searchParams.get('userId')).to.equal('user-other');
                    return HttpResponse.json([{ Id: '1234', Type: 'CollectionFolder', Name: 'music' }]);
                })
            ], async function () {
                const jf = createJfApi({ ...defaultJfApiCreds, url: baseUrl });
                jf.libraries = [{ name: 'music', id: '1234', paths: ['/data/allmusic'], collectionType: 'music' }];
                try {
                    await initMockedApi(jf, baseUrl);
                    jf.user = { Id: 'user-admin', Name: 'MyUser' };

                    await jf.getRecentlyPlayed();
                    expect(ancestorCalls).to.equal(1);
                    expect(jf.players.size).to.equal(1);
                } finally {
                    await jf.destroy();
                }
            })();
        });

        it('Uses authenticated non-admin user Id for getAncestors even when session UserId differs', async function () {
            let queriedUserId: string | null = null;
            await withRequestInterception([
                http.get(`${baseUrl}/Sessions`, () => HttpResponse.json([
                    {
                        ...validSession,
                        UserId: 'different-session-user',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-nonadmin',
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    }
                ])),
                http.get(`${baseUrl}/Items/:itemId/Ancestors`, ({ request }) => {
                    queriedUserId = new URL(request.url).searchParams.get('userId');
                    return HttpResponse.json([{ Id: '1234', Type: 'CollectionFolder', Name: 'music' }]);
                })
            ], async function () {
                const jf = createJfUser({ ...defaultJfUserCreds, url: baseUrl });
                try {
                    await initMockedApi(jf, baseUrl);
                    jf.user = {
                        Id: 'authed-nonadmin-id',
                        Name: 'MyUser',
                        Policy: {
                            IsAdministrator: false,
                            AuthenticationProviderId: 'default',
                            PasswordResetProviderId: 'default'
                        }
                    };

                    await jf.getRecentlyPlayed();
                    expect(queriedUserId).to.equal('authed-nonadmin-id');
                    expect(jf.players.size).to.equal(1);
                } finally {
                    await jf.destroy();
                }
            })();
        });

        it('Caches missing CollectionFolder and rejects media without re-querying getAncestors', async function () {
            let ancestorCalls = 0;
            await withRequestInterception([
                http.get(`${baseUrl}/Sessions`, () => HttpResponse.json([
                    {
                        ...validSession,
                        UserId: 'user-nonadmin',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-1',
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    }
                ])),
                http.get(`${baseUrl}/Items/:itemId/Ancestors`, () => {
                    ancestorCalls++;
                    return HttpResponse.json([{ Id: 'root-1', Type: 'UserRootFolder' }]);
                })
            ], async function () {
                const jf = createJfUser({ ...defaultJfUserCreds, url: baseUrl });
                try {
                    await initMockedApi(jf, baseUrl);
                    jf.user = { Id: 'user-nonadmin', Name: 'MyUser' };

                    await jf.getRecentlyPlayed();
                    expect(ancestorCalls).to.equal(1);
                    expect(jf.players.size).to.equal(0);

                    await jf.getRecentlyPlayed();
                    expect(ancestorCalls).to.equal(1);
                } finally {
                    await jf.destroy();
                }
            })();
        });

        it('Handles getAncestors errors gracefully without aborting polling of other sessions', async function () {
            let failedItemCalls = 0;
            await withRequestInterception([
                http.get(`${baseUrl}/Sessions`, () => HttpResponse.json([
                    {
                        ...validSession,
                        UserId: 'user-nonadmin',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-fail',
                        NowPlayingItem: { ...validSession.NowPlayingItem, Id: 'item-err' },
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    },
                    {
                        ...validSession,
                        UserId: 'user-nonadmin',
                        UserName: 'MyUser',
                        DeviceId: 'client-device-ok',
                        NowPlayingItem: { ...validSession.NowPlayingItem, Id: 'item-ok' },
                        PlayState: { ...validSession.PlayState, IsPaused: false }
                    }
                ])),
                http.get(`${baseUrl}/Items/:itemId/Ancestors`, ({ params }) => {
                    if (params.itemId === 'item-err') {
                        failedItemCalls++;
                        return new HttpResponse(null, { status: 500 });
                    }
                    return HttpResponse.json([{ Id: '1234', Type: 'CollectionFolder', Name: 'music' }]);
                })
            ], async function () {
                const jf = createJfUser({ ...defaultJfUserCreds, url: baseUrl });
                try {
                    await initMockedApi(jf, baseUrl);
                    jf.user = { Id: 'user-nonadmin', Name: 'MyUser' };

                    await jf.getRecentlyPlayed();
                    expect(failedItemCalls).to.equal(1);
                    // Valid second session still processed despite first session's getAncestors 500
                    expect(jf.players.size).to.equal(1);

                    // Transient error was NOT poisoned into cache, so next poll retries failed item
                    await jf.getRecentlyPlayed();
                    expect(failedItemCalls).to.equal(2);
                } finally {
                    await jf.destroy();
                }
            })();
        });
    });
});
