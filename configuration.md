---
title: Overview
description: Configuration
---

:::tip

Check the [**FAQ**](/FAQ/) if you have any issues after configuration!

:::

## Configuration Types

[**Sources**](/configuration/sources) and [**Clients**](/configuration/clients) are configured using:

* environmental (ENV) variables
* client/source specific json config files
* an all-in-one json config file

**MS will parse configuration from all configuration types.** You can mix and match configurations but it is generally better to stick to one type.

**ENV:**

MS will parse environmental variables present in the OS/container when it is run.

This method means MS **does not require config files** but it will still create and use data files in the [local](/installation/#persistent-directories) or [docker](/installation/?dockerSetting=storage#recommended-settings) data directory.

<details>
  <summary>Use ENV-based configuration if...</summary>

  * You are the only person for whom MS is scrobbling for or
  * You have a very simple setup for MS such as one scrobble [Client](/configuration/clients) and one [Source](/configuration/sources) IE Jellyfin -> Koito, or
  * You are not comfortable editing JSON files
</details>

<details>
  <summary>Config Example</summary>

  ```yaml title="docker-compose.yml"
  services:
      multi-scrobbler:
          image: foxxmd/multi-scrobbler
          environment:
              # [!link /JELLYFIN_URL/ /configuration/sources/jellyfin]
              - JELLYFIN_URL=192.168.0.110:8096
              - JELLYFIN_APIKEY=c9fae8756fbf481ebd9c5bb56b
              - JELLYFIN_USER=MyUser
              - JELLYFIN_ID=myJellyin
              # ...
          # ...
  ```

  For a local/node installation export variables before running...

  ```shell placeholder="yourId,yourSecret"
  SPOTIFY_CLIENT_ID=yourId SPOTIFY_CLIENT_SECRET=yourSecret npm run start
  ```
</details>

**File:**

MS will parse configuration files located in the directory specified by the `CONFIG_DIR` environmental variable. This variable defaults to:

* Local installation -> See [Persistent Directories](/installation/#persistent-directories)
* Docker -> `/config` (in the container) -- see the [**Storage** tab in the Docker installation docs](/installation/?dockerSetting=storage#recommended-settings) for how to configure this correctly

<details>
  <summary>Use File-based configuration if...</summary>

  * You are comfortable editing JSON files
  * You have more than one of the same type of **Source/Client** you want to use EX 2x Last.fm accounts, 3x Jellyfin accounts
  * You want activity from specific **Sources** to scrobble to specific **Clients**
  * You need to setup more advanced configuration for a Source/Client
    * Most Source/Clients only support basic configuration through ENV, more configuration is possible using File. AIO enables complete configuration.
</details>

:::tip

* There are **example configurations** for all Source/Client types and AIO config located in the [`/config`](https://github.com/FoxxMD/multi-scrobbler/tree/master/config) directory of this project. These can be used as-is by renaming them to `.json`.
  * These are the same examples you will find in the **Configuration** section of each Source/Client
* There is also a [**kitchensink example**](/configuration/kitchensink) that provides examples of using all sources/clients in a complex configuration.
  :::

Each config file is named after the **type** of the Client/Source. Within each file, a JSON **array** defines all of the instances for that type of Client/Source.

Example directory structure:

```
/CONFIG_DIR
    jellyfin.json
    lastfm.json
    koito.json
```

<details>
  <summary>Config Example</summary>

  ```json title="jellyfin.json" brackets
  [
    {
      "name": "Foxx JF Server",
      "id": "foxxJf",
      "data": {
        "url": "http://localhost:8096",
        "user": "FoxxMD",
        "apiKey": "c9fae8756fbf481ebd9c5bb56bd6540c"
      }
    }
  ]
  ```
</details>

<details>
  <summary>Multiple of Same Config Example</summary>

  ```json title="jellyfin.json"
  [
    {
      "name": "Foxx JF Server",
      "id": "foxxJf",
      "data": {
        "url": "http://localhost:8096",
        "user": "FoxxMD",
        "apiKey": "c9fae8756fbf481ebd9c5bb56bd6540c"
      }
    },
    // [!code highlight:9]
    {
      "name": "Foo's JF Server",
      "id": "fooJf",
      "data": {
        "url": "http://192.168.0.150:8096",
        "user": "foo",
        "apiKey": "9c5bb56bd6540c756fbf481ebd9c5c40"
      }
    }
  ]
  ```
</details>

You can find an example of the file name that should be used under the **File** Configuration for each Source/Client. Note: this is the same value that is used for `type` in AIO configs.

**AIO:**

MS will parse an **all-in-one** configuration file (`config.json`) located in the directory specified by the `CONFIG_DIR` environmental variable. The file's location defaults to:

* Local installation -> See [Persistent Directories](/installation/#persistent-directories)
* Docker -> `/config/config.json` (in the container) -- see the [**Storage** tab in the Docker installation docs](/installation/?dockerSetting=storage#recommended-settings) for how to configure this correctly

<details>
  <summary>Use AIO-based configuration if...</summary>

  * ...All of the reasons listed in [File](./?configType=file#configuration-types)
  * You want to setup [monitoring/webhooks](#monitoring), default settings for all Sources/Clients, or global config options
  * You want to use [Transformers](/configuration/transforms) (other than what is provided for [Musicbrainz ENV](/configuration/transforms/musicbrainz/#env-configuration))
  * You want complete control over all potential MS configuration
</details>

:::tip

* **AIO config is the "complete" way to configure MS.**
  * All settings available in File/ENV are available in AIO and AIO has *more* exclusive settings.
  * AIO enables configuring **default settings** for all Sources/Clients
* There is a [**kitchensink example**](/configuration/kitchensink) that provides examples of using all sources/clients in a complex configuration.
* Use the [**Config Playground**](/playground) to explore the entire config schema with an editable example
  * The example used can also be found in the repo directory at [`/config/config.json.example`](https://github.com/FoxxMD/multi-scrobbler/tree/master/config/config.json.example) in the example below
    :::

<details>
  <summary>Config Example</summary>
</details>

> **IMPORTANT: Source/Client AIO Configs require a 'type' property**
>
> Compared to their [File](./?configType=file#configuration-types) equivalent, Sources/Clients configured using AIO require an additional `type` property.
>
> ```json title="config.json"
> {
>   "sources": [
>     {
>       "name": "Foxx JF Server",
>       // [!code highlight]
>       "type": "jellyfin",
>       "id": "foxxJf",
>       "data": {
>         "url": "http://localhost:8096",
>         "user": "FoxxMD",
>         "apiKey": "c9fae8756fbf481ebd9c5bb56bd6540c"
>       }
>     }
>   ]
> }
> ```
>
> You can find an example of the required `type` value by referring to the **AIO** tab in each Source/Client's Configuration section example. This is the same value that is used as the name of individual [File](./?configType=file#configuration-types) config files.

## Setup Sources and Clients

See the [Configuration Types](#configuration-types) above for your options for creating Source and Client configurations.

* Reference [**Scrobble Sources**](/configuration/sources) for what Sources are available
* Reference [**Scrobble Clients**](/configuration/clients) for what Clients are available

Each entry for a Source/Client includes a **Configuration** section that describes how to configure it using a [configuration type](#configuration-types).

## Secrets Interpolation

When using [File](./?configType=file#configuration-types) or [AIO](./?configType=aio#configuration-types) Configuration, Multi-Scrobbler can interpolate Environmental Variables into your json files. This can be used, for example, to keep sensitive data (like [Last.fm Client/Secret](/configuration/clients/lastfm#configuration)) out of your configuration files so that they can be committed to git.

Multi-scrobbler will look for patterns in text fields within *all* of your json files:

* Some part of the text field matches: `[[MY_ENV]]`
* Is replaced by the value of the Environmental Variable named `MY_ENV`

<details>
  <summary>Example</summary>

  Given this [Last.fm](/configuration/clients/lastfm#configuration) [File](./?configType=file#configuration-types) config:

  ```json title="lastfm.json" placeholder="http://YOUR_MS_DOMAIN:9078"
  [
    {
      "name": "myLastFmClient",
      "configureAs": "client",
      "data": {
        "apiKey": "[[MY_APIKEY]]",
        "secret": "[[MY_SECRET]]",
        "redirectUri": "http://YOUR_MS_DOMAIN:9078/lastfm/callback"
      }
    }
  ]
  ```

  And these environmental variables, in this scenario set through `environment` in the [docker compose installation](/quickstart#create-docker-compose-file):

  ```
  MY_APIKEY=a89cba1569901a0671d5a9875fed4be1
  MY_SECRET=ec42e09d5ae0ee0f0816ca151008412a
  ```

  The resulting json multi-scrobbler would use:

  ```json title="lastfm.json" placeholder="http://YOUR_MS_DOMAIN:9078"
  [
    {
      "name": "myLastFmClient",
      "configureAs": "client",
      "data": {
        "apiKey": "a89cba1569901a0671d5a9875fed4be1",
        "secret": "ec42e09d5ae0ee0f0816ca151008412a",
        "redirectUri": "http://YOUR_MS_DOMAIN:9078/lastfm/callback"
      }
    }
  ]
  ```
</details>

> **NOTE: Caveats**
>
> * ENV variable names/interpolation keys are case-insensitive
> * Interpolation only works for **string** values within json. This cannot be used for numbers, booleans, objects, etc...

> **WARNING: Missing ENVs**
>
> Multi-scrobbler **will not** throw an error if the environmental value is not found. Instead, it will leave the string as-is and log a warning (`WARN` level) with the names of the missing environmental variable names like so:
>
> ```
> WARN : [App] [Sources] [spotify Secrets] Matched: None | Unmatched: SPOTIFY_SECRET
> ```

> **WARNING: ENV Name Collisions**
>
> **Verify that interpolation keys/environmental variable names you will use do not collide with existing ENV names used by multi-scrobbler.** Use the docs search to verify the name you want to use is not already used elsewhere by multi-scrobbler.

## Base URL

The Base URL is an **optional** value you can provide to Multi-Scrobbler to let it know what URL it will be accessible from.

> **TIP: Benefits of a Base URL**
>
> **Authentication:**
>
> * The URL is automatically used as a [known domain during authentication setup](/security/authentication/#unsecured-instance-protections), potentially bypassing the need for a [setup token](/security/authentication/#setup-token).
> * MS can automatically set [secure cookies](/security/authentication/#hosts-cookies-and-reverse-proxies) if it detects Base URL with `https://...`
> * Logging hints using this URL help you set [`ALLOWED_HOSTS`](/security/authentication/#hosts-cookies-and-reverse-proxies)
>
> **Service Redirects:**
>
> Some Sources/Clients, like Spotify and Last.fm, have authentication steps that require a redirect URL to navigate your browser back to MS.
>
> If Base URL is set then MS can automatically generate and use the correct redirect URL without needing any configuration from you.
>
> **Subpath Deployments:**
>
> The Base URL is a required value when deploying Multi-Scrobbler under a [domain with a subpath](/installation#recommended-settings), like `https://mydomain.com/multi-scrobbler`

**The value you use for Base URL should be the full URL you would use to access Multi-Scrobbler from a browser, including:**

* protocol (`http/https`)
* domain
* optionally, port and subpath

Set the Base URL with the [ENV](./?configType=env#configuration-types) `BASE_URL` or `baseUrl` [all-in-one configuration](./?configType=aio#configuration-types) property.

Examples:

**Localhost:**

*You run Multi-Scrobbler on the same machine you are on now and only access it from here*

```ini placeholder="9078"
BASE_URL=http://localhost:9078 ; [!ref] `http://localhost:9078` is the **default** used when Base URL is not set [!ref] `9078` is the default port, use whatever port you set during [installation](/installation#recommended-settings) [!ref] Use **Direct IP** tab instead if you will also access MS from other machines.
```

**Direct IP:**

*You run Multi-Scrobbler on a different machine ( `192.168.0.120` ) than the machine you are now. You access it directly by port*

```ini placeholder="192.168.0.120,9078"
BASE_URL=http://192.168.0.120:9078 ; [!ref] Should be the IP of the machine running MS [!ref] `9078` is the default port, use whatever port you set during [installation](/installation#recommended-settings)
```

**Domain:**

*You access Multi-Scrobbler dashboard/API via a reverse proxy like nginx, traefik, etc..., or otherwise, and use a domain in your browser*

```ini placeholder="http://YOUR_MS_DOMAIN:9078"
BASE_URL=http://YOUR_MS_DOMAIN:9078 ; [!ref] Set protocol (`http`/`https`) correctly [!ref] Remove the port if accessing like a normal site (`http` is port 80, `https` is port 443)
```

> **TIP: Set a Base URL for this Documentation**
>
> On this documenation site, the **Base URL** value is a **placeholder** you can interactively fill in to dynamically update it across the entire documentation site.
>
> Update this to the actual domain/IP/URL you will use for Multi-Scrobbler to help make code examples and URL usage clearer!
>
> Give it a try: `http://YOUR_MS_DOMAIN:9078`
>
> ```yaml title="docker-compose.yaml" placeholder="http://YOUR_MS_DOMAIN:9078"
> services:
>   multi-scrobbler:
>     environment:
>       - BASE_URL=http://YOUR_MS_DOMAIN:9078
> ```

> **NOTE: Redirect URL Examples when using Base URL**
>
> Below are examples of the Redirect URL that Multi-Scrobbler would generate for [Last.fm](/configuration/clients/lastfm) with a given `BASE_URL`:
>
> | `BASE_URL` | Redirect URL |
> | :- | - |
> | `192.168.0.101` | `http://192.168.0.101:9078/lastfm/callback` |
> | `http://my.domain.local` | `http://my.domain.local:9078/lastfm/callback` |
> | `http://192.168.0.101/my/subfolder` | `http://192.168.0.101:9078/my/subfolder/lastfm/callback` |
> | `my.domain.local:80` | `http://192.168.0.101:80/lastfm/callback` |
> | `my.domain.local:9000` | `http://my.domain.local:9000/lastfm/callback` |
> | `192.168.0.101:4000/my/subfolder` | `http://192.168.0.101:4000/my/subfolder/lastfm/callback` |
> | `https://192.168.0.101` | `https://192.168.0.101:443/lastfm/callback` |

> **TIP: Deploying Multi-Scrobbler to a Domain Subpath**
>
> If you want to run Multi-Scrobbler on a domain's subpath instead of the root, IE `https://mydomain.com/multi-scrobbler`, you **must** set Base URL **as an ENV**.
>
> See the **Base URL** tab in [docker installation Recommended Settings](../installation/?dockerSetting=baseUrl#recommended-settings) for more details.

## Caching

Multi-scrobbler implements caching to reduce external API calls and make some actions faster.

A default **in-memory** cache store is used so that you always benefit from some caching. An optional, [**secondary** store](#secondary-caching) can be configured for greater caching capabilities.

> **NOTE: What is Cached?**
>
> **Auth Data:**
>
> Authentication sessions/tokens/etc... are cached for quicker requests and for persistence across restarts.
>
> **Scrobble Transforms:**
>
> The results of [transform rules](/configuration/transforms) are cached so that if a scrobble with identical data (track/artists/album) is identified and it has the same set of transform rules then the cached transform results can be applied.
>
> **Transform API Calls:**
>
> API Calls to external (metadata) services used to [Enhance Scrobbles](/configuration/transforms), like calls to [Musicbrainz](/configuration/transforms/musicbrainz), can be cached to avoid duplicate calls and speed up scrobble transformations.

> **IMPORTANT: Auth Cache Configuration**
>
> Auth caching defaults to a **file** that is stored in the `DATA_DIR` directory using the pre-defined file name `ms-auth.cache`.
>
> This provides automatic persistence across restarts for long-lived auth data/credentials if you have configured a [persisted volume/bind mount](/installation?dockerSetting=storage#recommended-settings) for configuration (`/config` is mounted in [docker compose](/quickstart#create-docker-compose-file)).
>
> If you wish to use the [secondary store](#secondary-caching) for caching Auth you must explicitly configure it. This is because valkey can potentially be *ephemeral* if you do not provide a volume for its data directory.
>
> To explicitly configure auth to use the secondary store:
>
> **ENV:**
>
> ```yaml title="compose.yaml"
> services:
>   multi-scrobbler:
>   # ...
>   environment:
>   # [!code highlight]
>     - CACHE_AUTH=valkey
>     # ...
> ```
>
> **AIO:**
>
> ```json5 title="config.json" brackets
> {
>     // [!link /AIO Config/ /configuration?configType=aio#configuration-types]
>     // ...your AIO Config
>     "cache": {
>         "auth": {
>             "provider": "valkey" // [!code highlight]
>         }
>     },
> }
> ```

### Secondary Caching Store

Using a secondary store enables:

* persistence of cached data across restarts
* a larger store (more data is saved)
* a longer time-to-live in the store (cached data is fetchable for a longer period)

These benefits are particularly beneficial when using [transforms](/configuration/transforms) like Musicbrainz and it is **strongly recommended** for these scenarios.

Currently, Multi-scrobbler only supports [**Valkey**](https://valkey.io/), an open-source fork of Redis, as a secondary store.

<details>
  <summary>Adding Valkey container to multi-scrobbler</summary>

  A valkey container can be added to the [multi-scrobbler docker compose stack](/installation?runType=docker-compose#docker):

  **Named Volume:**

  ```yaml title="docker-compose.yml"
  services:
    multi-scrobbler:
    # ...
    # [!code highlight:8]
    valkey:
      image: valkey/valkey
      volumes:
        - valkeydata:/data

  volumes:
    valkeydata:
      driver: local
  ```

  **Bind Mount:**

  ```yaml title="docker-compose.yml"
  services:
    multi-scrobbler:
    # ...
    # [!code highlight:4]
    valkey:
      image: valkey/valkey
      volumes:
        - ./valkeyData:/data
  ```

  Use

  ```
  redis://valkey:6379
  ```

  as the connection string in the configurations below.
</details>

The connection string used by multi-scrobbler to connect to your Valkey instance must be in the form:

```text placeholder="HOST_IP,HOST_PORT"
redis://HOST_IP:HOST_PORT
```

**ENV:**

```yaml title="compose.yaml" placeholder="HOST_IP,HOST_PORT"
services:
  multi-scrobbler:
  # ...
  environment:
  # [!code highlight]
    - CACHE_VALKEY=redis://HOST_IP:HOST_PORT
    # ...
```

**AIO:**

Example

```json5 title="config.json" brackets placeholder="HOST_IP,HOST_PORT"
{
    // [!link /AIO Config/ /configuration?configType=aio#configuration-types]
    // ...your AIO Config
    "cache": {
        "valkey": "redis://HOST_IP:HOST_PORT" // [!code highlight]
    },
}
```

## Database

Multi-scrobbler depends on a SQLite database (`ms.db`) that is created on first run and stored in the [`CONFIG_DIR`](/installation/?dockerSetting=storage#recommended-settings). When upgrading Multi-scrobbler version, if there are any required database changes than this database is [automatically backed up and migrated.](/updating#database)

The database stores *all* Plays for your Sources/Clients as well as metadata and debugging information to help troubleshoot issues. Each Play is associated with a Source/Config in the database based on your configuration.

You **must set IDs for each Source/Client** so that the database can identify these even when the configuration is changed.

### Retention

> **NOTE: How much storage does the database use?**
>
> The amount of data stored for each Play can widely vary based on a few factors:
>
> * how much data the Source service exposes
> * how many clients each Source is scrobble to (Plays are duplicated for each Client a Source sends a scrobble to)
> * if you are using any [Transforms](/configuration/transforms) the diff of each step is stored, along with any external request/response data (like [Musicbrainz queries](/configuration/transforms/musicbrainz))
>
> The [MS repository contains a benchmark](https://github.com/FoxxMD/multi-scrobbler/blob/master/src/backend/tests/database/drizzle.test.ts#L551) to measure an average database size in a few common scenarios.
>
> **Minimal:**
>
> Assuming your Sources send a minimal amount of data or you have compacted all plays:
>
> | Play Count | DB Size |
> | - | - |
> | 100 | `160kb` |
> | 1000 | `1MB` |
> | 10k | `10.2MB` |
>
> **With Original Input:**
>
> Assuming your Sources have a non-trivial amount of input data (like Spotify or Listenbrainz) that is not compacted:
>
> | Play Count | DB Size |
> | - | - |
> | 100 | `356kb` |
> | 1000 | `3MB` |
> | 10k | `29.6MB` |
>
> **All Debug Deta:**
>
> Assuming your Sources/Clients:
>
> * have a non-trivial amount of input data (like Spotify or Listenbrainz)
> * and has many [Transforms](/configuration/transforms) steps that include requests
> * nothing is compacted
>
> | Play Count | DB Size |
> | - | - |
> | 100 | `684kb` |
> | 1000 | `6.28MB` |
> | 10k | `61.3MB` |

A retention policy can be configured to delete Plays, or unused debug data, from the database after a certain amount of time. If no configuration is provided then a default policy is used that should be reasonable for most users.

**Compaction:**

The **Compaction** Retention Policy is used to delete different types of debug data from your stored Plays.

This is a useful way to reduce used storage space when you are not having problems with your Plays, or iterating on a configuration, that requires referencing all this extra data.

There are two types of data that can be compacted (deleted from the Play):

* `input` - this is the untouched data retrieved by Multi-scrobbler, from a Source, and used to generate a Play/scrobble. This can be used to reconstruct and replay a Play, when used from troubleshooting or reporting an issue
* `transform` - this is all of the steps generated by [transforms](/configuration/transforms), the diff of the Play resulting from the step, and any request/responses used to complete the step

:::note\[Defaults]

When no Compact configuration is provided, Multi-scrobbler uses this policy:

* Compact (delete) `input` and `transform` data on all Plays after 3 days

:::

#### Configuring Compaction Policy

<details>
  <summary>Details</summary>

  Each value in the configuration properties below can be either

  * a number of seconds EX `3600` = 10 minutes
  * a unit of a common duration with the pattern `X unit` EX
    * `30 minutes`
    * `5 hours`
    * `2 days`

  **ENV:**

  * `COMPACT_PROPERTIES` - which properties to compact
  * `RETENTION_COMPACT_AFTER` - Default to use for all Plays
  * `RETENTION_COMPACT_COMPLETED_AFTER` - Compact only completed Plays after...
  * `RETENTION_COMPACT_FAILED_AFTER` - Compact only failed Plays after...
  * `RETENTION_COMPACT_DUPED_AFTER` - Compact only duped/discard Plays after...

  Example

  ```ini
  ; [!ref] only delete input when compacting
  COMPACT_PROPERTIES=input
  ; [!ref] compact all plays after 3 days
  RETENTION_COMPACT_AFTER=3 days
  ; [!ref] specifically compact completed plays after 30 minutes
  RETENTION_COMPACT_COMPLETED_AFTER=30 minutes
  ```

  **AIO:**

  Compacting all Play types and deleting both input and transform:

  ```json title="config.json" brackets
  {
    "database": {
      "retention": {
        "compactAfter": "3 days", // [!ref] compact all Play types after 3 days
        "compact": [ // [!ref] delete both input and transform when compacting
          "input",
          "transform"
        ]
      }
    }
  }
  ```

  ```json title="config.json" brackets
  {
    "database": {
      "retention": {
        "compactAfter": { // [!ref] compact all after 3 days except completed which compacts after 30 minutes
          "completed": "30 minutes", // [!code highlight]
          "duped": "3 days",
          "failed": "3 days"
        },
        "compact": [ // [!ref] delete only input during compacting
          "input"
        ]
      }
    }
  }
  ```
</details>

**Deletion:**

The **Deletion** Retention Policy is used to delete different types of stored Plays from Multi-scrobbler database.

**This does not delete Plays from your Clients.** It's only deleting the "in-flight" data MS used to create the scrobble that was eventually sent to your clients.

> **WARNING:**
>
> **Multi-Scrobbler is not designed to store Plays/Scrobbles indefinitely.**
>
> It should scale fine for thousands of scrobbles but it not meant to store 10's of thousands of scrobbles forever. It is not a scrobbler server.
>
> You **should** set a reasonable deletion policy so that MS stores less than 1000 scrobbles at a time, ideally less.

:::note\[Defaults]

When no Deletion policy configuration is provided, Multi-scrobbler uses this policy:

* Delete all Plays after 7 days

:::

#### Configuring Deletion Policy

<details>
  <summary>Details</summary>

  Each value in the configuration properties below can be either

  * a number of seconds EX `3600` = 10 minutes
  * a unit of a common duration with the pattern `X unit` EX
    * `30 minutes`
    * `5 hours`
    * `2 days`

  **ENV:**

  * `RETENTION_DELETE_AFTER` - Default to use for all Plays
  * `RETENTION_DELETE_COMPLETED_AFTER` - Delete only completed Plays after...
  * `RETENTION_DELETE_FAILED_AFTER` - Delete only failed Plays after...
  * `RETENTION_DELETE_DUPED_AFTER` - Delete only duped/discard Plays after...

  Example

  ```ini
  ; [!ref] delete all plays after 3 days
  RETENTION_DELETE_AFTER=3 days
  ; [!ref] specifically, delete completed plays after 30 minutes
  RETENTION_DELETE_COMPLETED_AFTER=30 minutes
  ```

  **AIO:**

  Deleting all Play types after 3 days:

  ```json title="config.json" brackets
  {
    "database": {
      "retention": {
        "deleteAfter": "3 days" // [!code highlight]
      }
    }
  }
  ```

  ```json title="config.json" brackets
  {
    "database": {
      "retention": {
        "deleteAfter": { // [!ref] delete all after 3 days except completed which are deleted after 30 minutes
          "completed": "30 minutes", // [!code highlight]
          "duped": "3 days",
          "failed": "3 days"
        },
      }
    }
  }
  ```
</details>

**Player Replay:**

Plays discovered from a Source's player (Spotify, MPD, Jellyfin, Plex...) include a **player replay**: every update the player reported and what Multi-scrobbler decided at each step (track changed, repeated, paused, seeked...). It is shown as debug data for the Play and is the most useful thing to include when reporting a problem with missed or duplicated scrobbles.

Replays are larger than the rest of the Play, so they are removed sooner than the Play itself.

:::note\[Defaults]

When no Player Replay policy is provided, Multi-scrobbler removes player replays from Plays after 1 day.

:::

#### Configuring Player Replay Policy

<details>
  <summary>Details</summary>

  The value can be a number of seconds, a duration like `12 hours`, or `false` to keep replays as long as the Play is kept.

  **ENV:**

  * `RETENTION_PLAYER_REPLAY_AFTER` - Remove player replays from Plays after...

  ```ini
  RETENTION_PLAYER_REPLAY_AFTER=3 days
  ```

  **AIO:**

  ```json title="config.json" brackets
  {
    "database": {
      "retention": {
        "playerReplayAfter": "3 days" // [!code highlight]
      }
    }
  }
  ```
</details>

### Removed Sources and Clients

Retention policies only apply to Sources and Clients that are running. To delete the Plays of ones you have removed, open **Settings > Cleanup** in the dashboard and use **Delete Removed History**.

The list also includes Sources and Clients that are disabled or have a configuration error, so check it before confirming.

### Reclaiming Disk Space

When data is deleted from a sqlite database the space on disk that data occupied is not automatically freed. Sqlite will reuse this space for subequent, new rows.

If you have

* large swings in activity
* change [retention policy](#retention)
* do a version upgrade that runs a migration that reclaims disk space
* delete source/clients, or [Mirrors](/transfers/overview), that took up a lot of space

you may want to reclaim this disk space since your MS activity may not need all that space for new rows.

You can reclaim space by using sqlite's [`VACUUM` command](https://sqlite.org/lang_vacuum.html).

<details>
  <summary>Running `VACUUM`</summary>

  To run `VACUUM` your database must not be in use.

  **Docker Compose:**

  **1.** Stop the service:

  ```shell
  docker compose stop multi-scrobbler
  ```

  **2.** Run `VACUUM` in a one-off container:

  ```shell
  docker compose run --rm --no-deps multi-scrobbler -e "const db = new (require('node:sqlite').DatabaseSync)('/config/ms.db'); db.exec('VACUUM'); db.close();" # [!ref] If you have set `CONFIG_DIR` then replace `/config/ms.db` with your configured directory.
  ```

  **3.** Start the service again:

  ```shell
  docker compose start multi-scrobbler
  ```

  **Docker:**

  If you are not using docker compose...

  **1.** Stop the container:

  ```shell
  docker stop multi-scrobbler
  ```

  **2.** Run `VACUUM` in a temporary container from the same image, with the same volumes:

  ```shell
  # [!callout /foxxmd/multi-scrobbler/] Use the same image:tag as stopped container
  docker run --rm --volumes-from multi-scrobbler foxxmd/multi-scrobbler -e "const db = new (require('node:sqlite').DatabaseSync)('/config/ms.db'); db.exec('VACUUM'); db.close();" # [!ref] If you have set `CONFIG_DIR` then replace `/config/ms.db` with your configured directory. [!ref] If `user` is set make sure to add the same `--user <uid>:<gid>`
  ```

  **3.** Start the service again:

  ```shell
  docker start multi-scrobbler
  ```

  **Nodejs:**

  **1.** Stop the MS process or `systemctl` service

  **2.** Determine your [`DATA_DIR`](/installation/#persistent-directories)

  This is shown in startup logs in the log line with `Data Dir Resolved` in it

  **3.** Run `VACUUM`

  ```shell
  node -e "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('VACUUM'); db.close();" /your/DATA/DIR/ms.db # [!ref] Replace `/your/DATA/DIR` with your path to `ms.db`
  ```

  **4.** Restart the MS process or `systemctl` service
</details>

## Debug Mode

Turning on Debug Mode will

* override and enable all optional "debugging" options found in configuration
* set log output to DEBUG

Use this as a shortcut for enabling output that can be used for troubleshooting and issue reporting. Be aware that logs will likely be VERY noisy while Debug Mode is on. You should only have this mode on while gathering logs for troubleshooting and then turn it off afterwards.

To set debug mode either add it to [AIO `config.json`](./?configType=aio#configuration-types)

```json5 title="config.json" brackets
{
    // [!link /AIO Config/ /configuration?configType=aio#configuration-types]
    // ...your AIO Config
    "debugMode": true, // [!code highlight]
    "sources": [...],
}
```

or set the [ENV](./?configType=env#configuration-types) `DEBUG_MODE=true`

## Disable Web

If you do not need the dashboard and/or ingress sources, or have security concerns about ingress and cannot control your hosting environment, the web server and API can be disabled.

Disable using either:

* ENV `DISABLE_WEB=true`
* In [All-in-One File](./?configType=aio#configuration-types) use the top-level property `"disableWeb": true`

> **WARNING: Disables Ingress-Base Sources**
>
> Any **[ingress-based sources](/configuration/sources?sourceComm=ingress#by-communication-method) will be unusable** (Webscrobbler, etc...) if this is disabled.

> **WARNING: Docker Healthcheck**
>
> The Docker image has a built-in `HEALTHCHECK` that checks the API route `/api/version`. If the web server is disabled, the container is always reported as **unhealthy**. Disable the healthcheck as well:
>
> * docker compose: add `healthcheck: { disable: true }` to the service
> * docker run: add `--no-healthcheck`

## Monitoring

### Upstream Services Status

A status page for monitoring the reachability of public services used by some Sources/Clients is available at

**https://status.multi-scrobbler.app**

This monitor runs on a VPS and checks the uptime of *actual* APIs for these services, not just landing pages. On a ~minute interval it checks:

* Listenbrainz API
* Musicbrainz API
* CoverArtArchive API
* Last.fm API
* A few MS-hosted support services

### Webhook Configurations

Webhooks will **push** a notification to your configured servers on these events:

* Source polling started
* Source polling retry
* Source polling stopped on error
* Scrobble client scrobble failure

Webhooks are configured in the AIO [config.json](#configuration-types) file under the `webhook` top-level property. Multiple webhooks may be configured for each webhook type.

<details>
  <summary>Example</summary>

  ```json5 title="config.json" brackets
  {
    "sources": [
      //...
    ],
    "clients": [
      //...
    ],
    // [!code focus:19]
    "webhooks": [
      {
        "name": "FirstGotifyServer",
        "type": "gotify",
        "url": "http://192.168.0.100:8070",
        "token": "abcd"
      },
      { // [!ref] multiple webhooks of the same type can be configured
        "name": "SecondGotifyServer",
        "type": "gotify",
        //...
      },
      {
        "name": "NtfyServerOne",
        "type": "ntfy",
        //...
      },
      //...
    ]
  }
  ```
</details>

#### [Gotify](https://gotify.net/)

Refer to the [config schema for GotifyConfig](/playground)

multi-scrobbler optionally supports setting message notification priority via `info` `warn` and `error` mappings.

<details>
  <summary>Example</summary>

  ```json title="config.json" brackets
  {
    "type": "gotify",
    "name": "MyGotifyFriendlyNameForLogs",
    "url": "http://192.168.0.100:8070",
    "token": "AQZI58fA.rfSZbm",
    "priorities": { // [!callout /priorities/] optional, maps `info` `warn` `error` events to Gotify message priorities
      "info": 5,
      "warn": 7,
      "error": 10
    }
  }
  ```
</details>

#### [Ntfy](https://ntfy.sh/)

Refer to the [config schema for NtfyConfig](/playground)

multi-scrobbler optionally supports setting message notification priority via `info` `warn` and `error` mappings.

<details>
  <summary>Example</summary>

  ```json title="config.json" brackets
  {
    "type": "ntfy",
    "name": "MyNtfyFriendlyNameForLogs",
    "url": "http://192.168.0.100:9991",
    "topic": "RvOwKJ1XtIVMXGLR",
    "username": "Optional",
    "password": "Optional",
    "priorities": { // [!callout /priorities/] optional, maps `info` `warn` `error` events to ntfy message priorities
      "info": 3,
      "warn": 4,
      "error": 5
    }
  }
  ```
</details>

#### [Apprise](https://github.com/caronc/apprise-api)

Refer to the [config schema for AppriseConfig](/playground)

multi-scrobbler supports [stateless](https://github.com/caronc/apprise-api?tab=readme-ov-file#stateless-solution) and [persistent storage](https://github.com/caronc/apprise-api?tab=readme-ov-file#persistent-storage-solution) endpoints as well as [tags](https://github.com/caronc/apprise-api?tab=readme-ov-file#tagging)/

<details>
  <summary>Example</summary>

  ```json5 title="config.json" brackets
  {
    "type": "apprise",
    "name": "MyAppriseFriendlyNameForLogs",
    "host": "http://192.168.0.100:8080",
    "urls": ["gotify://192.168.0.101:8070/MyToken"], // [!ref] [stateless](https://github.com/caronc/apprise-api?tab=readme-ov-file#stateless-solution) endpoints
    "keys": ["e90b20526808373353afad7fb98a201198c0c3e0555bea19f182df3388af7b17"], // [!ref] [persistent storage](https://github.com/caronc/apprise-api?tab=readme-ov-file#persistent-storage-solution) endpoints
    "tags": ["my","optional","tags"]
  }
  ```
</details>

### Health Endpoint

An endpoint for monitoring the health of sources/clients is available at GET `http://YourMultiScrobblerDomain/api/health`

* Returns `200 OK` when **everything** is working or `500 Internal Server Error` if **anything** is not
* The plain url (`/api/health`) aggregates status of **all clients/sources** -- so any failing client/source will make status return 500
  * Use query params `type` or `name` to restrict client/sources aggregated IE `/api/health?type=spotify` or `/api/health?name=MyMaloja`
* On 500 the response returns a JSON payload with `messages` array that describes any issues
  * For any clients/sources that require authentication `/api/health` will return 500 if they are **not authenticated**
  * For sources that poll (spotify, yt music, subsonic) `/api/health` will 500 if they are **not polling**

### Prometheus

A [Prometheus](https://prometheus.io/) export endpoint is available at GET `http://YourMultiScrobblerDomain/api/metrics`

It includes metrics for:

* Count of discovered plays per [Source](/configuration/sources)
* Count of Queued/Scrobbled/Deadletter scrobbles per [Client](/configuration/clients)
* Number of issues per Source/Client
  * If any of these metrics is > 0 it means your Source/Client is not operating normally
* Caching metrics

Additionally, general process metrics like cpu and memory usage can be enabled with the env `PROMETHEUS_FULL=true`

<details>
  <summary>Example Usage</summary>

  Update your [Prometheus Configuration file](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#configuration-file) (usually at `/etc/prometheus.yml`) to add a job to the `scrape_configs`[section](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#scrape_config) like this:

  ```yaml placeholder="YOUR_MS_DOMAIN:9078"
  scrape_configs:
    #
    # ...your other jobs are here
    # 
    - job_name: multi-scrobbler
      scrape_interval: 30s
      metrics_path: '/api/metrics'
      static_configs:
        - targets: ['YOUR_MS_DOMAIN:9078']
  ```
</details>

> **NOTE: Grafana Dashboard**
>
> Github user [4rft5](https://github.com/FoxxMD/multi-scrobbler/issues/507#issuecomment-4144982295) created a Grafana dashboard that uses the Prometheus metrics from above.
>
> <img src={withBase("img/grafana.png")} height="800" />
>
> Download the json dashboard here: [`multiscrobbler-dashboard.json`](pathname:///multiscrobbler-dashboard.json)