---
title: Overview
description: Importing and Exporting Plays
---

Multi-Scrobbler can bulk import your Play (scrobble) history and export it to your [Clients](/configuration/clients).

This page takes you through one example from start to end. You import your Last.fm history, export it to a Client, and then clean up. Each step explains the parts of Multi-Scrobbler that it uses.

## 1. Create a Job

A **Job** is the task that moves your Plays. A Job has two parts:

* An [**Import**](/transfer/importing). It adds Plays to a Mirror.
* An optional [**Export**](/transfer/exporting). It sends the Plays in that Mirror to one or more Clients.

Each part runs on its own. You can pause, stop, and resume each part, so you can do the work at your own pace.

To start, open **Menu -> Import/Export** on the Dashboard and select **New Job**.

## 2. Import Your Plays into a Mirror

A [**Mirror**](/transfer/importing) is a saved copy of your Play history in the Multi-Scrobbler database. Jobs always export from a Mirror.

In the **Import** section:

1. In **Import From**, select where your Plays come from such as an existing Source/Client, or upload a [file](/transfer/importing#importing-from-file).
2. In **Mirror**, select **New mirror** and give it a name.
3. In **Range**, keep **Everything**, or select **Between dates** to import part of your history.

The Mirror records the date range that each import covers. You can see these ranges on the Mirror's page (**Menu -> Mirrors**) after it is created.

> **TIP:**
>
> Check the [Importing and Mirrors](/transfer/importing#importing-from-specific-service) page for guidance on importing and using files for specific services, like Koito/Listenbrainz/Last.fm.

> **TIP:**
>
> [Mirrors](/transfer/importing) are persisent; they are not deleted after a Job finishes. You can use a Mirror again (add to them) in new Jobs.

## 3. Export to a Client

In the **Export** section, select the Clients that get the Plays. Each Client exports separately and has its own progress and controls.

**Exported Plays go through a Client the same way as live scrobbles.** See [**Understanding Job Exports and Client Interactions**](/transfer/exporting) for a detailed explanation of this.

The Client always skips Plays that Multi-Scrobbler already sent to it. Because of this, you can export the same Plays two times without duplicates on the service.

Using export settings you can also set [Transforms and filter Plays](/transfer/exporting#transforms-and-filtering) in order to modify your Plays before they are sent to a Client.

Once the Job is created, exporting to a Client occurs depending on the **Order** you set:

* Newest first - Exporting happens as new Plays are added to the Mirror
* Oldest first - Exporting only starts after the date range is fully imported

> **CAUTION:**
>
> Do not export old history to **Last.fm** or **Libre.fm**. They refuse Plays older than about 14 days.

:::tip

The Export is optional. You can create an import-only Job now and export the Mirror later with a new Job.

:::

## 4. Start the Job and Watch It

Select **Create**. The Job page shows the progress of the Import and of each Client's Export.

You can **Pause**, **Stop**, and **Resume** each part from the Job page.

If the server restarts while a job is running, it resumes automatically. The job continues from the last saved position instead of starting over.

The [Scrobble Interval](/configuration/clients/#scrobble-interval) of a Client sets the export speed. The default is one Play each second. Lower it in the Client's configuration to export faster.

The duplicate check against the Client's service also slows large exports. You can turn it off on the Job page while the Export runs. See [Duplicate Checks](/transfer/exporting/#export-speed).

Exported Plays do not show in a Client's Play list by default. To see them, turn on **Plays from Export jobs** in the list filters.

## 5. Clean Up

Imported Plays, and the records that Clients keep of exported Plays, use disk space. When your exports finish, you can clean them up:

* **Compact** removes the raw data and transform details of each Play. The Plays stay.
* **Delete** removes the Plays.

Plays that a Client already sent stay on its service. Cleanup changes only what Multi-Scrobbler keeps in its database. A cleanup cannot start while an import or export that uses the same Plays is running.

You can clean up in three places:

**Job:**

The **Clean Up** section of a Job page. It cleans up the Mirror Plays in the Job's range and the Plays the Job sent to each Client. If you **Delete** the Job, it asks what to do with the same Plays.

**Mirror:**

The Mirror page. You can clean up a date range or delete the whole Mirror. (You should delete the Mirror's Jobs first.)

**Client:**

The **Job Plays** section of a Client page. It cleans up all Plays that Jobs exported to that Client.

Other Jobs can use the same Mirror. A Mirror cleanup affects all of them.

## Next Steps

Read the individual pages for **Importing** and **Exporting** for more details of how each process works:

* [Importing Plays and Mirrors](/transfer/importing)
* [Exporting Plays](/transfer/exporting)