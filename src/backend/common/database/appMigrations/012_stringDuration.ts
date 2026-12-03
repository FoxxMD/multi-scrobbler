import type { SqliteDatabase, Migration } from 'sqlite-up';
import type { MigrateBaseContext } from '../appMigrator.ts';
import { sql } from 'drizzle-orm';

const PLAY_TABLES = ['plays', 'play_inputs', 'plays_historical', 'historical_play_inputs'];

/** Every place a validated play (and so data.duration) is nested in a stored play */
export const DURATION_PATHS = [
    '$.data.duration',
    '$.original.play.data.duration',
    '$.scrobble.match.closestMatchedPlay.data.duration',
    '$.scrobble.match.transformedPlay.data.duration',
    '$.scrobble.mergedScrobble.data.duration',
];

/**
 * Convert string duration in stored plays to a number, or remove it if it is not numeric.
 *
 * Deezer Internal Source stored duration as a string (e.g. "215"), but the play schema requires a number so these rows fail to load.
 * Idempotent.
 * */
export const up: Migration<MigrateBaseContext>['up'] = async (db: SqliteDatabase, ctx: MigrateBaseContext | undefined): Promise<void> => {
    if(ctx === undefined) {
        throw new Error('Context must be defined');
    }
    ctx.logger.info('Converting string duration in stored plays to a number');
    for(const table of PLAY_TABLES) {
        for(const path of DURATION_PATHS) {
            await ctx.db.run(sql`update ${sql.identifier(table)} set play = json_set(play, ${path}, cast(json_extract(play, ${path}) as integer))
                where json_type(play, ${path}) = 'text'
                and json_extract(play, ${path}) != ''
                and json_extract(play, ${path}) not glob '*[^0-9]*'`);
            await ctx.db.run(sql`update ${sql.identifier(table)} set play = json_remove(play, ${path})
                where json_type(play, ${path}) = 'text'`);
        }
    }
    ctx.logger.info('Done.');
};

export const down: Migration<MigrateBaseContext>['down'] = async (db: SqliteDatabase, ctx: MigrateBaseContext | undefined): Promise<void> => {
    // the number is the valid form, nothing to undo
};
