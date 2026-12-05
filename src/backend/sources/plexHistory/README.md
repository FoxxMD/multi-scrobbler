# Plex play history

Live tracking only sees plays while multi-scrobbler is running and the player is online. It misses
plays made offline in Plexamp, and plays made while multi-scrobbler or the Plex server was
unreachable. Plex saves these plays in its history, so the source checks the history when polling
starts and every 15 minutes after that, and scrobbles the plays that live tracking missed.

Most history entries are for plays that were already scrobbled live. The main job of this code is to
find the ones that weren't.

## How Plex history differs

Last.fm and ListenBrainz return one record for each listen, with its start time and track artist.
Plex returns a log of when it counted each play (`/status/sessions/history/all`), which is harder to
use:

| Plex history | Effect |
|---|---|
| Entries don't have a start time. `viewedAt` is when an online play reached about 50%, or when an offline play ended, and the entry doesn't indicate which. | Entries can't be matched to live plays by start time. |
| Entries don't have a duration, and only have the album artist, not the track artist. | The source looks up each track in the library. |
| One listen can have several entries. Plexamp sometimes uploads a play more than once, and a track played partly online and partly offline can get an entry for each. | Entries are also matched to each other. |
| Offline plays are added when the player reconnects, with their original `viewedAt`. | A new entry can have an old `viewedAt`, so the source finds new entries by history ID, which always increases. |
| `ratingKey`, the library item ID, can point to a deleted item or to a copy of the track on a different album. | The title, album, and artist come from the entry. The library item is only used if its title and album match. |
| Plays by the Local User are recorded under the server owner. | An entry for the owner can match a live play by either user. |
| Entries have a device but not the app it was running. | If device filters are set, the source gets the apps from plex.tv. |

## How history is checked

`PlexSource.getBackloggedPlays` calls `read` in [`PlexHistoryReader`](./PlexHistoryReader.ts), which
does the following:

1. Gets the last 7 days of history, along with the server's accounts and devices.
2. Applies the user, library, and device filters, and skips entries that were finished in earlier
   checks. Those are the ones with a lower history ID than any entry that is new or was left by
   step 5.
3. Removes entries that match a saved play, a live play that isn't saved yet, or another entry.
4. Looks up the remaining tracks in the library to get their duration, track artist, and artwork. If
   `ratingKey` doesn't lead to the right track, it searches the library for the title, album, and
   artist.
5. Leaves some entries for the next check: those for a track that is still playing, those whose
   lookup failed because of a network or server error, and recent ones if live tracking hasn't
   checked for active players since polling started.
6. Repeats step 3, because the durations from step 4 and any new live plays can lead to more
   matches.
7. Adds MBIDs to the plays that are left, and returns them.

The returned plays are then queued like backlogged plays from any other source. If a check fails,
none of its entries are marked as finished, so the next check tries them again.

## What is scrobbled

The start and end time are both set to `viewedAt`, so the scrobble is usually between half a track
and a full track later than the real start time.

The title, album, and album artist come from the history entry. The track artist, duration, artwork,
and MBIDs come from the library. If the track isn't in the library, or looking it up fails for 24
hours, the play is scrobbled with the album artist as its artist, and without a duration or MBIDs.

## How entries are matched

Two listens match if they have the same user and title, and their times are close enough. The album
and artist aren't compared, because the history entry and the live play can have different ones for
the same listen.

- **Live plays:** An entry matches if its `viewedAt` is between 60 seconds before the play started
  and a quarter of the track's duration (up to 5 minutes) after it ended, or would have ended if
  played in full. This allows for both meanings of `viewedAt`, and for short pauses.
- **Other history entries, and plays scrobbled from them:** Entries match if their `viewedAt` times
  are less than 75% of the track's duration apart. In one server's history of about 165,000 plays,
  duplicates were at most 60% apart, and repeated plays were at least 97% apart.

If the duration isn't known, the limits are 60 seconds after a live play and 2 seconds between
history entries.

The limits and the matching are in [`plexHistoryMatching.ts`](./plexHistoryMatching.ts). The usual
duplicate check, `existingScrobble`, still runs when the plays are queued, but it would miss some of
these matches because it also compares artists and allows less difference in time.

## Restarts and new sources

The source doesn't store which history entries it has handled. Each time polling starts, it checks
the last 7 days again and uses the saved plays to find the entries it already handled. If retention
deletes plays sooner than that, it only checks as far back as saved plays are kept.

A new source only scrobbles the newest plays, up to `scrobbleBacklogCount` (100 by default). After
that, it skips plays from before it was added.

## Known limitations

- Plays that are uploaded more than 7 days after they were made aren't scrobbled.
- Scrobble thresholds don't apply, because Plex doesn't record how long a track was played.
- A play can be scrobbled twice if multi-scrobbler starts partway through it, after a long pause.
  Live tracking works out the start time from the playback position, which doesn't include the
  pause, so the history entry can be too early to match.
- A play can also be scrobbled twice if it passes 50% online, is paused for longer than about a
  quarter of the track's duration, and is then finished offline.
- If the same track is played twice in a row, both plays can be scrobbled as one. This can happen if
  the track is restarted soon after it passes 50%, or if one of the plays is made offline.
- If two users play the same track at the same time, one play can be skipped as a duplicate when it
  is queued, because `existingScrobble` doesn't compare users.
