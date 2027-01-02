---
title: JRiver
---

In order for multi-scrobbler to communicate with JRiver you must have [Web Server Interface](https://wiki.jriver.com/index.php/Web_Service_Interface#Documentation_of_Functions) enabled. This can be found in the JRiver GUI:

* Tools -> Options -> Media Network
  * Check `Use Media Network to share this library...`
  * If you have `Authentication` checked you will need to provide the **Username** and **Password** in the ENV/File configuration below.

### URL

The URL used to connect to JRiver, set in your [file config as `url`.](#configuration) The URL used to connect ultimately must be formed like this:

```
Syntax  => [protocol]://[hostname]:[port]/[path]
Default =>       http://localhost:52199/MCWS/v1/
```

If any part of this URL is missing multi-scrobbler will use a default value. This also means that if any part of your URL is **not** standard you must explicitly define it.

:::tip\[Jriver Settings]

* Make sure the port number matches what is found in `Advanced` section in the Media Network options.
* If your installation is on the same machine but you cannot connect using `localhost` try `0.0.0.0` instead.

:::

<details>
  <summary>URL Transform Examples</summary>

  Examples of a given `url` in your file config and the final URL multi-scrobbler will use to connect to JRiver:

  | `url` | Transformed URL |
  | - | - |
  | (none set) | `http://localhost:52199/MCWS/v1/` |
  | `jriver.mydomain.com` | `http://jriver.mydomain.com:52199/MCWS/v1/` |
  | `192.168.0.101:3456` | `http://192.168.0.101:3456/MCWS/v1/` |
  | `mydomain.com:80/jriverReverse/MCWS/v1/` | `mydomain.com:80/jriverReverse/MCWS/v1/` |
</details>

### Library Fields

JRiver does not have built-in fields for MusicBrainz IDs or ISRC. If your files are tagged with them, multi-scrobbler can read them from custom library fields. In JRiver:

* Create a library field for each tag your files have, named exactly like the tag EX `MUSICBRAINZ_TRACKID`, with **Save in file tags** enabled
  * Artist IDs and `ARTISTS` should be semicolon-delimited lists
* Run [**Update Library (from tags)**](https://wiki.jriver.com/index.php/Library_Fields#Tag_Import_Options) on your files

Then set `fieldsPreset` to `picard`, or use `fields` to set your own field names. All fields are optional.

The preset matches the tags [Picard](https://picard.musicbrainz.org/) writes. Some names depend on the file format:

| `fields` | FLAC, Ogg, Opus | MP3 | Description |
| - | - | - | - |
| `recordingMbid` | `MUSICBRAINZ_TRACKID` | Not available | MusicBrainz Recording ID |
| `releaseMbid` | `MUSICBRAINZ_ALBUMID` | `MusicBrainz Album Id` | MusicBrainz Release ID |
| `artistMbids` | `MUSICBRAINZ_ARTISTID` | `MusicBrainz Artist Id` | MusicBrainz Artist IDs, ignored if there is not exactly one per artist |
| `artists` | `ARTISTS` | `ARTISTS` | List of artists, used instead of `Artist` |
| `isrc` | `ISRC` | `ISRC` | ISRC |

Each of `fields` can be one name or a list of names, where the first non-empty field is used. Any `fields` you set override the preset:

```json5 title="jriver.json"
[
  {
    "name": "MyJRiver",
    "data": {
      "fieldsPreset": "picard",
      "fields": {
        "isrc": "MY_ISRC"
      }
    }
  }
]
```

## Configuration