---
title: Deezer
---

**Unofficial ARL:**

> **WARNING:**
>
> This Source uses unofficial methods to access Deezer data that are likely in violation of Deezer's TOS. Deezer may change or remove these methods at any time, breaking functionality. Use this Source at your own risk.

> **INFO:**
>
> This Source will work only if you have a **Premium** Deezer account.

### Retrieve ARL

The `arl` is a browser cookie that Deezer uses to store your login information. Multi-scrobbler uses the `arl` value to make authorized requests to Deezer's API where it can retrieve listening history.

**After logging into Deezer**, use one of the methods below to retrieve the `arl` cookie value:

**Chrome:**

1. On deezer.com, press F12 to open the Developer Tools window.
2. Go to the Applications tab. Press the '>>' More tabs icon if it's hidden.
3. Under the Cookies Filter, click deezer.com, then the text bar name `arl`.
4. Copy all the contents shown in the **Cookie Value** pane.

**Firefox:**

1. On deezer.com, hit Ctrl+Shift+I to open Developer Tools
2. Go to the Storage Tab, then expand Cookies in the sidebar and select deezer.com
3. Find the row with `arl` as the name, then double click the Value column and right click -> copy the value

### Duplicate detection

Third party integrations with Deezer (Sonos) may cause Deezer to [report the same track many times in listening history.](https://github.com/FoxxMD/multi-scrobbler/pull/296#issuecomment-2922374738) If you experience this issue modify your Deezer Source config (file-based only) to include the option `"fuzzyDiscoveryIgnore": "aggressive"`

<details>
  <summary>deezer.json example</summary>

  ```json title="deezer.json" brackets
  [
      {
          "name": "MyDeezer",
          "data": {
              "arl": "UOsRPjT3U5Dhaaup3x...",
          },
          "options": {
              "fuzzyDiscoveryIgnore": "aggressive" // [!code highlight]
          }
      }
  ]
  ```
</details>

This option comes with some trade-offs: MS will aggressively detect repeated tracks within a window of time that should eliminate all duplicates. However, this will also prevent *intentionally* repeated tracks from being scrobbled. See [this thread](https://github.com/FoxxMD/multi-scrobbler/pull/296#issuecomment-2970417070) for more information on how this works.

### Family account

Multi-scrobbler can monitor listening history for accounts linked to a [Deezer Family Account](https://www.deezer.com/en/offers/family).

<details>
  <summary>Instructions</summary>

  Start multi-scrobbler using the [ARL](#retrieve-arl) for the **main account**.

  In the logs look for **Linked Accounts** associated with the Deezer Source. It will look something like this:

  ```text "896225281"
  VERBOSE: [App] [Sources] [Deezer - MyDeezer] Linked Accounts:
  Name: Joe | ID: 166276334 | Private?: Yes
  Name: Mary | ID: 48475231 | Private?: Yes
  Name: FoxxMD | ID: 896225281 | Private?: No
  Name: Cool Guy | ID: 128522478 | Private?: Yes
  ```

  The Account **ID** you want to monitor should be set:

  **ENV:**

  Set in your docker compose `environment` section:

  ```yaml title="docker-compose.yml" "896225281"
  - DEEZER_ACCOUNT_ID=896225281
  ```

  **File:**

  Add an `accountId` property to the `data` section

  ```json title="deezer.json" "896225281" brackets
  [
      {
          "name": "DeezerARL",
          "enable": true,
          "clients": [],
          "data": {
          "arl": "UOsRPjT3U5Dhaaup3xQ30D...",
          "accountId": "896225281"
          }
      }
  ]
  ```

  Restart multi-scrobbler to start monitoring that account.

  > **WARNING:**
  >
  > Deezer may not return the correct listening history under these circumstances:
  >
  > * The ARL used is **not** for the main account
  >   * If you can get an ARL specifically for the linked account (login as the linked account), use that **instead** of family `accountId`
  > * The ARL account is private
  > * The linked account to be monitored ( using `accountId`) is private
</details>

## Configuration

**Official API:**

> **WARNING:**
>
> **This Source is DEPRECATED because Deezer has dropped official API support.** This Source will **not** be removed but no further support or fixes will be given. [See this issue for more discussion.](https://github.com/FoxxMD/multi-scrobbler/issues/175#issuecomment-2296776625)
>
> Users cannot create new applications on Deezer Developers and there is no guarantee existing applications will continue to work.
>
> As a workaround consider:
>
> * Using the alternative [Deezer Source that uses unofficial, internal API via ARL](./?deezerSource=arl)
> * Connect Deezer with Last.fm and then use [Last.fm as a Source](/configuration/sources/lastfm-source)

Create a new application at [Deezer Developers](https://developers.deezer.com/myapps)

* Application Domain must be the same as your multi-scrobbler domain. Default is `http://YOUR_MS_DOMAIN:9078`
* Redirect URL must end in `deezer/callback`
* Default would be <code>`http://YOUR_MS_DOMAIN:9078`/deezer/callback</code>

After application creation you should have credentials displayed in the "My Apps" dashboard. You will need:

* **Application ID**
* **Secret Key**
* **Redirect URL** (if not the default)

**If no access token is provided...**

After starting multi-scrobbler with credentials in-place open the dashboard (`http://localhost:9078`) and find your Deezer source. Click **(Re)authenticate and (re)start polling** to start the login process. After login is complete polling will begin automatically.

###### Configuration

**ENV:**

| Environmental Variable | Required? | Default | Description |
| - | - | - | - |
| `DEEZER_ID` | Yes | | A unique ID |
| `DEEZER_CLIENT_ID` | Yes | | Your **Application ID** |
| `DEEZER_CLIENT_SECRET` | Yes | | Your **Secret Key** |
| `DEEZER_REDIRECT_URI` | No | `http://localhost:9078/deezer/callback` | URI must end in `deezer/callback` |
| `DEEZER_NAME` | No | | A vanity name different than ID |

**File:**

or&#x20;

**AIO:**

or&#x20;