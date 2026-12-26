# Simulcast: a television program commanded by a radio

A television program can be attached to a radio (`ProgramSimulcast`, one row per television program). While its simulcast
is on, the radio commands what the program plays and shows:

- **Audio.** The program's page plays the radio's program audio, its bumpers included, on the page's song channel, so the
  mixer, the meters and fade to black apply. The page's own songs, instants and scene clips stay silent.
- **Picture.** Each song the radio plays cues a **song recipe** of the television program ([rundown-recipes.md](rundown-recipes.md)):
  its bumper, its hold, then its slideshow until the song is over. The pictures are the labels of the song, else of its
  artist. Only the steps `bumperPoint`, `bumper`, `hold`, `slideshowPoint` and `slideshow` are used; the song steps are not.
- **Now playing.** The clock shows the radio's song on every scene, without a progress bar.

## The news

On a ModoItaliano program, the page adds the site's eight newest stories to the simulcast's own pictures. It reads them
every 5 minutes from `https://cdn.modoitaliano.fm/content/homepage-current-es.json`, which Spritz writes with every story;
the backend has no part in it.

| When | What shows |
|---|---|
| over the slideshow | a marquee along the bottom edge, ending in the site and each social account in turn; the now-playing row stands above it |
| over the bumper | nothing: the bumper has its own text there |
| from the top of the hour, 8 s per story | the headlines, full screen, each with the QR of its story; the marquee is off, the radio goes on. The program's stinger covers the way in and the way out, as on a scene change; without one, the Hit Parade wipe |

A song that starts under the headlines changes the picture beneath them with no transition. If their time ends during its
bumper, the last headline stays until the slideshow is on, 20 s at most, so a single transition goes to the new song.

A scene an operator takes that is not a slideshow or an artist bumper is never covered. If the site does not answer, the
last stories stay; a page that never read any shows none. The components are Giorgia's (`ModoItalianoGiorgiaMarquee`,
`ModoItalianoGiorgiaHeadlines`, `useModoItalianoNews`).

## The cue

`SimulcastService` compares each simulcast with `SongExecutionEngine.getSongOnAir(radio)` once a second, on the instance
that holds the playout lease. It cues a playback once, when Palazzo confirms it is heard:

| The radio | The television program |
|---|---|
| starts a song | bumper at once, slideshow after the recipe's hold |
| starts another song during the bumper | the new song's bumper; the slideshow still to come is dropped |
| has no song for 5 s | the recipe's return scene, when it has one and a picture of the simulcast is still on |

An operator may take another scene at any time; it stays until the radio's next song. `cuedPlaybackId` keeps the playback
last cued, so a backend restart does not replay its bumper. A rundown of the program cannot start while the simulcast is
on, and the simulcast cannot start while a rundown runs (409).

## Routes

| Route | Access | |
|---|---|---|
| `GET /program/:programId/simulcast` | `program.read` | `{ enabled, radioProgramId, recipeId }` |
| `PUT /program/:programId/simulcast` | `program.manage` | Replaces it; on, it cues the song the radio has on |
| `GET /program/:programId/simulcast/live` | public | For the page: `{ radioProgramId, track }`, null when off |
| `POST /program/:programId/simulcast/audio` | renderer key, or `program.operate` | A short-lived `monitor-audio` address of the radio |

The page polls `live` every 5 s and takes `simulcast_update` from the program's events. MCP: `program_get_simulcast` and
`program_set_simulcast`. Console: **Shows**, under Broadcast.

A backend deploy ends the audio stream, which passes through the backend; the page opens it again within a few seconds.
