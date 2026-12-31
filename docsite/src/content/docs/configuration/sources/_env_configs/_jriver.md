| Environmental Variable | Type    | Default                         | Description                                                                             |
| ---------------------- | ------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| _**`JRIVER_ID`**_      | string  |                                 | A globally unique ID EX `myComponentId`                                                 |
| `JRIVER_NAME`          | string  | Value of `JRIVER_ID`            | A vanity name EX `My Cool Component`                                                    |
| `JRIVER_ENABLE`        | boolean | true                            | Should this component be used?                                                          |
| _**`JRIVER_URL`**_     | string  | http://localhost:52199/MCWS/v1/ | URL of the JRiver HTTP server to connect to                                             |
| `JRIVER_USER`          | string  |                                 | If you have enabled authentication, the username you set                                |
| `JRIVER_PASSWORD`      | string  |                                 | If you have enabled authentication, the password you set                                |
| `JRIVER_FIELDS_PRESET` | picard  |                                 | Preset of library field names to read. `picard` uses the tags MusicBrainz Picard writes |