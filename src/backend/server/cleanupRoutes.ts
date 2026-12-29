import type { Logger } from "@foxxmd/logging";
import type { createTypedRouter } from "@minisylar/express-typed-router";
import bodyParser from "body-parser";
import dayjs from "dayjs";
import { count, eq } from "drizzle-orm";
import { setImmediate } from "node:timers/promises";
import * as z from "zod";
import { cleanupBodySchema, type ClientJobPlaysSummaryJson, issueQueryRange, mirrorCleanupBodySchema, type MirrorApiJson, mirrorIssueListQuerySchema, mirrorIssuesQuerySchema, type MirrorIssueSummaryJson, mirrorUpdateSchema } from "../../core/Job.ts";
import { orphanedCleanupBodySchema, type OrphanedComponentJson } from "../../core/Api.ts";
import { JobTargetRepository } from "../common/database/drizzle/repositories/JobTargetRepository.ts";
import { DrizzlePlayRepository } from "../common/database/drizzle/repositories/PlayRepository.ts";
import { components, plays } from "../common/database/drizzle/schema/schema.ts";
import type ScrobbleSources from "../sources/ScrobbleSources.ts";
import { MirrorRepository } from "../common/database/drizzle/repositories/MirrorRepository.ts";
import type ScrobbleClients from "../scrobblers/ScrobbleClients.ts";
import { toMirrorApiJson } from "../jobs/jobApi.ts";
import type { JobManager } from "../jobs/JobManager.ts";
import { JobConflictError } from "../jobs/JobRunner.ts";
import { MirrorNotFoundError } from "../jobs/MirrorService.ts";

type Router = ReturnType<typeof createTypedRouter>;
type Res = {status: (n: number) => {json: (b: unknown) => unknown}};

const jsonParser = bodyParser.json({type: ['text/*', 'application/json']});
const idParams = z.object({id: z.coerce.number().int().positive()});

/** Mirror pages and cleanup of the plays import jobs created in Clients */
export const setupCleanupRoutes = (router: Router, jobs: JobManager, sources: ScrobbleSources, clients: ScrobbleClients, logger: Logger) => {

    const conflictOr = (res: Res, e: unknown) => {
        if (e instanceof JobConflictError) {
            res.status(409).json({error: e.message});
            return;
        }
        if (e instanceof MirrorNotFoundError) {
            // deleted while the request was handled
            res.status(404).json({error: 'Mirror not found'});
            return;
        }
        throw e;
    }

    /** the mirror's details if it belongs to the requester, otherwise responds 404 */
    const userMirror = async (req: {auth?: {userId: string}}, res: Res, id: number) => {
        const mirror = await new MirrorRepository(jobs.db, {logger}).getById(id);
        if (mirror === undefined || mirror.userId !== req.auth!.userId) {
            res.status(404).json({error: 'Mirror not found'});
            return undefined;
        }
        return mirror;
    }

    const mirrorJson = async (id: number): Promise<MirrorApiJson> => toMirrorApiJson((await jobs.mirrors.get(id))!);

    router.get('/mirrors', {docs: {operationId: 'get-mirrors'}, tags: ['Mirrors'], summary: 'Get Mirrors', description: "The requester's mirrors"}, async (req, res) => {
        const mirrors = await new MirrorRepository(jobs.db, {logger}).findForUser(req.auth!.userId);
        return res.json(await Promise.all(mirrors.map(x => mirrorJson(x.id))));
    });

    router.get('/mirrors/:id', {docs: {operationId: 'get-mirror'}, paramsSchema: idParams, tags: ['Mirrors'], summary: 'Get Mirror'}, async (req, res) => {
        if (await userMirror(req, res, req.params.id) === undefined) {
            return;
        }
        return res.json(await mirrorJson(req.params.id));
    });

    router.get('/mirrors/:id/issues', {docs: {operationId: 'get-mirror-issues'}, paramsSchema: idParams, querySchema: mirrorIssuesQuerySchema, tags: ['Mirrors'], summary: 'Get Mirror Data Issues', description: 'Counts of scrobbles with bad timestamps (before 1970-01-02) and of bursts (the same track scrobbled again within seconds). Read-only'}, async (req, res) => {
        if (await userMirror(req, res, req.params.id) === undefined) {
            return;
        }
        return res.json(await jobs.mirrors.issueSummary(req.params.id, issueQueryRange(req.query)) satisfies MirrorIssueSummaryJson);
    });

    router.get('/mirrors/:id/issues/list', {docs: {operationId: 'get-mirror-issue-list'}, paramsSchema: idParams, querySchema: mirrorIssueListQuerySchema, tags: ['Mirrors'], summary: 'List Mirror Data Issues', description: 'Bursts, and scrobbles with bad timestamps that are not in a burst, oldest first. Read-only'}, async (req, res) => {
        if (await userMirror(req, res, req.params.id) === undefined) {
            return;
        }
        const {offset, limit} = req.query;
        return res.json(await jobs.mirrors.issueGroups(req.params.id, {range: issueQueryRange(req.query), offset, limit}));
    });

    router.patch('/mirrors/:id', {docs: {operationId: 'update-mirror'}, paramsSchema: idParams, middleware: [jsonParser], bodySchema: mirrorUpdateSchema, tags: ['Mirrors'], summary: 'Update Mirror'}, async (req, res) => {
        if (await userMirror(req, res, req.params.id) === undefined) {
            return;
        }
        await jobs.mirrors.rename(req.params.id, req.body.name);
        return res.json(await mirrorJson(req.params.id));
    });

    router.delete('/mirrors/:id', {docs: {operationId: 'delete-mirror'}, paramsSchema: idParams, tags: ['Mirrors'], summary: 'Delete Mirror', description: 'Deletes the mirror and all its scrobbles in the background (202), then sends `mirrorDeleted`. 409 while any job uses it'}, async (req, res) => {
        if (await userMirror(req, res, req.params.id) === undefined) {
            return;
        }
        try {
            await jobs.mirrors.startDelete(req.params.id);
        } catch (e) {
            conflictOr(res, e);
            return;
        }
        return res.status(202).json({});
    });

    router.post('/mirrors/:id/cleanup', {docs: {operationId: 'cleanup-mirror'}, paramsSchema: idParams, middleware: [jsonParser], bodySchema: mirrorCleanupBodySchema, tags: ['Mirrors'], summary: 'Clean Up Mirror', description: "Compact or delete the mirror's scrobbles, all or those played in a range, in the background (202). 409 while a job using it imports or exports"}, async (req, res) => {
        if (await userMirror(req, res, req.params.id) === undefined) {
            return;
        }
        const {action, range} = req.body;
        const ms = range === undefined ? undefined : [dayjs(range.from).valueOf(), dayjs(range.to).valueOf()] as [number, number];
        if (ms !== undefined && ms[0] > ms[1]) {
            return res.status(400).json({error: 'range.from must be before range.to'});
        }
        try {
            await jobs.mirrors.startCleanup(req.params.id, {action, range: ms});
        } catch (e) {
            conflictOr(res, e);
            return;
        }
        return res.status(202).json({});
    });

    /** The requester's components that have Plays but are not in the running configuration. Undefined (409) while that is not known yet */
    const orphanedComponents = async (userId: string, res: Res): Promise<OrphanedComponentJson[] | undefined> => {
        if (!sources.configLoaded || !clients.configLoaded) {
            res.status(409).json({error: 'Sources and Clients are not loaded. Wait for startup to finish, or fix your configuration and restart.'});
            return undefined;
        }
        // same identity used to find a component's row on startup
        const loaded = new Set([
            ...sources.sources.map(x => JSON.stringify(['source', x.type, x.getUid()])),
            ...clients.clients.map(x => JSON.stringify(['client', x.type, x.getUid()])),
        ]);
        const rows = await jobs.db.select({id: components.id, name: components.name, type: components.type, mode: components.mode, uid: components.uid, plays: count(plays.id)})
            .from(components)
            .innerJoin(plays, eq(plays.componentId, components.id))
            .where(eq(components.userId, userId))
            .groupBy(components.id);
        return rows.filter(x => !loaded.has(JSON.stringify([x.mode, x.type, x.uid]))).map(({uid, ...rest}) => rest);
    }

    router.get('/components/orphaned', {docs: {operationId: 'get-orphaned-components'}, tags: ['Source/Client'], summary: 'Get Orphaned Components', description: 'Sources and Clients that have Plays but are not in the running configuration, including those that are disabled or failed to load. 409 until configuration is loaded'}, async (req, res) => {
        const orphaned = await orphanedComponents(req.auth!.userId, res);
        if (orphaned === undefined) {
            return;
        }
        return res.json(orphaned);
    });

    router.post('/components/orphaned/cleanup', {docs: {operationId: 'cleanup-orphaned-components'}, middleware: [jsonParser], bodySchema: orphanedCleanupBodySchema, tags: ['Source/Client'], summary: 'Delete Orphaned Component Plays', description: 'Deletes every Play of the given orphaned components. Ids that are not orphaned are ignored. 409 until configuration is loaded'}, async (req, res) => {
        const orphaned = await orphanedComponents(req.auth!.userId, res);
        if (orphaned === undefined) {
            return;
        }
        const targetRepo = new JobTargetRepository(jobs.db, {logger});
        let deleted = 0;
        for (const {id, name} of orphaned.filter(x => req.body.ids.includes(x.id))) {
            logger.info(`User requested deletion of all Plays of orphaned component ${name} (${id})`);
            const repo = new DrizzlePlayRepository(jobs.db, {logger, componentId: id});
            while (true) {
                const ids = (await jobs.db.select({id: plays.id}).from(plays).where(eq(plays.componentId, id)).limit(1000)).map(x => x.id);
                if (ids.length === 0) {
                    break;
                }
                // export stats count plays in the client, remember the ones that are about to be gone
                const removed = await repo.countStatesByJob(ids);
                await repo.deleteByIds(ids);
                for (const [jobId, states] of removed) {
                    await targetRepo.addRemoved(jobId, id, states);
                }
                deleted += ids.length;
                // sqlite is synchronous, let scrobbling and requests run between batches
                await setImmediate();
            }
        }
        return res.json({deleted});
    });

    /** the Client, otherwise responds 404 */
    const client = (res: Res, id: number) => {
        const c = clients.clients.find(x => x.componentId === id);
        if (c === undefined) {
            res.status(404).json({error: 'Client not found'});
        }
        return c;
    }

    router.get('/components/:id/job-plays/summary', {docs: {operationId: 'get-client-job-plays-summary'}, paramsSchema: idParams, tags: ['Jobs'], summary: 'Get Client Job Plays Summary', description: 'Counts of the scrobbles import jobs created in a Client'}, async (req, res) => {
        if (client(res, req.params.id) === undefined) {
            return;
        }
        return res.json(await jobs.clientJobPlaysSummary(req.params.id) satisfies ClientJobPlaysSummaryJson);
    });

    router.post('/components/:id/cleanup/job-plays', {docs: {operationId: 'cleanup-client-job-plays'}, paramsSchema: idParams, middleware: [jsonParser], bodySchema: cleanupBodySchema, tags: ['Jobs'], summary: 'Clean Up Client Job Plays', description: "Compact or delete every scrobble import jobs created in this Client, including those of deleted jobs, in the background (202). Scrobbles still in the queue are skipped. 409 while a job exports to the Client"}, async (req, res) => {
        if (client(res, req.params.id) === undefined) {
            return;
        }
        try {
            await jobs.cleanupClientJobPlays(req.params.id, req.body.action);
        } catch (e) {
            conflictOr(res, e);
            return;
        }
        return res.status(202).json({});
    });
}
