---
title: Importing and Mirrors
description: Importing Plays into Mirrors
---

**Importing** parses scrobbles from a Source/Client's history API, or file, and adds those parsed scrobbles to a **Mirror**.

<details>
  <summary>Skipped plays on Job page</summary>

  On the **Job** page, **skipped** is the number of imported Plays that were not added to the Mirror. The Mirror already had them, or they were exact duplicates (same second, artist and track) in the import.
</details>

The **Mirror** records the date range that each import covers. You can see these ranges on the Mirror's page (**Menu -> Mirrors**) after it is created.

## Mirrors

Mirror are persisent; they are not deleted after a Job finishes. You can use a Mirror again in new Jobs:

* To send the same history to another Client, create a Job, select the Mirror using **Existing Mirror**, and add the Client in **Export**.
* To add more history, create a Job that imports into the same Mirror.

A Mirror can hold Plays from different sources. You decide which sources and ranges go together.

<details>
  <summary>For example...</summary>

  Your Plays from 2008 to 2012 exist only on Last.fm, and a file has your Plays from 2013 onward. Import the file into a Mirror. Then import Last.fm into the same Mirror with a **Range** of 2008 to 2012. The Mirror exports both as one history.
</details>

Only one Job at a time can import into a Mirror.

> **NOTE: Handling Plays Already in the Mirror**
>
> When you import into a Mirror that already has Plays, select what happens where the date ranges overlap:
>
> * **Keep** (default): Multi-Scrobbler keeps the Plays already in the Mirror and skips new Plays in those dates.
> * **Replace**: Multi-Scrobbler deletes all Plays in the Mirror in the Job's date range, then imports the new Plays.
>
> > **CAUTION:**
> >
> > Replace deletes every Play in the Job's date range. It does not compare Plays one by one.

### Data Issues

Imported history can have Plays that look invalid. Multi-Scrobbler finds two kinds:

* **Bad timestamp**: the Play is dated before 2 Jan 1970, or in the future.
* **Burst**: the same track 2 or more times in a row, each within 2 seconds of the last.

The **Data Issues** section of a Mirror page lists these Plays. If a Job's range has some, the Job page shows a notice. The Mirror keeps all Plays as they are imported.

<details>
  <summary>How Multi-Scrobbler finds these Plays</summary>

  * A bad timestamp is before 2 Jan 1970 (UTC), or more than one day after the import. Last.fm changes Plays that originally had no date to have the date **1 Jan 1970**. A Play dated in the future comes from a wrong clock or a broken source.
  * Real repeat listens are a track length apart. Bursts are often fake Plays that were added to carry over a play count from another player.
</details>

## Importing From Specific Service

Find guidance and caveats for the specific Service you want to Import from below. Each section also details how to import from files, if possible.

**Last.fm:**

#### API

If you are trying to import from Last.fm API using your existing Source/Client **after December 1st** you will need an API Key/Secret associated with a [Pro account.](/configuration/clients/lastfm)

#### File

Multi-Scrobbler accepts files from these export tools:

| Exporter | Type | Format | Notes |
| :- | - | - | - |
| [lastfm.ghan.nl](https://lastfm.ghan.nl/export/) | Last.fm | JSON or CSV | Recommended. Timestamps to the second, and MusicBrainz IDs are kept. |
| [benjaminbenben](https://benjaminbenben.com/lastfm-to-csv/) | Last.fm | CSV | Timestamps only to the minute. See the note below. |

> **NOTE: benjaminbenben files**
>
> Multi-Scrobbler cannot match minute-only timestamps reliably against other sources. If a benjaminbenben file overlaps other Plays in the Mirror, use **Replace** for that range, or import it into a Mirror of its own. If you do not, the same Plays can be in the Mirror two times.

**Koito:**

#### API

When importing from the Koito API via a Source/[Client](/configuration/clients/koito), Multi-Scrobbler cannot retrieve scrobbles dated at unix timestamp `0` (Jan 1 1970 00:00:00) due to Koito's API design.

#### File

Multi-Scrobbler accepts files from these export tools:

| Exporter | Type | Format | Notes |
| :- | - | - | - |
| Koito Export | Koito | JSON | Native Koito export functionality |

&#x20;The native export may be able to report unix timestamp `0` Plays.

**Listenbrainz:**

#### API

> **IMPORTANT:**
>
> Listenbrainz [highly recommends](https://listenbrainz.readthedocs.io/en/latest/users/api/export.html) using the **native file export** (below) for any large exports. It should be faster and less of a burden on their servers then importing directly into multi-scrobbler via the API.
>
> You should only import through API via a Source/[Client](/configuration/clients/listenbrainz) for small date ranges or as an incremental "append" action to an existing Mirror.

#### File

Multi-Scrobbler accepts files from these export tools:

| Exporter | Type | Format | Notes |
| :- | - | - | - |
| [Listenbrainz Export](https://listenbrainz.org/settings/export/) | Listenbrainz | ZIP | Native Listenbrainz export. Upload the whole `.zip` |

Request the export on the [Listenbrainz export page](https://listenbrainz.org/settings/export/). Upload the `.zip` as it is. Multi-Scrobbler reads the `listens` files inside it (feedback and pinned recordings are not currently used).

Multi-Scrobbler only accepts the full `.zip`. **Between dates** works with the `.zip` too, and imports only the Plays in that range.

LZ API and file imports use the same data format so they can be used in combination without risk of duplicates.

## Importing From File

You can add a file in two ways:

**Upload:**

Upload the file in the **Import** section of **New Job**.

> **NOTE: Max Upload Size**
>
> A reverse proxy in front of Multi-Scrobbler can refuse large uploads. For example, nginx refuses request bodies over 1 MB by default. Raise its limit for Multi-Scrobbler:
>
> ```nginx
> client_max_body_size 2g;
> ```
>
> Or put the file in the imports folder. See the **Imports Folder** tab.

**Imports Folder:**

Put the file in the `imports` folder of the [data directory](/installation#persistent-directories). Then select **File in imports folder** in the Job.

* If you did not set `DATA_DIR`, use `CONFIG_DIR/imports`. Make the folder if it does not exist.
* If you set `DATA_DIR`, use `DATA_DIR/imports`.

Multi-Scrobbler never deletes files in this folder. Only one Job can use each file.