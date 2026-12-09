import { loggerTest } from "@foxxmd/logging";
import chai from 'chai';
import asPromised from 'chai-as-promised';
import { describe, it } from 'mocha';
import { ATProtoUnauthenticatedApiClient } from '../common/vendor/atproto/ATProtoUnauthenticatedApiClient.ts';

chai.use(asPromised);

describe('ATProto API client identifier', function () {

    it('throws when the identifier cannot be turned into a handle', function () {
        chai.expect(() => new ATProtoUnauthenticatedApiClient('test', {identifier: 'not a handle.com'} as any, {logger: loggerTest}))
            .to.throw('Unable to resolve identifier');
    });
});
