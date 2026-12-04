import { COMPONENT_AUTH_TYPE, type ComponentAuthType } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { AuthError } from "../../common/errors/MSErrors.ts";
import AbstractSource from "../../sources/AbstractSource.ts";
import { MemoryPositionalSource } from "../../sources/MemoryPositionalSource.ts";
import MemorySource from "../../sources/MemorySource.ts";

// production defaults wait/idle in hundreds of ms (queue idle before queueEmptied, stop() polling for processing to finish)
export class TestSource extends AbstractSource {
    override queueIdleMs: number = 1;
    override queueConcurrency: number = 1;
    override stopPollingWaitInterval: number = 10;
    handle(plays: PlayObject[]) {
        this.scrobble(plays);
    }
}

export class TestAuthSource extends TestSource {
    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.interactive;
    override requiresAuth: boolean = true;
    override canPoll: boolean = true;

    token?: string;
    unrecoverable: boolean = false;

    doAuthentication = async () => {
        if (this.token === undefined) {
            throw new AuthError('No token', {unrecoverable: this.unrecoverable});
        }
        return true;
    }

    handleAuthCodeCallback = async ({code}: {code: string}) => {
        this.token = code;
        return true;
    }
}

export class TestMemorySource extends MemorySource {
    override queueIdleMs: number = 1;
    override stopPollingWaitInterval: number = 10;
}

export class TestMemoryPositionalSource extends MemoryPositionalSource {
    override queueIdleMs: number = 1;
    override stopPollingWaitInterval: number = 10;
}