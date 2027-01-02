---
title: Exporting
description: Exporting Plays
---

**Exporting** takes a range of Plays (scrobbles) from a **Mirror** and sends them to the [Clients](/configuration/clients) you specify.

> **IMPORTANT:**
>
> Exported Plays go through a Client **the same way as live scrobbles.** That is to say: they are sent to the Client's queue, like a normal Play from a [Source](/configuration/sources), and go through the same processing as all other Plays. Expand the section below for a more detailed explanation and visualization.

> **NOTE: Understanding Job Exports and Client Interactions**
>
> It's important to understand that Jobs, when exporting, *only* ever interact with Multi-Scrobbler's [Client](/configuration/clients) *entity* and not the downstream service itself.
>
> <details>
>   <summary>What's the difference?</summary>
>
>   * Client (Multi-Scrobbler) - The "[Koito](/configuration/clients/koito)" representation within MS. Responsible for queueing Plays, processing them, and then scrobbling *downstream* to the (actual service)
>     * It keeps Plays it has seen/processed in the MS database
>   * Client (actual service) - The literal Koito instance that that the Client (Multi-Scrobbler) scrobbles to.
> </details>
>
> The Job "exports" Plays to the Client *within multi-scrobbler* by adding Plays to the Client's queue. This is the extent of a Job's interaction with Clients.
>
> After a Play is added to the Client's queue it goes through the same processing any Play from a [Source](/configuration/sources) would go through, including the Client's own Transforms, duplicate checks, etc..
>
> *So, when a Job mentions exporting to a "Client" or that plays were skipped being sent to a "Client" it means the Client **within Multi-Scrobbler**.*
>
> > **NOTE: Simplified Walkthrough and Visualization**
> >
> > The (simplified) Job export process works like this:
> >
> > 1. Job pulls page Y containing X number of Plays from its [Mirror](/transfer/importing) and iterates them:
> > 2. Checks a Play to see if exists in the *Multi-Scrobbler database* for *Client (Multi-Scrobbler)*. If it exists then it skipped being exported
> > 3. If it does not exist in MS database then it "Exports" this Play by sending it to the queue for *Client (Multi-Scrobbler)*
> > 4. Move to the next Play, repeat 2-4
> > 5. When its runs out of Plays in page Y, go back to 1.
> >
> > **Normal Play Flow:**
> >
> > Visually, this is the normal Play/Scrobble flow (not a Job) from a Source to a *Client (Multi-Scrobbler)* to the downstream *(actual service) Client*
> >
> > ```mermaid
> > flowchart TD
> >     Source[MS Source]
> >
> >     subgraph Client[MS Client]
> >         direction TD
> >         Queue[(Queue)]
> >         Process[Process Queue]
> >         Queue --> Process
> >     end
> >
> >     Downstream[Downstream Service]
> >
> >     Source -->|Play| Queue
> >     Process -->|"scrobble (on success)"| Downstream
> > ```
> >
> > **Play in Job Export:**
> >
> > Visually, this is the same normal Play/Scrobble flow but it also shows how a Job processes and exports Plays to a *Client (Multi-Scrobbler)*
> >
> > ```mermaid
> > flowchart TB
> >     subgraph Sources[" "]
> >         direction TB
> >         Source[MS Source]
> >         Job[Job]
> >         Mirror[(Mirror)]
> >         Job -->|import| Mirror
> >         Mirror -->|data| Job
> >     end
> >
> >     subgraph Client[MS Client]
> >         direction TB
> >         Queue[(Queue)]
> >         Process[Process Queue]
> >         Queue --> Process
> >     end
> >
> >     Downstream[Downstream Service]
> >
> >     Source -->|Play| Queue
> >     Job -->|"export (Play)"| Queue
> >     Process -->|"scrobble (on success)"| Downstream
> > ```

The Client always skips Plays that Multi-Scrobbler already sent to it. Because of this, you can export the same Plays N times without duplicates on the service.

## Transforms and Filtering

You can set [**Transforms**](/configuration/transforms) for the export settings of Job. They modify Play data before they go to each Client, the same as a [`postCompare` hook](/configuration/transforms/#hook) on a Source. You can apply transforms from an existing Source/Client or use a [preset](/configuration/transforms#presets). Be aware that exports are only as fast the [slowest transform](#transforms).

A Stage in the Job's Transforms can also tell the Job to skip a Play, or to add it to the Client in the **Needs Review** state. See [Play State Control in Import/Export Jobs](/configuration/transforms#play-state-control-jobs).

## Failed Plays

If many exported Plays fail in a row, the Export stops and shows the last error. The limit is 10, or the Queue Limit if it is higher. This usually means that the Client configuration is wrong or its service is down. Fix the problem, then select **Resume**.

<details>
  <summary>Retrying failed Job Plays</summary>

  Multi-Scrobbler does not retry failed Plays from a Job by itself. To retry them, do one of these:

  * On the Client page, turn on **Plays from Export jobs** in the **Plays** filters. Set **Played Between** to the Job's range. Then select **Retry All Unsuccessful** in the menu next to **Plays**.
  * Create a new Job with the same Mirror and export to the Client again. The Client sends the failed Plays and skips the Plays it already has.
</details>

## Export Behavior

You can tune how a Job handles Plays with **Data Issues** and [**Duplicates**](#yolo-mode).

### Skipping Mirror Data Issues

By default, an export sends all Plays even if they have [Mirror Data Issues](/transfer/importing#data-issues).

To leave some out, change the **Data Issues** options in the **Export** section of the Job. You can change them on the Job page at any time. A change applies to the Plays that the Job exports next.

**Skip bad timestamps**: the export does not send Plays with a bad timestamp.

**Bursts**: select one of these.

**Send them as they are:**

This is the default. The export sends every Play of each burst.

The Plays of a burst look like duplicates of each other, so the export sends them without a duplicate check. If a Client already has them, for example from another Job, they are sent again.

**One Play per burst:**

The export sends one Play of each burst. With this option, the export waits until the import is finished.

<details>
  <summary>Which Play is sent</summary>

  The export sends the first Play of the burst in the export order. This is the newest Play for **Newest first**, and the oldest for **Oldest first**. If **Skip bad timestamps** is also on, it sends the first Play without a bad timestamp.
</details>

**One Play per burst, keep undated bursts:**

Any Play dated before 2 Jan 1970 (UTC) counts as **undated**. The export sends these bursts whole, and one Play of each other burst *after* Jan 1.

> **TIP:**
>
> Last.fm timestamps Plays it has no date for under 1 Jan 1970. Scrobbles copied from older software, or from very old Last.fm imports, may be dated like this.

The export sends undated bursts (1 Jan 1970) without a duplicate check. So, before it sends them, the export looks for undated scrobbles in each Client. If a Client has some, the export waits. On the Job page, select one of these for that Client:

* **Send anyway**: the export sends the undated Plays. Plays that the service already has are sent again.
  * &#x20;Use with care: nothing stops these Plays from being sent again. Exporting the same data again, or another Mirror with the same data, to the same Client creates duplicates.
* **Skip undated Plays**: the export does not send undated Plays to that Client.

:::caution
Some services do not accept Plays dated in 1970. Each of these Plays then fails, and the export stops after too many failures in a row.
:::

<details>
  <summary>More about this option</summary>

  * The Plays of a burst look like duplicates of each other. A service can also have too many Plays near 1 Jan 1970 to compare. This is why these Plays get no duplicate check.
  * If **Skip bad timestamps** is also on, the export still skips undated Plays that are not in a burst.
  * Koito cannot find a scrobble dated at exactly 00:00:00 on 1 Jan 1970, you will need to use this option for this scenario
</details>

On the Job page, each Client shows how many Plays these options did not send.

These options are ignored while [YOLO mode](#yolo-mode) is on.

> **TIP:**
>
> If you are not sure that your data is good, import first and export after you look at it:
>
> 1. Create a Job with **Start now** off.
> 2. Start the import from the Job page.
> 3. When the import is finished, look at **Data Issues** on the Mirror page.
> 4. Set the Data Issues options on the Job page. Then start the exports.

### YOLO mode

**YOLO mode** sends every Play in the Job's range to each Client **exactly as it is in the Mirror, with no safeguards:**

* No duplicate check in Multi-Scrobbler and no check of the Client's service for duplicates.
* The **Data Issues** options are ignored. Plays with bad timestamps and every Play of a burst are sent.

> **IMPORTANT:**
>
> Use this mode when you want to **copy every scrobble** -- data issues, duplicates, bad data, and everything else -- **exactly to a Client.**
>
> Just be aware that every Play is sent, even if the Client or its service already has it. **Exporting to a Client that already has these scrobbles creates duplicates.**

> **NOTE:**
>
> [Transforms](#transforms-and-filtering) still apply. A Client's own transforms still apply too, and can still discard a Play or set it for review.

## Export Speed

The rate at which Plays are exported from a Job is shown for each Client on the Jobs page. This speed is dependent on several factors, some of which you may need to tune.

Click on **Show Metrics** in the client Export panel to see a detailed breakdown of processing metrics.

> **TIP: Diagnosing Slow Exports**
>
> If an Export is slower than you expect, collect its metrics before you open an issue:
>
> 1. On the Job page, in the **Export** section, select **Show metrics**.
> 2. Select the copy button. It copies the metrics as JSON.
> 3. Add the JSON to your issue.
>
> The metrics show the time that each step of the Export takes, for example reading the Mirror, the duplicate checks, and the requests to the Client's service. The times cover the last 10 minutes, so copy them while the Export is slow. Select **Refresh** to get new values.
>
> The same timings are also available from the [Prometheus endpoint](/configuration#prometheus) as `multiscrobbler_export_stage_seconds`, `multiscrobbler_export_wait_seconds`, and `multiscrobbler_play_stage_seconds`.

The below sections detail behavior and options that can affect the export rate for a Job:

> **NOTE: Transforms**
>
> Multi-Scrobbler exports Plays one at a time. [Transforms](/configuration/transforms) that call external services (MusicBrainz, Rocksky) wait for each call. If you use Transforms and the metric **Process in the Client** (shown under **Show Metrics**) is a large contributor to timing metrics this may indicate Transforms are slowing down your export.

> **NOTE: Duplicate Checks**
>
> Before a Client sends a Play, it compares the Play against two lists:
>
> * The Plays that Multi-Scrobbler already sent to that Client. These are in the Multi-Scrobbler database, so this check is fast.
> * The scrobbles on the Client's service. The Client fetches them from the service, so this check is slow for large exports.
>
> The setting **Check downstream services for duplicates** controls the second list. It is on by default. If you clear it, the Client uses only the database list, and the Export rate will be much faster.
>
> You can change the setting in two places:
>
> * When you create the Job, in the **Advanced** settings of the **Export** section.
> * On the Job page, in the **Export** section. You can change it while the Export runs.
>
> A change applies to the Plays that the Export sends next. Plays that are already in the Client's queue keep the old setting. The queue holds up to the Job's **Queue Limit** of Plays.
>
> > **CAUTION:**
> >
> > Be careful when disabling this setting if the service has scrobbles in the Job's range that did not come from Multi-Scrobbler. You will be relying on the scrobble service's own checks to detect a duplicate which may not be as robust as Multi-Scrobblers and could result in duplicates being stored downstream.

> **NOTE: Downstream Client Scrobble Processing**
>
> Some Clients, like Koito, do extra processing when you send a scrobble request. This extra processing can be a significant contributor to how fast, or slow, the scrobble request response is.
>
> If export speed is important for you and [**Request to the service**](#export-speed) shown in the **Show Metrics** toggle is the majority of the processing time then you should attempt to tune your downstream client to reduce scrobble request response time.
>
> <details>
>   <summary>Tuning Services</summary>
>
>   **Koito:**
>
>   Set [these ENVs in the Koito container](https://koito.io/reference/configuration/):
>
>   * `KOITO_DISABLE_MUSICBRAINZ=true`
>   * `KOITO_DISABLE_COVER_ART_ARCHIVE=true`
>   * `KOITO_DISABLE_DEEZER=true`
>   * `KOITO_FETCH_IMAGES_DURING_IMPORT=true`
>
>   You should be aware that this effectively disables any track/artist/album corrections Koito would normally do when ingesting scrobbles. Only disable these if you are OK with scrobbles being recorded as-is, in Kotio.
> </details>

## Rate Limits

The [Teal.fm](/configuration/clients/tealfm#configuration) and [Rocksky](/configuration/clients/rocksky#configuration) Clients write to your PDS. Your PDS has a rate limit for each account, and a large Export can use all of it. Then your other apps, for example Bluesky, cannot write to your account.

These Clients keep a reserve of points free. When the reserve is reached, the Export waits until the limit resets. You can see the points that are used in the Export section of the Job page.