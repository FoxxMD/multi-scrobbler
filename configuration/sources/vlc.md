---
title: VLC
---

MS communicates with [VLC](https://www.videolan.org/vlc/) using the [Web (`http`) interface module](https://wiki.videolan.org/VLC_HTTP_requests/)

#### Enable HTTP Interface

Open VLC:

* **Tools** Menu -> Preferences
  * In the bottom left change **Show Settings** from `Simple` to `All`
  * In the updated window select `Interface -> Main interfaces`
    * In the **Extra interface modules** section enable **Web** and verify that `http` is shown in the textbox
  * Select `Interface -> Main interfaces -> Lua`
    * In Lua HTTP -> Password -> set a password in this box
  * Click **Save** at the bottom to persist your changes
* Restart VLC
* Verify the HTTP interface is accessible by navigating to `http://localhost:8080` in your browser

If the interface is accessible, after typing in your password, VLC  is now ready to be used by MS.

##### Setting VLC Interface and Port

These can be set by starting VLC from command line with specific options:

* `vlc --http-host yourHostIp:yourPort` or
* `vlc --http-port yourPort` or
* modify the configuration file for VLC by editing keys with the same values as from the command line (`http-host` and `http-port`)

#### Filename Parsing

If the file being played in VLC does not have ID3 tags/metadata information multi-scrobbler can attempt to extract artist, title, and album information from the raw filename using regular expressions. Mutli-scrobbler will only do this if there is **no other information** reported by VLC about these fields.

To extract this information use [named capture groups](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Named_capturing_group) in your expression matching the field that should be extracted: `artist` `title` and/or `album`. MS accepts multiple expressions, the first one that matches a filename will be used.

<details>
  <summary>Example</summary>

  Example usage in [a file-based config:](/configuration?configType=file#configuration-types)

  ```json5 title="config/vlc.json" {10-15}
  [
    {
      "name": "MyVlc",
      "enable": true,
      "data": {
        // ...
      },
      "options": {
        "filenamePatterns": [
            // Extracts artist and title from filenames that look like:
            // My Artist - My Cool title.mp4
            "/^\\s*(?<artist>.+?) - (?<title>.+?)\\.\\w+$/i"
          ],
        // logs to DEBUG when MS tries to extract data from a filename
        "logFilenamePatterns": true,
      }
    }
  ]
  ```
</details>

#### Vlc Information Reporting

If you find that VLC is incorrectly reporting track information (in its interface) but multi-scrobbler is not parsing it correctly it may be due to the *name* of the fields VLC is reporting. mutli-scrobbler uses the most common field name but does not cover all use cases. Before reporting an issue please turn on metadata logging and include output from your logs while it is turned on:

<details>
  <summary>Metadata Logging Configuration</summary>

  ```json5 title="config/vlc.json" {9-9}
      [
        {
          "name": "MyVlc",
          "enable": true,
          "data": {
            // ...
          },
          "options": {
            "dumpVlcMetadata": true
          }
        }
      ]
  ```
</details>

## Configuration