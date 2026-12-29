import { expect } from 'chai';
import dayjs from 'dayjs';
import { describe, it } from 'mocha';
import { plays } from '../../common/database/drizzle/schema/schema.ts';
import type { DbConcrete } from '../../common/database/drizzle/drizzleUtils.ts';
import { TestScrobbler } from '../scrobbler/TestScrobbler.ts';
import { fixtureCreatePlay } from '../utils/databaseFixtures.ts';
import { transientDb } from '../utils/TransientTestUtils.ts';

let sharedDb: DbConcrete;

class SharedDbScrobbler extends TestScrobbler {
    protected override async getDatabase() {
        return sharedDb;
    }
}

describe('Component retention cleanup', function () {

    it('does not delete the Plays of other components', async function () {
        sharedDb = await transientDb();
        const first = new SharedDbScrobbler({ name: 'first', id: 'retention-first' });
        const second = new SharedDbScrobbler({ name: 'second', id: 'retention-second' });
        await first.initialize();
        await second.initialize();

        const old = dayjs().subtract(1, 'year');
        for (const client of [first, second]) {
            await sharedDb.insert(plays).values({ ...fixtureCreatePlay({ componentId: client.componentId, state: 'duped' }), updatedAt: old, seenAt: old });
        }

        await first.retentionCleanup();

        const remaining = await sharedDb.select({ componentId: plays.componentId }).from(plays);
        expect(remaining).eql([{ componentId: second.componentId }]);
        sharedDb.$client.close();
    });
});
