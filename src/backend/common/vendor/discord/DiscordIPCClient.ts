import { childLogger } from "@foxxmd/logging";
import type {AbstractApiOptions} from "../../infrastructure/Atomic.ts";
import type {ActivityData, DiscordIPCData, DiscordStrongData} from "../../infrastructure/config/client/discord.ts";
import EventEmitter from "events";
import { getRoot } from "../../../ioc.ts";
import { Client, type SetActivity } from "@xhayper/discord-rpc";
import {realpathSync} from 'fs';
import {sep, join} from 'path';
import type {PathData} from "@xhayper/discord-rpc/dist/transport/IPC.js";
import { removeUndefinedKeys } from '../../../../core/DataUtils.ts';
import { playStateToActivityData } from "./DiscordUtils.ts";
import { DiscordAbstractClient } from "./DiscordAbstractClient.ts";
import dayjs from "dayjs";
import { isPlayObject, type SourcePlayerObj } from "../../../../core/PlaySchema.ts";
import { mergeSimpleError, SimpleError } from "../../errors/MSErrors.ts";
import { UpstreamError } from "../../errors/UpstreamError.ts";

export class DiscordIPCClient extends DiscordAbstractClient {

    declare config: DiscordIPCData;

    activityTimeout?: NodeJS.Timeout;

    ready: boolean = false;

    closeErrors: string[] = [];

    appError: boolean = false;

    declare client: Client;

    constructor(name: any, config: DiscordStrongData, options: AbstractApiOptions) {
        const ipcData = configToIPCConfig(config);
        super('IPC', name, ipcData, options);
        this.logger = childLogger(options.logger);
        this.emitter = new EventEmitter();
        this.cache = getRoot().items.cache();
        this.covertArtApi = getRoot().items.coverArtApi;
    }

    async initClient() {
        const {
            ipcLocations = []
        } = this.config;
        const pathList: PathData[] = [...ipcLocations.map(x => ({platform: typeof x === 'string' ? ['linux','darwin'] as NodeJS.Platform[] : ['linux','darwin','win32'] as NodeJS.Platform[], format: (_: number) =>  x})), ...defaultPathList];
        const canidatePaths = pathList.filter(x => x.platform.includes(process.platform));
        const candidateHint = canidatePaths.map(x => {
            const res = x.format(0);
            if(typeof res === 'string') {
                return res;
            }
            return `${res[1]}:${res[0]}`;
        })
        this.logger.verbose(`Candidate IPC Paths:\n${candidateHint.join('\n')}`);
        this.client = new Client({
            clientId: this.config.applicationId,
            transport: {
                type: "ipc",
                pathList: canidatePaths
            }
        });
        this.client.on("ready", async () => {
            this.ready = true;
            this.logger.info('IPC Connection READY');
            this.emitter.emit('ready', {ready: true});
            this.closeErrors = [];
            this.appError = false;
        });
        this.client.on('error', (e) => {
            this.logger.error(e);
        });
        this.client.transport.on('error', (e) => {
            this.logger.error(e);
        });
        this.client.on('debug', (e) => {
            this.logger.debug(e);
        });
        this.client.transport.on('message', (e) => {
            this.logger.debug(e);
        });
        this.client.transport.on('close', (e) => {
            const closeError = e === undefined ? 'Unknown reason' : (typeof e === 'string' ? e : `${e.code} - ${e.message}`);
            this.closeErrors.push(closeError);
            this.logger.warn(`Closed by transport: ${closeError}`);
            if(e !== undefined && typeof e !== 'string') {
                if(e.code === 4000) {
                    this.appError = true;
                    this.emitter.emit('stopped', { authFailure: true });
                }
            }
            this.ready = false;
            clearTimeout(this.activityTimeout);
            this.activityTimeout = undefined;
        });
     }

    async tryConnect() {
        this.closeErrors = [];
        try {
            await this.client.login();
        } catch(e: any) {
            if(e.message.includes('Unable to find any Discord client')) {
                throw new SimpleError('There are no files paths to existing unix sockets and no TCP connections available', {shortStack: true});
            }
            if(e.message.includes('Connection timed out') || e.message.includes('Could not connect')) {
                throw new SimpleError(`Unable to connect to Discord Client using IPC => ${e.message}${this.closeErrors.length > 0 ? ` | Close Error => ${this.closeErrors.join(', ')}` : ''}`, {shortStack: true});
            }
            throw new UpstreamError(`Unable to connect to Discord Client using IPC${this.closeErrors.length > 0 ? ` | Close Error => ${this.closeErrors.join(', ')}` : ''}`, {cause: e});
        }
    }

    async tryAuthenticate() {
        if(this.appError) {
            throw new SimpleError('Client ID is not valid');
        }
        return true;
    }

    async sendActivity(data?: SourcePlayerObj | undefined) {
        if (data === undefined || data.play === undefined) {
            await this.sendClearActivity();
            return;
        }
        const { activity: msActivity, artUrl } = playStateToActivityData(data, {statusDisplay: this.config.statusDisplay});
        const assets = await this.getArtAsset(data.play, artUrl, false);
        if (assets !== undefined) {
            const {
                assets: msAssets = {}
            } = msActivity;
            msActivity.assets = {
                ...msAssets,
                ...assets
            }
        }
        const activity = activityDataToSetActivity(msActivity);
        await this.client.user?.setActivity(activity);

        const play = (isPlayObject(data) ? data : data.play);

        let clearTime = dayjs().add(260, 'seconds'); // funny number
        if (msActivity.timestamps?.end !== undefined) {
            clearTime = dayjs.unix(Math.floor(msActivity.timestamps.end as number / 1000));
        } else if (play.data?.duration !== undefined) {
            clearTime = dayjs().add(play.data.duration, 'seconds')
        }
        if (this.activityTimeout !== undefined) {
            clearTimeout(this.activityTimeout);
        }
        this.activityTimeout = setTimeout(() => {
            this.sendClearActivity();
        }, Math.abs(clearTime.diff(dayjs(), 'ms')));
    }

    async sendClearActivity() {
        if (this.activityTimeout !== undefined) {
            clearTimeout(this.activityTimeout);
            this.activityTimeout = undefined;
        }
        await this.client.user?.clearActivity();
    }

    async checkOkToSend(): Promise<[boolean, string?, string?]> {
        if(this.appError) {
            return [false, 'applicationId is invalid', 'debug'];
        }
        if(!this.ready || !this.client.transport.isConnected) {
            try {
                await this.tryConnect();
            } catch (e) {
                const err = mergeSimpleError(e as Error);
                return [false, err.message, 'debug'];
            }
        }
        return [true];
    }
}

export const configToIPCConfig = (data: DiscordStrongData): DiscordIPCData => {
    if(data.applicationId === undefined) {
        throw new Error('Must contain applicationId');
    }
    const {
        ipcLocations = []
    } = data;
    const parsedPaths: (string | [number, string])[] = [];
    for(const p of ipcLocations) {
        if(Array.isArray(p)) {
            if(typeof p[0] === 'number' && typeof p[1] === 'string')
            parsedPaths.push([p[0],p[1]]);
        } else {
            const sp = p.split(':');
            if(sp.length > 1) {
                parsedPaths.push([parseInt(sp[1]), sp[0]]);
            } else {
                parsedPaths.push(p);
            }
        }
    }
    return {
        ...data,
        ipcLocations: parsedPaths
    } as DiscordIPCData;
}

const getTempDir = () => {
    const { XDG_RUNTIME_DIR, TMPDIR, TMP, TEMP } = process.env;
    return realpathSync(XDG_RUNTIME_DIR ?? TMPDIR ?? TMP ?? TEMP ?? `${sep}tmp`);
};

const defaultPathList: PathData[] = [
    {
        platform: ["win32"],
        format: (id) => `\\\\?\\pipe\\discord-ipc-${id}`
    },
    {
        platform: ["darwin", "linux"],
        format: (id) => {
            // macOS / Linux path
            return join(getTempDir(), `discord-ipc-${id}`);
        }
    },
    {
        platform: ["linux"],
        format: (id) => {
            // snap
            return join(getTempDir(), "snap.discord", `discord-ipc-${id}`);
        }
    },
    {
        platform: ["linux"],
        format: (id) => {
            // flatpak
            return join(getTempDir(), "app", "com.discordapp.Discord", `discord-ipc-${id}`);
        }
    }
];

export const activityDataToSetActivity = (data: ActivityData): SetActivity => {
    const {
        activityType,
        assets:{
            largeImage,
            largeText,
            largeUrl,
            smallImage,
            smallText,
            smallUrl
        } = {},
        timestamps: {
            start,
            end
        } = {},
        ...rest
    } = data;

    const activity: SetActivity = removeUndefinedKeys<SetActivity>({
        // @ts-expect-error its fine its an enum thing
        type: activityType,
        largeImageUrl: largeUrl,
        largeImageText: largeText,
        largeImageKey: largeImage,
        smallImageKey: smallImage,
        smallImageText: smallText,
        smallImageUrl: smallUrl,
        startTimestamp: start,
        endTimestamp: end,
        ...rest
    });

    return activity;
}