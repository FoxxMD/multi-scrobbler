import { expect } from 'chai';
import { describe, it } from 'mocha';
import type { DeezerInternalTrackData } from '../../common/infrastructure/config/source/deezer.ts';
import DeezerInternalSource from '../../sources/DeezerInternalSource.ts';
import track from './track.json' with { type: "json" };

const withDuration = (DURATION: unknown) => ({ ...track, DURATION }) as unknown as DeezerInternalTrackData;

describe('#Deezer Internal Play Formatting', function () {

    it('coerces a string DURATION to a number', function () {
        expect(DeezerInternalSource.formatPlayObj(withDuration('224')).data.duration).to.eq(224);
    });

    it('keeps a numeric DURATION', function () {
        expect(DeezerInternalSource.formatPlayObj(withDuration(224)).data.duration).to.eq(224);
    });

    it('treats an undefined DURATION as unknown', function () {
        expect(DeezerInternalSource.formatPlayObj(withDuration(undefined)).data.duration).to.be.undefined;
    });

    it('treats an empty DURATION as unknown', function () {
        expect(DeezerInternalSource.formatPlayObj(withDuration('')).data.duration).to.be.undefined;
    });
});
