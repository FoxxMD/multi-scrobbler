---
title: Spotify
---

> **NOTE: Spotify and Automix**
>
> If your Spotify player has [Automix](https://community.spotify.com/t5/FAQs/What-is-Automix/ta-p/5257278) enabled and Spotify uses it for your playlist/queue then MS cannot accurately determine when a track will end. This is because the track is "mixed" in your queue with a shorter play time than its actual length and [Spotify does not report this modified play time in its API.](https://community.spotify.com/t5/Spotify-for-Developers/Wrong-duration-ms-of-track-with-Automix/m-p/5429147) This **does not affect MS's ability to scrobble** from Spotify but it will affect the accuracy of the duration MS reports was played.

#### Authenticate Spotify with Multi-Scrobbler

> **WARNING: Premium Account Required**
>
> Starting [March 9th 2026](https://developer.spotify.com/blog/2026-02-06-update-on-developer-access-and-platform-security) all applications on the Spotify Developer platform will only continue to work if they are **owned** by a **Spotify Premium** account.
>
> If your App is not created by a Premium account you will likely recieve a 403 error when trying to use MS with Spotify.
>
> If you do not have a Spotify Premium account *you can still use Spotify with MS* but it will require you to coordinate with a (friend?) user who *does* have Spotify Premium:
>
> * Follow the steps below **logged in as the Spotify Premium account user**
>   * After completing App creation (step 4 or 5), navigate to the **User Management** page for the created App
>   * Add **your** (non-premium) account here using your account email/name
> * Complete the rest of the authentication/configuration process normally
>
> Assure your friend: **Creating a Spotify Developer app does not give anyone access to the owner's account.** The authentication process within MS is where authorization is given: it requires clicking the link in MS's dashboard and following a separate auth flow. This auth flow only authorizes access to the specific account used in the flow, unrelated to the owner of the developer app.

To access your Spotify history you must [create a Spotify App](https://developer.spotify.com/dashboard) to get a
Client ID/Secret.

1. **Login to https://developer.spotify.com** with your existing Spotify account and accept Developer Terms

2. Navigate to your Spotify Developer [Dashboard](https://developer.spotify.com/dashboard) and start the **Create App** process

3. Determine the correct **Redirect URI** to use and set it in your App settings

<details>
  <summary>Redirect URI Instructions</summary>

  A Redirect URI is the URL that Spotify will navigate your **browser** to after you complete authorization. The URL will contain the code necessary for multi-scrobbler to get a Spotify access token.

  Spotify [**no longer allows insecure URIs**](https://developer.spotify.com/documentation/web-api/tutorials/migration-insecure-redirect-uri) (start with `http://`) unless the address is `127.0.0.1` -- so `localhost` and internal IPs (`192.168.0.xxx`) no longer work.

  Use **one** of the following methods to specify a valid Redirect URI and complete Spotify authentication with multi-scrobbler:

  **HTTPS:**

  **Use a domain you control, with SSL certificates/HTTPS enabled, to create a valid redirect URI.**

  For example, if you are already running multi-scrobbler behind a reverse proxy (nginx/traefik/caddy) at `https://scrobbler.mydomain.com` then set the Spotify Redirect URI for your Spotify App, and multi-scrobbler `SPOTIFY_REDIRECT_URI` ENV, to `https://scrobbler.mydomain.com/callback`

  Alternatively, if multi-scrobbler is not accessible behind your domain, then use the [**Echo**](./?spotifyRedirect=echo) method with your own domain instead of 127.0.0.1.

  **Run MS Locally:**

  **Run multi-scrobbler, configured for a Spotify Source, from the same machine as your browser in order to get credentials.**

  In this scenario you can use `http://127.0.0.1:9078/callback` as the Spotify Redirect URI and multi-scrobbler `SPOTIFY_REDIRECT_URI` ENV.

  After completing authentication, copy the contents of local multi-scrobbler's [configuration folder](/installation?dockerSetting=storage#recommended-settings) to the final location of where multi-scrobbler will be run.

  **Echo:**

  **Use a docker container on the same machine your browser is on to "intercept" the callback URL from Spotify authentication, then manually finish the process by changing the domain to your multi-scrobbler instance.**

  1. Create a container on the same machine as your browser using the [`mendhak/http-https-echo:36`](https://github.com/mendhak/docker-http-https-echo) image. This container runs a simple HTTP server that echos back any request it recieves.

  ```shell
  docker run --rm -p 127.0.0.1:5079:8080 mendhak/http-https-echo:36
  ```

  2. Set the Spotify Redirect URI and multi-scrobbler `SPOTIFY_REDIRECT_URI` ENV as `http://127.0.0.1:5079/callback`

  3. In [Authenticate Spotify with Multi-Scrobbler](#authenticate-spotify-with-multi-scrobbler) (outside these Redirect Instructions) go to **Step 4** and continue the instructions

  Eventually, Spotify will redirect you to a web page with a URL like `http://127.0.0.1:5079/callback?code=xxxxxx...`

  ![echo](../echo.png)

  4. In the URL, replace `127.0.0.1:5079` with the address/IP for your multi-scrobbler instance so the URL is similar to `http://YOUR_MS_DOMAIN:9078` . Then navigate to this URL to complete authentication.

  **Echo from echo.multi-scrobbler.app:**

  For your convenience, I run the [`mendhak/http-https-echo:36`](https://github.com/mendhak/docker-http-https-echo) container from the [**Echo**](./?spotifyRedirect=echo) approach on a domain I, the multi-scrobbler developer [FoxxMD](https://github.com/FoxxMD), control and self-host. Please be aware:

  * I **do not collect personal data** or any querystrings/data sent in requests to this site
  * It's **not possible** for me to use the code sent by Spotify to this URL without also having your Client ID/Secret
  * However, there is **always** risk involved with trusting a service you do not control. Evaluate the risk of using this site for yourself.

  Use the [**Echo**](./?spotifyRedirect=echo) approach, starting from **Step 2**, with **https://echo.multi-scrobbler.app/callback** as Spotify Redirect URI and multi-scrobbler `SPOTIFY_REDIRECT_URI` ENV.
</details>

4. Save your new App, then copy the Client ID/Secret from the App's Basic Information page.

5. Add the Client ID, Secret, and Redirect URI to the respective field/ENV in the [configuration section below](#configuration)

6. Start multi-scrobbler, then visit the Web Dashboard and click **(Re)authenticate** on the Spotify card to start the auth process

#### ISRC Enrichment

The Spotify endpoints multi-scrobbler polls for real-time tracking (`currently-playing` and `playback-state`) do not return a track's ISRC (International Standard Recording Code), even though other Spotify endpoints (`tracks/{id}`, `recently-played`) do return it for the same track. Since MS uses ISRC to match tracks against other services (MusicBrainz, scrobble clients, etc.) a play discovered from real-time tracking can be missing this data.

To work around this, multi-scrobbler makes one extra call to the `tracks/{id}` endpoint to fetch the ISRC whenever a real-time response is missing it. The result is cached for as long as the track keeps playing so the extra call is not repeated on every poll.

If you would rather not make this extra API call set `enrichIsrc` to `false` in your Spotify source config.

#### Scrobbling Backlog and Reconciling History

When `scrobbleBacklog` is enabled (default `true`), multi-scrobbler will:

* On startup, check Spotify's recent listening history to scrobble any backlogged tracks played while MS was not running.
* Periodically (every 15 minutes), check Spotify's recent listening history to reconcile and backfill any plays that may have been missed by real-time tracking (for example, during Spotify Connect device switches or transient API dropouts). Any tracks already tracked or scrobbled in real-time are automatically deduplicated.

> **IMPORTANT: Scrobble Threshold is Ignored with Backlogging**
>
> Under normal live playback tracking, multi-scrobbler enforces your configured [scrobble thresholds](/configuration/sources#scrobble-thresholds) (by default, listening to at least **50% of the track** or 4 minutes) before submitting a scrobble.
>
> Spotify's recent history endpoint, which is used for backlogging, considers any listen lasting at least ~30 seconds as valid history and this data also does not include playback duration so MS cannot analyze it like it does live plays. Consequently, **any track queued from backlog (at startup or via periodic reconcile) will be scrobbled if Spotify logged it (~30+ seconds)**, bypassing the standard 50% or 4-minute listen threshold.
>
> If you prefer to strictly enforce duration thresholds and avoid scrobbling short/skipped listens that Spotify logged to history, set `scrobbleBacklog` to `false` in your Spotify source options (or via ENV `SPOTIFY_SCROBBLE_BACKLOG=false`).

## Configuration