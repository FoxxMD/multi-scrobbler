import { expect } from 'chai';
import { describe, it } from 'mocha';
import dayjs from 'dayjs';
import { SOURCE_SOT } from '../../../core/Atomic.ts';
import { createGetScrobblesForTimeRangeFunc } from '../../utils/ListenFetchUtils.ts';

const play = {data: {track: 'a', artists: ['b'], playDate: dayjs()}, meta: {}};
const fetcher = {getPagelessTimeRangeListens: async () => ({data: [play], meta: {more: false}})} as any;

describe('createGetScrobblesForTimeRangeFunc', () => {
    it('stamps sourceSOT on fetched plays when provided', async () => {
        const plays = await createGetScrobblesForTimeRangeFunc(fetcher, undefined, SOURCE_SOT.HISTORY)({limit: 1});
        expect(plays[0].meta.sourceSOT).to.eq(SOURCE_SOT.HISTORY);
    });
    it('leaves plays untouched otherwise', async () => {
        const plays = await createGetScrobblesForTimeRangeFunc(fetcher)({limit: 1});
        expect(plays[0].meta.sourceSOT).to.be.undefined;
    });
});
