---
title: Koito
---

:::tip\[Other Uses]

To monitor and re-scrobble activity from a Koito account create a [Koito (Source)](/configuration/sources/koito-source)

:::

Setup a [Koito server](https://koito.io/guides/installation/) if you have not already done this.

* [Create (or get) an API Key](https://koito.io/guides/scrobbler/)
  * From your Koito server dashboard navigate to **Settings** (bottom-left icon) => **API Keys**
  * Create a new Key (or use an existing) and Copy the key using the copy icon to the right of the key
  * EX `pM195xPV98CDpk0QW47FIIOR8AKATAX5DblBF-Jq0t1MbbKL`
* Take note of your Koito username (used below as `KOITO_USER`)
* Determine your Koito URL
  * This is the URL you use to access your Koito dashboard OR whatever URL is accessible from your multi-scrobbler instance.
  * EX dashboard at `http://192.168.0.100:4110` => `KOITO_URL` is set to `http://192.168.0.100:4110`

:::note\[Koito Base URL]

Using the URL path `/apis/listenbrainz` [Koito docs describe](https://koito.io/guides/scrobbler/) **is not required.** The Koito URL used for multi-scrobbler should only be the **base** URL. Only include a URL path if your Koito **base** url is not at `host:port`. See the table below for examples.

<details>
  <summary>Base URL Examples</summary>

  | `KOITO_URL` | MS Detected Base URL | Example Scrobble Api URL |
  | :- | :- | - |
  | `http://192.168.0.100:4110` | `http://192.168.0.100:4110` | `http://192.168.0.100:4110/apis/listenbrainz/1` |
  | `https://koito.mydomain.com` | `https://koito.mydomain.com` | `https://koito.mydomain.com/apis/listenbrainz/1` |
  | `http://192.168.0.100:4110/apis/listenbrainz` | `http://192.168.0.100:4110` | `http://192.168.0.100:4110/apis/listenbrainz/1` |
  | `http://192.168.0.100:80/koito` | `http://192.168.0.100:80/koito` | `http://192.168.0.100:80/koito/apis/listenbrainz/1` |
</details>

:::

:::tip

For Koito versions `<=0.1.7`, you must have the environment variable `KOITO_ALLOWED_HOSTS` set correctly in your Koito environment/container. Ensure it is set to the IP address or domain name that you use to access Koito with e.g. `koito.mydomain.com`.

:::

## Configuration

> **TIP: Scrobbling Device Data**