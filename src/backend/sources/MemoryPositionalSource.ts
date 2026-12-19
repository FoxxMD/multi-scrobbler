import type {InternalConfig} from "../common/infrastructure/Atomic.ts";
import MemorySource from "./MemorySource.ts";
import type {SourceConfig} from "../common/infrastructure/config/source/sources.ts";
import type {SourceType} from "../../core/Atomic.ts";
import type EventEmitter from "events";

/** A MemorySource whose players report accurate track positions */
export class MemoryPositionalSource extends MemorySource {
    constructor(type: SourceType, name: string, config: SourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super(type, name, config, internal, emitter);
        this.playerProfile = {position: 'precise'};
    }
}
