import { loggerTest } from "@foxxmd/logging";
import { expect } from 'chai';
import dayjs from 'dayjs';
import EventEmitter from "events";
import { describe, it } from 'mocha';
import { ChromecastSource } from "../../sources/ChromecastSource.ts";

const createSource = (): ChromecastSource => new ChromecastSource('Test', {
    id: `test-${Date.now()}`,
    data: { useAutoDiscovery: false, devices: [] },
    options: {}
} as any, { localUrl: new URL('http://test'), configDir: 'test', dataDir: 'test', logger: loggerTest, version: 'test' }, new EventEmitter());

const app = (playerId: string, badData: boolean) => ({
    playerId,
    stale: false,
    badData,
    badDataAt: dayjs().subtract(120, 's'),
    logger: loggerTest,
}) as any;

describe('Chromecast pruneApplications', function () {
    it('deletes a player whose own applications all have bad data, even if another player has good data', function () {
        const source = createSource();
        const deleted: string[] = [];
        // the player must exist or the bad-data branch is skipped
        source.players.set('p1', {} as any);
        source.deletePlayer = (id: string) => { deleted.push(id); };
        source.devices.set('dev', {
            client: { connected: true },
            applications: new Map([
                ['t1', app('p1', true)],
                ['t2', app('p2', false)],
            ]),
        } as any);

        (source as any).pruneApplications();

        expect(deleted).to.eql(['p1']);
    });

    it('keeps a player that still has an application with good data', function () {
        const source = createSource();
        const deleted: string[] = [];
        source.players.set('p1', {} as any);
        source.deletePlayer = (id: string) => { deleted.push(id); };
        source.devices.set('dev', {
            client: { connected: true },
            applications: new Map([
                ['t1', app('p1', true)],
                ['t2', app('p1', false)],
            ]),
        } as any);

        (source as any).pruneApplications();

        expect(deleted).to.eql([]);
    });
});
