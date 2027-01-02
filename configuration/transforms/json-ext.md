---
title: JSON External Stage
description: Transform Plays with your own program
---

The **JSON External** [Stage](/configuration/transforms#stage) sends your Play to a program you run, as JSON, and applies the reply to the Play.

Use it to fix or enrich Plays with your own code, in any language, or with a service MS does not support.

For each Play, MS:

1. `POST`s the Play, plus some extra information about the Stage, to your endpoint.
2. Reads the reply. The reply can be a full Play or only the parts you want to change.
3. Applies the reply to the Play, but only for the [Rules](#rules) the Stage enables.

## Configuration

### Endpoint Setup

The endpoint is configured in the `data` of a [Transformer](/configuration/transforms#configuring-stages). It must be named so the Stage can use it.

:::code-tabs

```json5 label="config.json (minimal)" brackets
{
  // [!link /AIO Config/ /configuration?configType=aio#configuration-types]
  // ...your AIO Config
  "transformers": [
    {
      "type": "json-ext",
      "name": "MyJsonService",
      "data": {
        "endpoint": "http://localhost:6006/ms"
      }
    }
  ]
}
```

```json5 label="config.json (full)" brackets
{
  // [!link /AIO Config/ /configuration?configType=aio#configuration-types]
  // ...your AIO Config
  "transformers": [
    {
      "type": "json-ext",
      "name": "MyJsonService",
      "data": {
        "endpoint": "http://localhost:6006/ms",
        // [!code info:5] - Optional
        "endpointHealth": "http://localhost:6006/health",
        "headers": { "Authorization": "Bearer abc" },
        "timeout": 2000,
        "retries": 0,
        "onEndpointHealthFail": "ignore"
      },
      // [!code info:4] - Optional
      "defaults": {
        "responseType": "partial",
        "config": { "myKey": "myValue" }
      }
    }
  ]
}
```

:::

> **IMPORTANT:**
>
> **There is no ENV configuration for this Stage.**

| Property | Required | Default | Description |
| - | - | - | - |
| `endpoint` | yes | | URL of your program. Can also be a unix socket, see [below](#unix-sockets) |
| `headers` | no | | Extra headers to send with every request, EX an `Authorization` header |
| `endpointHealth` | no | | URL to `GET` to check your program is ready. Any `2xx` response is good |
| `timeout` | no | `2000` | Milliseconds to wait for a response, **per attempt** |
| `retries` | no | `0` | How many times to retry a failed request before the Stage fails |
| `onEndpointHealthFail` | no | `ignore` | What to do when the health check is not good. See [Health Check](#health-check) |

> **NOTE: Unix Sockets**
>
> `endpoint` and `endpointHealth` can use a unix socket instead of a network address. Use either:
>
> * An absolute path to the socket, EX `/run/ms/ms.sock`. This is sent to `/` on the socket.
> * A `http+unix` URL with the socket path URL-encoded, EX `http+unix://%2Frun%2Fms%2Fms.sock/ms`. Use this to choose the route.
>
> The socket path may not contain spaces or other characters that need URL encoding (apart from `/`).

> **NOTE: Retries**
>
> Only these failures are retried: timeouts, network errors, `5xx` responses, `408` and `429`. Other `4xx` responses mean your program rejected the request, so they fail the Stage right away.
>
> A response that is not valid is never retried.
>
> The longest a Play can wait for your program is about `(retries + 1) × timeout`, plus the wait between attempts, which starts at 1 second and doubles up to 5 seconds.

#### Health Check

If `endpointHealth` is set, MS checks it once when the Stage is first used. `onEndpointHealthFail` decides what a bad check means:

* `ignore` - MS logs a warning and Stages still call `endpoint`. If your program is really down, the request fails by itself.
* `skip` - Stages are skipped (see `onSkip` in [Configuring Stages](/configuration/transforms#configuring-stages)) while the check is failing.
* `fail` - Stages fail (see `onFailure`) while the check is failing.

For `skip` and `fail`, MS checks again when a Stage runs and the last check is more than 30 seconds old. This means Stages start working again when your program starts after MS, with no restart.

### Stage Configuration

These options can be set in the `defaults` of the Transformer, or in a Stage.

| Property | Default | Description |
| - | - | - |
| `responseType` | `partial` | `partial` - only the parts in the reply change. `full` - parts that are missing from the reply are removed. See [Response](#response) |
| `cacheComponentId` | `false` | Cache replies per Source/Client. See [Caching](#caching) |
| `config` | | Any JSON object. Sent to your program as `requestMeta.config`. `defaults.config` and the Stage `config` are merged, and the Stage wins for each key |

### Rules

[Stage Rules](/configuration/transforms/#stage-rules) still apply like any other Stage. The default is that all rules are `true` so that any change made to data affected by a rule is applied.

## Request

MS sends a `POST` with a JSON body. The body is the Play, as it is shown by other public MS APIs, with a `requestMeta` object added.

| `requestMeta` property | Description |
| - | - |
| `stageName` | Name of the Transformer |
| `componentId` | The config `id` of the Source/Client running the Stage. It is only unique together with `componentType` and `componentMode` |
| `componentType` | Type of the Source/Client, EX `lastfm` |
| `componentMode` | `source` or `client` |
| `config` | The merged `config` of the Stage |

[**Download Request JSON Schema**](/schemas/json-ext-request.json)

> **NOTE: Request Explorer**

## Response

Reply with a `2xx` status and a JSON body. The body is a full or partial Play with an optional `stage`.

[**Download Response JSON Schema**](/schemas/json-ext-response.json)

> **NOTE: Response Explorer**

Only the properties of `data` that apply to properties described in [Stage Rules](#rules) are used.

> **TIP:**
>
> * A `204` status, or an empty body, means "no changes". The Play is left as it is.
> * A body of `{}` also leaves the Play as it is, but MS logs a **warning** because it is likely a bug in your program. To drop a Play on purpose, use `stage.actionResult` (below).
> * A body without `data`, or with an empty `data`, never changes the Play data, even with `responseType: full`.

> **NOTE: Artist Credits**
>
> For a list (`artists`, `albumArtists`) the reply replaces the whole list in the order you send. Every item must have a `name`. A blank `name`, on any credit, fails the Stage. An item with the same name as an existing credit keeps that credit's ids and image unless the reply changes them.
>
> If the `artists` or `albumArtists` Rule is off but `meta` or `art` is on, the reply is applied to the existing credits **by position**. Names and the length of the list do not change.
>
> <h3>Renamed Credits</h3>
>
> If a credit gets a new name and the reply does not include new `metadata` for it (or the `meta` Rule is off), the old ids are removed because they might not belong to the new name. For `track` and `album`, the image is kept unless the `art` Rule is on and the reply changes it. In a list, an artist with a new name is a new credit, so it only has the ids and image that the reply gives it.
>
> <h3>Examples</h3>
>
> Each example shows the `data` of the Play before the Stage, the reply, and the `data` after.
>
> > **NOTE: Replace a List**
> >
> > ```jsonc step="Play before"
> > {
> >   "artists": [
> >     { "name": "Elton John", "image": "https://example.com/elton.jpg" },
> >     { "name": "Unknown Artist" }
> >   ]
> > }
> > ```
> >
> > ```jsonc step="Reply"
> > {
> >   "data": {
> >     "artists": [
> >       { "name": "Dua Lipa" }, // [!ref] New credit, placed first because the reply has it first
> >       { "name": "Elton John" } // [!ref] Same name as an existing credit
> >     ]
> >   }
> > }
> > ```
> >
> > ```diff lang="jsonc" step="Play after"
> > {
> >   "artists": [
> > +    { "name": "Dua Lipa" },
> >     { "name": "Elton John", "image": "https://example.com/elton.jpg" }, // [!ref] Keeps its image
> > -    { "name": "Unknown Artist" } // [!ref] Not in the reply, so it is removed
> >   ]
> > }
> > ```
>
> > **NOTE: By position, when the artists Rule is off**
> >
> > This Stage can add art and ids, but it cannot change names:
> >
> > ```json5 brackets
> > {
> >   "type": "json-ext",
> >   "name": "MyJsonService",
> >   "artists": false
> > }
> > ```
> >
> > ```jsonc step="Play before"
> > {
> >   "artists": [
> >     { "name": "Simon" },
> >     { "name": "Garfunkel" }
> >   ]
> > }
> > ```
> >
> > ```jsonc step="Reply"
> > {
> >   "data": {
> >     "artists": [
> >       { "name": "Paul Simon", "image": "https://example.com/simon.jpg" }, // [!ref] Applied to the first artist. The name is ignored
> >       { "image": "https://example.com/garfunkel.jpg" }, // [!ref] Applied to the second artist
> >       { "name": "Someone Else" } // [!ref] There is no third artist, so this is ignored
> >     ]
> >   }
> > }
> > ```
> >
> > ```diff lang="jsonc" step="Play after"
> > {
> >   "artists": [
> > -    { "name": "Simon" },
> > -    { "name": "Garfunkel" }
> > +    { "name": "Simon", "image": "https://example.com/simon.jpg" },
> > +    { "name": "Garfunkel", "image": "https://example.com/garfunkel.jpg" }
> >   ]
> > }
> > ```
>
> > **NOTE: Renamed credits**
> >
> > ```jsonc step="Play before"
> > {
> >   "album": {
> >     "name": "Hatful of Hollow (Remaster)",
> >     "image": "https://example.com/hatful.jpg",
> >     "metadata": [{ "name": "musicbrainz", "id": "0c1e6f0b-3f0c-4f7e-9a55-6f5a3c2b1d20", "idType": "release" }]
> >   },
> >   "artists": [
> >     {
> >       "name": "Smiths",
> >       "image": "https://example.com/smiths.jpg",
> >       "metadata": [{ "name": "musicbrainz", "id": "40f5d9e4-2de7-4f2d-ad41-e31a9a9fea27", "idType": "artist" }]
> >     }
> >   ]
> > }
> > ```
> >
> > ```jsonc step="Reply"
> > {
> >   "data": {
> >     "album": { "name": "Hatful of Hollow" },
> >     "artists": [{ "name": "The Smiths" }]
> >   }
> > }
> > ```
> >
> > ```jsonc step="Play after"
> > {
> >   "album": {
> >     "name": "Hatful of Hollow",
> >     "image": "https://example.com/hatful.jpg" // [!ref] The album keeps its image but loses the old id
> >   },
> >   "artists": [
> >     { "name": "The Smiths" } // [!ref] A new name in a list is a new credit, with no image or ids
> >   ]
> > }
> > ```
>
> > **NOTE: Replies that fail the Stage**
> >
> > :::code-tabs
> >
> > ```json label="Item without a name"
> > {
> >   "data": {
> >     "artists": [{ "image": "https://example.com/smiths.jpg" }]
> >   }
> > }
> > ```
> >
> > ```json label="Blank name"
> > {
> >   "data": {
> >     "album": { "name": "  " }
> >   }
> > }
> > ```
> >
> > :::

### Partial vs Full `responseType`

Inside a non-empty `data`:

* A value in the reply replaces the value in the Play.
* `null` always removes the value.
* A **missing** value is kept with [`responseType`](#stage-configuration) `partial` and removed with `full`.

> **NOTE: Partial vs Full Example**
>
> The same Play and the same reply give different results.
>
> :::code-tabs
>
> ```json label="Play before"
> {
>   "track": { "name": "Hand In Glove - 2011 Remaster" },
>   "artists": [{ "name": "The Smiths" }],
>   "album": { "name": "Hatful of Hollow" },
>   "duration": 162
> }
> ```
>
> ```json label="Reply"
> {
>   "data": {
>     "track": { "name": "Hand In Glove" },
>     "artists": [{ "name": "The Smiths" }],
>     "album": null
>   }
> }
> ```
>
> :::
>
> :::code-tabs
>
> ```diff lang="jsonc" label="After: partial"
> {
> -  "track": { "name": "Hand In Glove - 2011 Remaster" },
> +  "track": { "name": "Hand In Glove" },
>   "artists": [{ "name": "The Smiths" }],
> -  "album": { "name": "Hatful of Hollow" }, // [!ref] `null` always removes
>   "duration": 162 // [!ref] Not in the reply, so it is kept
> }
> ```
>
> ```diff lang="jsonc" label="After: full"
> {
> -  "track": { "name": "Hand In Glove - 2011 Remaster" },
> +  "track": { "name": "Hand In Glove" },
>   "artists": [{ "name": "The Smiths" }],
> -  "album": { "name": "Hatful of Hollow" }, // [!ref] `null` always removes
> -  "duration": 162 // [!ref] Not in the reply, so it is removed
> }
> ```
>
> :::
>
> > **CAUTION:**
> >
> > `full` also removes images and ids that the reply does not include, if the `art` and `meta` Rules are on.

### Stage Outcome

The reply can set the outcome of its own Stage with `stage`. These values take predesence over `onSuccess` and `onSuccessAction` in [Stage Flow Control](/configuration/transforms/#flow-control) and [Stage Play Stage Control](/configuration/transforms/#play-state-control).

| Property | Description |
| - | - |
| `flowResult` | `continue` or `stop` the Hook |
| `flowReason` | Shown in the Play lifecycle |
| `actionResult` | `approve`, `discard`, or `review` the Play |
| `actionReason` | Shown in the Play lifecycle |

`stage` is only used when the Stage succeeds.

> **NOTE: Stage Outcome Example**
>
> This Hook approves every Play that the Stage succeeds on, unless the reply says otherwise.
>
> :::code-tabs
>
> ```json5 label="Source config" title="spotify.json" brackets
> [
>   {
>     "name": "MySpotify",
>     "data": { /* ... */ },
>     // [!code focus:11]
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService",
>             "onSuccessAction": "approve" // [!ref] Used when the reply has no `stage.actionResult`
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> ```jsonc label="Reply without stage"
> {
>   "data": { "track": { "name": "Hand In Glove" } } // [!ref] The Play is approved
> }
> ```
>
> ```jsonc label="Reply with stage"
> {
>   "data": { "track": { "name": "Hand In Glove" } },
>   "stage": {
>     "actionResult": "review", // [!ref] Replaces `onSuccessAction`, so the Play **Needs Review**
>     "actionReason": "Not sure this is the right version",
>     "flowResult": "stop", // [!ref] Later Stages in this Hook do not run
>     "flowReason": "A person needs to check this first"
>   }
> }
> ```
>
> :::

## Errors

These fail the Stage, which then follows `onFailure` in the Hook:

* The request times out, or fails after all `retries`
* The endpoint replies with a non-`2xx` status
* The reply is not JSON, or does not match the response schema
* An item in a list has no `name`

### Error Responses

When your program replies with a non-`2xx` status, the body is logged and shown with the failed Stage in the Play timeline. This also applies to `endpointHealth`, where it is shown in the logs and, with `onEndpointHealthFail: fail`, on the failed Stage.

MS understands these JSON bodies:

* A message, with an optional reason:

  ```json
  {
    "error": {
      "message": "Could not look up track",
      "reason": "Database is offline"
    }
  }
  ```

* A JavaScript-style error. Only `message` is required. `cause` has the same shape and can be nested, up to 5 levels. See the example below.

[**Download Error JSON Schema**](/schemas/json-ext-error.json)

> **NOTE: Error Response Explorer**

Any other body is shown as text, cut to 200 characters. Messages and reasons are cut to 500 characters.

## Examples

### Fill In Data From Your Music Library

Your program looks up the track in your own library (EX a [beets](https://beets.io/) database) and adds what the Source did not report.

> **NOTE: Library Lookup Example**
>
> :::code-tabs
>
> ```json5 label="config.json" title="config.json" brackets
> {
>   "transformers": [
>     {
>       "type": "json-ext",
>       "name": "MyJsonService",
>       "data": {
>         "endpoint": "http://localhost:6006/ms"
>       }
>     }
>   ]
> }
> ```
>
> ```json5 label="mpd.json" title="mpd.json" brackets
> [
>   {
>     "name": "MyMPD",
>     "data": { /* ... */ },
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService"
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> :::
>
> ```json step="Request" expandable
> {
>   "data": {
>     "track": { "name": "Teardrop" },
>     "artists": [{ "name": "Massive Attack" }]
>   },
>   "meta": { "source": "mpd" },
>   "requestMeta": {
>     "stageName": "MyJsonService",
>     "componentId": "myMpd",
>     "componentType": "mpd",
>     "componentMode": "source"
>   }
> }
> ```
>
> ```jsonc step="Reply"
> {
>   "data": {
>     "album": {
>       "name": "Mezzanine",
>       "metadata": [{ "name": "musicbrainz", "id": "3b0a1f52-8d5e-4c4f-9a3b-2f6c1d7e8a90", "idType": "release" }]
>     },
>     "albumArtists": [{ "name": "Massive Attack" }],
>     "duration": 331
>   }
> }
> ```
>
> ```diff lang="jsonc" step="Play after" expandable
> {
>   "track": { "name": "Teardrop" },
>   "artists": [{ "name": "Massive Attack" }],
> +  "album": {
> +    "name": "Mezzanine",
> +    "metadata": [{ "name": "musicbrainz", "id": "3b0a1f52-8d5e-4c4f-9a3b-2f6c1d7e8a90", "idType": "release" }]
> +  },
> +  "albumArtists": [{ "name": "Massive Attack" }],
> +  "duration": 331
> }
> ```

### Add Your Own Artwork

Your program supplies covers for releases that public services do not have, such as demos or bootlegs.

> **NOTE: Custom Artwork Example**
>
> :::code-tabs
>
> ```json5 label="config.json" title="config.json" brackets
> {
>   "transformers": [
>     {
>       "type": "json-ext",
>       "name": "MyJsonService",
>       "data": {
>         "endpoint": "http://localhost:6006/ms"
>       }
>     }
>   ]
> }
> ```
>
> ```json5 label="jellyfin.json" title="jellyfin.json" brackets
> [
>   {
>     "name": "MyJellyfin",
>     "data": { /* ... */ },
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService"
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> :::
>
> ```json step="Request" expandable
> {
>   "data": {
>     "track": { "name": "Basement Take 3" },
>     "artists": [{ "name": "My Friend's Band" }],
>     "album": { "name": "Garage Demos" }
>   },
>   "meta": { "source": "jellyfin" },
>   "requestMeta": {
>     "stageName": "MyJsonService",
>     "componentId": "myJellyfin",
>     "componentType": "jellyfin",
>     "componentMode": "source"
>   }
> }
> ```
>
> ```jsonc step="Reply"
> {
>   "data": {
>     "album": {
>       "name": "Garage Demos", // [!ref] Send the name, or set the `album` Rule to `false`
>       "image": "https://art.example.com/garage-demos.jpg"
>     }
>   }
> }
> ```
>
> ```diff lang="jsonc" step="Play after" expandable
> {
>   "track": { "name": "Basement Take 3" },
>   "artists": [{ "name": "My Friend's Band" }],
> -  "album": { "name": "Garage Demos" }
> +  "album": { "name": "Garage Demos", "image": "https://art.example.com/garage-demos.jpg" }
> }
> ```

### Discard Plays By Time Of Day

Your program discards Plays that happen while you sleep. It replies with `204` for every other Play.

> **NOTE: Time Of Day Example**
>
> :::code-tabs
>
> ```json5 label="config.json" title="config.json" brackets
> {
>   "transformers": [
>     {
>       "type": "json-ext",
>       "name": "MyJsonService",
>       "data": {
>         "endpoint": "http://localhost:6006/ms"
>       }
>     }
>   ]
> }
> ```
>
> ```json5 label="spotify.json" title="spotify.json" brackets
> [
>   {
>     "name": "MySpotify",
>     "data": { /* ... */ },
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService"
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> :::
>
> ```json step="Request" expandable
> {
>   "data": {
>     "track": { "name": "Ocean Waves" },
>     "artists": [{ "name": "Sleep Sounds" }],
>     "playDate": "2026-03-14T03:12:00.000Z"
>   },
>   "meta": { "source": "spotify" },
>   "requestMeta": {
>     "stageName": "MyJsonService",
>     "componentId": "mySpotify",
>     "componentType": "spotify",
>     "componentMode": "source"
>   }
> }
> ```
>
> ```jsonc step="Reply"
> {
>   "stage": {
>     "actionResult": "discard",
>     "actionReason": "Played while everyone was asleep"
>   }
> }
> ```
>
> ```jsonc step="Play after" expandable
> {
>   "track": { "name": "Ocean Waves" }, // [!ref] The data does not change, but the Play is **discarded** and not scrobbled
>   "artists": [{ "name": "Sleep Sounds" }],
>   "playDate": "2026-03-14T03:12:00.000Z"
> }
> ```

### Protect Your Program With An API Key

Use `headers` when your program is reachable by others. `headers` is part of the Transformer `data`, so every Stage that uses it sends them.

> **NOTE: API Key Example**
>
> :::code-tabs
>
> ```json5 label="config.json" title="config.json" brackets
> {
>   "transformers": [
>     {
>       "type": "json-ext",
>       "name": "MyJsonService",
>       "data": {
>         "endpoint": "https://plays.example.com/ms",
>         // [!code highlight] [!ref] Sent with every request, including the health check
>         "headers": { "Authorization": "Bearer MY_API_KEY" }
>       }
>     }
>   ]
> }
> ```
>
> ```json5 label="spotify.json" title="spotify.json" brackets
> [
>   {
>     "name": "MySpotify",
>     "data": { /* ... */ },
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService"
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> :::
>
> ```http step="Request" expandable
> POST /ms HTTP/1.1
> Host: plays.example.com
> Authorization: Bearer MY_API_KEY
> Content-Type: application/json
>
> {
>   "data": {
>     "track": { "name": "Hand In Glove" },
>     "artists": [{ "name": "Smiths" }]
>   },
>   "meta": { "source": "spotify" },
>   "requestMeta": {
>     "stageName": "MyJsonService",
>     "componentId": "mySpotify",
>     "componentType": "spotify",
>     "componentMode": "source"
>   }
> }
> ```
>
> ```jsonc step="Reply: key is good"
> {
>   "data": { "artists": [{ "name": "The Smiths" }] }
> }
> ```
>
> ```diff lang="jsonc" step="Play after"
> {
>   "track": { "name": "Hand In Glove" },
> -  "artists": [{ "name": "Smiths" }]
> +  "artists": [{ "name": "The Smiths" }]
> }
> ```
>
> ```jsonc step="Reply: key is wrong"
> // Status: 401
> {
>   "error": {
>     "message": "API key was not accepted", // [!ref] Shown on the failed Stage. The Play data does not change
>     "reason": "The key has expired"
>   }
> }
> ```

### Different Settings For Each Source

Use the Stage `config` to change how your program behaves for one Source. Your program reads it from `requestMeta.config`.

> **NOTE: Stage Config Example**
>
> :::code-tabs
>
> ```json5 label="config.json" title="config.json" brackets
> {
>   "transformers": [
>     {
>       "type": "json-ext",
>       "name": "MyJsonService",
>       "data": {
>         "endpoint": "http://localhost:6006/ms"
>       },
>       "defaults": {
>         // [!ref] Used by every Stage that does not set its own value
>         "config": { "quietFrom": "23:00", "quietUntil": "07:00" }
>       }
>     }
>   ]
> }
> ```
>
> ```json5 label="Kids room" title="jellyfin.json" brackets
> [
>   {
>     "name": "KidsRoom",
>     "data": { /* ... */ },
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService",
>             // [!code highlight] [!ref] Replaces `quietFrom` only. `quietUntil` still comes from `defaults`
>             "config": { "quietFrom": "20:00" }
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> ```json5 label="Spotify" title="spotify.json" brackets
> [
>   {
>     "name": "MySpotify",
>     "data": { /* ... */ },
>     "options": {
>       "playTransform": {
>         "preCompare": [
>           {
>             "type": "json-ext",
>             "name": "MyJsonService"
>           }
>         ]
>       }
>     }
>   }
> ]
> ```
>
> :::
>
> ```json step="Request" expandable
> {
>   "data": {
>     "track": { "name": "Twinkle Twinkle" },
>     "artists": [{ "name": "Lullaby Friends" }],
>     "playDate": "2026-03-14T20:40:00.000Z"
>   },
>   "meta": { "source": "jellyfin" },
>   "requestMeta": {
>     "stageName": "MyJsonService",
>     "componentId": "kidsRoom",
>     "componentType": "jellyfin",
>     "componentMode": "source",
>     "config": { "quietFrom": "20:00", "quietUntil": "07:00" }
>   }
> }
> ```
>
> ```jsonc step="Reply"
> {
>   "stage": {
>     "actionResult": "discard",
>     "actionReason": "Played between 20:00 and 07:00"
>   }
> }
> ```
>
> ```jsonc step="Play after" expandable
> {
>   "track": { "name": "Twinkle Twinkle" }, // [!ref] **Discarded**. The same Play from another Source is kept, because its quiet hours start at 23:00
>   "artists": [{ "name": "Lullaby Friends" }],
>   "playDate": "2026-03-14T20:40:00.000Z"
> }
> ```

## Caching

MS caches the reply for a Play for a short time (15 seconds, `options.ttl` on the Transformer) and the result of a whole Hook for 2 minutes. This avoids calling your program again for the same Play.

By default the cache is shared by all Sources and Clients. If two components run the same Stage with the same Play inside that time, your program is only called once.

To call your program for each component, either:

* Set `cacheComponentId` to `true`. The cache is then separate for every component.
* Use a different `config` in the Stage of each component. The `config` is part of the cache.

When you re-queue a Play from the dashboard with the cache turned off, your program is called again.