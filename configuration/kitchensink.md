---
title: Kitchen Sink
description: Kitchen Sink Examples
---

## What's This?

On this page you find contrived, complex usecases for multi-scrobbler that provide examples of equivalent [configuration types](/configuration#configuration-types) to fulfill that usecase.

These example are useful for:

* getting an idea of what you can do with Multi-scrobbler
* using these examples as a starting point for your own configuration
* providing an example of the same configuration across different [configuration types](/configuration#configuration-types)

:::tip

More common, straightforward scenarios can be found in the [**quickstart**](/quickstart) guide.

:::

## Examples

### Multiple Sources to Multiple Clients

You are the only user of Multi-scrobbler. You have many Sources you listen to and want to scrobble them to multiple services.

* You want to **scrobble from...**
  * A [Spotify](/configuration/sources/spotify) account
  * A Navidrome instance that you want to use with the built-in [listenbrainz](/configuration/sources/listenbrainz-endpoint) scrobble function
  * A shared [Plex](/configuration/sources/plex) instance that you want to scrobble only from a specific library named `oldies`
* You want to **scrobble to...**
  * Your decades-old [Last.fm](/configuration/clients/lastfm) account
  * A [Koito](/configuration/clients/koito) server for backup

<details>
  <summary>Configuration</summary>
</details>

### Scrobble for Multiple People to Multiple Clients

You want to scrobble plays for yourself (Foxx), Fred, and Mary:

* The three of you want to **scrobble from...**
  * Fred and Mary each have their own [Jellyfin servers](/configuration/sources/jellyfin)
  * You have a [Plex](/configuration/sources/plex) server
* The three of you want to **scrobble to...**
  * Fred and Mary each have their own [Last.fm](/configuration/clients/lastfm) accounts
  * You have a [Koito](/configuration/clients/koito) server

<details>
  <summary>Configuration</summary>
</details>

### Use Musicbrainz to Fix Scrobbles from Navidrome

You have multiple Sources of music but your personal, on-filesystem music collection is not well organized.

You want to use the [Musicbrainz Transformer](/configuration/transforms/musicbrainz) to fix any scrobbles that use Navidrome, where your personal collection is located, so that the scrobble artists/album/title are all standardized.

* You want to **scrobble from...**
  * A [Spotify](/configuration/sources/spotify) account
  * A Navidrome instance that you want to use with the built-in [listenbrainz](/configuration/sources/listenbrainz-endpoint) scrobble function
    * Plays from this Source should be fixed by Musicbrainz before going to your scrobble Clients
* You want to **scrobble to...**
  * A [Last.fm](/configuration/clients/lastfm) account

<details>
  <summary>Configuration</summary>
</details>

### Use Multiple Stages to Get Album Art

You want to send Now Playing data to a client like [Discord](/configuration/clients/discord) and want to use multiple Stages to ensure at least one fills in any missing artwork for your data.

* All stages [only run if art is missing...](/configuration/transforms/#conditional-modification)
  * Tries [Rocksky Stage](/configuration/transforms/rocksky) since it is fast and includes art
  * If Rocksy Stage fails to match, it uses [stage flow](/configuration/transforms/#flow-control) to try [Musicbrainz Stage](/configuration/transforms/musicbrainz) to get MBIDs
  * If Musicbrainz Stage succeeds then uses [Cover Art Archive Stage](/configuration/transforms/coverartarchive) to try to get album art

<details>
  <summary>Configuration</summary>

  ```json5 title="discord.json" brackets
  [
      {
          "name": "Discord",
          "enable": true,
          "id": "myDiscordRemote",
          "data": {
              "token": "Ma7XBvzRERK3gQdkX4dkb3OQ.6aaGmJ.rvFiiVrzG4VXHHL3LyhZYhpWdG3Ph_if9aKz5E",
              "applicationId": "8190211179716453570"
          },
          "options": {
              "playTransform": {
                  "preCompare": [
                      {
                          // [!ref] try rocksky first
                          "type": "rocksky",
                          // [!ref] but only if we don't already have art
                          "when": [
                              {
                                  "art": ""
                              }
                          ],
                          // [!ref] if matched, only add mbid and/or art
                          "title": false,
                          "artists": false,
                          "album": false,
                          "meta": true,
                          "art": true,
                          // [!ref] if rocksky fails to match keep trying later stages, but if it does match then we have art so stop early
                          "onSucess": "stop",
                          "onFailure": "continue"
                      },
                      {
                          "type": "musicbrainz",
                          "when": [
                              {
                                  "art": ""
                              }
                          ],
                          "title": false,
                          "artists": false,
                          "album": false,
                          // [!ref] we get album/release-group mbid needed for cover art
                          "meta": true
                      },
                      {
                          // [!ref] uses mbids from previous stage to find album art
                          "type": "coverartarchive",
                          "when": [
                              {
                                  "art": ""
                              }
                          ]
                      }
                  ]
              }
          }
      }
  ]
  ```
</details>

If your data already has art but it's not from a public source and you want to ensure its useable for [Discord](/configuration/clients/discord/discord-app/#artwork) then remove the [`art` when condition](/configuration/transforms/#conditional-modification) and use force search for all Stages.

<details>
  <summary>Configuration</summary>

  ```json5 title="discord.json" brackets
  [
      {
          "name": "Discord",
          "enable": true,
          "id": "myDiscordRemote",
          "data": {
              "token": "Ma7XBvzRERK3gQdkX4dkb3OQ.6aaGmJ.rvFiiVrzG4VXHHL3LyhZYhpWdG3Ph_if9aKz5E",
              "applicationId": "8190211179716453570"
          },
          "options": {
              "playTransform": {
                  "preCompare": [
                      {
                          // [!ref] try rocksky first
                          "type": "rocksky",
                          "forceSearch": true,
                          // [!ref] if matched, only add mbid and/or art
                          "title": false,
                          "artists": false,
                          "album": false,
                          "meta": true,
                          "art": true,
                          // [!ref] if rocksky fails to match keep trying later stages, but if it does match then we have art so stop early
                          "onSucess": "stop",
                          "onFailure": "continue"
                      },
                      {
                          "type": "musicbrainz",
                          "forceSearch": true,
                          "title": false,
                          "artists": false,
                          "album": false,
                          // [!ref] we get album/release-group mbid needed for cover art
                          "meta": true
                      },
                      {
                          // [!ref] uses mbids from previous stage to find album art
                          "type": "coverartarchive",
                          "forceSearch": true
                      }
                  ]
              }
          }
      }
  ]
  ```
</details>