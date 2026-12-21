import type { SqliteDatabase, Migration } from 'sqlite-up';
import type { MigrateBaseContext } from '../appMigrator.ts';
import { sql } from 'drizzle-orm';

const PLAY_TABLES = ['plays', 'play_inputs', 'plays_historical', 'historical_play_inputs'];

/**
 * Teal.fm records store MBIDs as `mbid:<uuid>` URIs. They were saved as-is into credit metadata (and mbidIdentifier),
 * which Listenbrainz rejects as invalid MBIDs. Strip the prefix. Idempotent.
 *
 * playHash is unaffected, credit metadata is not part of it.
 * */
export const up: Migration<MigrateBaseContext>['up'] = async (db: SqliteDatabase, ctx: MigrateBaseContext | undefined): Promise<void> => {
    if(ctx === undefined) {
        throw new Error('Context must be defined');
    }
    ctx.logger.info('Removing "mbid:" prefix from stored MusicBrainz ids');
    for(const table of PLAY_TABLES) {
        await ctx.db.run(sql`update ${sql.identifier(table)} set play = replace(play, '"id":"mbid:', '"id":"') where play like '%"id":"mbid:%'`);
    }
    for(const table of ['plays', 'plays_historical']) {
        await ctx.db.run(sql`update ${sql.identifier(table)} set mbidIdentifier = replace(mbidIdentifier, 'mbid:', '') where mbidIdentifier like '%mbid:%'`);
    }
    ctx.logger.info('Done.');
};

export const down: Migration<MigrateBaseContext>['down'] = async (db: SqliteDatabase, ctx: MigrateBaseContext | undefined): Promise<void> => {
    // prefix was never valid, nothing to undo
};
