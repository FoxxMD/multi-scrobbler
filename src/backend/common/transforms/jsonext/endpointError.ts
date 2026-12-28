import type { Logger } from "@foxxmd/logging";
import { isErrorIsh, type ErrorIsh } from "../../../../core/ErrorUtils.ts";
import { truncateStringToLength } from "../../../../core/StringUtils.ts";
import { isSuperAgentResponseError } from "../../errors/ErrorUtils.ts";
import { EndpointError } from "../../errors/MSErrors.ts";
import { isNodeNetworkException } from "../../errors/NodeErrors.ts";
import { jsonExtMessageErrorSchema } from "./JsonExtTransformerUtil.ts";

const MAX_DEPTH = 5;
const truncate = truncateStringToLength(500);
const truncateText = truncateStringToLength(200);
const truncateLog = truncateStringToLength(10000);

/** Copies an error-shaped payload by hand: deserializeError picks a class from `name`, which would let a response change how MS handles the failure */
const fromErrorIsh = (val: ErrorIsh, depth = 1): Error => {
    const next = depth < MAX_DEPTH && isErrorIsh(val.cause) ? fromErrorIsh(val.cause, depth + 1) : undefined;
    const err = new EndpointError(truncate(String(val.message)), { cause: next });
    if (typeof val.name === 'string') {
        err.name = truncate(val.name);
    }
    // logs print only the stack, and our own would only point at this function
    err.stack = typeof val.stack === 'string' ? truncateLog(val.stack) : `${err.name}: ${err.message}`;
    return err;
};

const fromBody = (text: string): Error => {
    let payload: unknown;
    try {
        payload = JSON.parse(text);
    } catch {
        // not json, shown as text
    }
    const shape = jsonExtMessageErrorSchema.safeParse(payload);
    if (shape.success) {
        const { message, reason } = shape.data.error;
        const because = reason === undefined ? '' : ` => caused by: ${truncate(reason)}`;
        return new EndpointError(`Response error: ${truncate(message)}${because}`);
    }
    if (isErrorIsh(payload)) {
        return fromErrorIsh(payload);
    }
    return new EndpointError(`Response text: ${truncateText(text)}`);
};

/** Wrap a failed superagent request with what is known about the failure, and log any response body */
export const toEndpointError = (e: unknown, logger: Logger): Error => {
    const res = isSuperAgentResponseError(e) ? e : undefined;
    const status = res?.status;

    if (status === undefined) {
        let message = 'Request to the endpoint failed';
        // superagent timeouts have a string errno so they do not pass isNodeNetworkException
        if (typeof e === 'object' && e !== null && 'timeout' in e) {
            message = 'Timed out waiting for the endpoint to respond';
        } else if (isNodeNetworkException(e)) {
            message = `Network error occurred while trying to reach the endpoint: ${e.code}`;
        }
        return new EndpointError(message, { cause: e });
    }

    const message = `The endpoint responded with a ${status} error`;
    const text = res?.response?.text ?? '';
    if (text.trim() === '') {
        return new EndpointError(message, { cause: e });
    }
    logger.warn(`Endpoint responded with ${status} and body: ${truncateLog(text)}`);
    // the body says why the status happened, so it replaces the superagent error as the cause
    return new EndpointError(message, { cause: fromBody(text) });
};
